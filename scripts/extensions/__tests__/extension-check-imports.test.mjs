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
    ["the package's own name through its exports", { "package.json": manifest({ exports: { "./register": "./register.mjs", "./a": "./a.mjs" } }, { serverEntry: "./register" }), "register.mjs": 'import "@example-org/sample/a";\nimport "@example-org/sample/b";', "a.mjs": 'import "left-pad";' }, [missingLibrary("left-pad", 1, "a.mjs"), missingFile("@example-org/sample/b", 2)]],
    ["the package's own name without exports", { "register.mjs": 'import "@example-org/sample/a";', "a.mjs": "" }, [missingFile("@example-org/sample/a")]],
    ["the package's own name required and not offered", { "package.json": manifest({ exports: { ".": "./register.mjs" } }), "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("@example-org/sample/b");' }, [missingFile("@example-org/sample/b", 1, "a.cjs")]],
    ["a name of the imports of the package", { "package.json": manifest({ imports: { "#a": "./a.mjs" } }), "register.mjs": 'import "#a";\nimport "#b";', "a.mjs": "" }, [missingFile("#b", 2)]],
    ["a data address", { "register.mjs": 'import "data:text/javascript,export default 1";' }, []],
    ["an address that Node does not load", { "register.mjs": 'import "https://example.com/x.mjs";' }, [missingLibrary("https://example.com/x.mjs")]],
    ["a require of a missing library", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("left-pad");\nmodule.require("./gone");' }, [missingLibrary("left-pad", 1, "a.cjs"), missingFile("./gone", 2, "a.cjs")]],
    ["a require by CommonJS rules", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("./b");\nrequire("./dir");\nrequire("./data.json");\nrequire("fs");', "b.js": 'require("left-pad");', "dir/index.js": "", "data.json": '{ "a": "not code" }' }, [missingLibrary("left-pad", 1, "b.js")]],
    ["a require that a catch guards", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'try { require("optional"); } catch {}' }, []],
    ["a require in a try without a catch", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'try { require("needed"); } finally {}' }, [missingLibrary("needed", 1, "a.cjs")]],
    ["a require that is a name of the code", { "register.mjs": 'import "./a.cjs";', "a.cjs": '(function (require) { require("./inner"); })(x);\nconst f = (require) => require("y");\n{ function require() {} require("z"); }' }, []],
    ["a require made by createRequire", { "register.mjs": 'import { createRequire as make } from "node:module";\nconst require = make(import.meta.url);\nrequire("left-pad");' }, []],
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

describe("a package in which a key or a password was found", () => {
  // A made-up password, put together here, that is also the name of a missing file.
  it("has no name of its imports quoted", async () => {
    const value = ["q7Bz", "93Lw"].join("");
    const url = ["postgres", "://reader:", value, "@db.made-up.net/x"].join("");
    const answer = await checkPackage({ bytes: packed({ "package.json": manifest({ files: ["register.mjs", "a.txt"] }), "register.mjs": `import "./lib/${value}.mjs";`, "a.txt": url }) });
    expect(answer.state, answer.reason).toBe("checked");
    expect(answer.findings.map((finding) => finding.rule)).toContain("secrets.key-in-package");
    expect(JSON.stringify(answer.findings)).not.toContain(value);
  });

  it("is told of the other rules only their rule and severity by the check service", async () => {
    const value = ["q7Bz", "93Lw"].join("");
    const said = [value.toUpperCase(), Buffer.from(value).toString("base64")];
    const url = ["postgres", "://reader:", value, "@db.made-up.net/x"].join("");
    const answer = await checkPackage({ bytes: packed({ "package.json": manifest({ files: ["a.txt"], dependencies: { [said[0]]: "1.0.0" } }, { serverEntry: `./${said[1]}.mjs` }), "a.txt": url }) });
    const others = answer.findings.filter((finding) => finding.rule !== "secrets.key-in-package");
    expect(others.map((finding) => finding.rule)).toContain("manifest.server-entry-unresolved");
    for (const finding of others) expect(Object.keys(finding).sort()).toEqual(["fix", "message", "rule", "severity"]);
    for (const text of [value, ...said]) expect(JSON.stringify(answer.findings)).not.toContain(text);
  });

  it("has no place of it listed as not read", async () => {
    const url = ["postgres", "://reader:", ["q7Bz", "93Lw"].join(""), "@db.made-up.net/x"].join("");
    // A package.json that is no JSON ends the run behind the search for keys: the run then says only that the
    // package cannot be read, and names no file.
    for (const [broken, rule] of [[{}, "secrets.key-in-package"], [{ "sub/package.json": "{" }, "check.package-unreadable"]]) {
      const answer = await checkPackage({ bytes: packed({ "register.mjs": "require(process.env.NAME);", "a.txt": url, ...broken }) });
      expect(answer.findings.map((finding) => finding.rule)).toContain(rule);
      expect(answer.notRead).toBeUndefined();
    }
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
    expect(await checkPackage({ bytes: bytes() }, { run, temp: folder() })).toEqual({ state: "checked", findings: [unreadable], notRead: [{ file: "a.mjs", line: 1 }] });
  });

  it("lists no place for an unreadable finding that names no file", async () => {
    const unreadable = { rule: "check.package-unreadable", severity: "error", message: "The package cannot be read.", fix: "Correct it." };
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

// Every form in which the check reported a missing library before it read more forms of
// require. The list was run on the code of that time; none of its forms may be lost.
describe("the forms that stay reported", () => {
  const made = (code) => `import { createRequire } from "node:module";\n${code}`;
  const req = (callee, before = "") => `${before}const require = ${callee};\nrequire("left-pad");`;
  const cjs = (code) => ({ "register.mjs": 'import "./a.cjs";', "a.cjs": code });
  const esm = (code) => ({ "register.mjs": code });
  it.each([
    ["an import by a default name", esm('import a from "left-pad";')],
    ["an import by names", esm('import { a } from "left-pad";')],
    ["an import by a namespace", esm('import * as a from "left-pad";')],
    ["an import without names", esm('import "left-pad";')],
    ["an export of all", esm('export * from "left-pad";')],
    ["an export by names", esm('export { a } from "left-pad";')],
    ["a dynamic import", esm('await import("left-pad");')],
    ["a dynamic import of a template without parts", esm("await import(`left-pad`);")],
    ["a dynamic import with a catch", esm('await import("left-pad").catch(() => {});')],
    ["a dynamic import in a try", esm('try { await import("left-pad"); } catch {}')],
    ["a require", cjs('require("left-pad");')],
    ["a require of a template without parts", cjs("require(`left-pad`);")],
    ["a require of module", cjs('module.require("left-pad");')],
    ["a require in a try without a catch", cjs('try { require("left-pad"); } finally {}')],
    ["a require behind a typeof", cjs('typeof require === "function" && require("left-pad");')],
    ["a require in a .js file", { "register.mjs": 'import "./a.js";', "a.js": 'require("left-pad");' }],
    ["a require in a module", esm('require("left-pad");\nexport {};')],
    ["a require in a .js file of a package of type module", { "package.json": manifest({ type: "module" }), "register.mjs": 'import "./a.js";', "a.js": 'require("left-pad");' }],
    ["a require beside import.meta", esm('import.meta.url;\nrequire("left-pad");')],
    ["a require beside a top-level await", { "register.mjs": 'import "./a.js";', "a.js": 'await 0;\nrequire("left-pad");' }],
    ["a require beside a redeclared name", cjs('const exports = {};\nrequire("left-pad");')],
    ["a require made for the file", esm(made(req("createRequire(import.meta.url)")))],
    ["a require made for __filename", cjs('const { createRequire } = require("module");\n' + req("createRequire(__filename)").replace("const require", "var require"))],
    ["a require made for __filename that a module takes from a named import", esm(made(req("createRequire(__filename)", 'import { fileURLToPath } from "node:url";\nconst __filename = fileURLToPath(import.meta.url);\n')))],
    ["a __filename from the default export of url", esm(made(req("createRequire(__filename)", 'import url from "node:url";\nconst __filename = url.fileURLToPath(import.meta.url);\n')))],
    ["a __filename from the namespace of url", esm(made(req("createRequire(__filename)", 'import * as url from "node:url";\nconst __filename = url.fileURLToPath(import.meta.url);\n')))],
    ["a __filename from import.meta", esm(made(req("createRequire(__filename)", "const __filename = import.meta.filename;\n")))],
    ["a __filename that no statement declares", esm(made(req("createRequire(__filename)")))],
    ["a createRequire of the default of a loaded node:module", esm(req("mod.default.createRequire(import.meta.url)", 'const mod = await import("node:module");\n'))],
    ["a createRequire of Module", esm(req("Module.createRequire(import.meta.url)", 'import { Module } from "node:module";\n'))],
    ["a createRequire of the default under a name", esm(req("Module.createRequire(import.meta.url)", 'import { default as Module } from "node:module";\n'))],
    ["a createRequire of a namespace", esm(req("m.createRequire(import.meta.url)", 'import * as m from "node:module";\n'))],
    ["a createRequire taken from a loaded node:module", esm(req("createRequire(import.meta.url)", 'const { createRequire } = await import("node:module");\n'))],
    ["a createRequire from another file of the package", { "register.mjs": req("createRequire(import.meta.url)", 'import { createRequire } from "./r.mjs";\n'), "r.mjs": 'export { createRequire } from "node:module";' }],
    ["a createRequire under a name that holds the word", esm(req("nodeCreateRequire(import.meta.url)", 'import { createRequire as nodeCreateRequire } from "node:module";\n'))],
    ["a function of the code whose name holds the word", esm(req("createRequire(import.meta.url)", 'import * as m from "node:module";\nfunction createRequire(url) { return m.createRequire(url); }\n'))],
    ["a createRequire that the file gets as a parameter", esm(made('((createRequire) => {\n  const require = createRequire(import.meta.url);\n  require("left-pad");\n})(createRequire);'))],
    ["a require in a .ts file", { "register.mjs": 'import "./a.ts";', "a.ts": made('const require: any = createRequire(import.meta.url);\nrequire("left-pad");') }],
    ["a require in a file of another ending", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("./b.es6");', "b.es6": 'require("left-pad");' }],
  ])("%s", async (_name, files) => {
    expect((await found(files)).map(([, , , message]) => message)).toContain(libraryMessage("left-pad"));
  });
});

/** The places that the step lists as not read, as `file:line`, and its findings. */
async function entrance(files) {
  const answer = await importFindings(packed(files), { timeMs: TIME, temp: folder() });
  expect(answer.state, answer.reason).toBe("checked");
  return { notRead: (answer.notRead ?? []).map(({ file, line }) => `${file}:${line}`), messages: answer.findings.map(({ detail }) => detail) };
}

describe("the forms that the step reads", () => {
  const made = 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n';
  it.each([
    ["a static import", { "register.mjs": 'import "left-pad";' }],
    ["an export from", { "register.mjs": 'export * from "left-pad";' }],
    ["import() with a plain text", { "register.mjs": 'await import("left-pad");' }],
    ["require() with a plain text", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'require("left-pad");' }],
    ["module.require() with a plain text", { "register.mjs": 'import "./a.cjs";', "a.cjs": 'module.require("left-pad");' }],
    ["the require that a file makes for itself", { "register.mjs": `${made}require("left-pad");` }],
  ])("reads %s and lists nothing", async (_name, files) => {
    expect(await entrance(files)).toEqual({ notRead: [], messages: [libraryMessage("left-pad")] });
  });

  it("lists nothing of a type, of a key and of an optional library", async () => {
    const files = {
      "register.mjs": 'import "./a.ts";\nimport "./b.cjs";',
      "a.ts": 'import type { createRequire } from "node:module";\ntype Load = typeof require | NodeRequire;\ninterface Host { require: Load }',
      "b.cjs": 'const schema = { require: true, required: ["a"] };\ntry { require("optional"); } catch {}\nif (typeof module === "object") module.exports = schema;\n((module) => module.paths)(x);\nfunction f() { return () => arguments.length; }',
    };
    expect(await entrance(files)).toEqual({ notRead: [], messages: [] });
  });
});

describe("every other form at a loader is listed, never passed as fine", () => {
  const MAKE = 'import { createRequire } from "node:module";\n';
  const esm = (code) => [{ "register.mjs": code }, "register.mjs"];
  const cjs = (code) => [{ "register.mjs": 'import "./a.cjs";', "a.cjs": code }, "a.cjs"];
  it.each([
    ["require() of a name that is put together", cjs('require("./" + name);'), [1]],
    ["require() of a template with parts", cjs("require(`./${name}`);"), [1]],
    ["import() of a name that is put together", esm("await import(name);"), [1]],
    ["require.resolve", cjs('require.resolve("left-pad");'), [1]],
    ["require under another name", cjs('const load = require;\nload("left-pad");'), [1]],
    ["require handed to a call", cjs("keep(require);"), [1]],
    ["require in an object", cjs("keep({ require });"), [1]],
    ["require in parentheses", cjs('(0, require)("left-pad");'), [1]],
    ["require as a member of another object", cjs('loader.require("left-pad");'), [1]],
    ["require by a bracket", cjs('module["require"]("left-pad");'), [1]],
    ["a require of the code's own", cjs('((require) => require("left-pad"))(x);'), [1]],
    ["createRequire called at once", esm(`${MAKE}createRequire(import.meta.url)("left-pad");`), [2]],
    ["a made require under another name", esm(`${MAKE}const load = createRequire(import.meta.url);\nload("left-pad");`), [2]],
    ["a require made for another place", esm(`${MAKE}const require = createRequire(new URL("./lib/", import.meta.url));\nrequire("./data.json");`), [2, 3]],
    ["createRequire under another name", esm('import { createRequire as make } from "node:module";\nmake(import.meta.url)("left-pad");'), [2]],
    ["a namespace of node:module", esm('import * as all from "node:module";\nall.createRequire(import.meta.url)("left-pad");'), [2]],
    ["the default of node:module", esm('import Module from "node:module";\nModule._load("left-pad");'), [2]],
    ["node:module loaded by require()", cjs('const m = require("node:module");'), [1]],
    ["node:module loaded by import()", esm('const m = await import("module");'), [1]],
    ["node:module loaded by getBuiltinModule", esm('const m = process.getBuiltinModule("module");'), [1]],
    ["node:module handed on", esm('export { createRequire } from "node:module";'), [1]],
    ["import = require()", [{ "register.mjs": 'import "./a.cts";', "a.cts": 'import pad = require("left-pad");' }, "a.cts"], [1]],
    ["module handed on", cjs('const { "require": load } = module;\nload.call(module, "left-pad");'), [1, 2]],
    ["the class of loaders over module", cjs('module.constructor._load("left-pad", module);'), [1]],
    ["a require that a function inside a try defers", cjs('let load;\ntry {\n  load = () => require("left-pad");\n} catch {}\nload();'), [3]],
    ["node:module under a name of the imports of the package", [{ "package.json": manifest({ imports: { "#mod": "module" } }), "register.mjs": 'import { createRequire as make } from "#mod";\nmake(import.meta.url)("left-pad");' }, "register.mjs"], [1]],
    ["the class of loaders over module in a file that has exports", cjs('module.exports = 1;\nmodule.constructor._load("left-pad", module);'), [2]],
    ["a loader by a bracket of another object", cjs('globalThis["require"]("left-pad");'), [1]],
    ["all of node:module handed on", esm('export * from "node:module";'), [1]],
    ["getBuiltinModule imported under another name", esm('import { getBuiltinModule as get } from "node:process";\nget("module");'), [1]],
    ["getBuiltinModule taken apart under another name", cjs('const { "getBuiltinModule": get } = process;\nget("module");'), [1]],
    ["getBuiltinModule assigned apart under another name", cjs('let get;\n({ getBuiltinModule: get } = process);\nget("module");'), [2]],
    ["a require that a field of a class inside a try defers", cjs('let C;\ntry {\n  C = class { dependency = require("left-pad"); };\n} catch {}\nnew C();'), [3]],
    ["module behind a bare var of the same name", cjs('var module;\nmodule.constructor._load("left-pad");'), [1, 2]],
    ["the arguments of a CommonJS file", cjs('const load = arguments[1];\nload("left-pad");'), [1]],
    ["a loader of node:module behind a name of the imports of the package", [{ "package.json": manifest({ imports: { "#mod": "module" } }), "register.mjs": 'import m from "#mod";\nm._load("left-pad");' }, "register.mjs"], [1]],
    ["the main module of the process", cjs('process.mainModule.constructor._load("left-pad");'), [1]],
    ["a var module that takes the module of Node", cjs('var module = module || {};\nmodule.constructor._load("left-pad");'), [1, 2]],
    ["a data URL in upper case", esm('import "DATA:text/javascript,0";'), [1]],
    ["another loading of import", esm('await import.source("./missing.wasm");'), [1]],
    ["a require of a file of the package inside a try", [{ "register.mjs": 'import "./a.cjs";', "a.cjs": 'try {\n  require("./b.cjs");\n} catch {}', "b.cjs": 'require("left-pad");' }, "a.cjs"], [2]],
    ["a require of a name of the imports of the package inside a try", [{ "package.json": manifest({ imports: { "#mod": "./b.cjs" } }), "register.mjs": 'import "./a.cjs";', "a.cjs": 'try {\n  require("#mod");\n} catch {}', "b.cjs": "" }, "a.cjs"], [2]],
    ["a require of a library that the package ships, inside a try", [{ "register.mjs": 'import "./a.cjs";', "a.cjs": 'try {\n  require("lib");\n} catch {}', "node_modules/lib/package.json": '{"name":"lib","main":"index.js"}', "node_modules/lib/index.js": 'require("left-pad");' }, "a.cjs"], [2]],
    ["the code of a data URL", esm('import "data:text/javascript,0";'), [1]],
    ["the helper of a build", cjs('var __require = (x) => x;\n__require("left-pad");'), [1, 2]],
  ])("lists %s", async (_name, [files, file], lines) => {
    expect((await entrance(files)).notRead).toEqual(lines.map((line) => `${file}:${line}`));
  });

  it("lists a file that cannot be parsed", async () => {
    expect((await entrance({ "register.mjs": 'import "./a.mjs";', "a.mjs": "\nconst = ;" })).notRead).toEqual(["a.mjs:2"]);
  });

  it("counts the places over the limit of the list", async () => {
    const files = { "register.mjs": "await import(name);\n".repeat(205) };
    const answer = await importFindings(packed(files), { timeMs: TIME, temp: folder() });
    expect([answer.notRead.length, answer.notReadLeftOut]).toEqual([200, 5]);
  });

  it("lists a file that the common check cannot parse", async () => {
    const result = await checkPackage({ bytes: packed({ "register.mjs": "\nconst = ;" }) });
    expect(result.findings.map(({ rule }) => rule)).toContain("check.package-unreadable");
    expect(result.notRead).toEqual([{ file: "register.mjs", line: 2 }]);
  });

  it("lists an empty package.json, which has no line", async () => {
    const result = await checkPackage({ bytes: packed({ "package.json": "", "register.mjs": "" }) });
    expect(result.findings.map(({ rule }) => rule)).toContain("check.package-unreadable");
    expect(result.notRead).toEqual([{ file: "package.json", line: 1 }]);
  });

  it("stays, with the findings and the hints, below what the caller reads", async () => {
    const many = (count, value) => Array.from({ length: count }, () => value);
    const result = {
      state: "checked",
      findings: many(499, { rule: "a.rule", severity: "error", file: "a.mjs", message: "m".repeat(1_700), fix: "Correct it." }),
      hints: many(100, { text: "h".repeat(980) }),
      notRead: many(200, { file: `${"p".repeat(400)}.mjs`, line: 1 }),
    };
    const server = createCheckServer({ run: async () => result, log: () => {} });
    await new Promise((done) => server.listen(0, "localhost", done));
    try {
      const response = await fetch(`http://localhost:${server.address().port}/check`, { method: "POST", body: "x" });
      const text = await response.text();
      expect(Buffer.byteLength(text)).toBeLessThan(1024 * 1024);
      expect(JSON.parse(text).notRead).toHaveLength(200);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("stands in the answer of the service", async () => {
    const result = await checkPackage({ bytes: packed({ "register.mjs": "await import(name);" }) });
    expect(result.notRead).toEqual([{ file: "register.mjs", line: 1 }]);
    const server = createCheckServer({ run: async () => result, log: () => {} });
    await new Promise((done) => server.listen(0, "localhost", done));
    try {
      const response = await fetch(`http://localhost:${server.address().port}/check`, { method: "POST", body: "x" });
      expect((await response.json()).notRead).toEqual([{ file: "register.mjs", line: 1 }]);
    } finally {
      server.close();
    }
  });
});

describe("a bundle of a CommonJS library as esbuild writes it", () => {
  it("lists the requires that go over the helper of the build", async () => {
    const source = folder();
    writeFileSync(join(source, "library.cjs"), 'module.exports = require("left-pad");\n');
    writeFileSync(join(source, "start.mjs"), 'import library from "./library.cjs";\nexport default library;\n');
    const { build } = await import("esbuild");
    const built = await build({ entryPoints: [join(source, "start.mjs")], bundle: true, format: "esm", platform: "node", write: false, external: ["left-pad"], logLevel: "silent" });
    const text = built.outputFiles[0].text;
    const call = text.split("\n").findIndex((line) => line.includes('__require("left-pad")')) + 1;
    expect(call).toBeGreaterThan(0);
    expect((await entrance({ "register.mjs": text })).notRead).toContain(`register.mjs:${call}`);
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
    const answer = await importFindings(bytes, { timeMs: TIME, temp: folder() });
    expect([answer.state, answer.findings]).toEqual(["checked", []]);
    // A bundled CommonJS library loads over the helper of the build, which is listed as not read.
    expect(Boolean(answer.notRead)).toBe(_name === "inline");
  });
});
