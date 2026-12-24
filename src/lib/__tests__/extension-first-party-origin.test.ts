// Who is first-party at the reserved host capabilities (cinatra#6790).
//
// The rule: a listed name AND bytes proven to come from Cinatra. Two proofs
// exist: the code is compiled into the image, or a trusted verdict places it at
// the marketplace. One case per install road, through the real store, loader,
// trust classifier and host context; the package bytes are a made-up fixture
// that carries a listed name, read from the lock files.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import requiredLock from "../../../cinatra-required-extensions.lock.json";
import devLock from "../../../cinatra-dev-extensions.lock.json";

const { driver, anchors } = vi.hoisted(() => ({
  driver: { options: null as null | { makeContext: unknown } },
  anchors: { resolve: (async () => null) as (pkg: string) => Promise<unknown> },
}));
/** Listed, and held by every image. */
const HELD = requiredLock.packages[0].packageName;
/** Listed, and absent from this image (the manifest mock below leaves it out). */
const NOT_HELD = devLock.packages[0].packageName;
const NOT_LISTED = "@example-org/presence-connector";

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  const lock = (await import("../../../cinatra-dev-extensions.lock.json")).default;
  const held = { ...actual.STATIC_EXTENSION_MANIFEST };
  delete held[lock.packages[0].packageName];
  return { ...actual, STATIC_EXTENSION_MANIFEST: held };
});
vi.mock("@cinatra-ai/sdk-extensions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/sdk-extensions")>()),
  runStaticBundleActivation: async (_records: unknown, options: { makeContext: unknown }) => {
    driver.options = options;
    return [];
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>()),
  readEffectiveStatusByPackageNames: async () => new Map(),
  listInstalledExtensions: async () => [],
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  ensureStaticBundleLifecycleAnchors: async () => {},
  loadInstalledConnectorView: async () => {},
}));
vi.mock("@/lib/extension-install-anchor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-install-anchor")>()),
  makeDefaultInstallAnchorResolver: async () => (pkg: string) => anchors.resolve(pkg),
}));

import { NANGO_SYSTEM_CAPABILITY as RESERVED } from "@cinatra-ai/sdk-extensions/internal";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
  createNonDefaultVersionHostContext,
} from "@/lib/extension-host-context";
import { collectFileEntries, materializePackageToStore, type InstallTrustAnchor } from "@/lib/extension-package-store";
import { STORE_SIDECAR_FILENAME, contentHashOfEntries, sriForBytes } from "@/lib/extension-package-store-core";
import { hotUpdateWithDurableRollback, verifyDigestImportsAndRegisters } from "@/lib/extension-runtime-activate";
import { generateExtensionSigningKeyPair, signExtension } from "@/lib/extension-signature";
import { classifyExtensionTrust, type TrustInput } from "@/lib/extension-trust";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { loadStaticBundleExtensions } from "@/lib/static-bundle-loader";

const VERSION = "0.0.1";
const MARKETPLACE = "https://registry.cinatra.ai";
const OTHER_REGISTRY = "https://packages.example.org";

const store = globalThis as Record<string, unknown>;
const events = () => store.__firstParty6790 as string[];

/** Each hook records how many providers of the reserved capability it is given. */
const HOOKS = (marker: string, inRegister = "") => `
const note = (phase, ctx) => globalThis.__firstParty6790.push(
  phase + ":${marker}:" + ctx.capabilities.resolveProviders("${RESERVED}").length);
export function register(ctx) { note("register", ctx); ${inRegister} }
export function destroy(ctx) { note("destroy", ctx); }
`;

let workDir: string;
let count = 0;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "cinatra-first-party-"));
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.stubEnv("CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP", "true");
  store.__firstParty6790 = [];
  registerCapabilityProvider(RESERVED, { packageName: "@example-org/surface", impl: {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  __resetCapabilityRegistry();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const newStore = () => path.join(workDir, `store-${++count}`);

async function materialize(storeRoot: string, packageName: string, source: string, version = VERSION) {
  const root = path.join(workDir, `src-${++count}`);
  const src = path.join(root, "package");
  await mkdir(path.join(src, "cinatra"), { recursive: true });
  const cinatra = {
    kind: "connector",
    serverEntry: "./register.mjs",
    requestedHostPorts: ["capabilities"],
    sdkAbiRange: "^2",
  };
  await writeFile(path.join(src, "package.json"), JSON.stringify({ name: packageName, version, cinatra }));
  await writeFile(path.join(src, "register.mjs"), source);
  await writeFile(
    path.join(src, "cinatra", "config.json"),
    JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }),
  );
  const file = path.join(root, "fixture.tgz");
  await tar.c({ gzip: true, portable: true, mtime: new Date(0), cwd: root, file }, ["package"]);
  const bytes = await readFile(file);
  const integrity = sriForBytes(bytes, "sha512");
  return materializePackageToStore(
    { packageName, version, expectedIntegrity: integrity, registryUrl: MARKETPLACE, storeRoot },
    { fetchTarball: async () => ({ bytes, integrity }), now: () => "2026-06-04T00:00:00.000Z" },
  );
}

type Materialized = Awaited<ReturnType<typeof materialize>>;

function anchorOf(mat: Materialized, over: Partial<InstallTrustAnchor>): InstallTrustAnchor {
  return {
    integrity: mat.integrity,
    contentHash: mat.contentHash,
    verifiedArchive: mat.verifiedArchive,
    registryUrl: MARKETPLACE,
    trustDecision: true,
    approvedPorts: ["capabilities"],
    version: VERSION,
    signature: null,
    digest: mat.digest,
    ...over,
  };
}

/** Install the fixture under `packageName`, run the loader, return what ran. */
async function bootWith(packageName: string, over: Partial<InstallTrustAnchor>): Promise<string[]> {
  store.__firstParty6790 = [];
  const storeRoot = newStore();
  const mat = await materialize(storeRoot, packageName, HOOKS("v1"));
  await loadRuntimePackageExtensions(storeRoot, {
    resolveInstallAnchors: async (name) => (name === packageName ? [anchorOf(mat, over)] : []),
  });
  return events();
}

const seen = (ctx: ReturnType<typeof createExtensionHostContext>) =>
  ctx.capabilities.resolveProviders(RESERVED).length;

describe("the runtime loader, one case per install road", () => {
  it("the marketplace with a trusted verdict: a listed name is first-party although this image does not hold it", async () => {
    expect(await bootWith(NOT_HELD, {})).toEqual(["register:v1:1"]);
  });

  // red-first-pin: the marketplace: a name that is not listed is not first-party
  it("the marketplace: a name that is not listed is not first-party", async () => {
    expect(await bootWith(NOT_LISTED, {})).toEqual(["register:v1:0"]);
  });

  it("supplied bytes under a listed name carry no proof, also beside a recorded marketplace address", async () => {
    expect(await bootWith(HELD, { registryUrl: null, operatorSuppliedOrigin: true })).toEqual(["register:v1:0"]);
    expect(await bootWith(HELD, { operatorSuppliedOrigin: true })).toEqual(["register:v1:0"]);
  });

  it("a non-default version is judged by its own proof", async () => {
    expect(await bootWith(HELD, { operatorSuppliedOrigin: true, isDefault: false })).toEqual(["register:v1:0"]);
    expect(await bootWith(NOT_HELD, { isDefault: false })).toEqual(["register:v1:1"]);
  });

  it("two versions of one package, active together, each keep the permission their own origin proves", async () => {
    const supplied = { registryUrl: null, operatorSuppliedOrigin: true };
    for (const [first, second, expected] of [
      [{}, supplied, ["register:first:1", "register:second:0"]],
      [supplied, {}, ["register:first:0", "register:second:1"]],
    ] as const) {
      store.__firstParty6790 = [];
      const storeRoot = newStore();
      const one = await materialize(storeRoot, HELD, HOOKS("first"), "1.0.0");
      const two = await materialize(storeRoot, HELD, HOOKS("second"), "2.0.0");
      await loadRuntimePackageExtensions(storeRoot, {
        resolveInstallAnchors: async (name) =>
          name === HELD
            ? [
                anchorOf(one, { ...first, version: "1.0.0", isDefault: true }),
                anchorOf(two, { ...second, version: "2.0.0", isDefault: false }),
              ]
            : [],
      });
      expect([...events()].sort()).toEqual(expected);
    }
  });

  it("an install record without the mark of its own archive is loaded, but proves nothing", async () => {
    expect(await bootWith(HELD, { verifiedArchive: null })).toEqual(["register:v1:0"]);
    expect(await bootWith(HELD, { verifiedArchive: sriForBytes(Buffer.from("another archive"), "sha512") })).toEqual([
      "register:v1:0",
    ]);
  });

  it("another registry on the marketplace's host is not the marketplace", async () => {
    const elsewhere = [`${MARKETPLACE}/other/`, `${MARKETPLACE}/?registry=other`, MARKETPLACE.replace("https:", "http:")];
    for (const registryUrl of elsewhere) {
      expect(await bootWith(HELD, { registryUrl })).toEqual(["register:v1:0"]);
    }
    expect(await bootWith(HELD, { registryUrl: `${MARKETPLACE}/` })).toEqual(["register:v1:1"]);
  });

  // red-first-pin: another registry, signed by a key this deployment trusts, does not activate today
  it("another registry, signed by a key this deployment trusts, does not activate today", async () => {
    const keys = generateExtensionSigningKeyPair();
    vi.stubEnv("CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS", keys.publicKeyDerB64);
    const storeRoot = newStore();
    const mat = await materialize(storeRoot, HELD, HOOKS("v1"));
    const signature = signExtension(
      { packageName: HELD, version: VERSION, integrity: mat.integrity },
      keys.privateKeyPkcs8DerB64,
    );
    const boot = (registryUrl: string) =>
      loadRuntimePackageExtensions(storeRoot, {
        resolveInstallAnchors: async () => [anchorOf(mat, { registryUrl, signature })],
      });
    await boot(OTHER_REGISTRY);
    expect(events()).toEqual([]);
    // The control: the same signed bytes activate when the marketplace is their registry.
    await boot(MARKETPLACE);
    expect(events()).toEqual(["register:v1:1"]);
  });
});

describe("a verdict that proves no origin gives no first-party context", () => {
  const facts = (over: Partial<TrustInput>): TrustInput => ({
    packageName: HELD,
    integrityVerified: true,
    persistedTrustDecision: true,
    trustedActivationHosts: [new URL(MARKETPLACE).host],
    marketplaceRegistryUrl: MARKETPLACE,
    contentFromArchive: true,
    allowMarketplaceBootstrapTrust: true,
    ...over,
  });
  const contextFor = (input: TrustInput) =>
    createExtensionHostContext(input.packageName, ["capabilities"], {}, {
      codeOrigin: classifyExtensionTrust(input).origin ?? null,
    });

  it("another registry, also when the package is signed", () => {
    expect(seen(contextFor(facts({ registryUrl: OTHER_REGISTRY, signatureVerified: true })))).toBe(0);
  });

  it("the instance's own registry, for bytes this instance published", () => {
    const own = facts({
      registryUrl: OTHER_REGISTRY,
      instanceLocalRegistry: {
        host: new URL(OTHER_REGISTRY).host,
        scope: HELD.split("/")[0],
        publishedByThisInstance: true,
      },
    });
    expect(classifyExtensionTrust(own).trusted).toBe(true);
    expect(seen(contextFor(own))).toBe(0);
  });

  it("a registry beside the marketplace on one host, also when the marketplace has a path of its own", () => {
    const home = `${MARKETPLACE}/npm/marketplace`;
    const from = (registryUrl: string | null, marketplaceRegistryUrl: string | null = home) =>
      seen(contextFor(facts({ registryUrl, marketplaceRegistryUrl, signatureVerified: true })));
    expect(from(`${home}/`)).toBe(1);
    expect(from(`${MARKETPLACE}/npm/other`)).toBe(0);
    expect(from(`${home}/../other`)).toBe(0);
    expect(from(`${home}-other`)).toBe(0);
    expect(from(MARKETPLACE)).toBe(0);
    expect(from(home, null)).toBe(0);
  });

  it("the marketplace without a trusted verdict", () => {
    expect(seen(contextFor(facts({ registryUrl: MARKETPLACE, signatureVerified: false })))).toBe(0);
  });

  it("a context whose caller states no origin: live, probe and non-default version", () => {
    expect(seen(createExtensionHostContext(HELD, ["capabilities"]))).toBe(0);
    const { ctx } = createExtensionProbeHostContext(HELD, ["capabilities"]);
    expect(seen(ctx)).toBe(0);
    expect(() => ctx.capabilities.registerProvider(RESERVED, { packageName: HELD, impl: {} })).toThrow(/first-party/);
    expect(seen(createNonDefaultVersionHostContext(HELD, ["capabilities"]))).toBe(0);
  });
});

describe("the image", () => {
  it("the bundled loader states the image as the origin of what it activates", async () => {
    await loadStaticBundleExtensions();
    const make = driver.options!.makeContext as (
      name: string,
      ports: string[],
      record: object,
    ) => ReturnType<typeof createExtensionHostContext>;
    expect(seen(make(NOT_HELD, ["capabilities"], {}))).toBe(1);
    expect(seen(make(NOT_LISTED, ["capabilities"], {}))).toBe(0);
  });
});

describe("the update probe and the teardown contexts", () => {
  const REGISTERS_RESERVED = `ctx.capabilities.registerProvider("${RESERVED}", { packageName: ctx.packageName, impl: {} });`;

  it("the probe lets a reserved registration pass only with a proven origin", async () => {
    const storeRoot = newStore();
    const mat = await materialize(storeRoot, NOT_HELD, HOOKS("v1", REGISTERS_RESERVED));
    const probe = (codeOrigin: "marketplace" | null) =>
      verifyDigestImportsAndRegisters(NOT_HELD, storeRoot, mat.storeDir, {
        integrity: mat.integrity,
        contentHash: mat.contentHash,
        approvedPorts: ["capabilities"],
        codeOrigin,
      });
    expect(await probe("marketplace")).toEqual({ ok: true });
    expect(await probe(null)).toMatchObject({ ok: false, reason: expect.stringMatching(/^register-threw:/) });
  });

  async function failedUpdate(packageName: string, over: Partial<InstallTrustAnchor>): Promise<string[]> {
    const storeRoot = newStore();
    const old = await materialize(storeRoot, packageName, HOOKS("old"));
    const next = await materialize(storeRoot, packageName, HOOKS("new", `throw new Error("boom");`));
    anchors.resolve = async () => anchorOf(next, over);
    await hotUpdateWithDurableRollback(
      packageName,
      null,
      next.storeDir,
      {
        restoreDurableAnchor: async () => {
          anchors.resolve = async () => null;
          return { complete: true };
        },
        discardNewStoreDir: async () => {},
      },
      { storeRoot, priorDigest: old.digest },
    );
    return events();
  }

  it("a failed new version from the marketplace is torn down as first-party; the version it replaced is not imported for a teardown", async () => {
    expect(await failedUpdate(NOT_HELD, {})).toEqual(["register:new:1", "destroy:new:1"]);
  });

  it("supplied bytes are torn down without the reserved capability", async () => {
    expect(await failedUpdate(HELD, { registryUrl: null, operatorSuppliedOrigin: true })).toEqual([
      "register:new:0",
      "destroy:new:0",
    ]);
  });
});

describe("code this process already loaded", () => {
  /** Replaces the entry of a stored version by code that also tells when it is loaded. */
  const replaceEntry = (mat: Materialized) =>
    writeFile(
      path.join(mat.storeDir, "register.mjs"),
      `globalThis.__firstParty6790.push("load:replaced");\n${HOOKS("replaced")}`,
    );
  const boot = async (storeRoot: string, anchor: InstallTrustAnchor) => {
    store.__firstParty6790 = [];
    await loadRuntimePackageExtensions(storeRoot, { resolveInstallAnchors: async () => [anchor] });
    return events();
  };

  it("a superseded version that does not verify is not imported; restored at the same digest, it activates as itself", async () => {
    const storeRoot = newStore();
    const old = await materialize(storeRoot, HELD, HOOKS("old"));
    const next = await materialize(storeRoot, HELD, HOOKS("next"));
    await replaceEntry(old);
    anchors.resolve = async () => anchorOf(next, {});
    const update = await hotUpdateWithDurableRollback(
      HELD,
      null,
      next.storeDir,
      { restoreDurableAnchor: async () => ({ complete: true }), discardNewStoreDir: async () => {} },
      { storeRoot, priorDigest: old.digest },
    );
    expect(update.activated).toBe(true);
    expect(events()).toEqual(["register:next:1"]);

    const restored = await materialize(storeRoot, HELD, HOOKS("old"));
    expect(restored.storeDir).toBe(old.storeDir);
    expect(await boot(storeRoot, anchorOf(restored, {}))).toEqual(["register:old:1"]);
  });

  it("replaced files an old record vouched for stay without a proof after a reinstall, until the process ends", async () => {
    const storeRoot = newStore();
    const first = await materialize(storeRoot, HELD, HOOKS("genuine"));
    await replaceEntry(first);
    const sidecar = path.join(first.storeDir, STORE_SIDECAR_FILENAME);
    const contentHash = contentHashOfEntries(await collectFileEntries(first.storeDir, [STORE_SIDECAR_FILENAME]));
    await writeFile(sidecar, JSON.stringify({ ...JSON.parse(await readFile(sidecar, "utf8")), contentHash }));
    expect(await boot(storeRoot, anchorOf(first, { contentHash, verifiedArchive: null }))).toEqual([
      "load:replaced",
      "register:replaced:0",
    ]);

    // The reinstall puts the archive's files back and marks the record. Node still
    // answers with the module it loaded, so that module gets nothing.
    const again = await materialize(storeRoot, HELD, HOOKS("genuine"));
    expect(again.contentHash).toBe(first.contentHash);
    expect(await boot(storeRoot, anchorOf(again, {}))).toEqual(["register:replaced:0"]);
  });

  it("a genuine install without the mark is first-party after a reinstall, in the same process", async () => {
    const storeRoot = newStore();
    const first = await materialize(storeRoot, HELD, HOOKS("genuine"));
    expect(await boot(storeRoot, anchorOf(first, { verifiedArchive: null }))).toEqual(["register:genuine:0"]);
    const again = await materialize(storeRoot, HELD, HOOKS("genuine"));
    expect(await boot(storeRoot, anchorOf(again, {}))).toEqual(["register:genuine:1"]);
  });
});
