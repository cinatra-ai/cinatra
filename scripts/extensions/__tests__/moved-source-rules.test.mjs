// cinatra#7012: the rules over a package's source text live in the check package. These cases state
// their findings in full; what the gate makes of them stands in conformance-gate.test.mjs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { ruleNamesInCode } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
// Loaded inside the tests, so that this file also loads in a tree where the rules have not moved.
const moved = () => import("../../../packages/extensions/check/src/source-rules.mjs");

const RULES = {
  sdkExtensionsExports: [".", "./runtime"],
  sdkUiExports: ["."],
  hostDesignPrimitivesModule: "@cinatra-ai/design-primitives",
  hostDashboardCompositionModule: "@cinatra-ai/dashboards/composition",
  hostPortNames: new Set(["logger", "settings"]),
};
const pkg = { name: "@cinatra-ai/plum", exports: { "./register": "./src/register.ts" }, cinatra: { serverEntry: "./register" } };
const reader = (files) => (rel) => files[rel];
const tree = (files) => ({ isFile: (rel) => Object.hasOwn(files, rel) });

it("the suite gate reads the names of these rules in the checkout, and the gate defines none of them", () => {
  const { names, reason } = readSharedRules({ repoRoot, sha: "HEAD" });
  const file = "scripts/extensions/conformance-gate.mjs";
  const kept = ruleNamesInCode(file, readFileSync(join(repoRoot, file), "utf8"));
  for (const rule of [
    "imports.core-internal", "imports.deep-dist", "imports.undeclared-sdk-subpath", "imports.non-sdk-first-party",
    "ctx-ports.undocumented-access", "fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access",
  ]) {
    expect(names, reason).toContain(rule);
    expect(kept).not.toContain(rule);
  }
});

const FIRST_PARTY = 'the only first-party package(s) an extension may depend on are @cinatra-ai/sdk-extensions and @cinatra-ai/sdk-ui (and the host-served modules "@cinatra-ai/design-primitives" and "@cinatra-ai/dashboards/composition", exactly).';
it.each([
  ["a path of core", 'import { a, type B } from "@/lib/a";', "imports.core-internal", 'imports core-internal path "@/lib/a" — extensions may only reach the host through register(ctx) ports.'],
  ["a path of core for its effect", 'import "@/lib/a";', "imports.core-internal", 'imports core-internal path "@/lib/a" — extensions may only reach the host through register(ctx) ports.'],
  ["a built file of a package", 'export * from "react/dist/a";', "imports.deep-dist", 'imports a deep "dist/" path ("react/dist/a") — only a package\'s declared subpath exports are a stable contract.'],
  ["an SDK path that is not exported", 'const a = require("@cinatra-ai/sdk-extensions/other");', "imports.undeclared-sdk-subpath", 'imports "@cinatra-ai/sdk-extensions/other" — not one of @cinatra-ai/sdk-extensions\'s declared exports (., ./runtime).'],
  ["an SDK UI path that is not exported", 'import * as a from "@cinatra-ai/sdk-ui/other";', "imports.undeclared-sdk-subpath", 'imports "@cinatra-ai/sdk-ui/other" — not one of @cinatra-ai/sdk-ui\'s declared exports (.).'],
  ["another package of the vendor", 'const a = await import("@cinatra-ai/pear");', "imports.non-sdk-first-party", `imports "@cinatra-ai/pear" — ${FIRST_PARTY}`],
  ["a path of a module the host serves", 'import a from "@cinatra-ai/design-primitives/a";', "imports.non-sdk-first-party", `imports "@cinatra-ai/design-primitives/a" — ${FIRST_PARTY}`],
])("an import is a finding: %s", async (_, code, rule, detail) => {
  const { importFindings } = await moved();
  expect(importFindings(pkg, ["src/a.ts"], reader({ "src/a.ts": code }), RULES)).toEqual([{ rule, file: "src/a.ts", detail }]);
});

it("an import the package may make is none, and each file is read for itself", async () => {
  const { importFindings } = await moved();
  const allowed = [
    "./a", "../dist/a", "/a", "node:fs", "react", "@cinatra-ai/plum", "@cinatra-ai/plum/a", "@cinatra-ai/sdk-extensions", "@cinatra-ai/sdk-extensions/runtime",
    "@cinatra-ai/sdk-ui", "@cinatra-ai/design-primitives", "@cinatra-ai/dashboards/composition",
  ].map((name) => `import a from "${name}";`).join("\n");
  const files = { "src/a.ts": allowed, "src/b.ts": 'import a from "@/b";', "src/c.ts": 'import a from "@/c";', "src/d.ts": 'import a from "@/d";' };
  expect(importFindings(pkg, ["src/a.ts", "src/c.ts", "src/b.ts"], reader(files), RULES).map((f) => f.file)).toEqual(["src/c.ts", "src/b.ts"]);
});

const portFinding = (file, name) => ({
  rule: "ctx-ports.undocumented-access", file,
  detail: `ctx.${name} is not one of the documented host ports (logger, settings) — register(ctx) may only use documented ports.`,
});
it("a port that is not documented is one finding per file, in the start file and what it exports from beside it", async () => {
  const { contextPortFindings } = await moved();
  const files = {
    "src/register.ts": 'export { bootstrap } from "./boot.js";\nexport * from "../lib/end";\nctx.logger.a; ctx.abiVersion; ctx.packageName; ctx.seed; ctx.seed;',
    "src/boot.ts": "ctx.seed; ctx.settings;", "lib/end/index.ts": "ctx.leaf;", "src/other.ts": "ctx.other;",
  };
  expect(contextPortFindings(tree(files), pkg, reader(files), RULES)).toEqual([
    portFinding("src/register.ts", "seed"), portFinding("src/boot.ts", "seed"), portFinding("lib/end/index.ts", "leaf"),
  ]);
});

const at = (exports, serverEntry = "./register") => ({ ...pkg, exports, cinatra: { serverEntry } });
it.each([
  ["a built name for a source file", at({ "./register": "./src/register.js" }), "src/register.ts"],
  ["the default of the conditions", at({ "./register": { types: "./src/a.d.ts", default: "./src/register.ts" } }), "src/register.ts"],
  ["the first text of the conditions", at({ "./register": { node: {}, import: "./src/register.ts" } }), "src/register.ts"],
  ["a path without exports", at(undefined, "./src/register"), "src/register.ts"],
  ["a path beside exports of another name", at({ ".": "./src/a.ts" }, "src/register"), "src/register.ts"],
  ["the index file of a folder", at(undefined, "./src/start"), "src/start/index.mjs"],
  ["a file that is not there", at({ "./register": "./src/none.ts" }), null],
  ["no start file", { ...pkg, cinatra: {} }, null],
  ["a package without a block", { name: "@cinatra-ai/plum" }, null],
])("the start file is found: %s", async (_, manifest, file) => {
  const { contextPortFindings } = await moved();
  const files = { "src/register.ts": "ctx.seed;", "src/start/index.mjs": "ctx.seed;", "src/a.ts": "ctx.other;", "src/a.d.ts": "ctx.other;" };
  expect(contextPortFindings(tree(files), manifest, reader(files), RULES)).toEqual(file ? [portFinding(file, "seed")] : []);
});

it("the file system and process.env are a finding each, but for the files the caller names", async () => {
  const { fsAndEnvFindings } = await moved();
  const both = 'import { readFileSync } from "node:fs";\nprocess.env.A;';
  const files = {
    "src/a.ts": both, "src/b.ts": both, "src/c.ts": both, "src/d.ts": 'await import("fs/promises");', "src/e.ts": "require('fs');",
    "src/f.ts": 'import a from "fs-extra"; process.environment; import b from "node:path";',
  };
  const fsAt = (file) => ({ rule: "fs-ban.direct-filesystem-access", file, detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).' });
  const envAt = (file) => ({ rule: "env-ban.direct-process-env-access", file, detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982)." });
  const allowed = { fs: new Set(["@cinatra-ai/plum:src/b.ts", "@cinatra-ai/pear:src/a.ts"]), env: new Set(["@cinatra-ai/plum:src/c.ts"]) };
  expect(fsAndEnvFindings(pkg, Object.keys(files), reader(files), allowed)).toEqual([
    fsAt("src/a.ts"), envAt("src/a.ts"), envAt("src/b.ts"), fsAt("src/c.ts"), fsAt("src/d.ts"), fsAt("src/e.ts"),
  ]);
});

it("the gate hands its two lists of files on, each for its own rule, and takes comments out first", () => {
  const dir = mkdtempSync(join(tmpdir(), "moved-source-rules-"));
  const run = (name, files) => {
    const manifest = { name, version: "0.0.1", files: ["src"], exports: { "./register": "./src/register.ts" }, cinatra: { kind: "connector", serverEntry: "./register" } };
    for (const [rel, text] of Object.entries({ "package.json": JSON.stringify(manifest), ...files })) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot: repoRoot, baseline: {} });
    return blocking.filter((f) => /^(?:imports\.(?!host)|ctx-ports|fs-ban|env-ban)/.test(f.rule)).map((f) => `${f.rule} ${f.file}`).sort();
  };
  const both = 'import { readFileSync } from "node:fs";\nexport const a = process.env.A;\n';
  const commented = '// import a from "@/a"; ctx.seed; process.env.A; import b from "node:fs";\nexport const register = () => {};\n';
  try {
    expect(run("@cinatra-ai/gemini-connector", { "src/index.ts": both, "src/register.ts": commented })).toEqual(["env-ban.direct-process-env-access src/index.ts"]);
    rmSync(join(dir, "src"), { recursive: true });
    expect(run("@cinatra-ai/nango-connector", { "src/nango.ts": both, "src/register.ts": 'import "@/a";\nexport const register = (ctx) => ctx.seed;\n' })).toEqual([
      "ctx-ports.undocumented-access src/register.ts", "fs-ban.direct-filesystem-access src/nango.ts", "imports.core-internal src/register.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
