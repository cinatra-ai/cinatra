// cinatra#8725: the rule on ports reads the start file that the loader takes, and each file the start
// file exports from as the release build finds it.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { contextPortFindings } from "../../../packages/extensions/check/src/source-rules.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const sdkRoot = fileURLToPath(new URL("../../..", import.meta.url));
const folders = [];
afterEach(() => {
  while (folders.length) rmSync(folders.pop(), { recursive: true, force: true });
});

const folderOf = (files) => {
  const dir = mkdtempSync(join(tmpdir(), "port-rule-start-file-"));
  folders.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
};

const NAME = "@example-org/made-up-connector";
const ENTRY = "src/register.ts";
const manifest = (target) => ({ name: NAME, version: "0.0.1", files: ["src"], exports: { "./register": target }, cinatra: { kind: "connector", serverEntry: "./register" } });

/** The files the rule reads: each holds a port that no host has, so each file it reads is one finding. */
const portRuleReads = (pkg, files, exportLine = "", entry = ENTRY) => {
  const tree = { isFile: (rel) => files.includes(rel) };
  const readCode = (rel) => `${rel === entry ? exportLine : ""}\nctx.seed;`;
  return contextPortFindings(tree, pkg, readCode, { hostPortNames: new Set(["logger"]) }).map((f) => f.file);
};

describe("the start file is the one the loader takes", () => {
  const files = ["register.ts", "src/types.d.ts", "src/default.ts", "src/import.ts", "src/require.ts", "src/node.ts"];

  it.each([
    ["import before require", { require: "./src/require.ts", import: "./src/import.ts" }, ["src/import.ts"]],
    ["import before default", { default: "./src/default.ts", import: "./src/import.ts" }, ["src/import.ts"]],
    ["require, not a text of another condition", { types: "./src/types.d.ts", require: "./src/require.ts" }, ["src/require.ts"]],
    ["none where no condition of the loader stands", { node: "./src/node.ts" }, []],
    ["none where a condition holds a map", { import: { default: "./src/import.ts" } }, []],
    ["none where the text does not start with ./", "src/default.ts", []],
  ])("%s", (_, target, read) => {
    expect(portRuleReads(manifest(target), files)).toEqual(read);
  });

  const gate = (target, sources) => {
    const dir = folderOf({ "package.json": JSON.stringify(manifest(target)), ...sources });
    const { blocking } = runConformanceGate({ packageDir: dir, sdkRoot, baseline: {} });
    return blocking.filter((f) => /^(?:ctx-ports|manifest\.server-entry)/.test(f.rule)).map((f) => `${f.rule} ${f.file}`);
  };
  const USES = "export const register = (ctx) => ctx.seed;\n";
  const CLEAN = "export const register = () => {};\n";

  it("the gate reports a port of the file under import", () => {
    expect(gate({ require: "./src/require.ts", import: "./src/import.ts" }, { "src/import.ts": USES, "src/require.ts": CLEAN })).toEqual([
      "ctx-ports.undocumented-access src/import.ts",
    ]);
  });

  it("the gate reports the start file, and no port, where the loader takes nothing", () => {
    expect(gate({ node: "./src/node.ts" }, { "src/node.ts": USES })).toEqual(["manifest.server-entry-unresolved package.json"]);
  });
});

/** The files the release build takes beside the start file. It rejects where it cannot build the package. */
const releaseBuildReads = async (exportLine, beside, entry = ENTRY) => {
  const sources = beside.map((rel) => [rel, rel.endsWith(".json") ? "{}\n" : "export const a = 1;\n"]);
  const dir = folderOf(Object.fromEntries([[entry, exportLine], ...sources]));
  const built = await esbuild.build({
    absWorkingDir: dir, entryPoints: [entry], bundle: true, write: false, metafile: true, format: "esm", platform: "node", logLevel: "silent",
  });
  // The build lists a file it found without the query of the name together with that query.
  const fileOf = (input) => (existsSync(join(dir, input)) ? input : input.replace(/[?#][^/]*$/, ""));
  return Object.keys(built.metafile.inputs).filter((rel) => rel !== entry).map(fileOf);
};

/** The build and the rule on one re-export: `built` is what the build takes, or null where it cannot resolve the name. */
const bothRead = async (name, beside, built, read, entry = ENTRY) => {
  const exportLine = `export * from "${name}";`;
  const build = releaseBuildReads(exportLine, beside, entry);
  if (built === null) await expect(build).rejects.toThrow(`Could not resolve "${name}"`);
  else expect(await build).toEqual(built);
  const pkg = manifest(`./${entry}`);
  const tree = [entry, ...beside];
  expect(portRuleReads(pkg, tree, exportLine, entry)).toEqual([entry, ...read]);
};

describe("a file the start file exports from is found as the release build finds it", () => {
  it.each([
    ["the file that is named, not a source of its stem", "./a.mjs", ["src/a.mjs", "src/a.ts"], ["src/a.mjs"]],
    ["a .js file that is named", "./a.js", ["src/a.js", "src/a.ts"], ["src/a.js"]],
    ["a .jsx file that is named", "./a.jsx", ["src/a.jsx", "src/a.ts"], ["src/a.jsx"]],
    ["the .mts source of a .mjs name", "./a.mjs", ["src/a.ts", "src/a.mts"], ["src/a.mts"]],
    ["the .cts source of a .cjs name", "./a.cjs", ["src/a.ts", "src/a.cts"], ["src/a.cts"]],
    ["no .ts file for a .mjs name", "./a.mjs", ["src/a.ts"], []],
    ["no .mjs file for a .cjs name", "./a.cjs", ["src/a.mjs"], []],
    ["a name with a dot", "./a.service", ["src/a.ts", "src/a.service.ts"], ["src/a.service.ts"]],
    ["no file of its stem for a name with a dot", "./a.service", ["src/a.ts"], []],
    ["no folder of its stem for a name with an ending", "./a.js", ["src/a/index.ts"], []],
    [".tsx before .ts", "./a", ["src/a.ts", "src/a.tsx"], ["src/a.tsx"]],
    [".js before .mjs", "./a", ["src/a.mjs", "src/a.js"], ["src/a.js"]],
    ["index.tsx before index.ts", "./a", ["src/a/index.ts", "src/a/index.tsx"], ["src/a/index.tsx"]],
  ])("%s", async (_, name, beside, read) => {
    await bothRead(name, beside, read.length ? read : null, read);
  });

  it.each([
    ["a query behind the ending", "./a.mjs?v=1", ["src/a.mjs", "src/a.ts"], ["src/a.mjs"]],
    ["a fragment behind the ending", "./a.mjs#x", ["src/a.mjs", "src/a.ts"], ["src/a.mjs"]],
    ["a query behind a .js name", "./a.js?v=1", ["src/a.js", "src/a.ts"], ["src/a.js"]],
    ["a query behind a .mjs name of a .mts source", "./a.mjs?v=1", ["src/a.ts", "src/a.mts"], ["src/a.mts"]],
    ["a query behind a name without ending", "./a?v=1", ["src/a.ts", "src/a.tsx"], ["src/a.tsx"]],
    ["a fragment behind a name without ending", "./a#x", ["src/a.ts"], ["src/a.ts"]],
    ["a query behind a folder", "./lib?v=1", ["src/lib/index.ts"], ["src/lib/index.ts"]],
    ["the file that has ? in its name", "./a?x", ["src/a.ts", "src/a?x.ts", "src/a?x.tsx"], ["src/a?x.tsx"]],
    ["the file that has # in its name", "./a#x", ["src/a.ts", "src/a#x.ts", "src/a#x.tsx"], ["src/a#x.tsx"]],
    ["the name is cut at the first of # and ?", "./a#x?y", ["src/a.ts", "src/a#x.ts"], ["src/a.ts"]],
    ["no .ts file for a .mjs name behind a query", "./a.mjs?v=1", ["src/a.ts"], []],
  ])("%s", async (_, name, beside, read) => {
    await bothRead(name, beside, read.length ? read : null, read);
  });

  it("the query is cut from the written name, not from the folder of the start file", async () => {
    await bothRead("./c?v=1", ["src/a#b/c.ts"], ["src/a#b/c.ts"], ["src/a#b/c.ts"], "src/a#b/register.ts");
  });

  it.each([
    ["a data file that is named", "./a.json", ["src/a.json", "src/a.ts"], ["src/a.json"]],
    ["a data file named behind a query", "./a.json?v=1", ["src/a.json", "src/a.ts"], ["src/a.json"]],
    ["a data file that has # in its name", "./a#b.json", ["src/a#b.json", "src/a#b.ts", "src/a.ts"], ["src/a#b.json"]],
  ])("no port is read of %s", async (_, name, beside, built) => {
    await bothRead(name, beside, built, []);
  });
});
