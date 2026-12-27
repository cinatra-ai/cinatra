// The resolution road of every extension specifier the generated maps import
// (cinatra#5367). The extension generator writes one tsconfig path alias per
// such specifier into src/lib/generated/artifact-renderer-aliases.json
// (extensionImportPaths), and the build configuration merges them into
// tsconfig.json, so config/build-config.manifest.json names no extension
// package. The rule cases run on made-up packages, so no shipped one is named.

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  emitArtifactRendererAliases,
  extensionImportAliasEntries,
  resolveExtensionImportTarget,
} from "../generate-extension-manifest.mjs";
import { keepGeneratedPlaces, renderTsconfig, withGeneratedTsconfigPaths } from "../../config/generate-build-config.mjs";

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

describe("a declaration file is never the target of a runtime import", () => {
  const dir = join("extensions", "example-org", "typed-connector");
  /** The resolver's answer for the package root, with `exports["."]` = entry and the listed files on disk. */
  function rootTarget(entry, files) {
    const root = mkdtempSync(join(tmpdir(), "extension-import-types-"));
    try {
      for (const rel of files) {
        mkdirSync(dirname(join(root, dir, rel)), { recursive: true });
        writeFileSync(join(root, dir, rel), "export {};\n");
      }
      writeFileSync(join(root, dir, "package.json"), JSON.stringify({ exports: { ".": entry } }));
      return resolveExtensionImportTarget(root, dir, "")?.replace("./extensions/example-org/typed-connector/", "") ?? null;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("skips a types-only exports entry and a declaration file, and takes the module beside them", () => {
    const files = ["dist/index.d.ts", "src/index.ts"];
    expect(rootTarget({ types: "./dist/index.d.ts" }, files)).toBe("src/index.ts");
    expect(rootTarget("./dist/index.d.ts", files)).toBe("src/index.ts");
    expect(rootTarget({ default: "./dist/index.d.ts" }, files)).toBe("src/index.ts");
  });

  it("resolves to nothing when only declarations exist", () => {
    expect(rootTarget({ types: "./dist/index.d.ts" }, ["dist/index.d.ts"])).toBeNull();
    expect(rootTarget("./dist/index.d.mts", ["dist/index.d.mts"])).toBeNull();
  });

  it("reads a nested condition: the module inside `import`, not its types", () => {
    const entry = { import: { types: "./dist/index.d.ts", default: "./dist/index.js" } };
    expect(rootTarget(entry, ["dist/index.d.ts", "dist/index.js", "src/index.ts"])).toBe("dist/index.js");
  });
});

/**
 * Run the whole generator on made-up packages: a copy of the scripts it imports
 * in a throwaway root (it finds its root from its own path), with the given
 * packages as the only extensions. `packages` maps a package name to
 * `{ manifest, files }`; the first package is the declared system set.
 */
function generateFor(packages) {
  const root = mkdtempSync(join(tmpdir(), "extension-manifest-run-"));
  try {
    const noTests = { recursive: true, filter: (src) => !src.endsWith("__tests__") };
    for (const rel of ["scripts/extensions", "scripts/audit", "packages/connectors-catalog/src", "packages/extensions/check/src"]) {
      // A tree from before the package of the rules holds no folder of it.
      if (existsSync(join(REPO_ROOT, rel))) cpSync(join(REPO_ROOT, rel), join(root, rel), noTests);
    }
    symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
    // No path alias in core stands behind any made-up package.
    writeFileSync(join(root, "tsconfig.json"), '{\n  "compilerOptions": {\n    "paths": {\n    }\n  }\n}\n');
    const names = Object.keys(packages);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "made-up-host", cinatra: { extensions: names, systemExtensions: [names[0]] } }),
    );
    for (const [name, { manifest, files }] of Object.entries(packages)) {
      const dir = join(root, "extensions", ...name.slice(1).split("/"));
      const all = { "package.json": JSON.stringify({ name, version: "0.0.1", ...manifest }), ...files };
      for (const [rel, text] of Object.entries(all)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
    }
    const run = spawnSync("node", [join(root, "scripts/extensions/generate-extension-manifest.mjs")], {
      cwd: root,
      encoding: "utf8",
    });
    const output = `${run.stdout}${run.stderr}`;
    const written =
      run.status === 0
        ? JSON.parse(readFileSync(join(root, "src/lib/generated/artifact-renderer-aliases.json"), "utf8"))
        : null;
    const server = run.status === 0 ? readFileSync(join(root, "src/lib/generated/extensions.server.ts"), "utf8") : "";
    return { status: run.status, output, written, server };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("emits the callback and chat path only on the widget entry that declares them", () => {
  const connectCallback = { path: "/answer", query: { action: "example_connect_callback" } };
  function connector(site, facts) {
    return {
      manifest: {
        exports: { "./widget-chat-tool": "./src/widget-chat-tool.ts" },
        cinatra: {
          kind: "connector",
          widgetStream: {
            agentSlug: `${site}-editor`,
            label: "Example site",
            subjectNoun: "page",
            skillCapability: `widget-chat.${site}-editor`,
            contextFields: [{ key: "pageId", maxLength: 32 }],
            auth: { instancesConfigKey: site, tokenConfigKey: `${site}_widget_auth`, requiredInstanceFields: ["id"] },
            ...facts,
          },
        },
      },
      files: { "src/widget-chat-tool.ts": "export function createExampleWidgetChatTool() {}\n" },
    };
  }
  const { status, output, server } = generateFor({
    "@example/site-connector": connector("examplesite", { connectCallback, remoteChatPath: "/" }),
    "@example/other-connector": connector("other", {}),
  });
  expect(status, output).toBe(0);
  const entry = (slug) => server.split("\n").find((line) => line.startsWith(`  "${slug}": { resolution:`));
  const declared = entry("examplesite-editor");
  expect(declared).toContain(`"connectCallback":${JSON.stringify(connectCallback)}`);
  expect(declared).toContain('"remoteChatPath":"/"');
  const omitted = entry("other-editor");
  expect(omitted).toBeDefined();
  expect(omitted).not.toMatch(/connectCallback|remoteChatPath/);
});

describe("a factory check reads the module the generated alias loads", () => {
  const NAME = "@example-org/made-up-connector";
  const ELSEWHERE = "src/elsewhere.ts";
  // Each surface: the subpath the map imports, the declared or conventional
  // file, the source with the factory, and the manifest fields that declare it.
  const SURFACES = {
    webhook: {
      subpath: "src/webhooks/post",
      file: "src/webhooks/post.ts",
      source: "export function createPostHandler() {}\n",
      cinatra: { webhooks: { hooks: [{ id: "post", handler: "./src/webhooks/post", factory: "createPostHandler" }] } },
    },
    stream: {
      subpath: "src/streams/run",
      file: "src/streams/run.ts",
      source: "export function createRunHandler() {}\n",
      cinatra: {
        streams: { streams: [{ streamSlug: "run", label: "Run", handler: "./src/streams/run", factory: "createRunHandler" }] },
      },
    },
    "MCP module": {
      subpath: "mcp-module",
      file: "src/mcp/module.ts",
      source: "export function createMadeUpModule() {}\n",
      cinatra: {},
    },
    toolbox: {
      subpath: "mcp-toolbox",
      file: "src/mcp/toolbox.ts",
      source: "export function createMadeUpExternalMcpToolbox() {}\n",
      cinatra: { providesExternalMcpToolbox: true },
    },
  };
  /** One connector with the surface, whose exports map the subpath to `target`; `elsewhere` is that other module's source. */
  const generateSurface = ({ subpath, file, source, cinatra }, target, elsewhere = "export {};\n") =>
    generateFor({
      [NAME]: {
        manifest: { cinatra: { kind: "connector", ...cinatra }, exports: { [`./${subpath}`]: `./${target}` } },
        files: { [file]: source, [ELSEWHERE]: elsewhere },
      },
    });

  it.each(Object.keys(SURFACES))("%s: refuses an exports entry that names a module without the factory", (surface) => {
    const { status, output } = generateSurface(SURFACES[surface], ELSEWHERE);
    expect(output).toMatch(/src\/elsewhere\.ts"? (but )?exports no/);
    expect(status).toBe(1);
  });

  it.each(Object.keys(SURFACES))("%s: accepts an exports entry that names a module with the factory", (surface) => {
    const { subpath, source } = SURFACES[surface];
    const { written, output } = generateSurface(SURFACES[surface], ELSEWHERE, source);
    expect(written?.extensionImportPaths ?? [], output).toContainEqual({ alias: `${NAME}/${subpath}`, file: ELSEWHERE });
  });

  // A widgetStream declaration is data only (cinatra#4530): the host imports no
  // module of the connector for it.
  it("a widgetStream declaration yields no widget-chat-tool alias, and that module is not read", () => {
    const surface = {
      subpath: "widget-chat-tool",
      file: "src/widget-chat-tool.ts",
      source: "export function createMadeUpWidgetChatTool() {}\n",
      cinatra: {
        widgetStream: {
          agentSlug: "made-up",
          label: "Made up",
          subjectNoun: "page",
          skillCapability: "made-up",
          contextFields: [{ key: "url", maxLength: 10 }],
          auth: { tokenConfigKey: "token", instancesConfigKey: "instances", requiredInstanceFields: [] },
        },
      },
    };
    // The module with the factory, then an exports entry that names a module
    // without one, which a generator that read it would refuse.
    for (const target of [surface.file, ELSEWHERE]) {
      const { status, output, written } = generateSurface(surface, target);
      expect(status, output).toBe(0);
      const aliases = [...written.tsconfigPaths, ...written.extensionImportPaths].map((e) => e.alias);
      expect(aliases).not.toContain(`${NAME}/${surface.subpath}`);
    }
  });

  it("primitive handlers: a loaded module without the factory is no entry of that map", () => {
    const surface = {
      subpath: "mcp-handlers",
      file: "src/mcp/handlers.ts",
      source: "export function createMadeUpPrimitiveHandlers() {}\n",
      cinatra: {},
    };
    const aliases = (r) => (r.written?.extensionImportPaths ?? []).map((e) => e.alias);
    expect(aliases(generateSurface(surface, surface.file))).toContain(`${NAME}/mcp-handlers`);
    expect(aliases(generateSurface(surface, ELSEWHERE))).not.toContain(`${NAME}/mcp-handlers`);
  });
});

describe("an artifact pack that declares its displays needs no line in core", () => {
  // red-first-pin: the generator writes the alias of its detail and preview entries, and tsconfig.json gets both
  it("the generator writes the alias of its detail and preview entries, and tsconfig.json gets both", () => {
    const name = "@example-org/made-up-artifact";
    const entry = (which) => `./src/renderers/${which}`;
    const { written, output } = generateFor({
      [name]: {
        manifest: {
          cinatra: {
            kind: "artifact",
            artifact: {
              accepts: { mime: ["application/json"] },
              ui: { abiVersion: 1, renderers: { detail: { entry: entry("detail") }, preview: { entry: entry("preview") } } },
            },
          },
          exports: { [entry("detail")]: "./src/renderers/detail.tsx", [entry("preview")]: "./src/renderers/preview.tsx" },
        },
        files: { "src/renderers/detail.tsx": "export {};\n", "src/renderers/preview.tsx": "export {};\n" },
      },
    });
    const wanted = ["detail", "preview"].map((which) => ({
      alias: `${name}/src/renderers/${which}`,
      target: `./extensions/example-org/made-up-artifact/src/renderers/${which}.tsx`,
    }));
    expect(written?.tsconfigPaths, output).toEqual(wanted);
    const tsconfig = '{\n  "compilerOptions": {\n    "paths": {\n    }\n  }\n}\n';
    const hand = { tsconfigPaths: [], nextServerExternalPackages: [], nextTranspilePackages: [] };
    const paths = JSON.parse(renderTsconfig(tsconfig, withGeneratedTsconfigPaths(hand, written))).compilerOptions.paths;
    for (const { alias, target } of wanted) expect(paths[alias], alias).toEqual([target]);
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
    const root = madeUpTree();
    try {
      const files = [["/gen/x.ts", 'import("@example-org/made-up-connector/settings-page")']];
      expect(() => extensionImportAliasEntries(files, RECORDS, { repoRoot: root })).toThrow(/does not resolve to a file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes them as extensionImportPaths beside the artifact renderers' tsconfigPaths", () => {
    const paths = [{ alias: "@example-org/made-up-agent/src/renderers/pick", target: "./extensions/example-org/made-up-agent/src/renderers/pick.tsx" }];
    const written = JSON.parse(emitArtifactRendererAliases([], paths));
    expect(written.tsconfigPaths).toEqual([]);
    // The alias names the package, so the line holds only the file inside it.
    expect(written.extensionImportPaths).toEqual([{ alias: paths[0].alias, file: "src/renderers/pick.tsx" }]);
    const elsewhere = [{ alias: paths[0].alias, target: "./extensions/example-org/other-agent/src/renderers/pick.tsx" }];
    expect(() => emitArtifactRendererAliases([], elsewhere)).toThrow(/not a file in its package's directory/);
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
  const pickLine = { alias: pick.alias, file: "src/renderers/pick.tsx" };

  it("adds them like the renderer aliases, without a hand-written line", () => {
    const merged = withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [], extensionImportPaths: [pickLine] });
    expect(merged.tsconfigPaths).toEqual([pick, manifest.tsconfigPaths[0]]);
  });

  it("refuses an alias both lists carry, and a list that is not an array", () => {
    expect(() => withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [pick], extensionImportPaths: [pickLine] })).toThrow(
      /duplicate alias/,
    );
    expect(() => withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [], extensionImportPaths: {} })).toThrow(
      /extensionImportPaths must be an array/,
    );
  });

  it("refuses a line without a file or without a scoped alias", () => {
    for (const line of [{ alias: pick.alias }, { alias: "unscoped", file: "src/index.ts" }]) {
      expect(() => withGeneratedTsconfigPaths(manifest, { tsconfigPaths: [], extensionImportPaths: [line] })).toThrow(
        /needs a scoped alias and a file/,
      );
    }
  });

  it("keeps a generated alias where tsconfig.json lists it, puts a new one in, and drops a gone one", () => {
    const hand = ["@example-org/one", "@example-org/two", "@example-org/three"].map((alias) => ({ alias, target: "./x.ts" }));
    const line = (alias) => ({ alias, file: "src/index.ts" });
    const merged = withGeneratedTsconfigPaths(
      { ...manifest, tsconfigPaths: hand },
      { tsconfigPaths: [], extensionImportPaths: [line("@example-org/a"), line("@example-org/b"), line("@example-org/new")] },
    );
    const order = (current) => keepGeneratedPlaces(merged, current).map((e) => e.alias);
    const written = order(["@example-org/one", "@example-org/b", "@example-org/gone", "@example-org/a", "@example-org/two", "@example-org/three"]);
    expect(written).toEqual([
      "@example-org/one",
      "@example-org/b",
      "@example-org/a",
      "@example-org/two",
      "@example-org/new",
      "@example-org/three",
    ]);
    // Writing the file again changes nothing, and the hand-kept order is the manifest's.
    expect(order(written)).toEqual(written);
    expect(order(["@example-org/three", "@example-org/two", "@example-org/one"]).filter((a) => hand.some((h) => h.alias === a))).toEqual(
      hand.map((h) => h.alias),
    );
  });
});
