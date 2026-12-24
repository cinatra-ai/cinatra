/**
 * The loaded identity of a connector that is part of the image (cinatra#6880).
 *
 * The static bundle loader stamps one from what the image build recorded (the
 * version and the digest of the sealed payload) and the package's own live
 * bundled install row, so an outward tool such a connector registers passes the
 * loaded-identity step of the outward admission. Everything else stays refused:
 * an identity the extension builds itself, a load the image recorded nothing
 * for, and an identity that an install replaced or a teardown retired.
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
      requestedHostPorts: ["mcp"], sdkAbiRange: null, envOverrides: null, resolution: "guardedOptional",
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
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active"])),
  // The in-memory part of the real capability teardown that this subject needs.
  fireExtensionCapabilityTeardown: async (packageName: string) => {
    (await import("@/lib/extension-mcp-registry")).removeExtensionMcpToolsForPackage(packageName);
    (await import("@/lib/extension-capabilities-registry")).invalidateProvidersForPackage(packageName);
  },
}));
vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_p: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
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
import { assertOutwardActionLoadedIdentity } from "@/lib/extension-host-context";
import { clearVersionKeyedServingForPackage } from "@/lib/extension-version-keyed-serving";
import { dispatchPlannedExtensionMcpTool, wrapExtensionToolResult } from "@/lib/extension-edge-bound-serving";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { loadStaticBundleExtensions, reactivateBundledFallbackInProcess } from "@/lib/static-bundle-loader";
import { runStaticBundleActivation } from "@cinatra-ai/sdk-extensions";
import { computeDeclarationDigest, createDelegatedChatAdmissionSnapshot, evaluateDelegatedChatAdmission }
  from "@cinatra-ai/mcp-server/delegated-chat-admission";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import { mcpRequestContextStorage, type McpRequestContext } from "../../../packages/mcp-server/src/request-context";

type ToolResult = { content?: Array<{ text?: string }>; isError?: boolean };
type RegisterCtx = { mcp: { registerTool: (tool: Record<string, unknown>) => void } };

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

/** An install of PACKAGE activates through the real runtime loader and registers `toolName`. */
async function installOverride(version: string, toolName: string) {
  const digest = "e".repeat(64);
  h.storeRecords = [{ packageName: PACKAGE, version, serverEntry: "./register", requestedHostPorts: ["mcp"],
    sdkAbiRange: "^2", storeDir: `/store/connector/outreach/${digest}`, declaredDigest: digest, kind: "connector" }];
  h.drive = async (rawDeps) => {
    const deps = rawDeps as { records: Array<Record<string, unknown>>;
      makeContext: (p: string, ports: string[], r: unknown) => RegisterCtx;
      onRegisterSettled: (r: unknown, ok: boolean) => void };
    const record = deps.records[0]!;
    deps.makeContext(PACKAGE, ["mcp"], record).mcp.registerTool({ name: toolName, description: toolName, outward: {},
      handler: async () => { ran.push("install"); return {}; } });
    deps.onRegisterSettled(record, true);
    return [{ packageName: PACKAGE, status: "registered" }, { packageName: PACKAGE, status: "bootstrapped" }];
  };
  await loadRuntimePackageExtensions("/store", { resolveInstallAnchors: async () => [{
    installId: "install-1", integrity: "sha512-a", contentHash: "ch-a", registryUrl: "https://registry.cinatra.ai",
    trustDecision: true, approvedPorts: ["mcp"], version, isDefault: true, signature: null, digest, kind: "connector",
  }] as never });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bundled-identity-"));
  vi.stubEnv("CINATRA_BUNDLED_DIGESTS_PATH", join(dir, "digests.json"));
  ran = [];
  h.rows = [bundledRow()];
  h.rowsFail = false;
  h.bootstrap = null;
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

  // The install has another version and does not register this tool, so the image's registration is still listed.
  // red-first-expect: to contain 'outward_effect_requires_recorded_deci…
  it.each([["another version", "2.0.0"], ["the same version", VERSION]])(
    "is refused as stale after an install of %s took the package over", async (_label, version) => {
      imageRecords();
      await loadStaticBundleExtensions();
      const call = await plannedCall();
      await installOverride(version, "bundled_outreach_other");
      for (const attempt of [call, await plannedCall()]) {
        expect((await attempt()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_stale`);
      }
      expect(h.consume).not.toHaveBeenCalled();
      expect(ran).toEqual([]);
      // The install's own identity is current.
      expect(identities.currentLoadedExtensionIdentity(PACKAGE, version)).toMatchObject({ installId: "install-1" });
    });

  // red-first-expect: to contain 'outward_effect_requires_recorded_deci…
  it("is refused as stale after a teardown, and a reactivation of the image's copy stamps a new identity", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    const first = registered().loadedIdentity;
    await expect(reactivateBundledFallbackInProcess(PACKAGE)).resolves.toEqual({ ok: true });
    expect((await call()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_stale`);
    expect(ran).toEqual([]);
    expect(registered().loadedIdentity).not.toBe(first);
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
    // An uninstall or an archive fires the same teardown.
    const last = registered().loadedIdentity;
    identities.invalidateProvidersForPackage(PACKAGE);
    expect(() => assertOutwardActionLoadedIdentity(last)).toThrow("action_loaded_identity_stale");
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
    expect(dispatchTarget).toMatchObject({ kind: "extension-default", version: VERSION,
      loadedIdentity: registered().loadedIdentity });
    await dispatchAuthorizedExtensionPrimitive(dispatchTarget!, {});
    expect(ran).toEqual(["bundled"]);
    // Replaced by the reactivation: the registration that was planned never runs.
    await reactivateBundledFallbackInProcess(PACKAGE);
    await expect(dispatchAuthorizedExtensionPrimitive(dispatchTarget!, {})).rejects.toThrow(/no longer the registered/);
  });
});

type InstallModule = { config?: { enabled: boolean }; register: (ctx: RegisterCtx) => void; bootstrap?: () => void };

/** An install of PACKAGE at `version` runs through the real runtime loader AND the real shared activation driver. */
async function installThrough(version: string, mod: InstallModule,
  opts: { isDefault?: boolean; beforeRegister?: () => void | Promise<void> } = {}) {
  const digest = "e".repeat(64);
  h.storeRecords = [{ packageName: PACKAGE, version, serverEntry: "./register", requestedHostPorts: ["mcp"],
    sdkAbiRange: "^2", storeDir: `/store/connector/outreach/${digest}`, declaredDigest: digest, kind: "connector" }];
  h.drive = async (deps) => runStaticBundleActivation(deps.records as never, {
    importServerEntry: (async () => { await opts.beforeRegister?.(); return mod; }) as never,
    makeContext: deps.makeContext as never, onRegisterSettled: deps.onRegisterSettled as never, abiCompatible: () => true,
  });
  return loadRuntimePackageExtensions("/store", { resolveInstallAnchors: async () => [{
    installId: "install-1", integrity: "sha512-a", contentHash: "ch-a", registryUrl: "https://registry.cinatra.ai",
    trustDecision: true, approvedPorts: ["mcp"], version, isDefault: opts.isDefault ?? true, signature: null, digest,
    kind: "connector" }] as never });
}

const registers = (name: string) => (ctx: RegisterCtx) => ctx.mcp.registerTool({ name, description: name, outward: {},
  handler: async () => { ran.push("install"); return {}; } });

describe("an install that does not take the package over leaves the image's copy its identity", () => {
  const FAILURES: Array<[string, InstallModule, string]> = [
    ["whose register hook throws", { register: () => { throw new Error("register failed"); } }, "register-threw"],
    ["whose configuration disables registration", { config: { enabled: false }, register: registers("bundled_outreach_other") },
      "config-disabled"],
    ["whose bootstrap throws", { register: registers("bundled_outreach_other"),
      bootstrap: () => { throw new Error("bootstrap failed"); } }, "bootstrap-threw"],
  ];
  it.each(FAILURES.flatMap(([label, mod, reason]) =>
    [["the same version", VERSION], ["another version", "2.0.0"]].map(([which, version]) =>
      [which!, label, version!, mod, reason] as const)),
  )("an install of %s %s", async (_which, _label, version, mod, reason) => {
    imageRecords();
    await loadStaticBundleExtensions();
    const call = await plannedCall();
    const identity = registered().loadedIdentity;
    const results = await installThrough(version, mod);
    expect(results.map((r) => r.reason)).toContain(reason);
    // The image's registration is still the listed one, and still admitted, planned before or after.
    expect(registered().loadedIdentity).toBe(identity);
    expect((await call()).isError).toBeFalsy();
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled", "bundled"]);
    // The failed install has no identity.
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, version)).toBe(version === VERSION ? identity : undefined);
  });

  it("an install of the same version that is loaded beside the default one", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const identity = registered().loadedIdentity;
    await installThrough(VERSION, { register: registers(OUTWARD) }, { isDefault: false });
    // Both are current: the image's copy as the default one, the install beside it.
    expect(assertOutwardActionLoadedIdentity(identity)).toBe(identity);
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, VERSION)).toMatchObject({ installId: "install-1" });
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
  });

  it("keeps the identity until the bootstrap of the install passed", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    const identity = registered().loadedIdentity;
    const during: boolean[] = [];
    const note = () => { during.push(identities.isLoadedExtensionIdentityCurrent(identity)); };
    await installThrough(VERSION, { register: (ctx) => { registers("bundled_outreach_other")(ctx); note(); }, bootstrap: note });
    expect(during).toEqual([true, true]);
    expect(identities.isLoadedExtensionIdentityCurrent(identity)).toBe(false);
  });

  it("an install whose pass a reactivation of the image's copy overtook", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    await installThrough("2.0.0", { register: registers("bundled_outreach_other"),
      bootstrap: async () => { await reactivateBundledFallbackInProcess(PACKAGE); } } as never);
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, "2.0.0")).toBeUndefined();
  });
});

describe("a teardown between the read of the install row and the stamp is never lost", () => {
  /** What an archive does: the row changes, then the capability teardown runs. */
  const archive = async () => {
    h.onRowsRead = null;
    h.onImport = null;
    h.rows = [bundledRow({ status: "archived" })];
    mcpRegistry.removeExtensionMcpToolsForPackage(PACKAGE);
    identities.invalidateProvidersForPackage(PACKAGE);
  };

  it.each([
    ["while the module is imported", () => { h.onImport = archive; }],
    ["while the row read is on its way", () => { h.onRowsRead = archive; }],
    ["while the copy registers", () => {
      const plain = h.register!;
      h.register = (ctx) => { plain(ctx); identities.invalidateProvidersForPackage(PACKAGE); };
    }],
    ["while the copy bootstraps", () => { h.bootstrap = () => identities.invalidateProvidersForPackage(PACKAGE); }],
  ])("the image's copy torn down %s gets no current identity", async (_label, arrange) => {
    imageRecords();
    arrange();
    await loadStaticBundleExtensions();
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, VERSION)).toBeUndefined();
    expect((await callOutward()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_`);
    expect(h.consume).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    // The next activation, from a row that is live, stamps again.
    h.rows = [bundledRow()];
    h.bootstrap = null;
    h.register = (ctx) => registers(OUTWARD)(ctx as unknown as RegisterCtx);
    await expect(reactivateBundledFallbackInProcess(PACKAGE)).resolves.toEqual({ ok: true });
    expect((await callOutward()).isError).toBeFalsy();
  });

  it("the image's copy gets none when an install took the package over while its module was imported", async () => {
    imageRecords();
    h.onImport = async () => {
      h.onImport = null;
      await installThrough("2.0.0", { register: registers("bundled_outreach_other") });
    };
    await loadStaticBundleExtensions();
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, VERSION)).toBeUndefined();
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, "2.0.0")).toMatchObject({ installId: "install-1" });
    expect((await callOutward()).content?.[0]?.text).toContain(`${REASON}:action_loaded_identity_`);
    expect(ran).toEqual([]);
  });

  it("an install archived while its module is imported gets none, and the reactivated image copy keeps its own", async () => {
    imageRecords();
    await loadStaticBundleExtensions();
    await installThrough("2.0.0", { register: registers("bundled_outreach_other") },
      { beforeRegister: async () => { await reactivateBundledFallbackInProcess(PACKAGE); } });
    expect(identities.currentLoadedExtensionIdentity(PACKAGE, "2.0.0")).toBeUndefined();
    expect((await callOutward()).isError).toBeFalsy();
    expect(ran).toEqual(["bundled"]);
  });
});
