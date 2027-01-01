/**
 * The loaded identity of a connector that is part of the image (cinatra#6880).
 *
 * The static bundle loader stamps one from what the image build recorded (the
 * version and the digest of the sealed payload) and the package's own live
 * bundled install row, so an outward tool such a connector registers passes the
 * loaded-identity step of the outward admission. Everything else stays refused:
 * an identity the extension builds itself, a load the image recorded nothing
 * for, a package that has any live install beside its bundled row, and, for the rest of the process, the image's copy of a package that had
 * a runtime lifecycle event (an install attempt or a teardown), whatever the
 * event's outcome and whenever it fell.
 *
 * These cases drive the REAL static bundle loader, the REAL shared activation
 * driver, the REAL host context, registries, runtime server and boundary. The
 * generated records, the install rows, the run store, the audit writer and the
 * package store of the overriding install are test doubles.
 */
import "server-only";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PACKAGE = "@acme/bundled-outreach";
const OUTWARD = "bundled_outreach_send";
const VERSION = "1.4.0";
const DIGEST = "ab".repeat(64);
const REASON = "outward_effect_requires_recorded_decision";

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  rowsFail: false,
  register: null as null | ((ctx: never) => void),
  bootstrap: null as null | (() => void),
  onStatusRead: null as null | (() => void | Promise<void>),
  onRowsRead: null as null | (() => void | Promise<void>),
  onImport: null as null | (() => void | Promise<void>),
  consume: vi.fn(),
  storeRecords: [] as unknown[],
  drive: null as null | ((deps: Record<string, unknown>) => Promise<unknown[]>),
}));

vi.mock(import("@/lib/generated/extensions.server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    STATIC_EXTENSION_RECORDS: [{
      packageName: "@acme/bundled-outreach", version: "1.4.0", kind: "connector", serverEntry: "./register",
      requestedHostPorts: ["mcp", "capabilities"], sdkAbiRange: null, envOverrides: null, resolution: "guardedOptional",
    }] as never,
    GENERATED_EXTENSION_SERVER_ENTRIES: {
      "@acme/bundled-outreach": { load: async () => {
        await h.onImport?.();
        return { register: (ctx: never) => h.register?.(ctx), bootstrap: () => h.bootstrap?.() };
      } },
    } as never,
  };
});
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  ensureStaticBundleLifecycleAnchors: async () => ({}),
  loadInstalledConnectorView: async () => undefined,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async () => null,
  readInstalledExtensionsByPackageName: async () => {
    if (h.rowsFail) throw new Error("database unavailable");
    const read = h.rows;
    await h.onRowsRead?.();
    return read;
  },
  listInstalledExtensions: async () => [],
}));
vi.mock("@cinatra-ai/extensions", () => ({
  readEffectiveStatusByPackageNames: async (names: string[]) => {
    await h.onStatusRead?.();
    return new Map(names.map((n) => [n, "active"]));
  },
  // The in-memory part of the real capability teardown that this subject needs.
  fireExtensionCapabilityTeardown: async (packageName: string) => {
    (await import("@/lib/extension-mcp-registry")).removeExtensionMcpToolsForPackage(packageName);
    (await import("@/lib/extension-capabilities-registry")).invalidateProvidersForPackage(packageName);
  },
}));
// What the real anchor resolver reads beside the install rows: no approved grant and no finalized journal entry.
vi.mock(import("@/lib/extension-host-port-grants"), async (importOriginal) => ({
  ...(await importOriginal()), readGrant: (async () => null) as never,
}));
vi.mock(import("@/lib/extension-install-ops"), async (importOriginal) => ({
  ...(await importOriginal()), readInstallOpForVersion: vi.fn(async () => null) as never,
}));
// The narrow entry of the same registry: the real teardown needs no more, and the main entry pulls in screens.
vi.mock("@cinatra-ai/objects", async () => ({
  ...(await import("@cinatra-ai/objects/registry")),
  objectTypeIdsForFamily: (await import("../../../packages/objects/src/taxonomy")).objectTypeIdsForFamily,
}));
vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_p: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readTrustedOptionalModelStep: () => false,
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  RunStepToolPolicyRefusal: class extends Error {
    constructor(readonly code: string) { super(code); }
  },
  consumeRunActionDecision: (...args: unknown[]) => h.consume(...args),
}));

// The overriding install: the real runtime loader over a fake package store and driver.
vi.mock(import("@cinatra-ai/sdk-extensions"), async (importOriginal) => ({
  ...(await importOriginal()),
  runRuntimePackageActivation: ((_root: string, deps: Record<string, unknown>) => h.drive!(deps)) as never,
  recordDeclaresHostMigrations: (() => false) as never,
}));
vi.mock(import("@/lib/extension-store-io"), async (importOriginal) => ({
  ...(await importOriginal()),
  discoverStoreRecordsV2: (async () => h.storeRecords) as never,
}));
vi.mock(import("@/lib/extension-signature"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveSignatureVerdict: () => undefined,
  signaturesRequired: () => false,
}));
vi.mock(import("@/lib/extension-trust"), async (importOriginal) => ({
  ...(await importOriginal()),
  classifyExtensionTrust: (() => ({ trusted: true, tier: "trusted-bootstrap", reason: "ok" })) as never,
}));
vi.mock(import("@/lib/extension-migration-host"), async (importOriginal) => ({
  ...(await importOriginal()),
  applyMigrationsForTrustedRecords: (async () => ({ applied: [], refused: [] })) as never,
  applyMigrationUnionForTrustedRecords: (async () => ({ applied: [], refused: [] })) as never,
}));

import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as mcpRegistry from "@/lib/extension-mcp-registry";
import * as identities from "@/lib/extension-capabilities-registry";
import { enforceMcpBoundary } from "@/lib/authz/mcp-boundary";
import { dispatchAuthorizedExtensionPrimitive } from "@/lib/extension-authorized-dispatch";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import { readConnectorReadiness } from "@/lib/connector-readiness-read.server";
import { assertOutwardActionLoadedIdentity } from "@/lib/extension-host-context";
import { clearVersionKeyedServingForPackage } from "@/lib/extension-version-keyed-serving";
import { dispatchPlannedExtensionMcpTool, wrapExtensionToolResult } from "@/lib/extension-edge-bound-serving";
import { makeDefaultInstallAnchorsResolver } from "@/lib/extension-install-anchor";
import { readInstallOpForVersion } from "@/lib/extension-install-ops";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { loadStaticBundleExtensions, reactivateBundledFallbackInProcess } from "@/lib/static-bundle-loader";
import { runStaticBundleActivation } from "@cinatra-ai/sdk-extensions";
import { computeDeclarationDigest, createDelegatedChatAdmissionSnapshot, evaluateDelegatedChatAdmission }
  from "@cinatra-ai/mcp-server/delegated-chat-admission";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import { mcpRequestContextStorage, type McpRequestContext } from "../../../packages/mcp-server/src/request-context";

type ToolResult = { content?: Array<{ text?: string }>; isError?: boolean };
type RegisterCtx = {
  mcp: { registerTool: (tool: Record<string, unknown>) => void };
  capabilities: { registerProvider: (capability: string, provider: { packageName: string; impl: unknown }) => void };
};

const frame = {
  orgId: "org-1", userId: "user-1", runId: "run-1", verifiedStepId: "step-1",
  verifiedExecutedSource: { contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64) },
  orgWriteAuthority: { orgId: "org-1", lease: "run-lease" },
} as unknown as McpRequestContext;

const bundledRow = (over: Record<string, unknown> = {}) => ({
  id: "iext_bundled", packageName: PACKAGE, status: "active", ownerLevel: "platform",
  source: { type: "bundled", packageName: PACKAGE, version: VERSION, digest: DIGEST }, ...over,
});

let dir: string;
let ran: string[];

/** What the image build recorded; no call = a dev boot, whose file does not exist. */
function imageRecords(over: Record<string, unknown> = {}) {
  writeFileSync(join(dir, "digests.json"), JSON.stringify({ formatVersion: 1,
    packages: { [PACKAGE]: { version: VERSION, kind: "connector", digest: DIGEST, ...over } } }));
}

const registered = () => {
  const tool = mcpRegistry.listExtensionMcpTools().find((t) => t.name === OUTWARD);
  if (!tool) throw new Error(`"${OUTWARD}" is not registered`);
  return tool;
};

/** The call an agent run makes, planned now from the registration as the host replays it. */
async function plannedCall(): Promise<() => Promise<ToolResult>> {
  const tool = registered();
  const version = tool.resolvedVersion ?? mcpRegistry.UNRESOLVED_EXTENSION_VERSION;
  const runtime = await createMcpRuntimeServer({
    name: "bundled-identity-test", version: "0.0.0",
    registerCapabilities: (server) => {
      (server.registerTool as unknown as (n: string, c: unknown, f: (input: unknown) => unknown) => unknown)(
        OUTWARD,
        mcpRegistry.buildReplayedExtensionToolConfig(OUTWARD, tool, {
          ownerPackage: PACKAGE, resolvedVersion: tool.resolvedVersion,
          dispatchTarget: { kind: "extension-default", packageName: PACKAGE, version, name: OUTWARD },
        }),
        async (input: unknown) =>
          wrapExtensionToolResult(await dispatchPlannedExtensionMcpTool({ expected: "default", tool }, input)),
      );
    },
  });
  const tools = (runtime as unknown as {
    _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
  })._registeredTools;
  return () => mcpRequestContextStorage.run(frame, () => tools[OUTWARD]!.handler({}, {})) as Promise<ToolResult>;
}
/** The in-process road's plan of the listed registration, as the host captures it. */
function plannedNow(name: string) {
  const tool = mcpRegistry.listExtensionMcpTools().find((t) => t.name === name)!;
  const captured = new Map<string, mcpRegistry.CapturedHostPrimitive>();
  const server = mcpRegistry.createSelfPrimitiveRecordingServer(captured);
  (server.registerTool as unknown as (n: string, c: unknown, f: unknown) => unknown)(name,
    mcpRegistry.buildReplayedExtensionToolConfig(name, tool, { ownerPackage: PACKAGE, resolvedVersion: tool.resolvedVersion,
      dispatchTarget: { kind: "extension-default", packageName: PACKAGE,
        version: tool.resolvedVersion ?? mcpRegistry.UNRESOLVED_EXTENSION_VERSION, name } }), async () => ({}));
  return captured.get(name)!.planned;
}
const callOutward = async () => (await plannedCall())();

type InstallModule = { config?: { enabled: boolean }; register: (ctx: RegisterCtx) => void; bootstrap?: () => void };

/** An attempt to load an install at `version` runs through the real runtime loader AND the real shared driver. */
async function installThrough(version: string, mod: InstallModule,
  opts: { isDefault?: boolean; beforeRegister?: () => void | Promise<void>; packageName?: string } = {}) {
  const packageName = opts.packageName ?? PACKAGE;
  const digest = "e".repeat(64);
  h.storeRecords = [{ packageName, version, serverEntry: "./register", requestedHostPorts: ["mcp", "capabilities"],
    sdkAbiRange: "^2", storeDir: `/store/connector/outreach/${digest}`, declaredDigest: digest, kind: "connector" }];
  h.drive = async (deps) => runStaticBundleActivation(deps.records as never, {
    importServerEntry: (async () => { await opts.beforeRegister?.(); return mod; }) as never,
    makeContext: deps.makeContext as never, onRegisterSettled: deps.onRegisterSettled as never, abiCompatible: () => true,
  });
  return loadRuntimePackageExtensions("/store", { resolveInstallAnchors: async () => [{
    installId: "install-1", integrity: "sha512-a", contentHash: "ch-a", registryUrl: "https://registry.cinatra.ai",
    trustDecision: true, approvedPorts: ["mcp", "capabilities"], version, isDefault: opts.isDefault ?? true, signature: null, digest,
    kind: "connector" }] as never });
}

const registers = (name: string) => (ctx: RegisterCtx) => ctx.mcp.registerTool({ name, description: name, outward: {},
  handler: async () => { ran.push("install"); return {}; } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bundled-identity-"));
  vi.stubEnv("CINATRA_BUNDLED_DIGESTS_PATH", join(dir, "digests.json"));
  ran = [];
  h.rows = [bundledRow()];
  h.rowsFail = false;
  h.bootstrap = null;
  h.onStatusRead = null;
  h.onRowsRead = null;
  h.onImport = null;
  h.register = (ctx) => (ctx as unknown as RegisterCtx).mcp.registerTool({ name: OUTWARD, description: OUTWARD,
    outward: {}, handler: async () => { ran.push("bundled"); return {}; } });
  h.consume.mockReset().mockImplementation(async (input: { action: unknown; proof: { stepId: string } }) =>
    ({ consumptionKey: "publish_decision:d-1", decisionId: "d-1", decidedBy: "person-1",
      stepId: input.proof.stepId, action: input.action }));
  identities.__resetCapabilityRegistry();
  vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
  const realLookup = augmentModule.lookupPrimitiveClassification;
  vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) =>
    name === OUTWARD ? { resourceType: "agent_run", action: "execute", status: "enforced" } : realLookup(name));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  mcpRegistry.removeExtensionMcpToolsForPackage(PACKAGE);
  clearVersionKeyedServingForPackage(PACKAGE);
  identities.__resetCapabilityRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("an outward tool of a connector that is part of the image", () => {
  // Before the change the load stamps no identity, so the call is refused:
  // red-first-expect: expected true to be falsy
  it("is admitted in an agent run under the identity the loader stamped from the image's record", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const result = await callOutward();
    expect(result.isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
    expect((h.consume.mock.calls[0]![0] as { action: unknown }).action).toEqual({ toolName: OUTWARD,
      packageName: PACKAGE, version: VERSION, installId: "iext_bundled", digest: DIGEST });
  });

  // Before the change the registration carries no identity at all:
  // red-first-expect: expected null to match object
  it("carries the loader's identity whatever the registration names, and a copy with equal fields is refused", async () => {
    imageRecords();
    const plain = h.register!;
    h.register = (ctx) => plain({ mcp: { registerTool: (tool: Record<string, unknown>) =>
      (ctx as unknown as RegisterCtx).mcp.registerTool({ ...tool, resolvedVersion: "9.9.9",
        loadedIdentity: { packageName: PACKAGE, version: VERSION, installId: "own", digest: "own", generation: 1 } }) } } as never);
    await loadStaticBundleExtensions();
    const { loadedIdentity, resolvedVersion } = registered();
    expect(loadedIdentity).toMatchObject({ packageName: PACKAGE, version: VERSION, installId: "iext_bundled", digest: DIGEST });
    // No installed version, neither the identity's nor the one the registration names.
    expect(resolvedVersion).toBeNull();
    expect(assertOutwardActionLoadedIdentity(loadedIdentity)).toBe(loadedIdentity);
    expect(() => assertOutwardActionLoadedIdentity({ ...loadedIdentity }))
      .toThrow("action_loaded_identity_missing_or_stale");
  });

  it.each([
    ["the image recorded nothing (a dev boot)", () => undefined],
    ["the recorded version is not the loaded one", () => imageRecords({ version: "1.3.9" })],
    ["the recorded kind is not the loaded one", () => imageRecords({ kind: "agent" })],
    ["its bundled install row is archived", () => { imageRecords(); h.rows = [bundledRow({ status: "archived" })]; }],
    ["its bundled install row is in an unknown status", () => { imageRecords(); h.rows = [bundledRow({ status: "updating" })]; }],
    ["only a marketplace row exists", () => { imageRecords(); h.rows = [bundledRow({ source: { type: "verdaccio" } })]; }],
    ["the install rows cannot be read", () => { imageRecords(); h.rowsFail = true; }],
  ])("stays refused, with the tool loaded, when %s", async (_label, arrange) => {
    arrange();
    const plain = h.register!;
    // The identity the tool names itself changes nothing.
    h.register = (ctx) => plain({ mcp: { registerTool: (tool: Record<string, unknown>) =>
      (ctx as unknown as RegisterCtx).mcp.registerTool({ ...tool,
        loadedIdentity: { packageName: PACKAGE, version: VERSION, installId: "own", digest: "own", generation: 1 } }) } } as never);
    const results = await loadStaticBundleExtensions();
    expect(results.map((r) => r.status)).toContain("registered");
    expect(registered()).toMatchObject({ loadedIdentity: null, resolvedVersion: null });
    expect((await callOutward()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_missing_or_stale`);
    expect(h.consume).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
  });

  // red-first-expect: to contain 'outward_effect_requires_recorded_deci…
  it("is refused as stale when its bootstrap threw", async () => {
    imageRecords();
    h.bootstrap = () => { throw new Error("bootstrap failed"); };
    await loadStaticBundleExtensions();
    expect((await callOutward()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_stale`);
    expect(ran).toEqual([]);
  });
});

describe("the readiness answer of the bundled copy, after a real start (cinatra#4518)", () => {
  const actor = { principalId: "user-1", organizationId: "org-1", teamIds: [] } as never;
  const BUILT_IN = { connected: false };
  const shown = () => readConnectorReadiness(PACKAGE, { userId: "user-1", actor }, () => BUILT_IN);
  const states = (connectedLabel: string) => (ctx: RegisterCtx) =>
    ctx.capabilities.registerProvider("connector-readiness", { packageName: PACKAGE,
      impl: { read: async () => ({ connected: true, connectedLabel }) } });
  const fails = () => { throw new Error("failed"); };
  const outcome = (results: Awaited<ReturnType<typeof installThrough>>) => results.map((r) => r.status);
  beforeEach(() => {
    imageRecords();
    h.rows = [bundledRow({ organizationId: null, ownerId: null })];
    h.register = states("1") as never;
  });

  it("is asked after a clean start, and no more once an install is tried or anything is taken down", async () => {
    for (const event of [
      async () => expect(outcome(await installThrough("2.0.0", { register: states("2") }))).toEqual(["registered", "skipped"]),
      async () => expect(outcome(await installThrough("2.0.0", { register: fails }))).toEqual(["failed"]),
      async () => expect(outcome(await installThrough("2.0.0", { register: states("2"), bootstrap: fails })))
        .toEqual(["registered", "failed"]),
      () => teardownExtensionCapabilities(PACKAGE),
    ]) {
      identities.__resetCapabilityRegistry();
      await loadStaticBundleExtensions();
      expect(await shown()).toEqual({ connected: true, connectedLabel: "1" });
      await event();
      expect(await shown()).toEqual(BUILT_IN);
    }
  });

  it("is asked in a development start too, where the image recorded no digest", async () => {
    rmSync(join(dir, "digests.json"));
    await loadStaticBundleExtensions();
    expect(await shown()).toEqual({ connected: true, connectedLabel: "1" });
    await teardownExtensionCapabilities(PACKAGE);
    expect(await shown()).toEqual(BUILT_IN);
  });

  it("is not asked when an install was tried while the copy was still starting", async () => {
    h.onImport = async () => { await installThrough("2.0.0", { register: fails }); };
    await loadStaticBundleExtensions();
    expect(await shown()).toEqual(BUILT_IN);
  });

  // red-first-pin: is not asked when an install was tried while the copy was still starting
  // red-first-pin: is not asked when its start failed after it had registered
  // red-first-pin: is not asked when its registration failed after it had stated its answer
  it.each([
    ["its start failed after it had registered", () => { h.bootstrap = fails; }],
    ["its registration failed after it had stated its answer", () => {
      h.register = ((ctx: RegisterCtx) => { states("1")(ctx); fails(); }) as never;
    }],
  ])("is not asked when %s", async (_label, arrange) => {
    arrange();
    await loadStaticBundleExtensions();
    expect(await shown()).toEqual(BUILT_IN);
  });
});

// The image ships 1.4.0; the default install is 2.0.0 and does not register the tool, so the image's registration stays
// listed; an install of 1.4.0 is loaded beside the default and registers the same tool with other markings.
describe("the image's copy beside an install of the same version", () => {
  const TOOL = "bundled_outreach_entries";
  const READ = { annotations: { readOnlyHint: true }, delegatedChat: "read" };
  const WRITE = { annotations: { readOnlyHint: false }, delegatedChat: "dispatch" };
  type Marks = typeof READ | typeof WRITE;

  async function loadBoth(bundled: Marks, installed: Marks | null) {
    imageRecords();
    h.register = (ctx) => (ctx as unknown as RegisterCtx).mcp.registerTool({ name: TOOL, description: TOOL, ...bundled,
      handler: async () => { ran.push("bundled"); return {}; } });
    await loadStaticBundleExtensions();
    const digestOf = (version: string) => (version === VERSION ? "d" : "e").repeat(64);
    const versions = ["2.0.0", VERSION];
    h.storeRecords = versions.map((version) => ({ packageName: PACKAGE, version, serverEntry: "./register",
      requestedHostPorts: ["mcp"], sdkAbiRange: "^2", storeDir: `/store/connector/outreach/${digestOf(version)}`,
      declaredDigest: digestOf(version), kind: "connector" }));
    h.drive = async (rawDeps) => {
      const deps = rawDeps as { records: Array<{ version: string; isDefault?: boolean }>;
        makeContext: (p: string, ports: string[], r: unknown) => RegisterCtx;
        onRegisterSettled: (r: unknown, ok: boolean) => void };
      for (const record of deps.records) {
        const ctx = deps.makeContext(PACKAGE, ["mcp"], record);
        if (record.version === VERSION && installed) {
          ctx.mcp.registerTool({ name: TOOL, description: TOOL, ...installed,
            handler: async () => { ran.push("install"); return {}; } });
        }
        deps.onRegisterSettled(record, true);
      }
      return [...deps.records.map(() => ({ packageName: PACKAGE, status: "registered" })),
        { packageName: PACKAGE, status: "bootstrapped" }];
    };
    await loadRuntimePackageExtensions("/store", { resolveInstallAnchors: async () => versions.map((version) => ({
      installId: `install-${version}`, integrity: "sha512-a", contentHash: "ch-a",
      registryUrl: "https://registry.cinatra.ai", trustDecision: true, approvedPorts: ["mcp"], version,
      isDefault: version === "2.0.0", signature: null, digest: digestOf(version), kind: "connector",
    })) as never });
    mcpRegistry.markEffectiveExtensionMcpTools([{ name: TOOL, packageName: PACKAGE }]);
  }

  /** The boundary's own class of a call to `kind` at 1.4.0, as its audit row states it. */
  async function classOf(kind: string) {
    vi.mocked(auditModule.logAuditEvent).mockClear();
    const decision = await enforceMcpBoundary({ primitiveName: TOOL, delegatedRestricted: false,
      ctx: { orgId: "org-1", userId: "user-1" } as McpRequestContext,
      dispatchTarget: { kind, packageName: PACKAGE, version: VERSION } });
    expect(decision.allowed).toBe(true);
    const row = vi.mocked(auditModule.logAuditEvent).mock.calls.map((c) => c[0])
      .find((r) => r.operation === TOOL)!;
    return (row.metadata as { effect?: string }).effect ?? "read";
  }

  it.each([
    ["the image's tool writes and the install's is read-only", WRITE, READ, "execute", "read"],
    ["the image's tool is read-only and the install's writes", READ, WRITE, "read", "execute"],
  ])("a call of the installed version is classified off the install's registration when %s",
    async (_label, bundled, installed, bundledClass, installedClass) => {
      await loadBoth(bundled, installed);
      // The premise: the image's registration is still the listed one, and its identity is stale.
      const listed = mcpRegistry.listExtensionMcpTools().find((t) => t.name === TOOL)!;
      expect(identities.isLoadedExtensionIdentityMinted(listed.loadedIdentity)).toBe(true);
      expect(identities.isLoadedExtensionIdentityCurrent(listed.loadedIdentity)).toBe(false);
      expect(await classOf("extension-versioned")).toBe(installedClass);
      // The registration read is the very one the versioned dispatch runs.
      const read = mcpRegistry.extensionToolRegistrationFor(TOOL, PACKAGE,
        { kind: "extension-versioned", packageName: PACKAGE, version: VERSION })!;
      await read.handler({});
      expect(ran).toEqual(["install"]);
      expect(await classOf("extension-default")).toBe(bundledClass);
      // What the install recorded for chat is its own declaration.
      expect(mcpRegistry.installedExtensionChatDeclarations(PACKAGE, VERSION))
        .toMatchObject([{ primitiveName: TOOL, declaredClass: installed.delegatedChat }]);
    });

  it("a tool only the image's copy has is never recorded for chat as the installed version's", async () => {
    await loadBoth(READ, null);
    // The install attempt ran: the image's copy is listed and has lost its identity.
    const listed = mcpRegistry.listExtensionMcpTools().find((t) => t.name === TOOL)!;
    expect(identities.isLoadedExtensionIdentityCurrent(listed.loadedIdentity)).toBe(false);
    expect(mcpRegistry.installedExtensionChatDeclarations(PACKAGE, VERSION)).toEqual([]);
  });

  it("the record an install of the same version wrote for chat never admits the image's copy", async () => {
    await loadBoth(READ, READ);
    const [declared] = mcpRegistry.installedExtensionChatDeclarations(PACKAGE, VERSION);
    const snapshot = createDelegatedChatAdmissionSnapshot({ activationGeneration: 1, admissionGeneration: 1,
      rawRecords: [{ ...declared!, admittedClass: "read", revoked: false, declarationDigest: computeDeclarationDigest(declared!) }] });
    const chat = (kind: string) => enforceMcpBoundary({ primitiveName: TOOL, delegatedRestricted: true,
      ctx: { orgId: "org-1", userId: "user-1", delegatedRestricted: true } as McpRequestContext,
      dispatchTarget: { kind, packageName: PACKAGE, version: VERSION }, delegatedChatAdmissionSnapshot: snapshot });
    expect(await chat("extension-versioned")).toEqual({ allowed: true });
    expect(await chat("extension-default")).toMatchObject({ allowed: false, reason: "unclassified_primitive" });
    // Nor on the plan the transport and the in-process road filter with.
    expect(evaluateDelegatedChatAdmission(plannedNow(TOOL), snapshot).allowed).toBe(false);
  });
});

describe("the in-process road to the image's copy", () => {
  it("runs exactly the registration whose identity the outward check read", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const { dispatchTarget } = plannedNow(OUTWARD);
    expect(dispatchTarget).toMatchObject({ kind: "extension-default", version: VERSION });
    // The outward check accepts the planned identity, and it is the registration's own object, not an equal copy.
    const planned = (dispatchTarget as { loadedIdentity?: unknown }).loadedIdentity;
    expect(planned).toBe(registered().loadedIdentity);
    expect(assertOutwardActionLoadedIdentity(planned)).toBe(planned);
    await dispatchAuthorizedExtensionPrimitive(dispatchTarget!, {});
    expect(ran).toEqual(["bundled"]);
    // Replaced by a reactivation: the registration that was planned never runs.
    await expect(reactivateBundledFallbackInProcess(PACKAGE)).resolves.toEqual({ ok: true });
    await expect(dispatchAuthorizedExtensionPrimitive(dispatchTarget!, {})).rejects.toThrow(/no longer the registered/);
  });
});

/** The image's copy is refused in an agent run, for a call planned earlier as for one planned now. */
async function expectBundledRefused(...earlier: Array<() => Promise<ToolResult>>) {
  h.consume.mockClear();
  ran.length = 0;
  for (const attempt of [...earlier, await plannedCall()]) {
    expect((await attempt()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_stale`);
  }
  expect(h.consume).not.toHaveBeenCalled();
  expect(ran).toEqual([]);
}

const OTHER_TOOL = "bundled_outreach_other";
const passes: InstallModule = { register: registers(OTHER_TOOL) };

/** What an attempt came to. A failed import or register comes back as a result, so each event states what it expects:
 * the attempt closes the identity by itself, and a refusal alone would not show that the event happened. */
async function cameTo(attempt: Promise<Array<{ status: string }>>, statuses: string[]) {
  expect((await attempt).map((result) => result.status)).toEqual(statuses);
}

/** An install with no bootstrap hook that went through. */
const WENT_THROUGH = ["registered", "skipped"];

/** The runtime lifecycle events of PACKAGE. An archive, an uninstall, a purge and a forced delete all fire the one
 * capability teardown (pinned in the lifecycle and purge suites of packages/extensions). */
const EVENTS: Array<[string, () => Promise<unknown> | unknown]> = [
  ["an install of the same version", () => cameTo(installThrough(VERSION, passes), WENT_THROUGH)],
  ["an install of another version", () => cameTo(installThrough("2.0.0", passes), WENT_THROUGH)],
  ["an install beside the default version",
    () => cameTo(installThrough(VERSION, passes, { isDefault: false }), ["registered"])],
  ["an install whose register hook throws", () => cameTo(
    installThrough(VERSION, { register: () => { throw new Error("register failed"); } }), ["failed"])],
  ["an install whose configuration disables registration", () => cameTo(
    installThrough(VERSION, { config: { enabled: false }, register: registers(OTHER_TOOL) }), ["skipped"])],
  ["an install whose bootstrap throws", () => cameTo(
    installThrough("2.0.0", { ...passes, bootstrap: () => { throw new Error("bootstrap failed"); } }),
    ["registered", "failed"])],
  ["a targeted attempt that finds nothing to load", () => {
    h.storeRecords = [];
    return cameTo(loadRuntimePackageExtensions("/store", { onlyPackage: PACKAGE }), []);
  }],
  ["the teardown of an archive, an uninstall or a purge", () => identities.invalidateProvidersForPackage(PACKAGE)],
];

/** A live marketplace install of PACKAGE beside its bundled row. */
const installRow = (over: Record<string, unknown> = {}) => ({
  id: "iext_install", packageName: PACKAGE, status: "active", kind: "connector", ownerLevel: "organization",
  ownerId: "org-1", organizationId: "org-1", isDefault: true, version: "2.0.0",
  source: { type: "verdaccio", registryUrl: "https://registry.cinatra.ai", packageName: PACKAGE, version: "2.0.0" }, ...over,
});

/** The boot pass of the real runtime loader over the store dirs of `names`, by default with the REAL anchor resolver.
 * It resolves no anchor in these cases, so it activates nothing and sets no fence. */
async function bootPass(names: string[], resolve?: (packageName: string) => Promise<never[]>) {
  h.storeRecords = names.map((packageName) => ({ packageName, version: "2.0.0", serverEntry: "./register",
    requestedHostPorts: ["mcp"], sdkAbiRange: "^2", storeDir: `/store/connector/x/${"e".repeat(64)}`,
    declaredDigest: "e".repeat(64), kind: "connector" }));
  const activated: unknown[] = [];
  h.drive = async (deps) => { activated.push(...(deps.records as unknown[])); return []; };
  const close = vi.spyOn(identities, "closeBundledExtensionIdentity");
  try {
    await loadRuntimePackageExtensions("/store", {
      resolveInstallAnchors: resolve ?? (await makeDefaultInstallAnchorsResolver()) });
  } finally {
    expect(activated).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    close.mockRestore();
  }
}

describe("a package with a live install beside its bundled row has no image identity, also when boot never loads it", () => {
  const CASES: Array<[string, Array<Record<string, unknown>>, () => Promise<unknown>]> = [
    ["two organizations each hold a default install, so no anchor is chosen",
      [installRow(), installRow({ id: "iext_install_2", ownerId: "org-2", organizationId: "org-2" })],
      () => bootPass([PACKAGE])],
    // Complete origin data, so the resolver gets as far as the journal and refuses for that reason alone.
    ["the anchor of the one install is refused (its journal is not finalized)",
      [installRow({ source: { ...installRow().source, contentHash: "c".repeat(64), integrity: `sha512-${"a".repeat(86)}==`,
        activeDigest: "e".repeat(64) } })],
      async () => {
        const journal = vi.mocked(readInstallOpForVersion);
        journal.mockResolvedValue({ phase: "materialized", digest: "e".repeat(64) } as never);
        try {
          await bootPass([PACKAGE]);
          expect(journal).toHaveBeenCalledWith(PACKAGE, "org-1", "0.0.0");
        } finally {
          journal.mockReset();
        }
      }],
    ["the install is locked", [installRow({ status: "locked" })], () => bootPass([PACKAGE])],
    ["the install is in a status this release does not know", [installRow({ status: "updating" })], () => bootPass([PACKAGE])],
    ["an upload is installed beside the bundled row", [installRow({ source: { type: "local", path: "/up/x.tgz" } })],
      () => bootPass([PACKAGE])],
    ["a repository install stands beside the bundled row",
      [installRow({ source: { type: "git", url: "https://example.test/x.git", ref: "main" } })], () => bootPass([PACKAGE])],
    ["the bytes of the install are missing from the store", [installRow()], () => bootPass([])],
    ["the anchor read of an earlier package throws and ends the pass", [installRow()], async () => {
      const asked: string[] = [];
      await expect(bootPass(["@acme/other-pack", PACKAGE], async (name) => {
        asked.push(name);
        throw new Error("anchor read failed");
      })).rejects.toThrow("anchor read failed");
      expect(asked).toEqual(["@acme/other-pack"]);
    }],
    ["the runtime loader is switched off", [installRow()], async () => undefined],
  ];
  it.each(CASES)("%s", async (_label, installs, boot) => {
    imageRecords();
    h.rows = [bundledRow(), ...installs];
    await loadStaticBundleExtensions();
    await boot();
    expect(registered().loadedIdentity).toBeNull();
    expect((await callOutward()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_missing_or_stale`);
    expect(h.consume).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
  });
});

describe("a runtime lifecycle event of the package ends the identity of the image's copy for this process", () => {
  // red-first-expect: to contain 'outward_effect_requires_recorded_deci…
  it.each(EVENTS)("%s after the copy activated", async (_label, event) => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    const identity = registered().loadedIdentity;
    expect(assertOutwardActionLoadedIdentity(identity)).toBe(identity);
    await event();
    expect(registered().loadedIdentity).toBe(identity);
    await expectBundledRefused(call);
    // Never undone: neither a further load of the copy nor a targeted reactivation gives it one again.
    await loadStaticBundleExtensions();
    await expectBundledRefused(call);
    await expect(reactivateBundledFallbackInProcess(PACKAGE)).resolves.toEqual({ ok: true });
    await expectBundledRefused(call);
  });

  it.each(EVENTS)("%s before the copy is loaded", async (_label, event) => {
    imageRecords();
    await event();
    await loadStaticBundleExtensions();
    await expectBundledRefused();
  });

  const MOMENTS: Array<[string, (event: () => unknown) => void]> = [
    ["the status read", (event) => { h.onStatusRead = async () => { h.onStatusRead = null; await event(); }; }],
    ["the read of its install row", (event) => { h.onRowsRead = async () => { h.onRowsRead = null; await event(); }; }],
    ["the import of its module", (event) => { h.onImport = async () => { h.onImport = null; await event(); }; }],
    ["its bootstrap", (event) => { h.bootstrap = (async () => { h.bootstrap = null; await event(); }) as never; }],
  ];
  it.each(MOMENTS.flatMap(([moment, at]) => EVENTS.map(([label, event]) => [label, moment, at, event] as const)))(
    "%s during %s of the copy", async (_label, _moment, at, event) => {
      imageRecords();
      let happened = false;
      at(async () => { await event(); happened = true; });
      await loadStaticBundleExtensions();
      expect(happened).toBe(true);
      await expectBundledRefused();
    });

  it("an install that registers the same tool and then throws", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    let ranRegister = false;
    await cameTo(installThrough(VERSION, { register: (ctx) => {
      registers(OUTWARD)(ctx);
      ranRegister = true;
      throw new Error("register failed");
    } }), ["failed"]);
    expect(ranRegister).toBe(true);
    await expectBundledRefused(call);
  });

  it("an older install attempt that a teardown and a newer attempt of the same version overtook", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    const order: string[] = [];
    const attempt = (name: string): InstallModule => ({ register: (ctx) => { order.push(name); passes.register(ctx); } });
    await cameTo(installThrough(VERSION, attempt("older"), { beforeRegister: async () => {
      identities.invalidateProvidersForPackage(PACKAGE);
      const older = h.drive;
      await cameTo(installThrough(VERSION, attempt("newer")), WENT_THROUGH);
      order.push("newer done");
      h.drive = older;
    } }), WENT_THROUGH);
    // The newer attempt ran to its end first, then the older one went on.
    expect(order).toEqual(["newer", "newer done", "older"]);
    await expectBundledRefused(call);
  });

  it("an install attempt that a reactivation of the image's copy overtook", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    let reactivated: unknown;
    await cameTo(installThrough("2.0.0", { ...passes,
      bootstrap: (async () => { reactivated = await reactivateBundledFallbackInProcess(PACKAGE); }) as never }),
      ["registered", "bootstrapped"]);
    // Without a reactivation that succeeded there is no overlap: the install attempt alone would refuse.
    expect(reactivated).toEqual({ ok: true });
    await expectBundledRefused(call);
  });

  it("the real capability teardown, which removes the tool as well", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    const identity = registered().loadedIdentity;
    teardownExtensionCapabilities(PACKAGE);
    expect(mcpRegistry.listExtensionMcpTools().some((t) => t.name === OUTWARD)).toBe(false);
    expect(() => assertOutwardActionLoadedIdentity(identity)).toThrow("action_loaded_identity_stale");
    expect((await call()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_stale`);
    expect(ran).toEqual([]);
  });

  // red-first-expect: expected true to be falsy
  it.each<[string, () => Promise<unknown>]>([
    ["an install of another package", () => cameTo(
      installThrough(VERSION, passes, { packageName: "@acme/other-pack" }), WENT_THROUGH)],
    ["a targeted attempt for another package", async () => {
      await cameTo(installThrough(VERSION, passes, { packageName: "@acme/other-pack" }), WENT_THROUGH);
      await cameTo(loadRuntimePackageExtensions("/store", { onlyPackage: "@acme/other-pack" }),
        []);
    }],
    ["a teardown of another package", async () => identities.invalidateProvidersForPackage("@acme/other-pack")],
  ])("but not %s", async (_label, event) => {
    imageRecords();
    await loadStaticBundleExtensions();
    await event();
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
  });

  // red-first-expect: expected true to be falsy
  it("but not a boot pass over the store dir of an install that is archived", async () => {
    imageRecords();
    h.rows = [bundledRow(), installRow({ status: "archived" })];
    await loadStaticBundleExtensions();
    const real = await makeDefaultInstallAnchorsResolver();
    const asked: string[] = [];
    await bootPass([PACKAGE], async (name) => { asked.push(name); return (await real(name)) as never[]; });
    // The pass reached the package's store dir.
    expect(asked).toEqual([PACKAGE]);
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
  });

  it("and it never touches the identity of an install", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    await installThrough(VERSION, passes);
    const own = identities.currentLoadedExtensionIdentity(PACKAGE, VERSION);
    expect(own).toMatchObject({ installId: "install-1" });
    identities.closeBundledExtensionIdentity(PACKAGE);
    expect(assertOutwardActionLoadedIdentity(own)).toBe(own);
  });
});
