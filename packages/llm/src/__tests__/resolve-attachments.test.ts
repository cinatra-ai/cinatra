import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmAttachmentInputSurface } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import {
  resolveEntryAttachments,
  resolveStreamMessageAttachments,
} from "../attachments/entry-resolve";
import {
  decideAttachment,
  resolveAttachments,
  manifestToModelText,
} from "../attachments/resolve-attachments";
import type { LlmAttachmentRef } from "../types";
import {
  AVAILABLE_PROVIDERS,
  STATED_PROVIDERS,
  lacksOptionalConnector,
  pinnedAttachmentStatement,
  statedAttachmentInput,
} from "./helpers/provider-attachment-statements";

// Resolver and manifest degradation core.

const pdf: LlmAttachmentRef = {
  artifactId: "a-pdf",
  representationRevisionId: "v1",
  digest: "sha:1",
  mime: "application/pdf",
  originKind: "upload",
  title: "report.pdf",
};
const zip: LlmAttachmentRef = {
  artifactId: "a-zip",
  representationRevisionId: "v2",
  digest: "sha:2",
  mime: "application/zip",
  originKind: "upload",
  title: "bundle.zip",
};

describe("resolveAttachments", () => {
  it("no attachments → empty, no manifest", async () => {
    const r = await resolveAttachments({
      attachments: undefined,
      provider: "openai",
      model: "gpt-5.5",
      ports: {
        cacheGet: () => null,
        providerUpload: async () => ({ providerFileId: "x", mime: "application/pdf", sizeBytes: 4096 }),
        cachePut: () => {},
      },
    });
    expect(r.readable).toHaveLength(0);
    expect(r.manifest).toBeNull();
  });

  it.skipIf(lacksOptionalConnector("gemini"))("legacy Gemini cache value `files/<id>` is treated as a MISS (self-heal)", async () => {
    const providerUpload = vi.fn(async () => ({ providerFileId: "https://gen/v1beta/files/fresh", mime: "application/pdf", sizeBytes: 4096 }));
    const cachePut = vi.fn(() => {});
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "gemini",
      model: "gemini-3.5-flash",
      declaredAttachmentInput: statedAttachmentInput("gemini"),
      ports: { cacheGet: () => ({ providerFileId: "files/legacy-bad", mime: "application/pdf", sizeBytes: 4096 }), providerUpload, cachePut },
    });
    // The bad bare resource name must NOT be emitted — re-upload instead.
    expect(providerUpload).toHaveBeenCalledTimes(1);
    expect(r.readable[0]).toMatchObject({
      nativeKind: "gemini_file_data",
      providerFileId: "https://gen/v1beta/files/fresh",
    });
  });

  it.skipIf(lacksOptionalConnector("gemini"))("a proper Gemini URI cache value is still honored (no re-upload)", async () => {
    const providerUpload = vi.fn(async () => ({ providerFileId: "should-not-be-called", mime: "application/pdf", sizeBytes: 4096 }));
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "gemini",
      model: "gemini-3.5-flash",
      declaredAttachmentInput: statedAttachmentInput("gemini"),
      ports: {
        cacheGet: () => ({ providerFileId: "https://generativelanguage.googleapis.com/v1beta/files/ok", mime: "application/pdf", sizeBytes: 4096 }),
        providerUpload,
        cachePut: () => {},
      },
    });
    expect(providerUpload).not.toHaveBeenCalled();
    expect(r.readable[0]?.providerFileId).toBe(
      "https://generativelanguage.googleapis.com/v1beta/files/ok",
    );
  });

  it("cache HIT with mime MISMATCH is treated as a miss → re-upload", async () => {
    const providerUpload = vi.fn(async () => ({ providerFileId: "fresh", mime: "application/pdf", sizeBytes: 4096 }));
    const r = await resolveAttachments({
      attachments: [pdf], // ref.mime = application/pdf
      provider: "openai",
      model: "gpt-5.5",
      declaredAttachmentInput: statedAttachmentInput("openai"),
      ports: {
        cacheGet: () => ({ providerFileId: "stale-id", mime: "application/zip", sizeBytes: 4096 }),
        providerUpload,
        cachePut: () => {},
      },
    });
    expect(providerUpload).toHaveBeenCalledTimes(1);
    expect(r.readable[0]?.providerFileId).toBe("fresh");
  });

  it("cache HIT exceeding cap.maxBytes is treated as a miss → re-upload", async () => {
    const providerUpload = vi.fn(async () => ({ providerFileId: "fresh-small", mime: "application/pdf", sizeBytes: 4096 }));
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "openai", // openai cap = 32 MB
      model: "gpt-5.5",
      declaredAttachmentInput: statedAttachmentInput("openai"),
      ports: {
        cacheGet: () => ({ providerFileId: "stale-huge", mime: "application/pdf", sizeBytes: 99 * 1024 * 1024 }),
        providerUpload,
        cachePut: () => {},
      },
    });
    expect(providerUpload).toHaveBeenCalledTimes(1);
    expect(r.readable[0]?.providerFileId).toBe("fresh-small");
  });

  it("emitted readable[].mime is the AUTHORITATIVE one (cache row), NOT ref.mime", async () => {
    // The resolver should propagate the cache row's stored mime to the
    // adapter triple. If ref says X but the cache row says X too (a
    // legitimate hit), readable[].mime is X (and the test above proves
    // a mismatch forces re-upload — so by construction the emitted mime
    // is always authoritative).
    const providerUpload = vi.fn(async () => ({ providerFileId: "u", mime: "application/pdf", sizeBytes: 4096 }));
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "openai",
      model: "gpt-5.5",
      declaredAttachmentInput: statedAttachmentInput("openai"),
      ports: {
        cacheGet: () => ({ providerFileId: "cached", mime: "application/pdf", sizeBytes: 4096 }),
        providerUpload,
        cachePut: () => {},
      },
    });
    expect(providerUpload).not.toHaveBeenCalled();
    expect(r.readable[0]?.mime).toBe("application/pdf");
  });

  it("cache MISS → upload + cachePut(ttl); native part", async () => {
    const cachePut = vi.fn();
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      declaredAttachmentInput: statedAttachmentInput("anthropic"),
      ports: {
        cacheGet: () => null,
        providerUpload: async () => ({ providerFileId: "uploaded-1", mime: "application/pdf", sizeBytes: 4096 }),
        cachePut,
      },
    });
    // cachePut receives an authoritative value object {providerFileId,
    // mime, sizeBytes, ttlMs} sourced from the upload return — NEVER
    // ref.mime / ref.size.
    expect(cachePut).toHaveBeenCalledWith(pdf, "anthropic", {
      providerFileId: "uploaded-1",
      mime: "application/pdf",
      sizeBytes: 4096,
      ttlMs: expect.any(Number),
    });
    expect(r.readable[0]).toMatchObject({
      nativeKind: "anthropic_document",
      providerFileId: "uploaded-1",
    });
  });

  it("non-ingestible (zip) → manifest entry, never dropped, never readable", async () => {
    const r = await resolveAttachments({
      attachments: [pdf, zip],
      provider: "openai",
      model: "gpt-5.5",
      declaredAttachmentInput: statedAttachmentInput("openai"),
      ports: {
        cacheGet: () => ({ providerFileId: "c", mime: "application/pdf", sizeBytes: 4096 }),
        providerUpload: async () => ({ providerFileId: "u", mime: "application/pdf", sizeBytes: 4096 }),
        cachePut: () => {},
      },
    });
    expect(r.readable).toHaveLength(1); // pdf only
    expect(r.manifest?.attachedButNotReadable).toHaveLength(1);
    expect(r.manifest?.attachedButNotReadable[0]?.ref.artifactId).toBe("a-zip");
    expect(r.manifest?.attachedButNotReadable[0]?.reason).toMatch(/not natively ingestible/);
  });

  it.skipIf(lacksOptionalConnector("gemini"))("provider upload failure degrades that attachment to the manifest (turn proceeds)", async () => {
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "gemini",
      model: "gemini-3.5-flash",
      declaredAttachmentInput: statedAttachmentInput("gemini"),
      ports: {
        cacheGet: () => null,
        providerUpload: async () => {
          throw new Error("429 rate limited");
        },
        cachePut: () => {},
      },
    });
    expect(r.readable).toHaveLength(0);
    expect(r.manifest?.attachedButNotReadable[0]?.reason).toMatch(
      /provider upload failed: 429/,
    );
  });

  it("cacheGet outage is a MISS (upload proceeds) — NOT a manifest degradation", async () => {
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "openai",
      model: "gpt-5.5",
      declaredAttachmentInput: statedAttachmentInput("openai"),
      ports: {
        cacheGet: () => {
          throw new Error("db cache read down");
        },
        providerUpload: async () => ({ providerFileId: "uploaded-after-cache-miss", mime: "application/pdf", sizeBytes: 4096 }),
        cachePut: () => {},
      },
    });
    expect(r.manifest).toBeNull();
    expect(r.readable[0]?.providerFileId).toBe("uploaded-after-cache-miss");
  });

  it("cachePut failure after a successful upload stays READABLE (best-effort)", async () => {
    const r = await resolveAttachments({
      attachments: [pdf],
      provider: "openai",
      model: "gpt-5.5",
      declaredAttachmentInput: statedAttachmentInput("openai"),
      ports: {
        cacheGet: () => null,
        providerUpload: async () => ({ providerFileId: "uploaded-1", mime: "application/pdf", sizeBytes: 4096 }),
        cachePut: () => {
          throw new Error("cache write down");
        },
      },
    });
    expect(r.manifest).toBeNull();
    expect(r.readable[0]?.providerFileId).toBe("uploaded-1");
  });

  it("manifestToModelText is a structured system note (anti-hallucination)", () => {
    const text = manifestToModelText({
      attachedButNotReadable: [
        { ref: zip, title: "bundle.zip", size: 1234, reason: "mime application/zip not natively ingestible" },
      ],
    });
    expect(text).toMatch(/system note, not user text/);
    expect(text).toMatch(/Do not invent or assume their contents/);
    expect(text).toMatch(/bundle\.zip.*NOT readable/);
  });
});

// ---------------------------------------------------------------------------
// cinatra#5113: the adapter's stated attachment rules
// (`LlmProviderAdapter.attachmentInput`) are the only rules. Core holds none:
// an adapter that states nothing accepts no attachment as a file.
// ---------------------------------------------------------------------------

const MB = 1024 * 1024;
const COMMON_DOC = ["application/pdf", "text/plain", "text/markdown", "text/csv", "application/json"];

// The rules core held until cinatra#5113 moved them into the provider
// connectors (they were `packages/llm/src/attachments/capability-registry.ts`).
// Kept here only as the record the pinned connectors' statements are compared
// with, field by field and by decision; nothing outside this test reads them.
// `modelPrefixes` is `modelPattern` written as the prefixes a statement names
// (a test below keeps the two forms equal).
const REMOVED_CORE_RULES = [
  {
    provider: "openai",
    modelPattern: /^gpt-(5|4o)/i,
    modelPrefixes: ["gpt-5", "gpt-4o"],
    mimeAllow: [...COMMON_DOC, "image/"],
    maxBytes: 32 * MB,
    nativeKind: "openai_input_file",
    cacheTtlMs: 6 * 60 * 60 * 1000,
  },
  {
    provider: "anthropic",
    modelPattern: /^claude/i,
    modelPrefixes: ["claude"],
    mimeAllow: [...COMMON_DOC, "image/"],
    maxBytes: 32 * MB,
    nativeKind: "anthropic_document",
    cacheTtlMs: 6 * 60 * 60 * 1000,
  },
  {
    provider: "gemini",
    modelPattern: /^gemini/i,
    modelPrefixes: ["gemini"],
    mimeAllow: [...COMMON_DOC, "image/", "audio/", "video/"],
    maxBytes: 100 * MB,
    nativeKind: "gemini_file_data",
    cacheTtlMs: 47 * 60 * 60 * 1000,
  },
] as const;

/** The decision the removed core rules gave, reason text included. */
function removedCoreDecision(input: { provider: string; model: string; mime: string; size?: number }) {
  const rule = REMOVED_CORE_RULES.find((r) => r.provider === input.provider && r.modelPattern.test(input.model));
  if (!rule) return { ingestible: false, reason: `no capability rule for ${input.provider}/${input.model}` };
  const m = input.mime.toLowerCase();
  const mimeOk = rule.mimeAllow.some((a) => (a.endsWith("/") ? m.startsWith(a) : m === a));
  if (!mimeOk) {
    return { ingestible: false, reason: `mime ${input.mime} is not natively ingestible by ${input.provider}/${input.model}` };
  }
  if (typeof input.size === "number" && input.size > rule.maxBytes) {
    return {
      ingestible: false,
      reason: `attachment ${input.size} bytes exceeds the ${rule.maxBytes}-byte limit for ${input.provider}`,
    };
  }
  return { ingestible: true, nativeKind: rule.nativeKind, maxBytes: rule.maxBytes, cacheTtlMs: rule.cacheTtlMs };
}

const MODELS = [
  "gpt-5.5", "GPT-5", "gpt-4o-mini", "Gpt-4O", "gpt-4.1", "gpt-3.5-turbo", "o3", "xgpt-5",
  "claude-sonnet-4-6", "CLAUDE-3-opus", "claud", "gemini-3.5-flash", "GEMINI-pro", "gem",
  "some-future-model", "", "Kclaude", "gemİni-pro",
];
const MIMES = [
  "application/pdf", "APPLICATION/PDF", "text/plain", "text/markdown", "text/markdown; charset=utf-8",
  "text/csv", "application/json", "image/png", "IMAGE/JPEG", "image/svg+xml", "image", "imagex/png",
  "audio/mpeg", "video/mp4", "application/zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "",
];
const SIZES = [undefined, 0, 32 * MB, 32 * MB + 1, 100 * MB, 100 * MB + 1];

describe("stated attachment rules (cinatra#5113)", () => {
  it("the removed rules' two forms of the model rule agree", () => {
    for (const core of REMOVED_CORE_RULES) {
      for (const model of MODELS) {
        const byPrefix = core.modelPrefixes.some((prefix) => model.toLowerCase().startsWith(prefix));
        expect(byPrefix, `${core.provider}/${model}`).toBe(core.modelPattern.test(model));
      }
    }
  });

  // The statements are read from the pinned connectors' adapter modules
  // (helpers/provider-attachment-statements): what an adapter really exports.
  // A different limit, media type, prefix, native kind, time or URL flag fails here.
  for (const core of REMOVED_CORE_RULES) {
    it.skipIf(lacksOptionalConnector(core.provider))(`the pinned ${core.provider} adapter states the rule core held for that provider`, () => {
      const pinned = pinnedAttachmentStatement(core.provider);
      expect(
        pinned.statedByAdapter,
        `${pinned.adapterFile} must state its exported ${pinned.exportName} as its attachmentInput`,
      ).toBe(true);
      expect(pinned.attachmentInput.rules, pinned.adapterFile).toHaveLength(1);
      const [stated] = pinned.attachmentInput.rules;
      expect(stated.maxBytes).toBe(core.maxBytes);
      expect(stated.cacheTtlMs).toBe(core.cacheTtlMs);
      expect(stated.nativeKind).toBe(core.nativeKind);
      expect([...stated.mimeTypes].sort()).toEqual([...core.mimeAllow].sort());
      expect([...stated.modelPrefixes].map((prefix) => prefix.toLowerCase()).sort()).toEqual([...core.modelPrefixes].sort());
      // Core's former URL rule: only the Gemini file reference is a URL.
      expect(stated.providerFileIdIsUrl === true).toBe(core.provider === "gemini");
    });
  }

  it("every provider core had a rule for has a pinned connector to read, unless the tree is presence-degraded", () => {
    expect([...STATED_PROVIDERS].sort()).toEqual(REMOVED_CORE_RULES.map((r) => r.provider).sort());
    expect(AVAILABLE_PROVIDERS.length).toBeGreaterThanOrEqual(1);
    for (const provider of AVAILABLE_PROVIDERS) expect(pinnedAttachmentStatement(provider).attachmentInput.rules.length).toBeGreaterThan(0);
  });

  it("through each pinned provider's statement, every decision equals the removed core rules' decision", () => {
    let compared = 0;
    for (const provider of AVAILABLE_PROVIDERS) {
      const declared = statedAttachmentInput(provider);
      for (const model of MODELS) {
        for (const mime of MIMES) {
          for (const size of SIZES) {
            const core = removedCoreDecision({ provider, model, mime, size });
            const stated = decideAttachment({ provider, model, mime, size, declared });
            if (stated.ingestible) {
              const { providerFileIdIsUrl, ...rest } = stated;
              expect(rest).toEqual(core);
              expect(providerFileIdIsUrl).toBe(provider === "gemini");
            } else {
              expect(stated).toEqual(core);
            }
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBe(AVAILABLE_PROVIDERS.length * MODELS.length * MIMES.length * SIZES.length);
  });

  it("an adapter that states nothing accepts no attachment: core holds no rule of its own", () => {
    for (const provider of ["openai", "anthropic", "gemini", "acme-llm"]) {
      for (const model of MODELS) {
        for (const mime of MIMES) {
          for (const size of SIZES) {
            expect(decideAttachment({ provider, model, mime, size })).toEqual({
              ingestible: false,
              reason: `${provider} states no attachment rules`,
            });
          }
        }
      }
    }
  });

  it("without a statement the resolver uploads nothing and lists every file as not readable", async () => {
    const providerUpload = vi.fn(async () => ({ providerFileId: "f-0", mime: "application/pdf", sizeBytes: 4096 }));
    const cacheGet = vi.fn(() => ({ providerFileId: "cached", mime: "application/pdf", sizeBytes: 4096 }));
    const r = await resolveAttachments({
      attachments: [pdf, zip],
      provider: "openai",
      model: "gpt-5.5",
      ports: { cacheGet, providerUpload, cachePut: () => {} },
    });
    expect(providerUpload).not.toHaveBeenCalled();
    expect(cacheGet).not.toHaveBeenCalled();
    expect(r.readable).toEqual([]);
    expect(r.manifest?.attachedButNotReadable.map((e) => [e.ref, e.reason])).toEqual([
      [pdf, "openai states no attachment rules"],
      [zip, "openai states no attachment rules"],
    ]);
  });

  it("the attachment road names no provider and the core registry is gone", () => {
    const attachments = resolve(__dirname, "../attachments");
    expect(existsSync(resolve(attachments, "capability-registry.ts"))).toBe(false);
    for (const file of ["resolve-attachments.ts", "entry-resolve.ts"]) {
      const source = readFileSync(resolve(attachments, file), "utf8");
      expect(source, file).not.toMatch(/openai|anthropic|gemini|claude|gpt-/i);
    }
    const baseline = JSON.parse(
      readFileSync(resolve(__dirname, "../../../../scripts/ci/core-extension-border-baseline.json"), "utf8"),
    ) as { entries?: Array<{ key: string }> };
    const keys = JSON.stringify(baseline);
    expect(keys).not.toContain("packages/llm/src/attachments/capability-registry.ts");
  });

  it("a statement decides alone, for a provider id core has never heard of", () => {
    const declared: LlmAttachmentInputSurface = {
      rules: [{ modelPrefixes: ["acme-"], mimeTypes: ["text/plain"], maxBytes: 10, nativeKind: "acme_part", cacheTtlMs: 0 }],
    };
    expect(decideAttachment({ provider: "acme-llm", model: "ACME-1", mime: "text/plain", size: 10, declared })).toEqual({
      ingestible: true, nativeKind: "acme_part", maxBytes: 10, cacheTtlMs: 0, providerFileIdIsUrl: false,
    });
    // Any provider id is decided by the statement handed over alone.
    expect(decideAttachment({ provider: "openai", model: "gpt-5.5", mime: "application/pdf", declared }).ingestible).toBe(false);
    expect(decideAttachment({ provider: "openai", model: "gpt-5.5", mime: "application/pdf", declared: { rules: [] } })).toEqual({
      ingestible: false, reason: "no capability rule for openai/gpt-5.5",
    });
  });

  it("a statement that fails the SDK check hands no file over, with a reason", () => {
    const d = decideAttachment({
      provider: "openai", model: "gpt-5.5", mime: "application/pdf",
      declared: { rules: [{ modelPrefixes: ["gpt-5"], mimeTypes: ["application/pdf"], maxBytes: -1, nativeKind: "k", cacheTtlMs: 0 }] },
    });
    expect(d).toEqual({
      ingestible: false,
      reason: "the attachment rules stated by openai are not valid: attachmentInput.rules[0].maxBytes must be a positive whole number",
    });
  });

  it("the resolver uses the stated native kind, limit and time, and refuses a failed statement before upload", async () => {
    const providerUpload = vi.fn(async () => ({ providerFileId: "f-1", mime: "application/pdf", sizeBytes: 4096 }));
    const cachePut = vi.fn(() => {});
    const declared: LlmAttachmentInputSurface = {
      rules: [{ modelPrefixes: ["acme-"], mimeTypes: ["application/pdf"], maxBytes: 8192, nativeKind: "acme_part", cacheTtlMs: 1234 }],
    };
    const r = await resolveAttachments({
      attachments: [pdf, zip],
      provider: "openai",
      model: "acme-1",
      ports: { cacheGet: () => null, providerUpload, cachePut },
      declaredAttachmentInput: declared,
    });
    expect(providerUpload).toHaveBeenCalledWith(pdf, "openai", { maxBytes: 8192, nativeKind: "acme_part" });
    expect(cachePut).toHaveBeenCalledWith(pdf, "openai", { providerFileId: "f-1", mime: "application/pdf", sizeBytes: 4096, ttlMs: 1234 });
    expect(r.readable).toEqual([{ ref: pdf, nativeKind: "acme_part", providerFileId: "f-1", mime: "application/pdf" }]);
    expect(r.manifest?.attachedButNotReadable.map((e) => e.ref)).toEqual([zip]);

    const upload2 = vi.fn(async () => ({ providerFileId: "f-2", mime: "application/pdf", sizeBytes: 4096 }));
    const bad = await resolveAttachments({
      attachments: [pdf],
      provider: "openai",
      model: "acme-1",
      ports: { cacheGet: () => null, providerUpload: upload2, cachePut },
      declaredAttachmentInput: { rules: "all" },
    });
    expect(upload2).not.toHaveBeenCalled();
    expect(bad.manifest?.attachedButNotReadable[0]?.reason).toMatch(/^the attachment rules stated by openai are not valid/);
  });

  it("a stated URL reference decides the cache check, whatever the provider id", async () => {
    const cached = { providerFileId: "files/plain-id", mime: "application/pdf", sizeBytes: 4096 };
    const rule = { modelPrefixes: ["m"], mimeTypes: ["application/pdf"], maxBytes: MB, nativeKind: "k", cacheTtlMs: 1 };
    const run = async (provider: "openai" | "gemini", providerFileIdIsUrl: boolean) => {
      const providerUpload = vi.fn(async () => ({ providerFileId: "https://x/files/new", mime: "application/pdf", sizeBytes: 4096 }));
      const r = await resolveAttachments({
        attachments: [pdf],
        provider,
        model: "m-1",
        ports: { cacheGet: () => cached, providerUpload, cachePut: () => {} },
        declaredAttachmentInput: { rules: [{ ...rule, providerFileIdIsUrl }] },
      });
      return { uploads: providerUpload.mock.calls.length, id: r.readable[0]?.providerFileId };
    };
    expect(await run("openai", true)).toEqual({ uploads: 1, id: "https://x/files/new" });
    expect(await run("gemini", false)).toEqual({ uploads: 0, id: "files/plain-id" });
  });

  it("both entry resolvers hand the statement to the decision", async () => {
    const ports = {
      cacheGet: () => null,
      providerUpload: async () => ({ providerFileId: "f-9", mime: "application/pdf", sizeBytes: 4096 }),
      cachePut: () => {},
    };
    const declared: LlmAttachmentInputSurface = {
      rules: [{ modelPrefixes: ["acme-"], mimeTypes: ["application/pdf"], maxBytes: MB, nativeKind: "acme_part", cacheTtlMs: 1 }],
    };
    const entry = await resolveEntryAttachments({
      attachments: [pdf], ports, provider: "openai", model: "acme-1", system: "S", declaredAttachmentInput: declared,
    });
    expect(entry.resolvedAttachments).toEqual([{ nativeKind: "acme_part", providerFileId: "f-9", mime: "application/pdf" }]);
    const stream = await resolveStreamMessageAttachments({
      messages: [{ role: "user", content: "hi", attachments: [pdf] }],
      ports, provider: "openai", model: "acme-1", system: "S", declaredAttachmentInput: declared,
    });
    expect(stream.messages[0]?.resolvedAttachments).toEqual([{ nativeKind: "acme_part", providerFileId: "f-9", mime: "application/pdf" }]);
  });

  it("all four orchestration entry points pass the adapter's statement on", () => {
    const source = readFileSync(resolve(__dirname, "../index.ts"), "utf8");
    expect(source.match(/declaredAttachmentInput: adapter\.attachmentInput,/g)).toHaveLength(4);
    expect(source.match(/await resolve(?:Entry|StreamMessage)Attachments\(\{/g)).toHaveLength(4);
  });
});
