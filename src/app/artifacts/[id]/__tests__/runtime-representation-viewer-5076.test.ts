/**
 * cinatra#5076 — a renderer admitted at RUN TIME is a representation provider for
 * the representations its own manifest declares, under the SAME arbitration as a
 * build-bundled non-system renderer, and is retired with its package.
 *
 * The package name is made up and is in no build map: the fix must hold for an
 * artifact package of any name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { representationProviderRegistry } from "@cinatra-ai/objects/artifact-renderer-registry";
import type { AdmittedClientBundleTuple } from "@cinatra-ai/sdk-extensions/artifact-client-bundle";

import { runtimeAssetRegistry } from "@/lib/artifacts/runtime-renderer-registry";
import {
  bindActivatedRepresentationProvidersForInstall,
  reconcileActivatedRepresentationProviders,
  systemRepresentationProviderSpecs,
  _resetActivatedGenerationsForTests,
  type GoverningInstallRow,
} from "@/lib/artifacts/system-artifact-renderer-registrar";
import { invalidateArtifactRenderersForPackage } from "@/lib/extension-artifact-renderers-teardown";
import { GENERATED_ARTIFACT_RENDERERS } from "@/lib/generated/artifact-renderers";
import {
  classifyLoadablePath,
  resolveRepresentationDispatch,
  _resetFirstPartySeedForTests,
} from "../renderer-resolution";

const readByNames = vi.fn<
  (names: readonly string[]) => Promise<Map<string, GoverningInstallRow[]>>
>();
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageNames: (names: readonly string[]) => readByNames(names),
}));

const ORG = "org-5076";
const PKG = "@zz-made-up/quokka-ledger-artifact";
const MIME = "application/vnd.zz-made-up.quokka-ledger+json";

function tuple(over: Partial<AdmittedClientBundleTuple> = {}): AdmittedClientBundleTuple {
  return {
    packageName: PKG,
    slot: "detail",
    digest: "b".repeat(128),
    entry: "client/detail.js",
    propsApiVersion: 1,
    sdkAbiRange: "^2.4.0",
    reactPeerRange: "^19.0.0",
    reactDomPeerRange: "^19.0.0",
    tokenModuleAbi: "1.0.0",
    ...over,
  };
}

function row(over: Partial<GoverningInstallRow> = {}): GoverningInstallRow {
  return {
    id: "install-quokka",
    kind: "artifact",
    status: "active",
    version: "1.0.0",
    organizationId: ORG,
    updatedAt: new Date("2026-11-29T10:00:00.000Z"),
    ...over,
  };
}

async function admit(representations: string[], generation = 1, over: Partial<AdmittedClientBundleTuple> = {}) {
  const res = await runtimeAssetRegistry.admitAndActivate({
    tuple: tuple(over),
    generation,
    materialize: async () => {},
    verify: async () => true,
    representations,
  });
  expect(res.ok).toBe(true);
}

beforeEach(() => {
  representationProviderRegistry._clearForTests(true);
  runtimeAssetRegistry._clearForTests();
  _resetActivatedGenerationsForTests();
  _resetFirstPartySeedForTests();
  readByNames.mockReset();
  readByNames.mockResolvedValue(new Map());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cinatra#5076 — run-time renderer as representation viewer", () => {
  it("the made-up package is not in the build map", () => {
    expect(Object.values(GENERATED_ARTIFACT_RENDERERS).some((e) => e.packageName === PKG)).toBe(false);
  });

  it("after run-time admission + install bind, the package's own MIME picks its renderer", async () => {
    expect(resolveRepresentationDispatch(ORG, MIME)).toBeNull();
    await admit([MIME]);
    expect(bindActivatedRepresentationProvidersForInstall({ packageName: PKG, row: row() })).toBe(1);

    const res = resolveRepresentationDispatch(ORG, MIME);
    expect(res).toMatchObject({ tier: "extension", packageName: PKG, pattern: MIME, slot: "detail", built: true });
    expect(classifyLoadablePath(res!.generatedKey)).toBe("runtime");
    // Another org never installed it.
    expect(resolveRepresentationDispatch("org-other", MIME)).toBeNull();
  });

  it("the per-resolve reconcile binds it when a live install row governs the org (boot road)", async () => {
    await admit([MIME]);
    readByNames.mockResolvedValue(new Map([[PKG, [row()]]]));
    const out = await reconcileActivatedRepresentationProviders(ORG);
    expect(readByNames.mock.calls[0]![0]).toContain(PKG);
    expect(out.bound).toContain(PKG);
    expect(resolveRepresentationDispatch(ORG, MIME)?.packageName).toBe(PKG);
  });

  it("after uninstall teardown the MIME no longer picks it", async () => {
    await admit([MIME]);
    bindActivatedRepresentationProvidersForInstall({ packageName: PKG, row: row() });
    expect(resolveRepresentationDispatch(ORG, MIME)?.packageName).toBe(PKG);

    invalidateArtifactRenderersForPackage(PKG);
    expect(resolveRepresentationDispatch(ORG, MIME)).toBeNull();
    // A later reconcile does not resurrect it (its declarations left with the activation).
    readByNames.mockResolvedValue(new Map([[PKG, [row()]]]));
    await reconcileActivatedRepresentationProviders(ORG);
    expect(resolveRepresentationDispatch(ORG, MIME)).toBeNull();
  });

  it("a reconcile retires it when no live install row governs the org", async () => {
    await admit([MIME]);
    bindActivatedRepresentationProvidersForInstall({ packageName: PKG, row: row() });
    readByNames.mockResolvedValue(new Map([[PKG, [row({ status: "archived" })]]]));
    const out = await reconcileActivatedRepresentationProviders(ORG);
    expect(out.retired).toContain(PKG);
    expect(resolveRepresentationDispatch(ORG, MIME)).toBeNull();
  });

  it("a superseding admission that drops the MIME retires the old binding", async () => {
    const OTHER = "application/vnd.zz-made-up.quokka-other";
    await admit([MIME, OTHER]);
    bindActivatedRepresentationProvidersForInstall({ packageName: PKG, row: row() });
    expect(resolveRepresentationDispatch(ORG, MIME)?.packageName).toBe(PKG);

    await admit([OTHER], 2, { digest: "c".repeat(128) });
    readByNames.mockResolvedValue(new Map([[PKG, [row()]]]));
    await reconcileActivatedRepresentationProviders(ORG);
    expect(resolveRepresentationDispatch(ORG, MIME)).toBeNull();
    expect(resolveRepresentationDispatch(ORG, OTHER)?.packageName).toBe(PKG);
  });

  it("a representation owned by a system base keeps its owner; wildcards are refused", async () => {
    const sys = systemRepresentationProviderSpecs().find((s) => s.slot === "detail");
    expect(sys).toBeDefined();
    await admit([sys!.pattern, "application/*", "*/*", MIME]);
    expect(bindActivatedRepresentationProvidersForInstall({ packageName: PKG, row: row() })).toBe(1);

    expect(resolveRepresentationDispatch(ORG, sys!.pattern)?.packageName).toBe(sys!.packageName);
    expect(resolveRepresentationDispatch(ORG, "application/vnd.zz-unclaimed")).toBeNull();
    expect(resolveRepresentationDispatch(ORG, MIME)?.packageName).toBe(PKG);
  });

  describe("two non-system packages claiming ONE exact MIME", () => {
    // Generations are counted per (org, package), so two newly bound packages both
    // carry generation 1; the registry then orders by package name (the smaller
    // wins). There is NO "newest package wins" rule. Run-time and build-bundled
    // packages take the same bind road, so they get the same outcome.
    const PKG_A = "@zz-made-up/aardvark-ledger-artifact";
    const PKG_B = "@zz-made-up/bonobo-ledger-artifact";

    function resolvedPackage(): string | undefined {
      const res = representationProviderRegistry.resolve(ORG, MIME, "detail");
      return res?.tier === "extension" ? res.packageName : undefined;
    }

    it("run-time packages: both at generation 1, the smaller package name wins in either bind order", async () => {
      await admit([MIME], 1, { packageName: PKG_A });
      await admit([MIME], 1, { packageName: PKG_B });

      expect(bindActivatedRepresentationProvidersForInstall({ packageName: PKG_B, row: row({ id: "install-b" }) })).toBe(1);
      expect(bindActivatedRepresentationProvidersForInstall({ packageName: PKG_A, row: row({ id: "install-a" }) })).toBe(1);
      const gens = representationProviderRegistry._snapshotOrgProviders(ORG).map((d) => d.generation);
      expect(gens).toEqual([1, 1]);
      expect(resolvedPackage()).toBe(PKG_A);

      // Reverse bind order (B activated last, A first): same outcome.
      representationProviderRegistry._clearForTests();
      _resetActivatedGenerationsForTests();
      bindActivatedRepresentationProvidersForInstall({ packageName: PKG_A, row: row({ id: "install-a" }) });
      bindActivatedRepresentationProvidersForInstall({ packageName: PKG_B, row: row({ id: "install-b" }) });
      expect(resolvedPackage()).toBe(PKG_A);
    });

    it("the same two packages bound the build-bundled way (registerProvider at generation 1) resolve identically", () => {
      for (const packageName of [PKG_B, PKG_A]) {
        representationProviderRegistry.registerProvider(ORG, { packageName, pattern: MIME, slot: "detail", generation: 1 });
      }
      expect(resolvedPackage()).toBe(PKG_A);
    });
  });
});
