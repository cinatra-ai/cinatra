// First-party is code compiled into the image, never a package name (cinatra#6790).
//
// The host's own capabilities (`RESERVED_SYSTEM_CAPABILITIES`) open only to a
// context whose caller runs code of the image and says so. Here a copy from the
// runtime package store carries the name of a package the image holds. The real
// loaders, install pipeline dependencies, probe, host context, trust anchor and
// update rollback run; the package bytes are made up. Stood in: the database
// tables (rows, journal, port grants), the registry fetch and the migration run.

import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";

/** Pinned: the image holds its code, and it registers a reserved capability. */
const PINNED = "@example-org/pinned-llm-connector";
/** Held by the image too, but not pinned: a store copy of it may run. */
const HELD = "@example-org/held-connector";
const MARKETPLACE = "https://registry.cinatra.ai";
const OTHER_REGISTRY = "https://packages.example.org";

type Row = { id: string; packageName: string; source: Record<string, unknown> } & Record<string, unknown>;
type Op = { installOpId: string; packageName: string; orgId: string | null; digest: string | null; phase: string };
type Grant = { packageName: string; orgId: string | null; status: string; approvedPorts: string[]; requestedPortsHash: string };

const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  ops: [] as unknown[],
  grants: [] as unknown[],
  tarballs: new Map<string, { bytes: Buffer; integrity: string; signature: string }>(),
}));
const rows = db.rows as Row[];
const ops = db.ops as Op[];
const grants = db.grants as Grant[];

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  const record = (packageName: string, resolution: "required" | "guardedOptional") => ({
    ...Object.values(actual.STATIC_EXTENSION_MANIFEST)[0],
    packageName,
    kind: "connector",
    version: "1.0.0",
    serverEntry: "./register",
    requestedHostPorts: ["capabilities"],
    resolution,
  });
  const pinned = record("@example-org/pinned-llm-connector", "required");
  const held = record("@example-org/held-connector", "guardedOptional");
  return {
    ...actual,
    STATIC_EXTENSION_MANIFEST: {
      ...actual.STATIC_EXTENSION_MANIFEST,
      [pinned.packageName]: pinned,
      [held.packageName]: held,
    },
    STATIC_EXTENSION_RECORDS: [pinned],
    GENERATED_EXTENSION_SERVER_ENTRIES: {
      [pinned.packageName]: {
        load: async () => {
          const { LLM_PROVIDER_ADAPTER_CAPABILITY: ADAPTER } = await import("@cinatra-ai/sdk-extensions/internal");
          return {
            register(ctx: import("@cinatra-ai/sdk-extensions").ExtensionHostContext) {
              for (const capability of ["llm-provider-surface", ADAPTER]) {
                ctx.capabilities.registerProvider(capability, { packageName: ctx.packageName, impl: { from: "image" } });
              }
            },
          };
        },
      },
    },
  };
});
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>()),
  readInstalledExtensionsByPackageName: async (name: string) =>
    (db.rows as Row[]).filter((row) => row.packageName === name),
  readInstalledExtensionById: async (id: string) => (db.rows as Row[]).find((row) => row.id === id) ?? null,
  listInstalledExtensions: async () => db.rows,
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/lifecycle-primitive")>()),
  sourceSwitchExtension: async (id: string, source: Record<string, unknown>) => {
    (db.rows as Row[]).find((row) => row.id === id)!.source = source;
  },
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  ensureStaticBundleLifecycleAnchors: async () => {},
  loadInstalledConnectorView: async () => {},
}));
vi.mock("@/lib/extension-install-ops", () => {
  const all = db.ops as Op[];
  const finalized = async (name: string, orgId: string | null) =>
    all.find((op) => op.packageName === name && op.orgId === orgId && op.phase === "finalized") ?? null;
  return {
    beginInstallOp: async (op: Omit<Op, "phase">) => void all.push({ ...op, phase: "materialized" }),
    advanceInstallOpPhase: async (to: { installOpId: string; phase: string }) => {
      all.find((op) => op.installOpId === to.installOpId)!.phase = to.phase;
    },
    finalizeInstallOp: async (installOpId: string) => {
      const next = all.find((op) => op.installOpId === installOpId)!;
      const current = await finalized(next.packageName, next.orgId);
      if (current) current.phase = "superseded";
      next.phase = "finalized";
    },
    readInstallOp: finalized,
    readInstallOpForVersion: finalized,
  };
});
vi.mock("@/lib/extension-host-port-grants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-host-port-grants")>();
  const all = db.grants as Grant[];
  const read = async (key: { packageName: string }) => all.find((grant) => grant.packageName === key.packageName) ?? null;
  const put = async (grant: Grant) => {
    const at = all.findIndex((other) => other.packageName === grant.packageName);
    all.splice(at < 0 ? all.length : at, at < 0 ? 0 : 1, grant);
    return grant;
  };
  return {
    ...actual,
    readGrant: read,
    readGrantForScope: read,
    recordRequestedGrant: async (g: Grant & { requestedPorts: string[] }) => {
      const requestedPortsHash = actual.computeRequestedPortsHash(g.requestedPorts);
      const prior = await read(g);
      return prior?.requestedPortsHash === requestedPortsHash
        ? prior
        : put({ ...g, status: "pending", approvedPorts: [], requestedPortsHash });
    },
    approveGrant: async (g: Grant & { requestedPorts: string[] }) =>
      put({ ...g, status: "approved", requestedPortsHash: actual.computeRequestedPortsHash(g.requestedPorts) }),
    restoreGrant: put,
  };
});
vi.mock("@/lib/extension-migration-host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-migration-host")>()),
  applyExtensionMigrationsFromStore: async () => {},
  applyMigrationUnionForTrustedRecords: async () => ({ applied: [], refused: [] }),
}));
vi.mock("@/lib/gatekept-install", () => ({
  isGatekeptInstallEnabled: () => true,
  resolveGatekeptInstallConfig: async () => ({ config: {} }),
}));
vi.mock("@cinatra-ai/registries", async (importOriginal) => {
  const packed = (packageName: string, version: string) => db.tarballs.get(`${packageName}@${version}`)!;
  return {
    ...(await importOriginal<typeof import("@cinatra-ai/registries")>()),
    resolveExtensionDistIntegrity: async (i: { packageName: string; packageVersion: string }) => {
      const { integrity, signature } = packed(i.packageName, i.packageVersion);
      return { integrity, signature, registryUrl: "https://broker.example.org" };
    },
    fetchExtensionTarballBytes: async (i: { packageName: string; packageVersion: string }) =>
      packed(i.packageName, i.packageVersion),
  };
});

import { LLM_PROVIDER_ADAPTER_CAPABILITY as ADAPTER } from "@cinatra-ai/sdk-extensions/internal";
import { setExtensionCapabilityTeardownHook } from "@cinatra-ai/extensions";
import { classifyActivationFailure } from "@/lib/extension-activation-failure-class";
import { makeDefaultBootReconcileDeps } from "@/lib/extension-boot-reconcile";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
  createNonDefaultVersionHostContext,
} from "@/lib/extension-host-context";
import { computeRequestedPortsHash } from "@/lib/extension-host-port-grants";
import { makeDefaultInstallAnchorsResolver } from "@/lib/extension-install-anchor";
import { installExtensionFromRegistry, makeDefaultInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { activateInstalledRowInProcess } from "@/lib/extension-runtime-activate";
import { generateExtensionSigningKeyPair, signExtension } from "@/lib/extension-signature";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { loadStaticBundleExtensions } from "@/lib/static-bundle-loader";

const keys = generateExtensionSigningKeyPair();
const FROM_IMAGE_ONLY = /runs only the copy built into this image/;
const shared = globalThis as Record<string, unknown>;
const events = () => shared.__storeCopy6790 as string[];

/** Registers like a model provider connector: its open capability first, then the reserved one. */
const PROVIDER = `
globalThis.__storeCopy6790.push("load:store");
export function register(ctx) {
  for (const capability of ["llm-provider-surface", "${ADAPTER}"]) {
    ctx.capabilities.registerProvider(capability, { packageName: ctx.packageName, impl: { from: "store" } });
  }
}`;
/** Tells how many providers of the reserved capability it is given; `extra` runs inside register. */
const READER = (marker: string, extra = "") => `
export function register(ctx) {
  globalThis.__storeCopy6790.push("${marker}:" + ctx.capabilities.resolveProviders("${ADAPTER}").length);
  ${extra}
}`;

let work: string;
let storeRoot: string;
let count = 0;

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), "cinatra-store-copy-"));
  setExtensionCapabilityTeardownHook((name) => teardownExtensionCapabilities(name));
  // The reconciler loads this large package at its first use; its load is no part of a test.
  await import("@cinatra-ai/agents");
}, 120_000);
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});
beforeEach(() => {
  vi.stubEnv("CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS", keys.publicKeyDerB64);
  vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_URL", MARKETPLACE);
  vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_READ_TOKEN", "read-token");
  vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_ROUTING_MODE", "scope-based");
  storeRoot = path.join(work, `store-${++count}`);
  vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", storeRoot);
  shared.__storeCopy6790 = [];
  rows.length = ops.length = grants.length = 0;
  db.tarballs.clear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  __resetCapabilityRegistry();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Pack and sign the package, as the registry serves it. */
async function publish(packageName: string, version: string, source: string) {
  const root = path.join(work, `src-${++count}`);
  const src = path.join(root, "package");
  await mkdir(path.join(src, "cinatra"), { recursive: true });
  const cinatra = {
    kind: "connector",
    serverEntry: "./register.mjs",
    requestedHostPorts: ["capabilities"],
    sdkAbiRange: "^2",
    // Only a connector that declares a model provider may use the reserved capability (`connector.asks-model`).
    llmProvider: {
      abiVersion: 2,
      provider: "made-up",
      capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: "made-up-1", allowed: ["made-up-1"] },
      defaultCapable: false,
      wizardEligible: false,
    },
    dependencies: [],
  };
  await writeFile(path.join(src, "package.json"), JSON.stringify({ name: packageName, version, cinatra }));
  await writeFile(path.join(src, "register.mjs"), source);
  await writeFile(
    path.join(src, "cinatra", "config.json"),
    JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }),
  );
  const file = path.join(root, "package.tgz");
  await tar.c({ gzip: true, portable: true, mtime: new Date(0), cwd: root, file }, ["package"]);
  const bytes = await readFile(file);
  const integrity = sriForBytes(bytes, "sha512");
  const signature = signExtension({ packageName, version, integrity }, keys.privateKeyPkcs8DerB64);
  db.tarballs.set(`${packageName}@${version}`, { bytes, integrity, signature });
  return { bytes, integrity, signature };
}

function row(packageName: string, source: Record<string, unknown>): Row {
  return {
    id: `row-${packageName}`,
    packageName,
    kind: "connector",
    status: "active",
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    isDefault: true,
    dependencies: [],
    source,
  };
}

/** An install that an earlier version of the host finalized: store files, row, journal, approved port. */
async function installedEarlier(packageName: string, version: string, source: string, registryUrl: string) {
  const { bytes, integrity, signature } = await publish(packageName, version, source);
  const mat = await materializePackageToStore(
    { packageName, version, expectedIntegrity: integrity, registryUrl, storeRoot },
    { fetchTarball: async () => ({ bytes, integrity }) },
  );
  rows.push(
    row(packageName, {
      type: "verdaccio",
      packageName,
      version,
      registryUrl,
      integrity,
      signature,
      contentHash: mat.contentHash,
      activeDigest: mat.digest,
    }),
  );
  ops.push({ installOpId: `op-${version}`, packageName, orgId: null, digest: mat.digest, phase: "finalized" });
  grants.push({
    packageName,
    orgId: null,
    status: "approved",
    approvedPorts: ["capabilities"],
    requestedPortsHash: computeRequestedPortsHash(["capabilities"]),
  });
}

/** The production pipeline; only the writes of columns this suite does not read are left out. */
async function install(packageName: string, version: string) {
  const skip = async () => {};
  return installExtensionFromRegistry(
    { packageName, version, orgId: null, storeRoot, expectedKind: "connector" },
    {
      ...(await makeDefaultInstallPipelineDeps()),
      persistDependencyEdges: skip,
      persistAccessDeclaration: skip,
      persistWidgetAuthTokenKeys: skip,
      persistConnectorConnectionDeclaration: skip,
      admitInstalledChatTools: skip,
      assertForwardInstallClosure: skip,
      isStoreDirInUse: async () => false,
    },
  );
}

/** Both loaders, in the order of the boot. */
async function boot() {
  const image = await loadStaticBundleExtensions();
  const store = await loadRuntimePackageExtensions(storeRoot, {
    resolveInstallAnchors: await makeDefaultInstallAnchorsResolver(),
  });
  return { image, store };
}

const servedBy = (capability: string) =>
  resolveCapabilityProviders(capability).map((provider) => (provider.impl as { from: string }).from);

describe("a store copy under the name of a pinned extension", () => {
  it("boot: it is not imported, and the image copy keeps every capability it registered", async () => {
    await installedEarlier(PINNED, "2.0.0", PROVIDER, MARKETPLACE);
    const { image, store } = await boot();
    expect({
      surface: servedBy("llm-provider-surface"),
      adapter: servedBy(ADAPTER),
      loaded: events(),
    }).toEqual({ surface: ["image"], adapter: ["image"], loaded: [] });
    expect(image.map((result) => result.status)).toContain("registered");
    // No result: a `failed` one would count against the required image copy at boot.
    expect(store).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(FROM_IMAGE_ONLY));
  });

  it("install: it is refused with the reason, before its code runs and before anything is written", async () => {
    await loadStaticBundleExtensions();
    await publish(PINNED, "2.0.0", PROVIDER);
    rows.push(row(PINNED, { type: "verdaccio", packageName: PINNED, version: "2.0.0" }));
    const before = structuredClone(rows);
    await expect(install(PINNED, "2.0.0")).rejects.toThrow(FROM_IMAGE_ONLY);
    expect({ rows, ops, grants, loaded: events() }).toEqual({ rows: before, ops: [], grants: [], loaded: [] });
    expect(servedBy(ADAPTER)).toEqual(["image"]);
  });

  it("activating an earlier install: refused with the reason, the image copy stays registered", async () => {
    await installedEarlier(PINNED, "2.0.0", PROVIDER, MARKETPLACE);
    await loadStaticBundleExtensions();
    const result = await activateInstalledRowInProcess({ packageName: PINNED, orgId: null });
    expect(result).toEqual({ activated: false, reason: expect.stringMatching(FROM_IMAGE_ONLY) });
    expect(events()).toEqual([]);
    expect([...servedBy("llm-provider-surface"), ...servedBy(ADAPTER)]).toEqual(["image", "image"]);
  });

  it("boot reconciliation reads the refusal as configuration, so it archives no install", async () => {
    await installedEarlier(PINNED, "2.0.0", PROVIDER, MARKETPLACE);
    const deps = await makeDefaultBootReconcileDeps(new Set());
    const attempt = await deps.activateOverride(rows[0] as never);
    expect(attempt).toEqual({ ok: false, reason: expect.stringMatching(FROM_IMAGE_ONLY) });
    expect(classifyActivationFailure((attempt as { reason: string }).reason)).toBe("config");
  });
});

describe("a store copy under the name of a package the image holds without pinning it", () => {
  beforeEach(() => registerCapabilityProvider(ADAPTER, { packageName: "@example-org/host", impl: { from: "host" } }));

  it("runs, and is not first-party", async () => {
    await installedEarlier(HELD, "1.0.0", READER("old"), MARKETPLACE);
    await boot();
    expect(events()).toEqual(["old:0"]);
  });

  it("is not first-party after a failed update put it back under the marketplace's address", async () => {
    await installedEarlier(HELD, "1.0.0", READER("old"), OTHER_REGISTRY);
    // The first run is the probe; the second, live one fails.
    await publish(HELD, "2.0.0", READER("new", `if (globalThis.__storeCopy6790.length > 1) throw new Error("live");`));
    const result = await install(HELD, "2.0.0");
    expect(result).toMatchObject({ activated: false, rolledBack: true, rollbackComplete: true });
    // The production mapper rewrites the address of the version it puts back.
    expect(rows[0].source).toMatchObject({ version: "1.0.0", registryUrl: MARKETPLACE });
    await boot();
    expect(events()).toEqual(["new:0", "new:0", "old:0", "old:0"]);
  });
});

describe("the statement decides, not the name", () => {
  const given = (ctx: ReturnType<typeof createExtensionHostContext>) => ctx.capabilities.resolveProviders(ADAPTER).length;

  it("a context without the statement is not first-party, whatever its name; with it, it is", () => {
    registerCapabilityProvider(ADAPTER, { packageName: "@example-org/host", impl: {} });
    const { ctx: probe } = createExtensionProbeHostContext(PINNED, ["capabilities"]);
    expect([
      given(createExtensionHostContext(PINNED, ["capabilities"])),
      given(createNonDefaultVersionHostContext(PINNED, ["capabilities"])),
      given(probe),
      given(createExtensionHostContext("@example-org/unknown", ["capabilities"], {}, { imageCode: true })),
    ]).toEqual([0, 0, 0, 1]);
    expect(() => probe.capabilities.registerProvider(ADAPTER, { packageName: PINNED, impl: {} })).toThrow(/first-party/);
  });
});
