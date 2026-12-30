import { beforeEach, describe, expect, it, vi } from "vitest";

/** Who may read which file, which revisions a file has, and what the provider has already. */
const world = vi.hoisted(() => ({
  readers: {} as Record<string, string[]>,
  revisions: {} as Record<string, string[]>,
  cached: {} as Record<string, string>,
  uploads: [] as string[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  uploadFile: async (input: { filename: string }) => {
    world.uploads.push(input.filename);
    return { id: `new-${input.filename}` };
  },
}));
vi.mock("@/lib/artifacts/provider-file-cache", () => ({
  getCachedProviderFile: (key: { representationRevisionId: string }) => {
    const id = world.cached[key.representationRevisionId];
    return id ? { providerFileId: id, mime: "application/pdf", sizeBytes: 3, expiresAt: null } : null;
  },
  putCachedProviderFile: () => {},
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  readArtifactRowForActor: (input: { artifactId: string; orgId: string; actor?: { principalId: string } }) =>
    input.orgId === "org-1" && (!input.actor || world.readers[input.artifactId]?.includes(input.actor.principalId))
      ? { id: input.artifactId }
      : null,
  resolveArtifactVersionForServe: (input: { orgId: string; artifactId: string; representationRevisionId: string; liveOnly?: boolean }) =>
    input.orgId === "org-1" && input.liveOnly && world.revisions[input.artifactId]?.includes(input.representationRevisionId)
      ? { storageKey: "orgs/org-1/x.bin", mime: "application/pdf", sizeBytes: 3, originKind: "upload" }
      : null,
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openByStorageKey: async () => ({ stream: (async function* () { yield new Uint8Array(3); })() }),
  }),
}));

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
