// The import step of the check service: an import of a library or a file that is not in the
// package. Each case is a package tarball, checked as the service checks it.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { buildServerEntryPack } from "../build-server-entry.mjs";

// Loaded so that, where the step is not there, each test fails by its own assertion.
const { checkPackage, importFindings } = await import("../../../docker/extension-check/imports.mjs").catch(() => ({}));
const { createCheckServer } = await import("../../../docker/extension-check/server.mjs");
beforeEach(() => expect(importFindings, "the service has its import step").toBeTypeOf("function"));

const scratch = [];
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), "imports-test-"));
  scratch.push(made);
  return made;
};
afterEach(() => {
  for (const made of scratch.splice(0)) rmSync(made, { recursive: true, force: true });
});

function entry(path, bytes, more = {}) {
  const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length, ...more });
  header.encode();
  return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}
const tarball = (entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const manifest = (more = {}, cinatra = {}) =>
  JSON.stringify({ name: "@example-org/sample", version: "0.1.0", cinatra: { kind: "connector", serverEntry: "./register.mjs", ...cinatra }, ...more });
const packed = (files) => tarball(Object.entries({ "package.json": manifest(), ...files }).map(([path, text]) => entry(path, Buffer.from(text))));

const TIME = 15_000;
const LIBRARY = "imports.library-not-in-package";
const FILE = "imports.file-not-in-package";
const libraryMessage = (name) => `A library that the extension needs is not in the package. Library: ${name}`;
const fileMessage = (name) => `A file named in the package is missing. File: ${name}`;
const missingLibrary = (name, line = 1, file = "register.mjs") => [LIBRARY, file, line, libraryMessage(name)];
const missingFile = (name, line = 1, file = "register.mjs") => [FILE, file, line, fileMessage(name)];

/** The findings of the step alone, as `[rule, file, line, message]`. */
async function found(files, temp = folder()) {
  const answer = await importFindings(packed(files), { timeMs: TIME, temp });
  expect(answer.state, answer.reason).toBe("checked");
  expect(readdirSync(temp).filter((name) => name.startsWith("extension-check-")), "the folder of the run is removed").toEqual([]);
  return answer.findings
    .map(({ rule, file, line, detail }) => [rule, file, line, detail])
    .sort((a, b) => a[1].localeCompare(b[1]) || (a[2] ?? 0) - (b[2] ?? 0));
}

const lib = (name, manifestMore = {}, files = { "index.js": "export default 1;" }) =>
  Object.fromEntries(
    Object.entries({ "package.json": JSON.stringify({ name, version: "1.0.0", type: "module", ...manifestMore }), ...files })
      .map(([path, text]) => [`node_modules/${name}/${path}`, text]),
  );

const own = (code) => ({ "register.mjs": 'import "./a.cjs";', "a.cjs": code });
// As a build writes them: the require of the file, and the helper of a bundled CommonJS library.
const MADE = 'import { createRequire } from "node:module";\n';
const HELPER = 'var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : x)(function(x) {\n  if (typeof require !== "undefined") return require.apply(this, arguments);\n  throw Error(\'Dynamic require of "\' + x + \'" is not supported\');\n});\n';

describe("imports of a finished package", () => {
  it.each([
    ["a missing library", { "register.mjs": '// start\nimport pad from "left-pad";' }, [missingLibrary("left-pad", 2)]],
    ["a missing subpath of a missing library", { "register.mjs": 'import "@scope/lib/sub";' }, [missingLibrary("@scope/lib/sub")]],
    ["a missing file", { "register.mjs": 'import "./lib/helper.mjs";' }, [missingFile("lib/helper.mjs")]],
    ["a folder named as a file", { "register.mjs": 'import "./lib";', "lib/index.mjs": "" }, [missingFile("lib")]],
    ["a file named without its ending", { "register.mjs": 'import "./helper";', "helper.mjs": "" }, [missingFile("helper")]],
    ["a file named with other capitals", { "register.mjs": 'import "./Helper.mjs";', "helper.mjs": "" }, [missingFile("Helper.mjs")]],
    ["an export from a missing file", { "register.mjs": 'export * from "./gone.mjs";' }, [missingFile("gone.mjs")]],
    ["a subpath that the exports of a library do not offer", { "register.mjs": 'import "lib/hidden.js";', ...lib("lib", { exports: { ".": "./index.js" } }, { "index.js": "", "hidden.js": "" }) }, [missingLibrary("lib/hidden.js")]],
    ["a file that the exports of a library name and the package lacks", { "register.mjs": 'import "lib";', ...lib("lib", { exports: "./gone.js" }) }, [missingFile("node_modules/lib/gone.js")]],
    ["an import of a shipped library", { "register.mjs": 'import "lib";', ...lib("lib", {}, { "index.js": 'import "deeper";' }) }, [missingLibrary("deeper", 1, "node_modules/lib/index.js")]],
    ["a second file", { "register.mjs": 'import "./a.mjs";', "a.mjs": '\n\nimport "left-pad";' }, [missingLibrary("left-pad", 3, "a.mjs")]],
    ["type imports", { "register.mjs": 'import "./types.ts";\n/** @type {import("in-a-comment").X} */\nexport const x = 1;', "types.ts": 'import type { A } from "only-types";\nexport type { B } from "only-types-too";\ntype C = import("typed").C;' }, []],
    ["a dynamic import with a fixed text", { "register.mjs": 'await import("left-pad");\nawait import(`./gone.mjs`);' }, [missingLibrary("left-pad"), missingFile("gone.mjs", 2)]],
    ["a name put together while the code runs", { "register.mjs": 'const n = "x";\nawait import(n);\nawait import(`./${n}.mjs`);\nawait import("./" + n);' }, []],
    ["built-in modules", { "register.mjs": 'import "fs";\nimport "node:fs/promises";\nimport "node:test";\nawait import("path");' }, []],
    ["a built-in name that only exists with node:", { "register.mjs": 'import "test";' }, [missingLibrary("test")]],
    ["libraries the application provides", { "register.mjs": ["@cinatra-ai/sdk-extensions", "@cinatra-ai/sdk-extensions/host", "@cinatra-ai/sdk-ui", "@cinatra-ai/mcp-client/x", "@cinatra-ai/design-primitives", "@cinatra-ai/sdk-dashboard/components"].map((name) => `import "${name}";`).join("\n") }, []],
    ["a subpath of a module the application serves only by its exact name", { "register.mjs": 'import "@cinatra-ai/design-primitives/button";' }, [missingLibrary("@cinatra-ai/design-primitives/button")]],
    ["a cycle", { "register.mjs": 'import "./a.mjs";', "a.mjs": 'import "./register.mjs";\nimport "./a.mjs";\nimport "left-pad";' }, [missingLibrary("left-pad", 3, "a.mjs")]],
    ["the package's own name through its exports", { "package.json": manifest({ exports: { "./register": "./register.mjs", "./a": "./a.mjs" } }, { serverEntry: "./register" }), "register.mjs": 'import "@example-org/sample/a";\nimport "@example-org/sample/b";', "a.mjs": 'import "left-pad";' }, [missingLibrary("left-pad", 1, "a.mjs"), missingLibrary("@example-org/sample/b", 2)]],
    ["a name of the imports of the package", { "package.json": manifest({ imports: { "#a": "./a.mjs" } }), "register.mjs": 'import "#a";\nimport "#b";', "a.mjs": "" }, [missingFile("#b", 2)]],
    ["a data address", { "register.mjs": 'import "data:text/javascript,export default 1";' }, []],
    ["an address that Node does not load", { "register.mjs": 'import "https://example.com/x.mjs";' }, [missingLibrary("https://example.com/x.mjs")]],
    ["a require of a missing library", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("left-pad");\nmodule.require("./gone");' }, [missingLibrary("left-pad", 1, "a.cjs"), missingFile("./gone", 2, "a.cjs")]],
    ["a require by CommonJS rules", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("./b");\nrequire("./dir");\nrequire("./data.json");\nrequire("fs");', "b.js": 'require("left-pad");', "dir/index.js": "", "data.json": '{ "a": "not code" }' }, [missingLibrary("left-pad", 1, "b.js")]],
    ["a require that a catch guards", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'try { require("optional"); } catch {}' }, []],
    ["a require in a try without a catch", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'try { require("needed"); } finally {}' }, [missingLibrary("needed", 1, "a.cjs")]],
    ["a require that is a name of the code", { "register.mjs": 'import "./a.cjs";', "a.cjs": '(function (require) { require("./inner"); })(x);\nconst f = (require) => require("y");\n{ function require() {} require("z"); }' }, []],
    ["a require made by createRequire under another name", { "register.mjs": 'import { createRequire as make } from "node:module";\nconst require = make(import.meta.url);\nrequire("left-pad");' }, [missingLibrary("left-pad", 3)]],
    ["a require made by a function named createRequire", { "register.mjs": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("left-pad");' }, [missingLibrary("left-pad", 3)]],
    ["one import written twice", { "register.mjs": 'import "left-pad";\nimport "left-pad";' }, [missingLibrary("left-pad")]],
    ["forms of code outside strict mode in a shipped CommonJS library", { "register.mjs": 'import "lib";', ...lib("lib", { type: "commonjs" }, { "index.js": '#!/usr/bin/env node\nvar a = "\\033[40m", b = 0777, c = 09;\nrequire("left-pad");' }) }, [missingLibrary("left-pad", 3, "node_modules/lib/index.js")]],
    ["such a form in a .cjs file with a return at its top", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'if (0777) return;\nrequire("left-pad");' }, [missingLibrary("left-pad", 2, "a.cjs")]],
    ["such a form in a module, which Node refuses", { "register.mjs": 'import "./a.mjs";', "a.mjs": "var a = 0777;" }, [["check.package-unreadable", "a.mjs", 1, undefined]]],
    ["such a form in strict CommonJS, which Node refuses", { "register.mjs": 'import "./a.cjs";', "a.cjs": '"use strict";\nvar a = 0777;' }, [["check.package-unreadable", "a.cjs", 2, undefined]]],
    ["a require that an import names", { "register.mjs": 'import { require } from "./r.mjs";\nrequire("./data.json");', "r.mjs": "export const require = 1;" }, []],
    ["a require that a default import names", { "register.mjs": 'import require from "./r.mjs";\nrequire("y");', "r.mjs": "" }, []],
    ["a require that a namespace import names", { "register.mjs": 'import * as require from "./r.mjs";\nrequire("y");', "r.mjs": "" }, []],
    ["a require of a destructured parameter", own('module.exports = ({ require }) => require("x");'), []],
    ["a require of a destructured variable", own('const { require } = deps;\nrequire("x");'), []],
    ["a require that names a function expression", own('(function require(n) { require("x"); })();'), []],
    ["a require of a loop", own('for (const require of list) require("x");'), []],
    ["a require of a catch", own('try {} catch (require) { require("x"); }'), []],
    ["a require of a var in a block", own('function f() { { var require = x; } require("x"); }'), []],
    ["a require that a class names", own('class require {}\nrequire("x");'), []],
    ["a module that the code names", own('(function (module) { module.require("x"); })(m);'), []],
    ["a require made for another place", { "register.mjs": 'import { createRequire } from "node:module";\nconst require = createRequire(new URL("./lib/", import.meta.url));\nrequire("./data.json");' }, []],
    ["a require beside a function that has its own", own('const f = (require) => require("x");\nrequire("left-pad");'), [missingLibrary("left-pad", 2, "a.cjs")]],
    ["a require beside exports of CommonJS", own('exports.a = 1;\nmodule.exports.b = require("left-pad");\nmodule.require("other");'), [missingLibrary("left-pad", 2, "a.cjs"), missingLibrary("other", 3, "a.cjs")]],
    ["such a form in a .js file of a package of type module", { "package.json": manifest({ type: "module" }), "register.mjs": 'import "./a.js";', "a.js": "var a = 0777;" }, [["check.package-unreadable", "a.js", 1, undefined]]],
    ["a long chain that the common check can walk", { "register.mjs": `if (a) {}${" else if (a) {}".repeat(6000)}\nimport("left-pad");` }, [missingLibrary("left-pad", 2)]],
    ["a file nested too deeply", { "register.mjs": `const a = ${"[".repeat(100_000)}${"]".repeat(100_000)};` }, [["check.package-unreadable", "register.mjs", undefined, undefined]]],
    ["names of imports that lead to built-in modules", { "package.json": manifest({ imports: { "#c": "crypto", "#n": { node: "path", default: "./gone.js" } } }), "register.mjs": 'import "#c";\nimport "#n";' }, []],
    ["a require of such a name, which Node itself refuses", { "package.json": manifest({ imports: { "#c": "crypto" } }), "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("#c");' }, [missingFile("#c", 1, "a.cjs")]],
    ["names of imports that lead to libraries the application provides", { "package.json": manifest({ imports: { "#s": "@cinatra-ai/sdk-extensions", "#h": "@cinatra-ai/sdk-ui/host", "#m": "@cinatra-ai/mcp-client", "#d": "@cinatra-ai/design-primitives", "#c": "@cinatra-ai/sdk-dashboard/components" } }), "register.mjs": 'import "#s";\nimport "#h";\nimport "#m";\nimport "#d";\nimport "#c";' }, []],
    ["a name of imports that leads to what the application does not serve", { "package.json": manifest({ imports: { "#d": "@cinatra-ai/design-primitives/button" } }), "register.mjs": 'import "#d";' }, [missingFile("#d")]],
    ["a library the application provides beside a copy that lacks the subpath", { "register.mjs": 'import "@cinatra-ai/sdk-ui/host";', ...lib("@cinatra-ai/sdk-ui", { exports: { ".": "./index.js" } }) }, []],
    ["a file of another ending that a require loads", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("./b.es6");', "b.es6": 'require("left-pad");' }, [missingLibrary("left-pad", 1, "b.es6")]],
    ["a file of another ending that an import names", { "register.mjs": 'import "./b.es6";', "b.es6": 'require("left-pad");' }, []],
    ["such a form in a shipped library without a package.json of its own", { "package.json": manifest({ type: "module" }), "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("lib");', "node_modules/lib/index.js": 'var a = 0777;\nrequire("left-pad");' }, [missingLibrary("left-pad", 2, "node_modules/lib/index.js")]],
    ["such a form in a typed file, which Node reads by other rules", { "register.mjs": 'import "./a.cts";', "a.cts": "var a = 1;\nvar b = 0777;" }, [["check.package-unreadable", "a.cts", 2, undefined]]],
    ["the helper of a bundled library in a file that makes its require", { "register.mjs": `${MADE}const require = createRequire(import.meta.url);\n${HELPER}__require("left-pad");\ntry { __require("optional"); } catch {}` }, [missingLibrary("left-pad", 7)]],
    ["the helper of a bundled library under another name", { "register.mjs": `${MADE}const require = createRequire(import.meta.url);\n${HELPER.replace("var __require", "var __require3")}__require3("left-pad");` }, [missingLibrary("left-pad", 7)]],
    ["the helper of a bundled library in a CommonJS file", own(`${HELPER}__require("left-pad");`), [missingLibrary("left-pad", 5, "a.cjs")]],
    ["the helper of a bundled library in a module without a require, where it throws", { "register.mjs": `export {};\n${HELPER}__require("left-pad");` }, []],
    ["a __require of the code's own", { "register.mjs": `${MADE}const require = createRequire(import.meta.url);\nconst __require = (name) => name;\n__require("left-pad");\nvar cb = function __require9() {};\n__require9("left-pad");` }, []],
    ["a parameter that has the name of the helper", { "register.mjs": `${MADE}const require = createRequire(import.meta.url);\n${HELPER}((__require) => __require("left-pad"))(x);` }, []],
    ["a require that is made and called at once", { "register.mjs": `${MADE}createRequire(import.meta.url)("left-pad");\ntry { createRequire(import.meta.url)("optional"); } catch {}\ncreateRequire(new URL("./lib/", import.meta.url))("other");` }, [missingLibrary("left-pad", 2)]],
    ["a require that is made and given another name", { "register.mjs": `${MADE}const load = createRequire(import.meta.url);\nload("left-pad");\nload.resolve("other");\n((load) => load("third"))(x);` }, [missingLibrary("left-pad", 3)]],
    ["such a name used above its place", { "register.mjs": `${MADE}export const f = () => load("left-pad");\nconst load = createRequire(import.meta.url);` }, [missingLibrary("left-pad", 2)]],
    ["a require in a module, which has none", { "register.mjs": 'export const a = typeof require === "function" ? require("left-pad") : null;\nimport "./a.js";\nimport "./b.js";', "a.js": 'module.require("other");\nexport {};', "b.js": 'require("third");\nimport.meta.url;' }, []],
    ["a require in a .js file of a package of type module", { "package.json": manifest({ type: "module" }), "register.mjs": 'import "./a.js";', "a.js": 'require("left-pad");' }, []],
    ["a require in a .js file that no syntax makes a module", { "register.mjs": 'import "./a.js";', "a.js": 'require("left-pad");' }, [missingLibrary("left-pad", 1, "a.js")]],
    ["an import that is assigned from a require, in a .cts file", { "register.mjs": 'import "./a.cts";', "a.cts": 'import pad = require("left-pad");\nimport type T = require("only-types");\nexport import other = require("./gone");\ndeclare namespace n { import x = require("inside"); }\nimport y = n.x;' }, [missingLibrary("left-pad", 1, "a.cts"), missingFile("./gone", 3, "a.cts")]],
    ["an import that is assigned from a require, in a .ts file", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("./b.ts");', "b.ts": 'import pad = require("left-pad");' }, [missingLibrary("left-pad", 1, "b.ts")]],
    ["such a createRequire called at once and by the name it makes", { "register.mjs": 'import { createRequire as make } from "node:module";\nmake(import.meta.url)("left-pad");\nconst __require = /* @__PURE__ */ make(import.meta.url);\n__require("other");' }, [missingLibrary("left-pad", 2), missingLibrary("other", 4)]],
    ["a createRequire kept in a variable and taken from an object", { "register.mjs": 'import * as m from "node:module";\nconst kept = m.createRequire;\nconst again = kept;\nagain(import.meta.url)("left-pad");\nconst { createRequire: taken } = m;\nconst load = taken(import.meta.url);\nload("other");' }, [missingLibrary("left-pad", 4), missingLibrary("other", 7)]],
    ["a name that is not createRequire", { "register.mjs": 'import { join as make } from "node:path";\nconst load = make(import.meta.url);\nload("left-pad");\nmake(import.meta.url)("other");\n((taken) => taken(import.meta.url)("third"))(x);' }, []],
    ["another binding under the name of createRequire", { "register.mjs": 'import { createRequire as make } from "node:module";\n((make) => make(import.meta.url)("left-pad"))(x);' }, []],
    ["a dynamic import whose failure is caught", { "register.mjs": 'await import("left-pad").catch(() => null);\nimport("./gone.mjs").catch(() => {});' }, [missingLibrary("left-pad"), missingFile("gone.mjs", 2)]],
    ["a function of the code that reaches require and is no helper of a build", own('const load = memo((name) => require(name));\nload("left-pad");'), []],
    ["a function of the code that only has createRequire inside", { "register.mjs": `${MADE}const optionalFrom = (url) => {\n  const r = createRequire(url);\n  return (name) => { try { return r(name); } catch { return null; } };\n};\nconst optional = optionalFrom(import.meta.url);\noptional("pg-native");\nconst inline = ((url) => (name) => createRequire(url) && name)(import.meta.url);\ninline("other");\nfunction createRequireOptional(url) { return (name) => name; }\nconst third = createRequireOptional(import.meta.url);\nthird("third");` }, []],
    ["a createRequire that is not the one of node:module", { "register.mjs": 'import { createRequire } from "./r.mjs";\nconst load = createRequire(import.meta.url);\nload("left-pad");\ncreateRequire(import.meta.url)("other");\nconst u = {};\nu.createRequire(import.meta.url)("third");\n((createRequire) => createRequire(import.meta.url)("fourth"))(x);', "r.mjs": "export const createRequire = () => (n) => n;" }, []],
    ["a function of the code named createRequire", { "register.mjs": 'function createRequire() { return (n) => n; }\nconst require = createRequire(import.meta.url);\nrequire("left-pad");' }, []],
    ["createRequire of node:module reached in other ways", { "register.mjs": 'import def from "module";\nimport * as all from "node:module";\ndef.createRequire(import.meta.url)("a");\n(0, all.createRequire)(import.meta.url)("b");\nprocess.getBuiltinModule("module").createRequire(import.meta.url)("c");\nconst { createRequire: one } = await import("node:module");\none(import.meta.url)("d");\nimport "./e.cjs";', "e.cjs": 'const { createRequire } = require("module");\ncreateRequire(__filename)("e");' }, [missingLibrary("e", 2, "e.cjs"), missingLibrary("a", 3), missingLibrary("b", 4), missingLibrary("c", 5), missingLibrary("d", 7)]],
    ["a require in a file of another ending in a package of type module", { "package.json": manifest({ type: "module" }), "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("./b.es6");', "b.es6": 'require("left-pad");' }, [missingLibrary("left-pad", 1, "b.es6")]],
    ["a require in a file that a top-level await makes a module", { "register.mjs": 'import "./a.js";\nimport "./b.js";', "a.js": 'await 0;\ntypeof require === "function" && require("left-pad");', "b.js": 'for await (const x of []);\nrequire("other");' }, []],
    ["a require beside an await inside a function", { "register.mjs": 'import "./a.js";', "a.js": 'async function f() { await 0; }\nrequire("left-pad");' }, [missingLibrary("left-pad", 2, "a.js")]],
    ["a value that only holds the helper of a build", { "register.mjs": `${MADE}const require = createRequire(import.meta.url);\nvar greet = (() => {\n${HELPER}__require("os");\nreturn (s) => s;\n})();\ngreet("hello");\nimport "./a.cjs";`, "a.cjs": `var greet = (() => {\n${HELPER}return (s) => s;\n})();\ngreet("hello");` }, []],
    ["a __filename of the code", { "register.mjs": 'import "./a.cjs";\nimport "./b.mjs";\nimport "./c.mjs";', "a.cjs": 'const { createRequire } = require("module");\n((__filename) => createRequire(__filename)("./x.json"))(p);', "b.mjs": 'import { createRequire } from "node:module";\nimport { fileURLToPath } from "node:url";\nconst __filename = fileURLToPath(new URL("./sub/a.js", import.meta.url));\ncreateRequire(__filename)("./x.json");', "c.mjs": `${MADE}createRequire(__filename)("./y.json");` }, []],
    ["the __filename that a module makes for itself", { "register.mjs": `${MADE}import { fileURLToPath } from "node:url";\nconst __filename = fileURLToPath(import.meta.url);\ncreateRequire(__filename)("left-pad");` }, [missingLibrary("left-pad", 4)]],
    ["a require of the code that loads something for node:module", own('((require) => { const { createRequire } = require("module"); createRequire(__filename)("left-pad"); })(x);'), []],
    ["a file that a redeclared name of CommonJS makes a module", { "register.mjs": 'import "./a.js";', "a.js": 'const module = {};\ntypeof require === "function" && require("left-pad");' }, []],
    ["a file that nothing reaches", { "register.mjs": "", "unused.mjs": 'import "left-pad";' }, []],
    ["a path that leaves the package", { "register.mjs": 'import "../outside.mjs";' }, [missingFile("../outside.mjs")]],
    ["a file address outside the package", { "register.mjs": 'import "file:///etc/hostname";' }, [missingFile("file:///etc/hostname")]],
    ["a name with a control character, cut", { "register.mjs": `import "a\\nb${"c".repeat(300)}";` }, [missingLibrary(`a\\nb${"c".repeat(197)}...`)]],
  ])("%s", async (_name, files, expected) => {
    const answer = await found(files);
    expect(answer.map(([rule, file, line, message]) => [rule, file, line, rule === "check.package-unreadable" ? undefined : message])).toEqual(expected);
  });

  it("keeps to the declared libraries of the plan-based mode, which the package does not contain", async () => {
    const files = {
      "package.json": manifest({ dependencies: { planned: "1.0.0" } }, { dependencyMode: "closure" }),
      "register.mjs": 'import "planned";\nimport "planned/sub";\nimport "undeclared";',
    };
    expect(await found(files)).toEqual([missingLibrary("undeclared", 3)]);
  });

  it("takes a declared library of the plan-based mode also behind a name of imports, and no other", async () => {
    const files = {
      "package.json": manifest({ dependencies: { planned: "1.0.0", "@scope/planned": "1.0.0", "../../../escape": "1.0.0" }, imports: { "#p": "planned", "#s": "@scope/planned/sub", "#u": "undeclared" } }, { dependencyMode: "closure" }),
      "register.mjs": 'import "#p";\nimport "#s";\nimport "#u";\nimport "./a.cjs";',
      "a.cjs": 'require("#p");\nrequire("#s");\nrequire("planned/deep/sub");',
    };
    const temp = folder();
    expect(await found(files, temp)).toEqual([missingFile("#u", 3)]);
    expect(readdirSync(temp), "nothing is written beside the folder of the run").toEqual([]);
  });

  it("finds a plain file where the folder of a library belongs", async () => {
    const files = {
      "package.json": manifest({ dependencies: { planned: "1.0.0" } }, { dependencyMode: "closure" }),
      "register.mjs": "",
      "node_modules/@cinatra-ai/sdk-ui": "no folder",
      "node_modules/planned": "no folder",
    };
    expect(await found(files)).toEqual([
      [LIBRARY, "node_modules/@cinatra-ai/sdk-ui", undefined, libraryMessage("@cinatra-ai/sdk-ui")],
      [LIBRARY, "node_modules/planned", undefined, libraryMessage("planned")],
    ]);
  });

  it("finds a declared library that is missing where no plan brings it", async () => {
    const files = { "package.json": manifest({ dependencies: { declared: "1.0.0" } }), "register.mjs": 'import "declared";' };
    expect(await found(files)).toEqual([missingLibrary("declared")]);
  });

  it("follows nothing without a built start file that is there", async () => {
    expect(await found({ "package.json": manifest({}, { serverEntry: "./register.ts" }), "register.ts": 'import "left-pad";' })).toEqual([]);
    expect(await found({ "package.json": manifest({}, { serverEntry: "./gone.mjs" }) })).toEqual([]);
    expect(await found({ "package.json": manifest({}, { serverEntry: undefined }), "register.mjs": 'import "left-pad";' })).toEqual([]);
    expect(await found({ "package.json": "{", "register.mjs": 'import "left-pad";' })).toEqual([]);
  });

  it("says of a reached file that does not parse that it does not parse", async () => {
    expect(await found({ "register.mjs": 'import "./a.mjs";', "a.mjs": "\nconst = ;" })).toEqual([
      ["check.package-unreadable", "a.mjs", 2, "a.mjs does not parse at line 2."],
    ]);
  });

  it("never reads a file outside the package, and finds no library there", async () => {
    const temp = folder();
    writeFileSync(join(temp, "outside.mjs"), 'import "only-outside";');
    mkdirSync(join(temp, "node_modules/outside-lib"), { recursive: true });
    writeFileSync(join(temp, "node_modules/outside-lib/index.js"), 'import "only-outside";');
    const files = { "register.mjs": 'import "../../outside.mjs";\nimport "outside-lib";\nimport "./a.cjs";', "a.cjs": 'require("outside-lib");' };
    expect(await found(files, temp)).toEqual([
      missingLibrary("outside-lib", 1, "a.cjs"),
      missingFile("../../outside.mjs"),
      missingLibrary("outside-lib", 2),
    ]);
  });

  it("writes and follows nothing of a package with a link out of it", async () => {
    const bytes = tarball([
      entry("package.json", Buffer.from(manifest())),
      entry("register.mjs", Buffer.alloc(0), { type: "SymbolicLink", linkpath: "../../outside.mjs" }),
    ]);
    expect(await importFindings(bytes, { timeMs: TIME, temp: folder() })).toEqual({ state: "checked", findings: [] });
    const result = await checkPackage({ bytes });
    expect(result.findings.map(({ rule }) => rule)).toEqual(["archive.entry-type"]);
  });

  it("writes nothing of a package over the unpack limits", async () => {
    const header = new Header({ path: "package/big", type: "File", size: 64 * 1024 * 1024 + 1 });
    header.encode();
    const bytes = gzipSync(Buffer.concat([header.block, Buffer.alloc(1024)]));
    expect(await importFindings(bytes, { timeMs: TIME, temp: folder() })).toEqual({ state: "checked", findings: [] });
  });

  it("runs no code of the package", async () => {
    const out = folder();
    const marker = join(out, "ran");
    const runs = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\nprocess.exit(3);`;
    const files = {
      "register.mjs": `import "./a.mjs";\nimport "lib";\nimport "./b.cjs";\nimport "./c.cjs";\n${runs}`,
      "a.mjs": `import "left-pad";\n${runs}`,
      "b.cjs": `require("fs").writeFileSync(${JSON.stringify(marker)}, "");\nprocess.exit(3);`,
      ...lib("lib", {}, { "index.js": runs }),
      // A file that Node is asked to compile, because the parser reports a form of it.
      "c.cjs": `require("fs").writeFileSync(${JSON.stringify(marker)}, "" + 0777);\nprocess.exit(3);`,
    };
    expect(await found(files)).toEqual([missingLibrary("left-pad", 1, "a.mjs")]);
    expect(existsSync(marker)).toBe(false);
  });

  it("gives the step no variable of the environment of the service", async () => {
    const before = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = "--require=/there/is/no/such/file.cjs";
    try {
      expect(await found({ "register.mjs": 'import "left-pad";' })).toEqual([missingLibrary("left-pad")]);
    } finally {
      if (before === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = before;
    }
  });

  it.each([
    [2000, []],
    [2001, [["imports.too-many-files", "register.mjs", undefined, "The check could not finish: the start file reaches more than 2000 files of the package."]]],
  ])("follows at most 2000 files: %i of them", async (count, expected) => {
    const files = { "register.mjs": Array.from({ length: count - 1 }, (_, at) => `import "./f${at}.mjs";`).join("\n") };
    for (let at = 0; at < count - 1; at += 1) files[`f${at}.mjs`] = "";
    expect(await found(files)).toEqual(expected);
  });
});

describe("a step that cannot finish never reads as a package without findings", () => {
  const bytes = () => packed({ "register.mjs": 'import "left-pad";' });
  const clean = async () => ({ state: "checked", findings: [] });
  const left = (temp) => readdirSync(temp).filter((name) => name.startsWith("extension-check-"));

  it("is stopped when the time of the run is up, and leaves no folder", async () => {
    const temp = folder();
    const answer = await checkPackage({ bytes: bytes() }, { run: clean, timeLimitMs: 5, temp });
    expect(answer).toEqual({ state: "stopped-after-20-seconds", reason: "The check did not finish within 20 seconds." });
    expect(left(temp)).toEqual([]);
  });

  it("ends the process when the time is up, and does not wait for it", async () => {
    const node = join(folder(), "node");
    writeFileSync(node, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(node, 0o700);
    const answer = await checkPackage({ bytes: bytes() }, { run: clean, timeLimitMs: 200, temp: folder(), node });
    expect(answer.state).toBe("stopped-after-20-seconds");
  }, 10_000);

  it("is stopped when the common check has used the time", async () => {
    const answer = await checkPackage({ bytes: bytes() }, { run: clean, timeLimitMs: 0, temp: folder() });
    expect(answer.state).toBe("stopped-after-20-seconds");
  });

  it("could not run without a temporary folder", async () => {
    const answer = await checkPackage({ bytes: bytes() }, { run: clean, temp: join(folder(), "none") });
    expect(answer).toEqual({ state: "could-not-run", reason: "The import step has no temporary folder." });
  });

  // A limit on the size of a written file stands in for a full folder: each makes a write fail.
  it("could not run when a file cannot be written, and leaves no folder", async () => {
    const temp = folder();
    const node = join(folder(), "node");
    writeFileSync(node, `#!/bin/sh\ntrap '' XFSZ\nulimit -f 1\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(node, 0o700);
    const full = packed({ "package.json": manifest({ description: "x".repeat(20_000) }), "register.mjs": 'import "left-pad";' });
    const answer = await checkPackage({ bytes: full }, { run: clean, temp, node });
    expect(answer).toEqual({ state: "could-not-run", reason: "The import step failed." });
    expect(left(temp)).toEqual([]);
  });

  it("could not run when its process is killed, and leaves no folder", async () => {
    const temp = folder();
    const node = join(folder(), "node");
    writeFileSync(node, "#!/bin/sh\nkill -9 $$\n");
    chmodSync(node, 0o700);
    // Larger than the buffer of a pipe, so that the input cannot be written whole.
    const large = tarball([entry("package.json", Buffer.from(manifest())), entry("noise", randomBytes(4 * 1024 * 1024))]);
    const answer = await checkPackage({ bytes: large }, { run: clean, temp, node });
    expect(answer).toEqual({ state: "could-not-run", reason: "The import step failed." });
    expect(left(temp)).toEqual([]);
  });

  it("could not run when the process cannot be started", async () => {
    const temp = folder();
    const answer = await checkPackage({ bytes: bytes() }, { run: clean, temp, node: join(temp, "no-node") });
    expect(answer).toEqual({ state: "could-not-run", reason: "The import step failed." });
    expect(left(temp)).toEqual([]);
  });

  it("could not run when its folder cannot be removed", async () => {
    const temp = folder();
    const node = join(folder(), "node");
    writeFileSync(node, `#!/bin/sh\nfor last; do :; done\nmkdir "$last/kept" && touch "$last/kept/file" && chmod 500 "$last/kept"\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(node, 0o700);
    try {
      const answer = await checkPackage({ bytes: bytes() }, { run: clean, temp, node });
      expect(answer).toEqual({ state: "could-not-run", reason: "The import step could not remove its temporary folder." });
    } finally {
      for (const name of left(temp)) chmodSync(join(temp, name, "kept"), 0o700);
    }
  });

  it("removes its folder when the service ends while it runs", () => {
    const temp = folder();
    const node = join(folder(), "node");
    writeFileSync(node, "#!/bin/sh\nexec sleep 2\n");
    chmodSync(node, 0o700);
    const step = new URL("../../../docker/extension-check/imports.mjs", import.meta.url).href;
    const code = `import { importFindings } from ${JSON.stringify(step)};
      importFindings(new Uint8Array(), { timeMs: 10000, temp: ${JSON.stringify(temp)}, node: ${JSON.stringify(node)} });
      process.exit(0);`;
    execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 20_000, stdio: "ignore" });
    expect(left(temp)).toEqual([]);
  });

  it("ends the process of a step when the service ends while it runs", async () => {
    const temp = folder();
    const pid = join(folder(), "pid");
    const node = join(folder(), "node");
    writeFileSync(node, `#!/bin/sh\necho $$ > ${JSON.stringify(pid)}.new\nmv ${JSON.stringify(pid)}.new ${JSON.stringify(pid)}\nexec sleep 30\n`);
    chmodSync(node, 0o700);
    const step = new URL("../../../docker/extension-check/imports.mjs", import.meta.url).href;
    const code = `import { existsSync } from "node:fs";
      import { importFindings } from ${JSON.stringify(step)};
      importFindings(new Uint8Array(), { timeMs: 10000, temp: ${JSON.stringify(temp)}, node: ${JSON.stringify(node)} });
      const wait = setInterval(() => existsSync(${JSON.stringify(pid)}) && process.exit(0), 20);`;
    execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 20_000, stdio: "ignore" });
    const child = Number(readFileSync(pid, "utf8"));
    const lives = () => {
      try {
        // A process that has ended and waits to be collected runs no more.
        return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${child}/stat`, "utf8"));
      } catch {
        if (existsSync("/proc/self/stat")) return false;
        try {
          return process.kill(child, 0);
        } catch {
          return false;
        }
      }
    };
    try {
      await expect.poll(lives, { timeout: 5_000 }).toBe(false);
    } finally {
      if (lives()) process.kill(child, "SIGKILL");
    }
    expect(left(temp)).toEqual([]);
  });

  it("is the answer of the common check where that one could not run", async () => {
    const run = async () => ({ state: "could-not-run", reason: "because" });
    expect(await checkPackage({ bytes: bytes() }, { run, temp: folder() })).toEqual({ state: "could-not-run", reason: "because" });
  });

  it("quotes nothing of a package that the common check cannot read", async () => {
    const unreadable = { rule: "check.package-unreadable", severity: "error", file: "a.mjs", message: "a.mjs does not parse.", fix: "Correct it." };
    const run = async () => ({ state: "checked", findings: [unreadable] });
    expect(await checkPackage({ bytes: bytes() }, { run, temp: folder() })).toEqual({ state: "checked", findings: [unreadable] });
  });

  it("writes into a folder of the run that only this user can read", async () => {
    const temp = folder();
    const seen = join(folder(), "seen");
    const node = join(folder(), "node");
    writeFileSync(node, `#!/bin/sh\nfor last; do :; done\nls -ld "$last" > ${JSON.stringify(seen)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(node, 0o700);
    await checkPackage({ bytes: bytes() }, { run: clean, temp, node });
    expect(readFileSync(seen, "utf8")).toMatch(/^drwx------.*extension-check-\w{6}/);
  });
});

describe("the check of the service", () => {
  const ask = async (body) => {
    const server = createCheckServer({ log: () => {} });
    await new Promise((done) => server.listen(0, "localhost", done));
    try {
      const answer = await fetch(`http://localhost:${server.address().port}/check`, { method: "POST", body });
      return await answer.json();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };

  it("gives the findings of the step beside those of the common check, in their order", async () => {
    const { state, findings } = await ask(packed({ "register.mjs": 'import "left-pad";' }));
    expect(state).toBe("checked");
    const own = findings.find(({ rule }) => rule === LIBRARY);
    expect(own).toEqual({
      rule: LIBRARY,
      severity: "error",
      file: "register.mjs",
      line: 1,
      message: libraryMessage("left-pad"),
      fix: "Build the library into the start file or ship it in node_modules of the package, and import only what its exports offer.",
    });
    expect(findings.length).toBeGreaterThan(1);
    expect(findings.map(({ file }) => file)).toEqual(findings.map(({ file }) => file).toSorted());
  });
});

describe("a bundle of a CommonJS library as esbuild writes it", () => {
  it.each([
    ["with a require of its own", 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);', [missingLibrary("left-pad", expect.any(Number))]],
    ["without one, where the helper throws", "", []],
  ])("%s", async (_name, banner, expected) => {
    const source = folder();
    writeFileSync(join(source, "library.cjs"), 'module.exports = require("left-pad");\ntry { require("optional"); } catch {}\n');
    writeFileSync(join(source, "start.mjs"), 'import library from "./library.cjs";\nexport default library;\n');
    const { build } = await import("esbuild");
    const built = await build({ entryPoints: [join(source, "start.mjs")], bundle: true, format: "esm", platform: "node", write: false, external: ["left-pad", "optional"], banner: { js: banner }, logLevel: "silent" });
    const text = built.outputFiles[0].text;
    expect(text).toContain('__require("left-pad")');
    expect(await found({ "register.mjs": text })).toEqual(expected);
  });
});

describe("a package as the release workflow builds it", () => {
  function write(root, files) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  }
  const shipped = (root, inside = "") =>
    readdirSync(join(root, inside), { withFileTypes: true }).flatMap((item) => {
      const path = join(inside, item.name);
      // `npm pack` leaves node_modules out.
      if (item.name === "node_modules") return [];
      return item.isDirectory() ? shipped(root, path) : [entry(relative(".", path), readFileSync(join(root, path)))];
    });

  it.each([
    ["inline", {}],
    ["plan-based", { dependencyMode: "closure" }],
  ])("has no finding of the step (%s mode)", async (_name, cinatra) => {
    const source = folder();
    write(source, {
      "package.json": manifest({ type: "module", exports: { "./register": "./src/register.ts" }, dependencies: { helper: "1.0.0", optional: "1.0.0" } }, { serverEntry: "./register", ...cinatra }),
      "src/register.ts": 'import type { Gone } from "only-types";\nimport { join } from "node:path";\nimport helper from "helper";\nimport optional from "optional";\nimport { part } from "./part";\nexport const register = async (ctx: Gone) => [join("a", "b"), helper, optional, part, (await import("./part")).part];\n',
      "src/part.ts": "export const part = 1;\n",
      "node_modules/helper/package.json": '{"name":"helper","version":"1.0.0","type":"module","main":"index.js"}',
      "node_modules/helper/index.js": "export default 1;",
      "node_modules/optional/package.json": '{"name":"optional","version":"1.0.0","main":"index.js"}',
      "node_modules/optional/index.js": 'let color;\ntry { color = require("supports-color"); } catch {}\nrequire("util");\nmodule.exports = color;',
    });
    const out = join(folder(), "pack");
    await buildServerEntryPack({ packageDir: source, outDir: out });
    const bytes = tarball(shipped(out));
    expect(readFileSync(join(out, "register.mjs"), "utf8").length).toBeGreaterThan(100);
    expect(await importFindings(bytes, { timeMs: TIME, temp: folder() })).toEqual({ state: "checked", findings: [] });
  });
});
