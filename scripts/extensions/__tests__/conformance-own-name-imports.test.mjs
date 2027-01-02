// cinatra#7704: an import of a package's OWN name is read like a relative import. Node
// knows such a name only through the `exports` of the package.json nearest to the file,
// and the path `exports` gives is then the file that is read. Every package is made up.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { contextPortFindings, importFindings } from "../../../packages/extensions/check/src/source-rules.mjs";
import * as rules from "../lib/conformance-rules.mjs";

const NAME = "@example-org/sample";
const temps = [];
afterAll(() => {
  for (const made of temps.splice(0)) rmSync(made, { recursive: true, force: true });
});

const FILES = ["a.mjs", "b.cjs", "a b.mjs", "src/x.mjs", "src/sub/y.mjs", "nested/package.json", "nested/from.mjs"];

/** The made-up package on disk, for Node to resolve in. */
function onDisk(manifest) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "own-name-imports-")));
  temps.push(root);
  for (const rel of ["package.json", ...FILES]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), rel === "package.json" ? JSON.stringify(manifest) : rel.endsWith(".json") ? "{}" : "");
  }
  return root;
}

const ASK_IMPORT = 'import { fileURLToPath } from "node:url"; try { process.stdout.write(fileURLToPath(import.meta.resolve(process.argv[2], process.argv[1]))); } catch {}';
const ASK_REQUIRE = 'try { process.stdout.write(require("node:module").createRequire(process.argv[1]).resolve(process.argv[2])); } catch {}';

/** Where Node leads `spec` from the file `from`, as a path of the package; null where it gives none. */
function nodeLeads(root, from, spec, kind) {
  const args = kind === "require"
    ? ["-e", ASK_REQUIRE, join(root, from), spec]
    : ["--experimental-import-meta-resolve", "--input-type=module", "-e", ASK_IMPORT, pathToFileURL(join(root, from)).href, spec];
  const path = execFileSync(process.execPath, args, { encoding: "utf8", env: {} });
  return path === "" ? null : relative(root, path).split(sep).join("/");
}

describe("the package's own name, resolved as Node resolves it", () => {
  // [form of `exports`, its value, what follows the name, where `import` leads, where `require` leads, the importing file]
  it.each([
    ["a text, the root", "./a.mjs", "", "a.mjs", "a.mjs"],
    ["a text, a subpath", "./a.mjs", "/a", null, null],
    ["conditions for the root", { import: "./a.mjs", require: "./b.cjs" }, "", "a.mjs", "b.cjs"],
    ["a subpath key", { "./x": "./src/x.mjs" }, "/x", "src/x.mjs", "src/x.mjs"],
    ["a pattern key", { "./*": "./src/*.mjs" }, "/sub/y", "src/sub/y.mjs", "src/sub/y.mjs"],
    ["conditions in conditions", { ".": { node: { import: "./a.mjs", default: "./b.cjs" } } }, "", "a.mjs", "b.cjs"],
    ["a list", { ".": ["a.mjs", "./a.mjs"] }, "", "a.mjs", "a.mjs"],
    ["a target with a space", { ".": "./a b.mjs" }, "", "a b.mjs", "a b.mjs"],
    ["a target with two slashes", "./src//x.mjs", "", "src/x.mjs", "src/x.mjs"],
    ["a subpath given null", { "./*": "./src/*.mjs", "./x": null }, "/x", null, null],
    ["a subpath that is not offered", { ".": "./a.mjs" }, "/x", null, null],
    ["no exports at all", undefined, "/x", null, null],
    ["exports given null", null, "", null, null],
    ["keys of both kinds", { ".": "./a.mjs", import: "./a.mjs" }, "", null, null],
    ["a target out of the package", { ".": "../a.mjs" }, "", null, null],
    ["a file below a package.json of its own", "./a.mjs", "", null, null, "nested/from.mjs"],
  ])("%s", (_, exported, subpath, byImport, byRequire, from = "src/x.mjs") => {
    const manifest = { name: NAME, version: "0.0.1", ...(exported === undefined ? {} : { exports: exported }) };
    const root = onDisk(manifest);
    const spec = `${NAME}${subpath}`;
    expect([nodeLeads(root, from, spec, "import"), nodeLeads(root, from, spec, "require")], "Node").toEqual([byImport, byRequire]);
    expect(rules.ownNamePath, "the check reads the own name").toBeTypeOf("function");
    const files = new Set(["package.json", ...FILES]);
    const read = (conditions) => rules.ownNamePath(manifest, files, from, spec, conditions);
    expect([read(rules.NODE_IMPORT_CONDITIONS), read(rules.NODE_REQUIRE_CONDITIONS)], "the check").toEqual([byImport, byRequire]);
  });

  it("is no own name where another name only begins with it", () => {
    expect(rules.ownNamePath, "the check reads the own name").toBeTypeOf("function");
    const pkg = { name: NAME, exports: { "./*": "./src/*.mjs" } };
    const read = (spec) => rules.ownNamePath(pkg, new Set(), "src/x.mjs", spec);
    expect([read(`${NAME}-two`), read(`${NAME}-two/x`), read("./x"), read(`${NAME}/x`)]).toEqual([undefined, undefined, undefined, "src/x.mjs"]);
  });
});

describe("the rules that follow a package's own files", () => {
  const PEER = 'import { x } from "@cinatra-ai/sdk-extensions";\nexport { x };\n';
  /** The files the host peer rule names, for the server entry `text`. */
  const peers = (exported, text, files) => {
    const all = { "src/register.ts": text, ...files };
    const pkg = { name: NAME, exports: exported, cinatra: { kind: "connector", serverEntry: "./src/register.ts" } };
    return rules.hostPeerValueImportFindings(pkg, Object.keys(all), (rel) => all[rel]).map((f) => f.file);
  };

  it.each([
    ["by a pattern key", { "./*": "./src/*.ts" }, `export * from "${NAME}/deep";\n`, "src/deep.ts"],
    ["by conditions in conditions", { "./deep": { node: { import: "./src/deep.ts" } } }, `export * from "${NAME}/deep";\n`, "src/deep.ts"],
    ["by exports as a text", "./src/deep.ts", `export * from "${NAME}";\n`, "src/deep.ts"],
    ["by the require condition for require()", { "./deep": { require: "./src/deep.ts", import: "./src/clean.ts" } }, `const a = require("${NAME}/deep");\n`, "src/deep.ts"],
    ["by both where the file does both", { "./deep": { require: "./src/deep.ts", import: "./src/other.ts" } }, `import "${NAME}/deep";\nconst a = require("${NAME}/deep");\n`, "src/deep.ts src/other.ts"],
  ])("the host peer rule follows the own name %s", (_, exported, text, read) => {
    const files = { "src/deep.ts": PEER, "src/clean.ts": "export default 1;\n", "src/other.ts": PEER };
    expect(peers(exported, text, files).sort()).toEqual(read.split(" "));
  });

  it("the file name rule reads an own-name import below the server entry", () => {
    const files = {
      "package.json": JSON.stringify({ name: NAME, version: "0.0.1", exports: { "./helper": "./src/helper.ts" }, cinatra: { kind: "connector", serverEntry: "./src/register.ts" } }),
      "src/register.ts": `import "${NAME}/helper";\n`,
      "src/Helper.ts": "export default null;\n",
    };
    const { findings } = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));
    expect(findings.filter((f) => f.rule === "manifest.file-name-case").map((f) => [f.file, f.item])).toEqual([["src/Helper.ts", "src/helper.ts"]]);
  });

  it("the port rule follows a re-export by the own name, and no name that exports do not give", () => {
    const pkg = { name: NAME, exports: { "./register": "./src/register.ts", "./lifecycle": "./src/lifecycle.ts" }, cinatra: { serverEntry: "./register" } };
    const files = {
      "src/register.ts": `export * from "${NAME}/lifecycle";\nexport * from "${NAME}/gone";\nexport * from "other/gone";\n`,
      "src/lifecycle.ts": "export const destroy = (ctx) => ctx.seed;\n",
      "src/gone.ts": "export const destroy = (ctx) => ctx.seed;\n",
      "gone.ts": "export const destroy = (ctx) => ctx.seed;\n",
    };
    const tree = { isFile: (rel) => Object.hasOwn(files, rel) };
    const found = contextPortFindings(tree, pkg, (rel) => files[rel], { hostPortNames: new Set(["logger"]) });
    expect(found.map((f) => f.file)).toEqual(["src/lifecycle.ts"]);
  });

  it("the import rule takes the own name as it takes a relative path", () => {
    const files = { "src/a.ts": `import "${NAME}/dist/helper";\n`, "src/b.ts": 'import "left-pad/dist/helper";\n' };
    const found = importFindings({ name: NAME }, Object.keys(files), (rel) => files[rel], { sdkExtensionsExports: ["."], sdkUiExports: ["."] });
    expect(found.map((f) => [f.rule, f.file])).toEqual([["imports.deep-dist", "src/b.ts"]]);
  });
});
