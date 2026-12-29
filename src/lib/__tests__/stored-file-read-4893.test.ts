/**
 * cinatra#4893: `readStoredFileForRun`, the parts a real store cannot show: a request that changes after the call, a
 * failing store, a stream that is cut, and the order of the record and the bytes.
 *
 * Who may read what, and a right that ends while the file is read, is proved on real rows in
 * src/lib/artifacts/__tests__/extension-artifact-reads.integration.test.ts.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  readRun: vi.fn(),
  runExtension: vi.fn(),
  orgs: vi.fn(),
  actorFromRun: vi.fn(),
  admission: vi.fn(),
  getArtifact: vi.fn(),
  resolveVersion: vi.fn(),
  openRange: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({ readAgentRunById: h.readRun }));
vi.mock("@/lib/extension-run-package", () => ({ resolveRunExtensionContext: h.runExtension }));
vi.mock("@/lib/better-auth-db", () => ({ readOrgsWithTeamsForUser: h.orgs }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({ buildActorContextFromRun: h.actorFromRun }));
vi.mock("@/lib/artifacts/extension-artifact-admission", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveArtifactDependencyAdmission: h.admission,
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({ getArtifact: h.getArtifact }));
vi.mock("@/lib/artifacts/artifact-read", () => ({ resolveArtifactVersionForServe: h.resolveVersion }));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({ openRangeByStorageKey: h.openRange }),
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: h.audit }));

import { readStoredFileForRun } from "@/lib/artifacts/extension-artifact-reads";

const READER = "@fixture-org/site-connector";
const AGENT = "@fixture-org/publish-agent";
const TYPE = "@fixture-org/picture-pack:picture";
const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const VERSION = {
  storageKey: "k",
  mime: "image/png",
  sizeBytes: BYTES.length,
  sha256: createHash("sha256").update(BYTES).digest("hex"),
};
const RUN = {
  id: "run-1",
  orgId: "org-a",
  runBy: "person-1",
  status: "running",
  templateId: "tpl-1",
  packageVersion: "1.0.0",
  oboCeiling: [{ tier: "team", id: "team-1" }],
};
const request = () => ({
  artifactId: "pic-1",
  representationRevisionId: "rev-1",
  mimeTypes: ["image/png"],
  maxBytes: 1000,
});
const read = (asked: unknown = request()) =>
  readStoredFileForRun({ runId: "run-1", reader: { packageName: READER, version: "2.0.0" }, request: asked as never });
const fileOf = (totalSize: number, ...chunks: Uint8Array[]) => async () => ({
  totalSize,
  stream: (async function* () {
    yield* chunks;
  })(),
});

beforeEach(() => {
  vi.resetAllMocks();
  h.audit.mockResolvedValue({ id: "audit-1" });
  h.readRun.mockImplementation(async () => ({ ...RUN }));
  h.runExtension.mockResolvedValue({ packageName: AGENT, packageVersion: "1.0.0", cinatra: {} });
  h.orgs.mockResolvedValue([{ id: "org-a", name: "A", teams: [] }]);
  h.admission.mockReturnValue({
    packageName: AGENT,
    packageVersion: "1.0.0",
    admittedPackages: ["@fixture-org/picture-pack"],
    admittedTypes: [TYPE],
    declarationDigest: "d",
  });
  h.actorFromRun.mockImplementation(async () => ({ principalId: "person-1", organizationId: "org-a" }));
  h.getArtifact.mockReturnValue({ artifactId: "pic-1", objectType: TYPE, latestRepresentationRevisionId: "rev-1" });
  h.resolveVersion.mockReturnValue(VERSION);
  h.openRange.mockImplementation(fileOf(BYTES.length, BYTES.slice(0, 3), BYTES.slice(3)));
});

describe("readStoredFileForRun", () => {
  it("hands over the whole file, judged by the run's person under its scope, and records the reader", async () => {
    await expect(read()).resolves.toEqual({
      artifactId: "pic-1",
      representationRevisionId: "rev-1",
      mimeType: "image/png",
      sizeBytes: BYTES.length,
      bytes: BYTES,
    });
    for (const [asked] of h.getArtifact.mock.calls) {
      expect(asked).toMatchObject({ orgId: "org-a", actor: { principalId: "person-1", oboCeiling: RUN.oboCeiling } });
    }
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0]![0]).toMatchObject({
      decision: "allowed",
      operation: "stored_file_read",
      runId: "run-1",
      organizationId: "org-a",
      actorPrincipalId: "person-1",
      resourceId: "pic-1",
    });
    expect(h.audit.mock.calls[0]![0].metadata).toEqual({
      reader: READER,
      readerVersion: "2.0.0",
      objectType: TYPE,
      representationRevisionId: "rev-1",
      mimeType: "image/png",
      bytesRead: BYTES.length,
    });
  });

  // red-first-expect: promise resolved
  it.each(["text/csv", "application/csv", "application/markdown"])("refuses a stored %s, which is a text", async (mime) => {
    h.resolveVersion.mockReturnValue({ ...VERSION, mime });
    await expect(read({ ...request(), mimeTypes: [mime] })).rejects.toMatchObject({ code: "not-binary" });
    expect(h.openRange).not.toHaveBeenCalled();
  });

  it("hands over a binary file whose type only begins like a text type", async () => {
    const mime = "application/csv+cbor";
    h.resolveVersion.mockReturnValue({ ...VERSION, mime });
    await expect(read({ ...request(), mimeTypes: [mime] })).resolves.toMatchObject({ mimeType: mime, bytes: BYTES });
  });

  it("refuses a run that ended while its package's manifest was fetched", async () => {
    h.runExtension.mockImplementation(async () => {
      h.readRun.mockResolvedValue({ ...RUN, status: "stopped" });
      return { packageName: AGENT, packageVersion: "1.0.0", cinatra: {} };
    });
    await expect(read()).rejects.toMatchObject({ code: "run-ended" });
    expect(h.openRange).not.toHaveBeenCalled();
  });

  it.each([
    ["the run cannot be read", () => h.readRun.mockRejectedValue(new Error("db")), "read-failed"],
    ["the run's agent cannot be identified", () => h.runExtension.mockResolvedValue(null), "no-run"],
    ["the memberships cannot be read", () => h.orgs.mockRejectedValue(new Error("db")), "read-failed"],
    ["the person's rights cannot be read", () => h.actorFromRun.mockRejectedValue(new Error("db")), "read-failed"],
    ["the declarations cannot be read", () => h.admission.mockImplementation(() => { throw new Error("db"); }), "read-failed"],
  ])("opens nothing and records the refusal when %s", async (_name, arrange, code) => {
    arrange();
    await expect(read()).rejects.toMatchObject({ code });
    expect(h.openRange).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0]![0]).toMatchObject({ decision: "denied", runId: "run-1" });
    expect(h.audit.mock.calls[0]![0].metadata).toEqual({ reader: READER, readerVersion: "2.0.0", reason: code });
  });

  const damagedFile = () => h.openRange.mockImplementation(fileOf(BYTES.length, new Uint8Array(BYTES.length)));

  it.each([
    ["the file is damaged", damagedFile, "damaged"],
    ["the stream fails", () => h.openRange.mockResolvedValue({
      totalSize: BYTES.length,
      stream: (async function* () {
        yield BYTES.slice(0, 3);
        throw new Error("stream");
      })(),
    }), "read-failed"],
    ["the store cannot open the file", () => h.openRange.mockRejectedValue(new Error("open")), "read-failed"],
    ["the person's rights cannot be read", () => h.actorFromRun.mockRejectedValue(new Error("db")), "read-failed"],
    ["the allowed record fails", () => h.audit.mockRejectedValueOnce(new Error("audit")), "not-recorded"],
    ["the tool does not take the type", () => h.resolveVersion.mockReturnValue({ ...VERSION, mime: "image/jpeg" }), "type-not-accepted"],
    ["the file is damaged and the last lookup fails", () => {
      damagedFile();
      h.readRun.mockRejectedValue(new Error("db"));
    }, "damaged"],
  ])("records only the run id when the run can no longer be read and %s", async (_name, arrange, code) => {
    h.readRun.mockResolvedValue(null);
    arrange();
    // Each admission reads the run before and after the manifest.
    const admissions = code === "not-recorded" ? 2 : 1;
    for (let i = 0; i < admissions; i++) h.readRun.mockResolvedValueOnce(RUN).mockResolvedValueOnce(RUN);
    await expect(read()).rejects.toMatchObject({ code });
    expect(h.readRun).toHaveBeenCalledTimes(2 * admissions + 1);
    const denied = h.audit.mock.calls.map(([event]) => event).filter((event) => event.decision === "denied");
    expect(denied).toMatchObject([{
      runId: RUN.id, organizationId: undefined, actorPrincipalId: undefined, metadata: { reason: code },
    }]);
  });

  it("records the organisation and person of a run that still exists when the file is damaged", async () => {
    damagedFile();
    await expect(read()).rejects.toMatchObject({ code: "damaged" });
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0]![0]).toMatchObject({
      decision: "denied", runId: RUN.id, organizationId: RUN.orgId, actorPrincipalId: RUN.runBy, metadata: { reason: "damaged" },
    });
  });

  it("tells the tool nothing of a store failure's own text", async () => {
    h.openRange.mockRejectedValue(new Error("ENOENT /srv/private/path"));
    await expect(read()).rejects.toMatchObject({
      code: "read-failed",
      message: "The stored file cannot be read: the read failed.",
    });
    expect(h.audit.mock.calls[0]![0].metadata).toEqual({
      reader: READER,
      readerVersion: "2.0.0",
      reason: "read-failed",
    });
  });

  it.each([
    ["shorter than its record says", 5, BYTES.slice(0, 5)],
    ["longer than its record says", 5000, BYTES],
    ["cut while it is read", BYTES.length, BYTES.slice(0, 5)],
    ["of the recorded size with another byte", BYTES.length, Uint8Array.from([...BYTES.slice(0, 7), 9])],
  ])("refuses a file that is %s", async (_name, onDisk, bytes) => {
    h.openRange.mockImplementation(fileOf(onDisk, bytes));
    await expect(read()).rejects.toMatchObject({ code: "damaged" });
  });

  it.each([
    ["was removed", null, "no-file"],
    ["names another file", { ...VERSION, storageKey: "k2" }, "damaged"],
    ["names other bytes", { ...VERSION, sha256: "0".repeat(64) }, "damaged"],
    ["lost its digest", { ...VERSION, sha256: undefined }, "damaged"],
  ])("hands nothing over when the version %s while the file was read", async (_name, later, code) => {
    h.openRange.mockImplementation(async () => {
      h.resolveVersion.mockReturnValue(later);
      return fileOf(BYTES.length, BYTES)();
    });
    await expect(read()).rejects.toMatchObject({ code });
    expect(h.audit.mock.calls.map(([e]) => e.decision)).toEqual(["denied"]);
  });

  it("opens no file whose record has no digest", async () => {
    h.resolveVersion.mockReturnValue({ ...VERSION, sha256: undefined });
    await expect(read()).rejects.toMatchObject({ code: "damaged" });
    expect(h.openRange).not.toHaveBeenCalled();
  });

  it("reads the same version again behind the bytes, also when a newer one came", async () => {
    h.openRange.mockImplementation(async () => {
      h.getArtifact.mockReturnValue({ artifactId: "pic-1", objectType: TYPE, latestRepresentationRevisionId: "rev-2" });
      return fileOf(BYTES.length, BYTES)();
    });
    await expect(read({ ...request(), representationRevisionId: undefined })).resolves.toMatchObject({ representationRevisionId: "rev-1" });
    expect(h.resolveVersion.mock.calls.map(([v]) => v.representationRevisionId)).toEqual(["rev-1", "rev-1"]);
  });

  it("records an allowed read before the bytes are handed over", async () => {
    let recorded!: () => void;
    h.audit.mockImplementationOnce(() => new Promise((resolve) => { recorded = () => resolve({ id: "audit-1" }); }));
    let released = false;
    const answer = read().then(() => { released = true; });
    await vi.waitFor(() => expect(h.audit).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(released).toBe(false);
    recorded();
    await answer;
    expect(released).toBe(true);
  });

  it("applies the host's own maximum over a larger limit of the tool", async () => {
    h.resolveVersion.mockReturnValue({ ...VERSION, sizeBytes: 26 * 1024 * 1024 });
    await expect(read({ ...request(), maxBytes: 100 * 1024 * 1024 })).rejects.toThrow(/the limit is 26214400 bytes/);
    expect(h.openRange).not.toHaveBeenCalled();
  });

  describe("the request is the one of the call, whatever the caller does to its object afterwards", () => {
    it.each([
      ["at once", false],
      ["while the run is read", true],
    ])("reads and records the item it was called with, when every field is changed %s", async (_name, later) => {
      const asked = request();
      const change = () => {
        asked.artifactId = "pic-2";
        asked.representationRevisionId = "rev-2";
        asked.mimeTypes[0] = "text/html";
        asked.maxBytes = 1;
      };
      h.readRun.mockImplementation(async () => {
        if (later) change();
        return { ...RUN };
      });
      const answer = read(asked);
      if (!later) change();
      await expect(answer).resolves.toMatchObject({ artifactId: "pic-1", representationRevisionId: "rev-1", mimeType: "image/png" });
      expect(h.getArtifact.mock.calls.every(([a]) => a.artifactId === "pic-1")).toBe(true);
      expect(h.audit.mock.calls[0]![0]).toMatchObject({ resourceId: "pic-1", metadata: { representationRevisionId: "rev-1" } });
    });

    it("reads every field once", async () => {
      const reads: string[] = [];
      const once = <T extends object>(name: string, target: T): T =>
        new Proxy(target, {
          get: (t, key, self) => {
            if (typeof key === "string") reads.push(`${name}.${key}`);
            return Reflect.get(t, key, self);
          },
        });
      await read(once("request", { ...request(), mimeTypes: once("types", ["image/png"]) }));
      for (const field of ["request.artifactId", "request.representationRevisionId", "request.mimeTypes", "request.maxBytes", "types.0"]) {
        expect(reads.filter((r) => r === field), field).toHaveLength(1);
      }
    });

    it("refuses a request that cannot be read with the stable code, and records it with the run's organisation", async () => {
      await expect(read({ get artifactId(): string { throw new Error("own text"); } })).rejects.toMatchObject({ code: "invalid-request" });
      await expect(read(null)).rejects.toMatchObject({ code: "invalid-request" });
      expect(h.audit.mock.calls.map(([e]) => `${e.organizationId} ${e.metadata.reason}`)).toEqual([
        "org-a invalid-request",
        "org-a invalid-request",
      ]);
      expect(h.openRange).not.toHaveBeenCalled();
    });
  });
});
