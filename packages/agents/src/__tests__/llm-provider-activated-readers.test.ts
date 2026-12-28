/**
 * cinatra#5115 (2 of 3) — the readers of the LLM provider catalog answer from
 * the declarations the host recorded when each provider connector ACTIVATED.
 * Core keeps no hand-written copy.
 *
 * Three installation shapes, each with made-up declarations under made-up
 * package names (test data; no read of the extensions folder or the generated
 * map, so the file passes with only the required extensions present; what each
 * real provider connector declares is proven in its own repository,
 * cinatra#4853):
 *   - every declaration active;
 *   - all but one active (the one that declares media_input is left out);
 *   - that one arriving later.
 * Plus the agent JSON validation rules for the model and for media input against
 * active and inactive providers, with made-up declarations.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  ALLOWED_MODEL_IDS,
  LLM_CAPABILITIES,
  LLM_PROVIDERS,
  canProviderSatisfyCapability,
  declarationSatisfiesCapability,
  defaultCapableProviders,
  defaultModelIdFor,
  describeCapabilityRequirement,
  findActivatedLlmProviderDeclaration,
  providersForCapability,
  wizardEligibleProviders,
  type LlmProviderDeclaration,
} from "../llm-provider-policy";
import { scanOasForLlmMetadata } from "../validate-agent-json";
import {
  madeUpLlmProviderCatalog,
  madeUpLlmProviderDeclaration,
  recordLlmProviderDeclarations,
  type LlmProviderDeclarationEntry,
} from "./helpers/activated-llm-provider-declarations";

/** `allowedModelIdsFor`, loaded at test time (an AssertionError, not a TypeError, before it exists). */
async function allowedModelIdsFor(): Promise<(provider: string) => readonly string[] | undefined> {
  const m = (await import("../llm-provider-policy")) as Record<string, unknown>;
  expect(typeof m.allowedModelIdsFor).toBe("function");
  return m.allowedModelIdsFor as (provider: string) => readonly string[] | undefined;
}

let clears: Array<() => void> = [];
function record(entries: readonly LlmProviderDeclarationEntry[]): void {
  clears.push(recordLlmProviderDeclarations(entries));
}
afterEach(() => {
  for (const clear of clears.reverse()) clear();
  clears = [];
});

function expectNothingActive(): void {
  for (const provider of LLM_PROVIDERS) {
    expect(findActivatedLlmProviderDeclaration(provider)).toBeUndefined();
  }
}

/** What every reader must answer when exactly `active` is recorded. */
async function expectReadersAnswerFrom(active: readonly LlmProviderDeclaration[]): Promise<void> {
  const allowedFor = await allowedModelIdsFor();
  const byProvider = new Map(active.map((d) => [d.provider as string, d]));
  for (const provider of LLM_PROVIDERS) {
    const declaration = byProvider.get(provider);
    for (const capability of LLM_CAPABILITIES) {
      expect(canProviderSatisfyCapability(provider, capability)).toBe(
        declaration ? declarationSatisfiesCapability(declaration, capability) : false,
      );
    }
    expect(allowedFor(provider)).toEqual(declaration?.models.allowed);
    expect(ALLOWED_MODEL_IDS[provider]).toEqual(declaration?.models.allowed ?? []);
  }
  for (const capability of LLM_CAPABILITIES) {
    expect(providersForCapability(capability)).toEqual(
      LLM_PROVIDERS.filter((p) => {
        const d = byProvider.get(p);
        return d !== undefined && declarationSatisfiesCapability(d, capability);
      }),
    );
  }
  expect(defaultCapableProviders()).toEqual(LLM_PROVIDERS.filter((p) => byProvider.get(p)?.defaultCapable === true));
  expect(wizardEligibleProviders()).toEqual(
    LLM_PROVIDERS.filter((p) => byProvider.get(p)?.wizardEligible === true && byProvider.get(p)?.defaultCapable === true),
  );
}

async function shapes(): Promise<{
  all: LlmProviderDeclarationEntry[];
  later: LlmProviderDeclarationEntry;
  rest: LlmProviderDeclarationEntry[];
}> {
  const all = madeUpLlmProviderCatalog();
  const later = all.find((e) => declarationSatisfiesCapability(e.declaration, "media_input"));
  expect(later).toBeDefined();
  return { all, later: later!, rest: all.filter((e) => e !== later) };
}

describe("installation shapes — the readers answer from the activated declarations", () => {
  it("records a made-up provider and its models without offering it or accepting it in agent JSON", async () => {
    const provider = "made-up-provider";
    const models = ["made-up-model", "another-model"];
    expect(() => madeUpLlmProviderDeclaration(provider), "the schema accepts the made-up provider").not.toThrow();
    const declaration = madeUpLlmProviderDeclaration(provider, {
      models,
      defaultCapable: true,
      wizardEligible: true,
      function_tools: true,
      media_input: true,
      native_mcp: "native",
    });
    record([{ packageName: "@example-org/made-up-connector", declaration }]);
    expect(findActivatedLlmProviderDeclaration(provider)).toEqual(declaration);
    expect((await allowedModelIdsFor())(provider)).toEqual(models);
    expect(defaultModelIdFor(provider)).toBe(models[0]);
    expect(defaultCapableProviders()).not.toContain(provider);
    expect(wizardEligibleProviders()).not.toContain(provider);
    for (const capability of LLM_CAPABILITIES) {
      expect(providersForCapability(capability)).not.toContain(provider);
      expect(describeCapabilityRequirement(capability)).not.toContain(provider);
    }
    // Told by its message; another test file pins the code of this finding.
    const refused = scanOasForLlmMetadata(oas({ preferredProvider: provider }));
    expect(refused).toHaveLength(1);
    expect(refused[0]?.message).toContain("Unknown preferredProvider");
  });

  it("no provider connector active: every reader answers empty", async () => {
    expectNothingActive();
    await expectReadersAnswerFrom([]);
    for (const capability of LLM_CAPABILITIES) {
      const message = describeCapabilityRequirement(capability);
      expect(message).toContain(capability);
      expect(message).toContain("No active LLM connector declares this capability");
      for (const provider of LLM_PROVIDERS) expect(message).not.toContain(`${provider}`);
    }
  });

  it("every declaration active: each reader answers what its connector declares", async () => {
    const { all } = await shapes();
    expectNothingActive();
    record(all);
    await expectReadersAnswerFrom(all.map((e) => e.declaration));
  });

  it("all but one active: the provider whose connector is not active satisfies nothing and is in no list", async () => {
    const { later, rest } = await shapes();
    expectNothingActive();
    record(rest);
    await expectReadersAnswerFrom(rest.map((e) => e.declaration));
    const missing = later.declaration.provider;
    for (const capability of LLM_CAPABILITIES) {
      expect(canProviderSatisfyCapability(missing, capability)).toBe(false);
      expect(providersForCapability(capability)).not.toContain(missing);
    }
    // No active connector declares media_input: the 503 text names no provider.
    if (rest.every((e) => !declarationSatisfiesCapability(e.declaration, "media_input"))) {
      const message = describeCapabilityRequirement("media_input");
      expect(message).toContain("No active LLM connector declares this capability");
      expect(message).not.toContain(missing);
    }
  });

  it("the third connector arriving later: the readers answer for it from then on", async () => {
    const { all, later, rest } = await shapes();
    expectNothingActive();
    record(rest);
    expect(canProviderSatisfyCapability(later.declaration.provider, "media_input")).toBe(false);
    record([later]);
    await expectReadersAnswerFrom(all.map((e) => e.declaration));
    expect(canProviderSatisfyCapability(later.declaration.provider, "media_input")).toBe(true);
    expect(describeCapabilityRequirement("media_input")).toContain(
      `for one of these providers: ${providersForCapability("media_input").join(", ")}.`,
    );
  });

  it("the incompatible-provider sentence names no alternative when no active connector declares the capability", () => {
    expectNothingActive();
    record([{ packageName: "@example-org/alpha-llm-connector", declaration: madeUpLlmProviderDeclaration("openai") }]);
    const message = describeCapabilityRequirement("media_input", { incompatibleProvider: "openai" });
    expect(message).toContain('provider "openai" cannot satisfy it');
    expect(message).toContain("No active LLM connector declares this capability");
    expect(message).not.toContain("one of these providers");
  });
});

function oas(llm: Record<string, unknown>): Record<string, unknown> {
  return { metadata: { cinatra: { type: "node", llm } } };
}

const codes = (llm: Record<string, unknown>): string[] => scanOasForLlmMetadata(oas(llm)).map((f) => f.code);

describe("agent JSON validation — OAS-LLM-002 (the model check)", () => {
  it("is skipped for a preferred provider whose connector is not active", () => {
    expectNothingActive();
    expect(codes({ preferredProvider: "openai", preferredModel: "made-up-model-id" })).toEqual([]);
  });

  it("applies to a preferred provider whose connector is active, against its declared models", () => {
    expectNothingActive();
    record([
      {
        packageName: "@example-org/alpha-llm-connector",
        declaration: madeUpLlmProviderDeclaration("openai", { models: ["alpha-model", "alpha-model-mini"] }),
      },
    ]);
    expect(codes({ preferredProvider: "openai", preferredModel: "alpha-model-mini" })).toEqual([]);
    const findings = scanOasForLlmMetadata(oas({ preferredProvider: "openai", preferredModel: "gpt-5.5" }));
    expect(findings.map((f) => f.code)).toEqual(["OAS-LLM-002"]);
    expect(findings[0]?.message).toContain("Allowed: alpha-model, alpha-model-mini");
  });
});

// The finding of the media input rule is told by its message; another test file pins its code.
const mediaInputFindings = (llm: Record<string, unknown>) =>
  scanOasForLlmMetadata(oas(llm)).filter((f) => /media_input/.test(f.message)).length;

describe("agent JSON validation — the media input rule", () => {
  it("refuses an active preferred provider whose declaration does not declare media_input", () => {
    expectNothingActive();
    record([
      {
        packageName: "@example-org/bravo-llm-connector",
        declaration: madeUpLlmProviderDeclaration("gemini", { media_input: false }),
      },
    ]);
    expect(mediaInputFindings({ preferredProvider: "gemini", capabilityRequired: "media_input" })).toBe(1);
  });

  it("accepts an active preferred provider whose declaration declares media_input", () => {
    expectNothingActive();
    record([
      {
        packageName: "@example-org/charlie-llm-connector",
        declaration: madeUpLlmProviderDeclaration("openai", { media_input: true }),
      },
    ]);
    expect(codes({ preferredProvider: "openai", capabilityRequired: "media_input" })).toEqual([]);
  });

  it("gives no finding for a named preferred provider whose connector is not active", () => {
    expectNothingActive();
    expect(codes({ preferredProvider: "openai", capabilityRequired: "media_input" })).toEqual([]);
  });

  // red-first-pin: refuses media_input with no preferred provider named, whatever is active
  it("refuses media_input with no preferred provider named, whatever is active", async () => {
    expectNothingActive();
    expect(mediaInputFindings({ capabilityRequired: "media_input" })).toBe(1);
    record((await shapes()).all);
    expect(mediaInputFindings({ capabilityRequired: "media_input" })).toBe(1);
  });

  // red-first-pin: every active declaration gives its provider the media input finding it calls for
  it("every active declaration gives its provider the media input finding it calls for", async () => {
    const { all } = await shapes();
    expectNothingActive();
    record(all);
    for (const { declaration } of all) {
      expect(mediaInputFindings({ preferredProvider: declaration.provider, capabilityRequired: "media_input" })).toBe(
        declarationSatisfiesCapability(declaration, "media_input") ? 0 : 1,
      );
    }
  });
});
