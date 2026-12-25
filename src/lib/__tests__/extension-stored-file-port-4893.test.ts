/**
 * cinatra#4893: `ctx.mcp.readStoredFile`, the road from a tool call to the
 * admitted read. The run is named by the verified request frame alone.
 *
 * The read itself (organisation, declared type, size, missing file) is proved
 * on a real store in extension-artifact-reads.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  readRun: vi.fn(),
  runExtension: vi.fn(),
  actorFromRun: vi.fn(),
  admission: vi.fn(),
  getArtifact: vi.fn(),
  resolveVersion: vi.fn(),
  openRange: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({ readAgentRunById: h.readRun }));
vi.mock("@/lib/extension-run-package", () => ({ resolveRunExtensionContext: h.runExtension }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({ buildActorContextFromRun: h.actorFromRun }));
vi.mock("@/lib/artifacts/extension-artifact-admission", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveArtifactDependencyAdmission: h.admission,
}));
vi.mock("@/lib/artifacts/extension-artifact-reads", () => ({ extensionArtifactGet: h.getArtifact }));
vi.mock("@/lib/artifacts/artifact-read", () => ({ resolveArtifactVersionForServe: h.resolveVersion }));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({ openRangeByStorageKey: h.openRange }),
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: h.audit }));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
  createNonDefaultVersionHostContext,
} from "@/lib/extension-host-context";

const CONNECTOR = "@fixture-org/site-connector";
const AGENT = "@fixture-org/publish-agent";
const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const CEILING = [{ tier: "team", id: "team-1" }];
const REQUEST = { artifactId: "pic-1", mimeTypes: ["image/png"], maxBytes: 1000 };

type Frame = Parameters<typeof mcpRequestContextStorage.run>[0];
const agentRun = (runId: string) =>
  ({
    orgId: "org-a",
    delegatedActor: { delegation: "agent_run", userId: "person-1", orgId: "org-a", runId, platformRole: "member" },
  }) as unknown as Frame;
const read = (frame: Frame | null, ctx = createExtensionHostContext(CONNECTOR, ["mcp"])) => {
  const call = async () => ctx.mcp.readStoredFile!(REQUEST);
  return frame ? mcpRequestContextStorage.run(frame, call) : call();
};
const fileOf = (totalSize: number, ...chunks: Uint8Array[]) => async () => ({
  totalSize,
  stream: (async function* () {
    yield* chunks;
  })(),
});

beforeEach(() => {
  vi.resetAllMocks();
  h.audit.mockResolvedValue({ id: "audit-1" });
  h.readRun.mockImplementation(async (id: string) => ({
    id,
    orgId: "org-a",
    runBy: "person-1",
    templateId: "tpl-1",
    packageVersion: "1.0.0",
    oboCeiling: CEILING,
  }));
  h.runExtension.mockResolvedValue({ packageName: AGENT, packageVersion: "1.0.0", cinatra: {} });
  h.admission.mockReturnValue({
    packageName: AGENT,
    packageVersion: "1.0.0",
    admittedPackages: ["@fixture-org/picture-pack"],
    declarationDigest: "d",
  });
  h.actorFromRun.mockImplementation(async () => ({ principalId: "person-1", organizationId: "org-a" }));
  h.getArtifact.mockResolvedValue({
    artifactId: "pic-1",
    objectType: "@fixture-org/picture-pack:picture",
    latestRepresentationRevisionId: "rev-1",
  });
  h.resolveVersion.mockReturnValue({ storageKey: "k", mime: "image/png", sizeBytes: BYTES.length });
  h.openRange.mockImplementation(fileOf(BYTES.length, BYTES.slice(0, 3), BYTES.slice(3)));
});

describe("ctx.mcp.readStoredFile", () => {
  it("hands the whole file to a tool called in an agent run, judged by that run and audited with both packages", async () => {
    await expect(read(agentRun("run-1"))).resolves.toEqual({
      artifactId: "pic-1",
      representationRevisionId: "rev-1",
      mimeType: "image/png",
      sizeBytes: BYTES.length,
      bytes: BYTES,
    });
    expect(h.readRun).toHaveBeenCalledWith("run-1");
    // The admission of the run's own package, the run's organisation, and its
    // actor narrowed by the run's own ceiling.
    expect(h.admission).toHaveBeenCalledWith(expect.objectContaining({ packageName: AGENT, orgId: "org-a" }));
    expect(h.getArtifact.mock.calls[0]![0]).toMatchObject({
      orgId: "org-a",
      runId: "run-1",
      actor: { principalId: "person-1", oboCeiling: CEILING },
    });
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0]![0]).toMatchObject({
      decision: "allowed",
      runId: "run-1",
      operation: "stored_file_read",
      metadata: { extension: AGENT, reader: CONNECTOR, bytesRead: BYTES.length },
    });
  });

  it("takes the run a server-side seam proved", async () => {
    await read({ orgId: "org-a", verifiedRunScopeId: "run-2" } as Frame);
    expect(h.readRun).toHaveBeenCalledWith("run-2");
  });

  it.each([
    ["no request frame", null],
    ["a person's own call", { orgId: "org-a", userId: "person-1" } as Frame],
    ["a frame that only claims a run id", { orgId: "org-a", runId: "run-1" } as Frame],
    ["two verified runs that disagree", { ...(agentRun("run-1") as object), verifiedRunScopeId: "run-2" } as Frame],
  ])("refuses with %s and reads nothing", async (_name, frame) => {
    await expect(read(frame)).rejects.toMatchObject({
      code: "no-run",
      message: "The stored file cannot be read: a file is handed to a tool only during an agent run.",
    });
    expect(h.readRun).not.toHaveBeenCalled();
    expect(h.openRange).not.toHaveBeenCalled();
  });

  it("refuses when the run's agent cannot be identified", async () => {
    h.runExtension.mockResolvedValue(null);
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({ code: "no-run" });
    expect(h.getArtifact).not.toHaveBeenCalled();
    // The run is known, so the refusal is recorded with what is known of it.
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0]![0]).toMatchObject({
      decision: "denied",
      runId: "run-1",
      organizationId: "org-a",
      actorPrincipalId: "person-1",
      resourceId: "pic-1",
      metadata: { reader: CONNECTOR, reason: "no-run" },
    });
  });

  it.each([
    ["the run has no record", () => h.readRun.mockResolvedValue(null), "no-run"],
    ["the run cannot be read", () => h.readRun.mockRejectedValue(new Error("db")), "read-failed"],
    ["the run's person cannot be resolved", () => h.actorFromRun.mockRejectedValue(new Error("db")), "read-failed"],
    ["the run's declarations cannot be read", () => h.admission.mockImplementation(() => { throw new Error("db"); }), "read-failed"],
  ])("records the refusal when %s", async (_name, arrange, code) => {
    arrange();
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({ code });
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0]![0]).toMatchObject({ decision: "denied", runId: "run-1", metadata: { reason: code } });
  });

  it("tells the tool nothing of a store failure's own text", async () => {
    h.openRange.mockRejectedValue(new Error("ENOENT /srv/private/path"));
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({
      code: "read-failed",
      message: "The stored file cannot be read: the read failed.",
    });
    expect(h.audit.mock.calls[0]![0]).toMatchObject({ decision: "denied", metadata: { reason: "read-failed" } });
  });

  it.each([
    ["shorter than its record says", 5, BYTES.slice(0, 5)],
    ["longer than its record says", 5000, BYTES],
    ["cut while it is read", BYTES.length, BYTES.slice(0, 5)],
  ])("refuses a file that is %s", async (_name, onDisk, bytes) => {
    h.openRange.mockImplementation(fileOf(onDisk, bytes));
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({
      code: "damaged",
      message: "The stored file cannot be read: its stored bytes are not the recorded file.",
    });
  });

  it("records an allowed read before the bytes are handed over, and hands nothing over when it cannot", async () => {
    let recorded!: () => void;
    h.audit.mockImplementationOnce(() => new Promise((resolve) => { recorded = () => resolve({ id: "audit-1" }); }));
    let released = false;
    const first = read(agentRun("run-1")).then(() => { released = true; });
    await vi.waitFor(() => expect(h.audit).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(released).toBe(false);
    recorded();
    await first;
    expect(released).toBe(true);

    h.audit.mockRejectedValue(new Error("insert into audit_events failed at 10.0.0.1"));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({
      code: "not-recorded",
      message: "The stored file cannot be read: the read could not be recorded.",
    });
    // A refusal that cannot be recorded stays the refusal, and it is not silent.
    h.getArtifact.mockRejectedValue(new Error("db"));
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({ code: "read-failed" });
    expect(warned.mock.lastCall?.[0]).toMatch(/run-1.*read-failed/);
    warned.mockRestore();
  });

  describe("the request is the one of the call, whatever the caller does to its object afterwards", () => {
    const changeable = () => ({ artifactId: "pic-1", representationRevisionId: "rev-1", mimeTypes: ["image/png"], maxBytes: 1000 });
    const start = (request: unknown) => {
      const ctx = createExtensionHostContext(CONNECTOR, ["mcp"]);
      return mcpRequestContextStorage.run(agentRun("run-1"), () => ctx.mcp.readStoredFile!(request as never));
    };

    it.each([
      ["at once", false],
      ["while the run is read", true],
    ])("reads and records the item it was called with, when every field is changed %s", async (_name, later) => {
      const request = changeable();
      const change = () => {
        request.artifactId = "pic-2";
        request.representationRevisionId = "rev-2";
        request.mimeTypes[0] = "text/html";
        request.maxBytes = 1;
      };
      const run = await h.readRun("run-1");
      h.readRun.mockImplementation(async () => {
        if (later) change();
        return run;
      });
      const answer = start(request);
      if (!later) change();
      await expect(answer).resolves.toMatchObject({ artifactId: "pic-1", representationRevisionId: "rev-1", mimeType: "image/png" });
      expect(h.getArtifact.mock.calls.map((c) => c[1].artifactId)).not.toContain("pic-2");
      expect(h.resolveVersion.mock.calls.every(([v]) => v.artifactId === "pic-1" && v.representationRevisionId === "rev-1")).toBe(true);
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
      await start(once("request", { ...changeable(), mimeTypes: once("types", ["image/png"]) }));
      for (const field of ["request.artifactId", "request.representationRevisionId", "request.mimeTypes", "request.maxBytes", "types.0"]) {
        expect(reads.filter((r) => r === field), field).toHaveLength(1);
      }
    });

    it("refuses a request that cannot be read with the stable code, and records it", async () => {
      const broken = { get artifactId(): string { throw new Error("own text"); } };
      await expect(start(broken)).rejects.toMatchObject({ code: "invalid-request" });
      await expect(start(null)).rejects.toMatchObject({ code: "invalid-request" });
      expect(h.audit.mock.calls.map(([e]) => e.metadata.reason)).toEqual(["invalid-request", "invalid-request"]);
    });
  });

  it.each([
    ["the run's person lost access to the item", () => h.getArtifact.mockRejectedValue(new Error("gone")), "read-failed"],
    ["the version was removed", () => h.resolveVersion.mockReturnValue(null), "no-file"],
    ["the version holds another file", () => h.resolveVersion.mockReturnValue({ storageKey: "k2", mime: "image/png", sizeBytes: BYTES.length }), "damaged"],
  ])("hands nothing over when, while the file was read, %s", async (_name, arrange, code) => {
    h.openRange.mockImplementation(async () => ({
      totalSize: BYTES.length,
      stream: (async function* () {
        yield BYTES;
        arrange();
      })(),
    }));
    await expect(read(agentRun("run-1"))).rejects.toMatchObject({ code });
    expect(h.audit.mock.calls.map(([e]) => e.decision)).toEqual(["denied"]);
  });

  it("applies the host's own maximum over a larger limit of the tool", async () => {
    h.resolveVersion.mockReturnValue({ storageKey: "k", mime: "image/png", sizeBytes: 26 * 1024 * 1024 });
    const ctx = createExtensionHostContext(CONNECTOR, ["mcp"]);
    await expect(
      mcpRequestContextStorage.run(agentRun("run-1"), async () =>
        ctx.mcp.readStoredFile!({ ...REQUEST, maxBytes: 100 * 1024 * 1024 }),
      ),
    ).rejects.toThrow(/the limit is 26214400 bytes/);
    expect(h.openRange).not.toHaveBeenCalled();
  });

  it("is not there for a connector that did not request the mcp port", () => {
    const ctx = createExtensionHostContext(CONNECTOR, ["capabilities"]);
    expect(() => ctx.mcp.readStoredFile).toThrow(/mcp/);
  });

  it("reads nothing during a register probe", async () => {
    const { ctx } = createExtensionProbeHostContext(CONNECTOR, ["mcp"]);
    await expect(read(agentRun("run-1"), ctx)).rejects.toMatchObject({
      code: "not-registered",
      message: expect.stringMatching(/register probe/),
    });
    expect(h.readRun).not.toHaveBeenCalled();
  });

  it("serves a side-by-side version only after its registration was committed", async () => {
    let committed = false;
    const sink = { isCommitted: () => committed } as unknown as Parameters<typeof createNonDefaultVersionHostContext>[3];
    const ctx = createNonDefaultVersionHostContext(CONNECTOR, ["mcp"], {}, sink);
    await expect(read(agentRun("run-1"), ctx)).rejects.toMatchObject({
      code: "not-registered",
      message: expect.stringMatching(/not available during register/),
    });
    committed = true;
    await expect(read(agentRun("run-1"), ctx)).resolves.toMatchObject({ sizeBytes: BYTES.length });
  });
});
