// The host's install function says what the installed files declare about their assistant, and
// the dispatcher records it later (cinatra#1927). The pipeline itself writes no declaration.
//
// Real host function, real pipeline, real reader of the package's files, real record steps,
// from the registry and for an upload; the store of the records, the download of the package
// and the journal are stand-ins.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { sampleConfig, sampleDeclaration, samplePackage } from "./sample-assistant-fixture";

type Row = Record<string, unknown> & { id: string };
const state = vi.hoisted(() => ({ rows: [] as Row[], journal: [] as string[], unreadableForTheReader: "" }));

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
/** Writes the installed files anew. `null` in place of a file's text: a directory, so that reading it fails. */
const installedFiles = (files: Record<string, string | null>) => {
  rmSync(storeDir, { recursive: true, force: true });
  mkdirSync(join(storeDir, "cinatra"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    if (text === null) mkdirSync(join(storeDir, name));
    else writeFileSync(join(storeDir, name), text);
  }
};
const manifest = JSON.stringify({ name: samplePackage, files: ["cinatra"], cinatra: { kind: "agent" } });
const assistantFiles = { "package.json": manifest, "cinatra/config.json": JSON.stringify(sampleConfig) };
const plainAgentFiles = { "package.json": manifest, "cinatra/oas.json": "{}" };
afterAll(() => rmSync(storeDir, { recursive: true, force: true }));
const materialized = { storeDir, digest: "new-files", integrity: "sha512-new", contentHash: "new-tree" };

vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>();
  const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
  const read = (await actual.makeDefaultInstallPipelineDeps()).readAssistantInstallSignals!;
  const bytes = {
    readDependencyEdges: async () => [],
    // The reader as the product wires it. A test can make one file unreadable for as long as it reads, not longer.
    readAssistantInstallSignals: async (dir: string, installedAs?: string) => {
      const file = state.unreadableForTheReader && join(dir, state.unreadableForTheReader);
      if (!file) return read(dir, installedAs);
      renameSync(file, `${file}.aside`);
      mkdirSync(file);
      try {
        return await read(dir, installedAs);
      } finally {
        rmSync(file, { recursive: true });
        renameSync(`${file}.aside`, file);
      }
    },
    beginInstallOp: async (...args: Parameters<ReturnType<typeof actual.makeTestInstallPipelineDeps>["beginInstallOp"]>) => {
      state.journal.push("begun");
      return actual.makeTestInstallPipelineDeps().beginInstallOp(...args);
    },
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
    state.journal = [];
    state.unreadableForTheReader = "";
    installedFiles(assistantFiles);
  });

  it.each([
    ["an assistant", sampleDeclaration, assistantFiles],
    ["an assistant whose manifest names no kind", sampleDeclaration,
      { ...assistantFiles, "package.json": JSON.stringify({ name: samplePackage, files: ["cinatra"], cinatra: {} }) }],
    ["a plain agent", null, { ...plainAgentFiles, "cinatra/config.json": JSON.stringify({ formatVersion: 1 }) }],
    ["an agent without a configuration file", null, plainAgentFiles],
  ])(
    "%s: answers with the declaration and the digest of the installed files, and leaves the declaration on the record as it was",
    async (_name, declaration, files) => {
      installedFiles(files);
      const result = await install();
      expect(result).toMatchObject({ finalized: true, assistant: { activeDigest: "new-files", declaration } });
      expect(state.journal).toEqual(["begun"]);
      // The digest is on the record: the dispatcher's write of the declaration asks for it.
      expect(state.rows).toEqual([
        expect.objectContaining({
          assistantDeclaration: "as it was", source: expect.objectContaining({ activeDigest: "new-files" }),
        }),
      ]);
    },
  );

  // A file that was not read says nothing about what the package declares.
  it.each([
    ["the package's manifest cannot be read", { ...assistantFiles, "package.json": null }, "package.json"],
    ["the package's manifest is missing", { "cinatra/config.json": assistantFiles["cinatra/config.json"] }, "package.json"],
    ["the package's manifest is not valid JSON", { ...assistantFiles, "package.json": "{" }, "package.json"],
    ["the configuration file cannot be read", { ...assistantFiles, "cinatra/config.json": null }, "cinatra/config.json"],
    ["the configuration file is not valid JSON", { ...assistantFiles, "cinatra/config.json": "{" }, "cinatra/config.json"],
  ])("refuses the package before anything is written when %s", async (_name, files, named) => {
    installedFiles(files);
    const before = structuredClone(state.rows);
    const result = await install();
    expect(result).toMatchObject({ finalized: false, reason: expect.stringContaining(named) });
    expect(result).not.toHaveProperty("assistant");
    expect(state.journal).toEqual([]);
    expect(state.rows).toEqual(before);
  });

  // The kind a package is installed as decides: a skill is no assistant, so its
  // configuration file is not read for one.
  it.each([
    ["installs", "a skill", "skill", true],
    ["refuses", "an agent", "agent", false],
  ])("%s a package installed as %s whose manifest names no kind and whose configuration file cannot be read", async (_does, _name, kind, installs) => {
    installedFiles({ "package.json": JSON.stringify({ name: samplePackage, files: ["cinatra"], cinatra: {} }), "cinatra/config.json": null });
    state.rows[0]!.kind = kind;
    const result = await install();
    expect(result.finalized, result.reason).toBe(installs);
    expect(state.journal).toEqual(installs ? ["begun"] : []);
    expect(result).not.toHaveProperty("assistant");
  });

  it.each(["package.json", "cinatra/config.json"])(
    "refuses the package before anything is written when only the reader of the declaration could not read %s",
    async (file) => {
      state.unreadableForTheReader = file;
      const before = structuredClone(state.rows);
      const result = await install();
      expect(result).toMatchObject({ finalized: false, reason: expect.stringContaining(file) });
      expect(result).not.toHaveProperty("assistant");
      expect(state.journal).toEqual([]);
      expect(state.rows).toEqual(before);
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
