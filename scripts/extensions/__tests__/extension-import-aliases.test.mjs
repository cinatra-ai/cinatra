// The resolution road of every extension specifier the generated maps import
// (cinatra#5367). The extension generator writes one tsconfig path alias per
// such specifier into src/lib/generated/artifact-renderer-aliases.json
// (extensionImportPaths), and the build configuration merges them into
// tsconfig.json, so config/build-config.manifest.json names no extension
// package. The rule cases run on made-up packages, so no shipped one is named.

import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  emitArtifactRendererAliases,
  extensionImportAliasEntries,
  resolveExtensionImportTarget,
} from "../generate-extension-manifest.mjs";
import { withGeneratedTsconfigPaths } from "../../config/generate-build-config.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

/** The package an import specifier names: `@scope/name`. */
const packageOf = (specifier) => /^@[^/]+\/[^/]+/.exec(specifier)?.[0] ?? null;

/** The package names the two extension locks pin. */
function pinnedPackages() {
  return new Set(
    ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"].flatMap((rel) =>
      JSON.parse(read(rel)).packages.map((p) => p.packageName),
    ),
  );
}

describe("the hand-kept build configuration", () => {
  it("names no extension package in its tsconfig paths", () => {
    // red-first-expect: ./extensions/
    const manifest = JSON.parse(read("config/build-config.manifest.json"));
    const pinned = pinnedPackages();
    const naming = manifest.tsconfigPaths
      .filter((e) => pinned.has(packageOf(e.alias)) || e.target.startsWith("./extensions/"))
      .map((e) => `${e.alias} -> ${e.target}`);
    expect(naming).toEqual([]);
  });
});

describe("the committed alias file", () => {
  it("carries an alias for every extension specifier a committed generated map imports", () => {
    // red-first-expect: extensionImportPaths
    const aliases = JSON.parse(read("src/lib/generated/artifact-renderer-aliases.json"));
    expect(Array.isArray(aliases.extensionImportPaths), "extensionImportPaths").toBe(true);
    const carried = new Set([...aliases.tsconfigPaths, ...aliases.extensionImportPaths].map((e) => e.alias));
    const pinned = pinnedPackages();
    const missing = [];
    for (const name of readdirSync(join(REPO_ROOT, "src/lib/generated"))) {
      if (!/\.(ts|tsx)$/.test(name)) continue;
      const text = read(`src/lib/generated/${name}`);
      for (const m of text.matchAll(/(?:\bimport\(\s*|\bfrom\s+)"([^"]+)"/g)) {
        if (pinned.has(packageOf(m[1])) && !carried.has(m[1])) missing.push(`${name}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

/** A made-up tree: one connector and one agent under extensions/example-org. */
function madeUpTree() {
  const root = mkdtempSync(join(tmpdir(), "extension-import-aliases-"));
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write(
    "extensions/example-org/made-up-connector/package.json",
    JSON.stringify({
      name: "@example-org/made-up-connector",
      exports: { ".": "./src/index.ts", "./mcp-module": "./src/mcp/module.ts", "./gone": "./src/gone.ts" },
    }),
  );
  write("extensions/example-org/made-up-connector/src/index.ts", "export {};\n");
  write("extensions/example-org/made-up-connector/src/mcp/module.ts", "export {};\n");
  write("extensions/example-org/made-up-connector/src/setup-page.tsx", "export {};\n");
  // An agent with a renderer component: no exports map, never in the workspace.
  write("extensions/example-org/made-up-agent/package.json", JSON.stringify({ name: "@example-org/made-up-agent" }));
  write("extensions/example-org/made-up-agent/src/renderers/pick.tsx", "export {};\n");
  write("extensions/example-org/made-up-agent/src/index.ts", "export {};\n");
  return root;
}

const RECORDS = [
  { packageName: "@example-org/made-up-connector", sourceDir: join("extensions", "example-org", "made-up-connector") },
  { packageName: "@example-org/made-up-agent", sourceDir: join("extensions", "example-org", "made-up-agent") },
];

describe("the generator resolves an extension specifier to its file", () => {
  it("takes the package's exports entry, then the subpath as a file, then under src/", () => {
    // red-first-expect: is not a function
    const root = madeUpTree();
    try {
      const [connector, agent] = RECORDS.map((r) => r.sourceDir);
      expect(resolveExtensionImportTarget(root, connector, "")).toBe(
        "./extensions/example-org/made-up-connector/src/index.ts",
      );
      expect(resolveExtensionImportTarget(root, connector, "mcp-module")).toBe(
        "./extensions/example-org/made-up-connector/src/mcp/module.ts",
      );
      expect(resolveExtensionImportTarget(root, connector, "setup-page")).toBe(
        "./extensions/example-org/made-up-connector/src/setup-page.tsx",
      );
      expect(resolveExtensionImportTarget(root, agent, "")).toBe("./extensions/example-org/made-up-agent/src/index.ts");
      expect(resolveExtensionImportTarget(root, agent, "src/renderers/pick")).toBe(
        "./extensions/example-org/made-up-agent/src/renderers/pick.tsx",
      );
      // An exports entry whose file is absent, a missing file and an escape resolve to nothing.
      expect(resolveExtensionImportTarget(root, connector, "gone")).toBeNull();
      expect(resolveExtensionImportTarget(root, connector, "settings-page")).toBeNull();
      expect(resolveExtensionImportTarget(root, connector, "../made-up-agent/src/index")).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the generator emits one alias per extension specifier its maps import", () => {
  const FILES = [
    [
      "/gen/extensions.server.ts",
      [
        'load: () => import("@example-org/made-up-connector"),',
        'load: () => import("@example-org/made-up-connector/mcp-module"),',
        'import { thing } from "@example-org/made-up-connector/mcp-module";',
        'import { other } from "@cinatra-ai/not-an-extension";',
        'import x from "./relative";',
      ].join("\n"),
    ],
    ["/gen/field-renderer-components.ts", 'load: () => import("@example-org/made-up-agent/src/renderers/pick"),'],
    ["/gen/artifact-renderers.ts", 'load: () => import("@example-org/made-up-agent/src/renderers/already")'],
    ["/gen/aliases.json", '"@example-org/made-up-connector/setup-page"'],
  ];

  it("maps each imported specifier of an extension package to its file, sorted, once", () => {
    // red-first-expect: is not a function
    const root = madeUpTree();
    try {
      const entries = extensionImportAliasEntries(FILES, RECORDS, {
        repoRoot: root,
        exclude: new Set(["@example-org/made-up-agent/src/renderers/already"]),
      });
      expect(entries).toEqual([
        {
          alias: "@example-org/made-up-agent/src/renderers/pick",
          target: "./extensions/example-org/made-up-agent/src/renderers/pick.tsx",
        },
        { alias: "@example-org/made-up-connector", target: "./extensions/example-org/made-up-connector/src/index.ts" },
        {
          alias: "@example-org/made-up-connector/mcp-module",
          target: "./extensions/example-org/made-up-connector/src/mcp/module.ts",
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a generated import that resolves to no file in its package", () => {
    // red-first-expect: is not a function
    const root = madeUpTree();
    try {
      const files = [["/gen/x.ts", 'import("@example-org/made-up-connector/settings-page")']];
      expect(() => extensionImportAliasEntries(files, RECORDS, { repoRoot: root })).toThrow(/does not resolve to a file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes them as extensionImportPaths beside the artifact renderers' tsconfigPaths", () => {
    // red-first-expect: extensionImportPaths
    const paths = [{ alias: "@example-org/made-up-agent/src/renderers/pick", target: "./extensions/example-org/made-up-agent/src/renderers/pick.tsx" }];
    const written = JSON.parse(emitArtifactRendererAliases([], paths));
    expect(written.tsconfigPaths).toEqual([]);
    expect(written.extensionImportPaths).toEqual(paths);
    expect(JSON.parse(emitArtifactRendererAliases([])).extensionImportPaths).toEqual([]);
  });
});

describe("the build configuration merges extensionImportPaths into tsconfig paths", () => {
  const manifest = {
    tsconfigPaths: [{ alias: "@example-org/core", target: "./packages/core/src/index.ts" }],
    nextServerExternalPackages: [],
    nextTranspilePackages: [],
  };
  const pick = { alias: "@example-org/made-up-agent/src/renderers/pick", target: "./extensions/example-org/made-up-agent/src/renderers/pick.tsx" };

  it("adds them like the renderer aliases, without a hand-written line", () => {
    // red-first-expect: @example-org/made-up-agent/src/renderers/pick
    const merged = withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [], extensionImportPaths: [pick] });
    expect(merged.tsconfigPaths).toEqual([pick, manifest.tsconfigPaths[0]]);
  });

  it("refuses an alias both lists carry, and a list that is not an array", () => {
    // red-first-expect: duplicate alias
    expect(() => withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [pick], extensionImportPaths: [pick] })).toThrow(
      /duplicate alias/,
    );
    expect(() => withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [], extensionImportPaths: {} })).toThrow(
      /extensionImportPaths must be an array/,
    );
  });
});
