/**
 * cinatra#4893: `ctx.mcp.readStoredFile`, the road from a tool call to the read: which run the call proves, and from
 * when on an extension may ask at all.
 *
 * What the read itself allows and refuses is proved in stored-file-read-4893.test.ts and, on real rows, in
 * src/lib/artifacts/__tests__/extension-artifact-reads.integration.test.ts.
 */
// red-first-expect: is not a function
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivationResult, ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

const CONNECTOR = "@fixture-org/site-connector";
const AGENT = "@fixture-org/publish-agent";
const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const REQUEST = { artifactId: "pic-1", representationRevisionId: "rev-1", mimeTypes: ["image/png"], maxBytes: 1000 };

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
  register: vi.fn(),
  runtimeDriver: vi.fn(),
}));
vi.mock("server-only", () => ({}));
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

// The image's loader runs the SDK's real driver over one fixture connector.
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [
    { packageName: "@fixture-org/site-connector", serverEntry: "./register", requestedHostPorts: ["mcp"], sdkAbiRange: "^2",
      envOverrides: null, resolution: "required" },
  ],
  GENERATED_EXTENSION_SERVER_ENTRIES: {
    "@fixture-org/site-connector": { load: async () => ({ register: h.register }) },
  },
  STATIC_EXTENSION_MANIFEST: {},
  // No built-in connector here states a category (cinatra#7137).
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@cinatra-ai/agents", () => ({ withInstallLock: async (_p: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@cinatra-ai/extensions", () => ({
  fireExtensionCapabilityTeardown: async () => {},
  readEffectiveStatusByPackageNames: async () => new Map(),
}));

// The installed packages' loader: the driver that reads a package from disk is replaced by one that makes the context,
// registers and settles in the real driver's order.
vi.mock(import("@cinatra-ai/sdk-extensions"), async (importOriginal) => ({
  ...(await importOriginal()),
  runRuntimePackageActivation: h.runtimeDriver as never,
  recordDeclaresHostMigrations: () => false,
}));
vi.mock("@/lib/extension-store-io", () => ({
  discoverStoreRecordsV2: async () =>
    [["digA", "0.2.0"], ["digB", "0.1.0"]].map(([declaredDigest, version]) => ({
      packageName: "@fixture-org/site-connector", version, serverEntry: "./register", requestedHostPorts: ["mcp"],
      sdkAbiRange: "^2", storeDir: `/store/${declaredDigest}`, declaredDigest, kind: "connector",
    })),
  realStoreFs: {},
}));
vi.mock("@/lib/extension-package-store", () => ({ verifyMaterializedPackageIntegrity: async () => true }));
vi.mock("@/lib/extension-signature", () => ({ resolveSignatureVerdict: () => undefined, signaturesRequired: () => false }));
vi.mock("@/lib/extension-trust", () => ({
  classifyExtensionTrust: () => ({ trusted: true, tier: "trusted-bootstrap", reason: "ok" }),
  untrustedActivationMode: () => "refuse",
}));
vi.mock("@/lib/extension-migration-host", () => ({
  applyMigrationUnionForTrustedRecords: async () => ({ applied: [], refused: [] }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ listInstalledExtensions: async () => [] }));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { readStoredFileForRun, StoredFileRefusal, type StoredFileRequest } from "@/lib/artifacts/extension-artifact-reads";
import { createExtensionHostContext, createExtensionProbeHostContext } from "@/lib/extension-host-context";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { reactivateBundledFallbackInProcess } from "@/lib/static-bundle-loader";

type Frame = Parameters<typeof mcpRequestContextStorage.run>[0];
const agentRun = (runId: string) =>
  ({
    orgId: "org-a",
    delegatedActor: { delegation: "agent_run", userId: "person-1", orgId: "org-a", runId, platformRole: "member" },
  }) as unknown as Frame;
const registered = () =>
  createExtensionHostContext(CONNECTOR, ["mcp"], {}, { version: "2.0.0", registration: { isCommitted: () => true } } as never);
const ask = (ctx: ExtensionHostContext, frame: Frame | null = agentRun("run-1"), request: unknown = REQUEST) => {
  const call = async () => ctx.mcp.readStoredFile!(request as never);
  return frame ? mcpRequestContextStorage.run(frame, call) : call();
};
const NOT_REGISTERED = {
  code: "not-registered",
  message: "The stored file cannot be read: the extension that asks for it is not registered.",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  h.audit.mockResolvedValue({ id: "audit-1" });
  h.readRun.mockImplementation(async (id: string) => ({
    id, orgId: "org-a", runBy: "person-1", status: "running", templateId: "tpl-1", packageVersion: "1.0.0",
    oboCeiling: [{ tier: "team", id: "team-1" }],
  }));
  h.runExtension.mockResolvedValue({ packageName: AGENT, packageVersion: "1.0.0", cinatra: {} });
  h.orgs.mockResolvedValue([{ id: "org-a", teams: [] }]);
  h.admission.mockReturnValue({
    packageName: AGENT, packageVersion: "1.0.0", admittedPackages: ["@fixture-org/picture-pack"],
    admittedTypes: ["@fixture-org/picture-pack:picture"], declarationDigest: "d",
  });
  h.actorFromRun.mockImplementation(async () => ({ principalId: "person-1", organizationId: "org-a" }));
  h.getArtifact.mockReturnValue({
    artifactId: "pic-1", objectType: "@fixture-org/picture-pack:picture", latestRepresentationRevisionId: "rev-1",
  });
  h.resolveVersion.mockReturnValue({
    storageKey: "k", mime: "image/png", sizeBytes: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex"),
  });
  h.openRange.mockImplementation(async () => ({ totalSize: BYTES.length, stream: (async function* () { yield BYTES; })() }));
});

describe("the run of the call", () => {
  it("hands the file to a tool called in an agent run, and records the run and the reader", async () => {
    await expect(ask(registered())).resolves.toEqual({
      artifactId: "pic-1", representationRevisionId: "rev-1", mimeType: "image/png", sizeBytes: BYTES.length, bytes: BYTES,
    });
    expect(h.audit.mock.calls.map(([e]) => e)).toEqual([
      expect.objectContaining({ decision: "allowed", operation: "stored_file_read", runId: "run-1",
        metadata: expect.objectContaining({ reader: CONNECTOR, readerVersion: "2.0.0" }) }),
    ]);
  });

  it("takes the run a server-side seam proved", async () => {
    await ask(registered(), { orgId: "org-a", verifiedRunScopeId: "run-2" } as Frame);
    expect(h.readRun).toHaveBeenCalledWith("run-2");
  });

  it.each([
    ["no request frame", null],
    ["a person's own call", { orgId: "org-a", userId: "person-1" } as Frame],
    ["a frame that only claims a run id", { orgId: "org-a", runId: "run-1" } as Frame],
    ["two verified runs that disagree", { ...(agentRun("run-1") as object), verifiedRunScopeId: "run-2" } as Frame],
  ])("refuses with %s and reads nothing", async (_name, frame) => {
    await expect(ask(registered(), frame)).rejects.toMatchObject({
      code: "no-run",
      message: "The stored file cannot be read: a file is handed to a tool only during an agent run.",
    });
    expect(h.readRun).not.toHaveBeenCalled();
    expect(h.openRange).not.toHaveBeenCalled();
  });

  it("reads and records the item it was called with, when the tool changes its request at once", async () => {
    const request = { ...REQUEST, mimeTypes: ["image/png"] };
    const answer = ask(registered(), agentRun("run-1"), request);
    Object.assign(request, { artifactId: "pic-2", representationRevisionId: "rev-2", maxBytes: 1 });
    request.mimeTypes[0] = "text/html";
    await expect(answer).resolves.toMatchObject({ artifactId: "pic-1", representationRevisionId: "rev-1" });
    expect(h.audit.mock.calls[0]![0]).toMatchObject({ resourceId: "pic-1" });
  });

  const noTypes = { artifactId: REQUEST.artifactId, maxBytes: REQUEST.maxBytes };
  it.each([
    ["missing", noTypes],
    ["text", { ...REQUEST, mimeTypes: "image/png" }],
  ])("records the item even when the media types are %s", async (_name, request) => {
    await expect(ask(registered(), agentRun("run-1"), request)).rejects.toMatchObject({ code: "invalid-request" });
    expect(h.audit.mock.calls.map(([e]) => [e.decision, e.resourceId, e.metadata.reason])).toEqual([
      ["denied", "pic-1", "invalid-request"],
    ]);
  });

  it.each([
    ["null", null],
    ["unreadable field", { ...REQUEST, get maxBytes(): number { throw new Error("own text"); } }],
    ["no item", { mimeTypes: REQUEST.mimeTypes, maxBytes: REQUEST.maxBytes }],
    ["blank item", { ...REQUEST, artifactId: " " }],
    ["blank version", { ...REQUEST, representationRevisionId: " " }],
    ["no media types", noTypes],
    ["empty list", { ...REQUEST, mimeTypes: [] }],
    ["wildcard", { ...REQUEST, mimeTypes: ["image/*"] }],
    ["no limit", { artifactId: REQUEST.artifactId, mimeTypes: REQUEST.mimeTypes }],
    ["zero limit", { ...REQUEST, maxBytes: 0 }],
  ])("answers and records a broken request as the direct read does (%s)", async (_name, request) => {
    const direct = readStoredFileForRun({
      runId: "run-1", reader: { packageName: CONNECTOR, version: "2.0.0" }, request: request as StoredFileRequest,
    });
    const refusal = await direct.catch((e: unknown) => e);
    if (!(refusal instanceof StoredFileRefusal)) throw new Error("expected a stored-file refusal");
    expect(refusal.code).toBe("invalid-request");
    const records = () => h.audit.mock.calls.map(([e]) => [e.decision, e.resourceId, e.metadata.reason]);
    const expected = records();
    expect(expected).toHaveLength(1);
    h.audit.mockClear();
    await expect(ask(registered(), agentRun("run-1"), request)).rejects.toMatchObject({
      code: refusal.code, message: refusal.message,
    });
    expect(records()).toEqual(expected);
  });

  it("is not there for a connector that did not request the mcp port", () => {
    expect(() => createExtensionHostContext(CONNECTOR, ["capabilities"]).mcp.readStoredFile).toThrow(/mcp/);
  });
});

describe("only a registered extension reads", () => {
  it.each([
    ["a register probe", () => createExtensionProbeHostContext(CONNECTOR, ["mcp"]).ctx],
    ["a context no loader registered", () => createExtensionHostContext(CONNECTOR, ["mcp"])],
  ])("refuses in %s, opens nothing, and records it under the run", async (_name, make) => {
    await expect(ask(make())).rejects.toMatchObject(NOT_REGISTERED);
    expect(h.openRange).not.toHaveBeenCalled();
    expect(h.audit.mock.calls.map(([e]) => e)).toEqual([
      expect.objectContaining({ decision: "denied", runId: "run-1", organizationId: "org-a", resourceId: "pic-1",
        metadata: expect.objectContaining({ reader: CONNECTOR, reason: "not-registered" }) }),
    ]);
  });

  it.each([
    ["ended", { status: "completed", orgId: "org-b", runBy: "person-2" }],
    ["gone", null],
  ])("records the registration refusal when the run is %s", async (_name, run) => {
    h.readRun.mockResolvedValue(run);
    await expect(ask(createExtensionHostContext(CONNECTOR, ["mcp"]))).rejects.toMatchObject(NOT_REGISTERED);
    expect(h.readRun).toHaveBeenCalledTimes(1);
    expect(h.openRange).not.toHaveBeenCalled();
    expect(h.audit.mock.calls.map(([e]) => e)).toEqual([
      expect.objectContaining({ decision: "denied", runId: "run-1", resourceId: "pic-1",
        organizationId: run?.orgId, actorPrincipalId: run?.runBy,
        metadata: expect.objectContaining({ reason: "not-registered" }) }),
    ]);
  });

  it("refuses without a run too, where there is nothing to record it under", async () => {
    await expect(ask(createExtensionHostContext(CONNECTOR, ["mcp"]), null)).rejects.toMatchObject(NOT_REGISTERED);
    expect(h.audit).not.toHaveBeenCalled();
  });

  /** Drives one loader and keeps the context it gave each version, with what a read during `register` answered. */
  type Seen = { version?: string; ctx: ExtensionHostContext; during: Promise<unknown> };
  const seeing = (seen: Seen[], fail: boolean | string, version?: string) => async (ctx: ExtensionHostContext) => {
    const during = ask(ctx).catch((e: { code?: string }) => e.code);
    seen.push({ version, ctx, during });
    await during;
    if (fail === true || fail === version) throw new Error("register failed");
  };
  const bundled = async (fail: boolean) => {
    const seen: Seen[] = [];
    h.register.mockImplementation(seeing(seen, fail));
    await reactivateBundledFallbackInProcess(CONNECTOR);
    return seen;
  };
  const installed = async (fail: boolean | string) => {
    const seen: Seen[] = [];
    h.runtimeDriver.mockImplementation(async (_root: string, deps: {
      records: { packageName: string; version: string; requestedHostPorts: string[] }[];
      makeContext: (p: string, ports: string[], r: unknown) => ExtensionHostContext;
      onRegisterSettled: (r: unknown, ok: boolean) => void;
    }) => {
      const results: ActivationResult[] = [];
      for (const record of deps.records) {
        const ok = await seeing(seen, fail, record.version)(deps.makeContext(record.packageName, record.requestedHostPorts, record))
          .then(() => true, () => false);
        deps.onRegisterSettled(record, ok);
        results.push({ packageName: record.packageName, status: ok ? "registered" : "failed" } as ActivationResult);
      }
      return results;
    });
    const anchor = (digest: string, version: string, isDefault: boolean) => ({
      digest, version, isDefault, integrity: digest, contentHash: digest, registryUrl: "https://registry.example",
      trustDecision: true, approvedPorts: ["mcp"], signature: null, kind: "connector",
    });
    await loadRuntimePackageExtensions("/store", {
      resolveInstallAnchors: async () => [anchor("digA", "0.2.0", true), anchor("digB", "0.1.0", false)] as never,
    });
    return seen;
  };

  it.each([
    ["the image's connector", bundled, 1],
    ["an installed connector, its default version and one beside it", installed, 2],
  ])("%s: refused while it registers, served from the commit on", async (_name, load, contexts) => {
    const seen = await load(false);
    expect(seen).toHaveLength(contexts);
    for (const { ctx, during } of seen) {
      await expect(during).resolves.toBe("not-registered");
      await expect(ask(ctx)).resolves.toMatchObject({ sizeBytes: BYTES.length });
    }
  });

  it.each([
    ["the image's connector", bundled, 1],
    ["an installed connector, its default version and one beside it", installed, 2],
  ])("%s: refused for good when its registration failed", async (_name, load, contexts) => {
    const seen = await load(true);
    expect(seen).toHaveLength(contexts);
    for (const { ctx } of seen) await expect(ask(ctx)).rejects.toMatchObject(NOT_REGISTERED);
  });

  it.each([
    ["0.2.0", "0.1.0"],
    ["0.1.0", "0.2.0"],
  ])("when %s fails to register, only %s reads in the same load", async (failed, committed) => {
    const seen = await installed(failed);
    expect(seen.map(({ version }) => version).sort()).toEqual(["0.1.0", "0.2.0"]);
    const reader = seen.find(({ version }) => version === committed)!.ctx;
    const refused = seen.find(({ version }) => version === failed)!.ctx;
    expect(reader === refused).toBe(false);

    h.audit.mockClear();
    await expect(ask(reader)).resolves.toMatchObject({ bytes: BYTES });
    await expect(ask(refused)).rejects.toMatchObject(NOT_REGISTERED);
    expect(h.audit.mock.calls.map(([e]) => e)).toMatchObject([
      { decision: "allowed", metadata: { reader: CONNECTOR, readerVersion: committed } },
      { decision: "denied", metadata: { reader: CONNECTOR, readerVersion: failed, reason: "not-registered" } },
    ]);
  });
});
