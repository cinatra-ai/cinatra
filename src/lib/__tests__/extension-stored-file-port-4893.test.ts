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
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: h.audit }));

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
  h.audit.mockResolvedValue(undefined);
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
    await expect(read(agentRun("run-1"), ctx)).rejects.toThrow(/register probe/);
    expect(h.readRun).not.toHaveBeenCalled();
  });

  it("serves a side-by-side version only after its registration was committed", async () => {
    let committed = false;
    const sink = { isCommitted: () => committed } as unknown as Parameters<typeof createNonDefaultVersionHostContext>[3];
    const ctx = createNonDefaultVersionHostContext(CONNECTOR, ["mcp"], {}, sink);
    await expect(read(agentRun("run-1"), ctx)).rejects.toThrow(/not available during register/);
    committed = true;
    await expect(read(agentRun("run-1"), ctx)).resolves.toMatchObject({ sizeBytes: BYTES.length });
  });
});
