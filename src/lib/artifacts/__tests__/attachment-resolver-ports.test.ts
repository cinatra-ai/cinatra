import { beforeEach, describe, expect, it, vi } from "vitest";

/** Who may read which file, which revisions a file has, and what the provider has already. */
const world = vi.hoisted(() => ({
  readers: {} as Record<string, string[]>,
  revisions: {} as Record<string, string[]>,
  cached: {} as Record<string, string>,
  uploads: [] as string[],
  /** The step that fails, once, and at which time it is asked. */
  broken: { step: "", at: 0 },
}));
const breakAt = vi.hoisted(() => (step: string) => {
  // The error names what is inside the server.
  if (world.broken.step === step && --world.broken.at === 0) throw new Error(`INSIDE select "role" from "member" /srv/data/orgs/org-1`);
});
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  uploadFile: async (input: { filename: string }) => {
    breakAt("the provider");
    world.uploads.push(input.filename);
    return { id: `new-${input.filename}` };
  },
}));
vi.mock("@/lib/artifacts/provider-file-cache", () => ({
  getCachedProviderFile: (key: { representationRevisionId: string }) => {
    breakAt("the cache");
    const id = world.cached[key.representationRevisionId];
    return id ? { providerFileId: id, mime: "application/pdf", sizeBytes: 3, expiresAt: null } : null;
  },
  putCachedProviderFile: () => {},
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  readArtifactRowForActor: (input: { artifactId: string; orgId: string; actor?: { principalId: string } }) => {
    breakAt("the decision on the file");
    return input.orgId === "org-1" && (!input.actor || world.readers[input.artifactId]?.includes(input.actor.principalId))
      ? { id: input.artifactId }
      : null;
  },
  resolveArtifactVersionForServe: (input: { orgId: string; artifactId: string; representationRevisionId: string; liveOnly?: boolean }) => {
    breakAt("the revision");
    return input.orgId === "org-1" && input.liveOnly && world.revisions[input.artifactId]?.includes(input.representationRevisionId)
      ? { storageKey: "orgs/org-1/x.bin", mime: "application/pdf", sizeBytes: 3, originKind: "upload" }
      : null;
  },
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openByStorageKey: async () => {
      breakAt("the store");
      return { stream: (async function* () { breakAt("the reading of the bytes"); yield new Uint8Array(3); })() };
    },
  }),
}));

import { manifestToModelText, resolveAttachments } from "@cinatra-ai/llm/attachment-capability";
import { buildAttachmentResolverPorts, type AttachmentReader } from "../attachment-resolver-ports";

const fileOf = (artifactId: string, revision = `${artifactId}-r1`) => ({
  artifactId,
  representationRevisionId: revision,
  digest: `sha-${revision}`,
  mime: "application/pdf",
  originKind: "upload" as const,
  filename: `${artifactId}.pdf`,
});
const person = (principalId: string): AttachmentReader => ({ currentActor: async () => ({ principalId }) as never });
const LIMIT = { maxBytes: 100, nativeKind: "file" };

/** What the ports give for a file: from the cache, else by an upload, else nothing. */
const open = (reader: AttachmentReader, ref: ReturnType<typeof fileOf>) => opener(reader)(ref);
/** One opener of files, as a turn holds it from its first file to its last. */
function opener(reader: AttachmentReader) {
  const ports = buildAttachmentResolverPorts({ orgId: "org-1", reader });
  return (ref: ReturnType<typeof fileOf>) => openWith(ports, ref);
}
async function openWith(ports: ReturnType<typeof buildAttachmentResolverPorts>, ref: ReturnType<typeof fileOf>) {
  const hit = await ports.cacheGet(ref, "openai");
  if (hit) return hit.providerFileId;
  try {
    return (await ports.providerUpload(ref, "openai", LIMIT)).providerFileId;
  } catch (err) {
    return String((err as Error).message).replace(/: .*/, "");
  }
}
const NOT_THERE = "artifact version not resolvable for upload";

beforeEach(() => {
  world.readers = { plan: ["ada"], note: ["ada", "ben"] };
  world.revisions = { plan: ["plan-r1"], note: ["note-r1"] };
  world.cached = {};
  world.uploads = [];
  world.broken = { step: "", at: 0 };
});

describe("a file is opened for the person of the turn", () => {
  it("uploads a file the person may read", async () => {
    expect(await open(person("ada"), fileOf("plan"))).toBe("new-plan.pdf");
  });

  it("uploads nothing of a file the person may not read, and answers as for a file that is not there", async () => {
    expect(await open(person("ben"), fileOf("plan"))).toBe(NOT_THERE);
    expect(await open(person("ben"), fileOf("nowhere"))).toBe(NOT_THERE);
    expect(world.uploads).toEqual([]);
  });

  it("gives the stored provider file to a person who may read the file, and to no one else", async () => {
    world.cached["plan-r1"] = "stored-plan";
    expect(await open(person("ada"), fileOf("plan"))).toBe("stored-plan");
    expect(await open(person("ben"), fileOf("plan"))).toBe(NOT_THERE);
  });

  it("asks for a revision of the named file, for a stored file too", async () => {
    world.cached["plan-r1"] = "stored-plan";
    expect(await open(person("ben"), fileOf("note", "plan-r1"))).toBe(NOT_THERE);
    expect(world.uploads).toEqual([]);
  });

  it("asks again at every opening of one turn, for the right on the file", async () => {
    world.cached["note-r1"] = "stored-note";
    const turn = opener(person("ben"));
    expect(await turn(fileOf("note"))).toBe("stored-note");
    world.readers.note = ["ada"];
    expect(await turn(fileOf("note"))).toBe(NOT_THERE);
    delete world.cached["note-r1"];
    world.readers.note = ["ben"];
    expect(await turn(fileOf("note"))).toBe("new-note.pdf");
    world.readers.note = ["ada"];
    expect(await turn(fileOf("note"))).toBe(NOT_THERE);
    expect(world.uploads).toEqual(["note.pdf"]);
  });

  it("asks for the person anew at every opening of one turn", async () => {
    let now: { principalId: string } | undefined = { principalId: "ada" };
    const turn = opener({ currentActor: async () => now as never });
    expect(await turn(fileOf("plan"))).toBe("new-plan.pdf");
    now = { principalId: "ben" };
    expect(await turn(fileOf("plan"))).toBe(NOT_THERE);
    now = undefined;
    expect(await turn(fileOf("note"))).toBe(NOT_THERE);
  });

  it("opens nothing when the person is missing", async () => {
    world.cached["plan-r1"] = "stored-plan";
    expect(await open({ currentActor: async () => undefined }, fileOf("plan"))).toBe(NOT_THERE);
    expect(world.uploads).toEqual([]);
  });

  it("works without a person only with a reason", async () => {
    expect(await open({ withoutPerson: "the matcher" }, fileOf("plan"))).toBe("new-plan.pdf");
    expect(await open({ withoutPerson: " " }, fileOf("plan"))).toBe(NOT_THERE);
  });
});

describe("what the model is told of a file that did not open", () => {
  const TAKES_PDF = {
    rules: [{ modelPrefixes: ["test-model"], mimeTypes: ["application/pdf", "text/markdown"], nativeKind: "file", maxBytes: 100, cacheTtlMs: 60_000 }],
  };
  /** The text of the model for one file, through the product's own walk. */
  async function told(ref: ReturnType<typeof fileOf>, maxBytes = 100) {
    const { readable, manifest } = await walk(ref, maxBytes);
    expect(readable).toEqual([]);
    return manifestToModelText(manifest!).split("\n").find((line) => line.startsWith("- "));
  }
  const walk = (ref: ReturnType<typeof fileOf>, maxBytes = 100) =>
    resolveAttachments({
      attachments: [ref],
      provider: "openai",
      model: "test-model",
      declaredAttachmentInput: { rules: [{ ...TAKES_PDF.rules[0]!, maxBytes }] },
      ports: buildAttachmentResolverPorts({
        orgId: "org-1",
        reader: { currentActor: async () => { breakAt("the reading of the person"); return { principalId: "ada" } as never; } },
      }),
    });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  beforeEach(() => void log.mockClear());

  const RIGHTS = ["the reading of the person", "the decision on the file", "the revision"];
  it.each([
    // The rights are asked for before the provider's stored file is looked up, and again before an upload.
    ...RIGHTS.flatMap((step) => [[step, 1, "none", ""], [step, 1, "one", ""], [step, 2, "none", "provider upload failed: "]] as const),
    ...["the store", "the reading of the bytes", "the provider"].map((step) => [step, 1, "none", "provider upload failed: "] as const),
  ])(
    "is one fixed sentence when %s fails a single time (time %d, %s stored), and the server's log has the failure",
    async (step, at, stored, before) => {
      world.broken = { step, at };
      if (stored === "one") world.cached["plan-r1"] = "stored-plan";
      expect(await told(fileOf("plan"))).toBe(`- plan.pdf (application/pdf): NOT readable — ${before}the file could not be opened`);
      expect(world.uploads).toEqual([]);
      expect(log.mock.calls).toEqual([["[attachments] opening plan/plan-r1 failed", expect.objectContaining({ message: expect.stringContaining("INSIDE") })]]);
    },
  );

  // red-first-pin: is nothing when only the look for the provider's stored file fails: the file is uploaded
  it("is nothing when only the look for the provider's stored file fails: the file is uploaded", async () => {
    world.broken = { step: "the cache", at: 1 };
    expect(await walk(fileOf("plan"))).toMatchObject({ readable: [{ providerFileId: "new-plan.pdf" }], manifest: null });
  });

  // red-first-pin: is the refusal itself when the file is not there
  it("is the refusal itself when the file is not there", async () => {
    expect(await told(fileOf("nowhere"))).toContain("artifact version not resolvable for upload");
    expect(log).not.toHaveBeenCalled();
  });

  // red-first-pin: is the refusal itself when the file is too large or of a different type
  it("is the refusal itself when the file is too large or of a different type", async () => {
    expect(await told(fileOf("plan"), 2)).toContain("exceeds the 2-byte limit");
    expect(await told({ ...fileOf("plan"), mime: "text/markdown" })).toContain("artifact mime mismatch");
    expect(log).not.toHaveBeenCalled();
  });
});
