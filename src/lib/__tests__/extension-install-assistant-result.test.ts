// The host's install function says what the installed files declare about their assistant, and
// the dispatcher records it later (cinatra#1927). The pipeline itself writes no declaration.
//
// Real host function, real pipeline, real record steps, from the registry and for an upload;
// the store of the records, the package bytes and the journal are stand-ins.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { sampleConfig, sampleDeclaration, samplePackage } from "./sample-assistant-fixture";

type Row = Record<string, unknown> & { id: string };
const state = vi.hoisted(() => ({ rows: [] as Row[], declaration: null as unknown }));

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
  readSuppliedSnapshot: async () => new Uint8Array([1, 2, 3]),
}));

const DIGEST = "a".repeat(64);
const storeDir = mkdtempSync(join(tmpdir(), "assistant-result-"));
mkdirSync(join(storeDir, "cinatra"));
writeFileSync(join(storeDir, "package.json"), JSON.stringify({ name: samplePackage, cinatra: { kind: "agent" } }));
writeFileSync(join(storeDir, "cinatra", "config.json"), JSON.stringify(sampleConfig));
afterAll(() => rmSync(storeDir, { recursive: true, force: true }));
const materialized = { storeDir, digest: "new-files", integrity: "sha512-new", contentHash: "new-tree" };

vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>();
  const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
  const bytes = {
    readDependencyEdges: async () => [],
    readAssistantInstallSignals: async () => ({ declaration: state.declaration, hasConnectorExecutor: false }),
  };
  return {
    ...actual,
    makeDefaultInstallPipelineDeps: async () => ({
      ...actual.makeTestInstallPipelineDeps(),
      ...makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url }),
      ...bytes,
      resolveIntegrity: async () => ({ integrity: "sha512-new", registryUrl: "https://registry.cinatra.ai" }),
      materialize: async () => materialized,
    }),
    makeDefaultSuppliedInstallPipelineDeps: async () => {
      const real = await actual.makeDefaultSuppliedInstallPipelineDeps();
      return {
        ...real,
        ...actual.makeTestSuppliedInstallPipelineDeps({ treeDigest: DIGEST }),
        recordSuppliedProvenance: real.recordSuppliedProvenance,
        persistDependencyEdges: real.persistDependencyEdges,
        persistWidgetAuthTokenKeys: real.persistWidgetAuthTokenKeys,
        ...bytes,
        materializeSupplied: async () => materialized,
      };
    },
  };
});

import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const sources = {
  registry: { type: "verdaccio", packageName: samplePackage, version: "0.1.2", integrity: "sha512-old" },
  upload: { type: "local", path: "x.tgz", resolvedCommitOrTreeHash: DIGEST, contentDigest: DIGEST },
};
const row = (road: keyof typeof sources) => ({
  id: "iext_row", packageName: samplePackage, kind: "agent", status: "active", organizationId: null, isDefault: true,
  ownerLevel: "workspace", ownerId: "__platform__", version: "0.1.2", source: sources[road], dependencies: [],
  assistantDeclaration: "as it was",
});
const install = () => runHostExtensionInstallAndActivate(samplePackage, null, "0.1.3", { ownerLevel: "workspace" });

describe.each(["registry", "upload"] as const)("%s", (road) => {
  beforeEach(() => {
    state.rows = [structuredClone(row(road))];
    state.declaration = sampleDeclaration;
  });

  it.each([["an assistant", sampleDeclaration], ["a plain agent", null]])(
    "%s: answers with the declaration and the installed files, and records neither", async (_name, declaration) => {
      state.declaration = declaration;
      const result = await install();
      expect(result).toMatchObject({ finalized: true, assistant: { activeDigest: "new-files", declaration } });
      // The dispatcher's write asks for these files on the record.
      expect(state.rows).toEqual([
        expect.objectContaining({
          assistantDeclaration: "as it was", source: expect.objectContaining({ activeDigest: "new-files" }),
        }),
      ]);
    },
  );

  it("says nothing about an assistant when the package is refused", async () => {
    state.rows[0]!.organizationId = "org-1";
    const result = await runHostExtensionInstallAndActivate(samplePackage, "org-1", "0.1.3");
    expect(result).toMatchObject({ finalized: false, reason: expect.stringContaining("platform") });
    expect(result).not.toHaveProperty("assistant");
    expect(state.rows[0]).toMatchObject({ assistantDeclaration: "as it was" });
  });
});
