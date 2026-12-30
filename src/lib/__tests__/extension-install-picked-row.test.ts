// The host picks the row of an install before it starts the pipeline: from the
// registry it reads the version there, for an upload also the snapshot to install.
// The package has a marketplace or uploaded row over a built-in one. When the
// picked row is archived before the pipeline starts, the built-in row is the
// package's live one, and it must not take over the install.
//
// Real host function, real pipeline, real row steps; only the store of the rows,
// the package bytes and the journal are stand-ins.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { sampleConfig, sampleDeclaration, samplePackage } from "./sample-assistant-fixture";

type Row = Record<string, unknown> & { id: string };
const state = vi.hoisted(() => ({ rows: [] as Row[], archive: () => {} }));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => state.rows,
  readInstalledExtensionById: async (id: string) => state.rows.find((row) => row.id === id) ?? null,
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => {
  const write = (field: string) => async (id: string, value: unknown) => {
    state.rows.find((row) => row.id === id)![field] = value;
  };
  return {
    sourceSwitchExtension: write("source"),
    recordExtensionDependencies: write("dependencies"),
    recordExtensionWidgetAuthTokenKeys: write("widgetAuthTokenKeys"),
    recordExtensionAssistantDeclaration: write("assistantDeclaration"),
  };
});
vi.mock("@/lib/extension-store-io", () => ({ mirrorCurrentDigestBestEffort: async () => {} }));
vi.mock("@/lib/extension-package-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-package-store")>()),
  readSuppliedSnapshot: async () => {
    state.archive();
    return new Uint8Array([1, 2, 3]);
  },
}));

const DIGEST = "a".repeat(64);
const storeDir = mkdtempSync(join(tmpdir(), "picked-row-"));
writeFileSync(join(storeDir, "package.json"), JSON.stringify({ name: samplePackage, cinatra: { kind: "agent" } }));
mkdirSync(join(storeDir, "cinatra"));
writeFileSync(join(storeDir, "cinatra", "config.json"), JSON.stringify(sampleConfig));
afterAll(() => rmSync(storeDir, { recursive: true, force: true }));
const materialized = { storeDir, digest: "new-digest", integrity: "sha512-new", contentHash: "new-tree" };
vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>();
  const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
  const bytes = {
    readDependencyEdges: async () => [],
    readAssistantInstallSignals: async () => ({ declaration: sampleDeclaration, hasConnectorExecutor: false }),
  };
  return {
    ...actual,
    makeDefaultInstallPipelineDeps: async () => {
      state.archive();
      return {
        ...actual.makeTestInstallPipelineDeps(),
        ...makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url }),
        ...bytes,
        resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: "https://registry.cinatra.ai" }),
        materialize: async () => materialized,
      };
    },
    makeDefaultSuppliedInstallPipelineDeps: async () => {
      const real = await actual.makeDefaultSuppliedInstallPipelineDeps();
      const inert = actual.makeTestSuppliedInstallPipelineDeps({ treeDigest: DIGEST });
      return {
        ...real,
        ...inert,
        chooseInstallRow: real.chooseInstallRow,
        undoInstallRow: real.undoInstallRow,
        recordSuppliedProvenance: real.recordSuppliedProvenance,
        persistDependencyEdges: real.persistDependencyEdges,
        persistWidgetAuthTokenKeys: real.persistWidgetAuthTokenKeys,
        readCurrentAssistantDeclaration: real.readCurrentAssistantDeclaration,
        persistAssistantDeclaration: real.persistAssistantDeclaration,
        ...bytes,
        materializeSupplied: async () => materialized,
      };
    },
  };
});

import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const base = {
  packageName: samplePackage,
  kind: "agent",
  status: "active",
  organizationId: null,
  isDefault: true,
  dependencies: [],
  assistantDeclaration: null,
};
const builtIn = {
  ...base,
  id: "iext_built_in",
  ownerLevel: "platform",
  ownerId: "__platform__",
  version: "0.1.0",
  source: { type: "bundled", packageName: samplePackage, version: "0.1.0" },
};
const picked = (source: Record<string, unknown>) => ({
  ...base, id: "iext_picked", ownerLevel: "workspace", ownerId: "__platform__", version: "0.1.2", source,
});
const roads = {
  registry: picked({ type: "verdaccio", packageName: samplePackage, version: "0.1.2", integrity: "sha512-old" }),
  upload: picked({ type: "local", path: "x.tgz", resolvedCommitOrTreeHash: DIGEST, contentDigest: DIGEST }),
};

describe("an install works on the row the host picked", () => {
  beforeEach(() => {
    state.archive = () => {};
  });

  it.each(["registry", "upload"] as const)("%s: refuses when that row was archived, and writes no row", async (road) => {
    state.rows = [structuredClone(builtIn), structuredClone(roads[road])];
    state.archive = () => {
      state.rows[1]!.status = "archived";
    };
    const result = await runHostExtensionInstallAndActivate(samplePackage, null, "0.1.3", { ownerLevel: "workspace" });
    expect(state.rows).toEqual([builtIn, { ...roads[road], status: "archived" }]);
    expect(result).toMatchObject({ finalized: false, reason: expect.stringContaining("no longer the live row") });
  });

  it.each([["registry", [builtIn]], ["upload", []]] as const)(
    "%s: stores the declaration on that row while it is live", async (road, beneath) => {
      state.rows = [structuredClone(roads[road]), ...structuredClone(beneath)];
      const result = await runHostExtensionInstallAndActivate(samplePackage, null, "0.1.3", { ownerLevel: "workspace" });
      expect(result).toMatchObject({ finalized: true });
      expect(state.rows[0]).toMatchObject({ assistantDeclaration: sampleDeclaration });
      expect(state.rows.slice(1)).toEqual(beneath);
    },
  );

  // No reader would find the one live row of the package then: only a marketplace row wins over a built-in one.
  it("upload: refuses beside a live built-in row, before anything is written", async () => {
    state.rows = [structuredClone(builtIn), structuredClone(roads.upload)];
    const result = await runHostExtensionInstallAndActivate(samplePackage, null, "0.1.3", { ownerLevel: "workspace" });
    expect(result).toMatchObject({ finalized: false, reason: expect.stringContaining("no longer the live row") });
    expect(state.rows).toEqual([builtIn, roads.upload]);
  });
});
