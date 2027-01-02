import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { describe, expect, it } from "vitest";
import { checkWithHints } from "../../../docker/extension-check/hints.mjs";
import { createCheckServer } from "../../../docker/extension-check/server.mjs";
import { codeHints } from "../../../packages/extensions/check/src/code-hints.mjs";

const file = (path, text) => ({ path, bytes: Buffer.from(text) });
const of = (text, path = "register.mjs") => codeHints([file(path, text)]);
const unread = (path) => ({ code: "hard_to_read", file: path });
const lines = (text, path) => of(text, path).filter((hint) => hint.code === "loaded_later").map((hint) => hint.line);

// The shapes a release build of an extension has: the banner with createRequire,
// the helpers of the bundler, wrapped libraries, fixed imports and long lines
// that are still under the limit.
const BUILD = `import { createRequire as __cr } from "node:module";
const require = __cr(import.meta.url);
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function() {
  return mod || (0, cb[Object.keys(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var require_util = __commonJS({
  "node_modules/some-lib/util.js"(exports) {
    var path = __require("node:path");
    var fs = require("fs");
    // eval(x); new Function(x); require(name)
    exports.help = "call eval(code) or new Function(code), or require(name) of node:vm";
    exports.fn = Function("return this");
    exports.self = new Function("a", "b", "return a + b");
    exports.evaluate = (e) => e.eval("x") + e.require(e.name) + Function.prototype.call(e);
  }
});
export async function load() {
  return import("./chunk.mjs");
}
${Array.from({ length: 10 }, (_, i) => `export const table${i} = "${"x".repeat(900)}";`).join("\n")}
`;

describe("code loaded later", () => {
  it("says nothing of a normal bundled build", () => {
    expect(Buffer.byteLength(BUILD)).toBeGreaterThan(5 * 1024);
    expect(of(BUILD)).toEqual([]);
  });

  it.each([
    "eval(code);",
    "eval?.(code);",
    "new Function(body);",
    "Function('a', body);",
    "new Function(`return ${x}`);",
    'import vm from "node:vm";',
    'import { runInNewContext } from "vm";',
    'import vm, { type Context } from "node:vm";',
    'export * from "node:vm";',
    'import vm = require("node:vm");',
    'const vm = require("vm");',
    'await import("node:vm");',
    "await import(name);",
    "await import(`./${name}.mjs`);",
    "require(name);",
    "__require(name);",
    'require("./" + name);',
    "require2(name);",
    "__require2(name);",
  ])("names the line of %s", (code) => {
    expect(of(`// first\n${code}\n`, "a.ts")).toEqual([{ code: "loaded_later", file: "a.ts", line: 2 }]);
  });

  it.each([
    'import type { Context } from "node:vm";',
    'export type { Context } from "node:vm";',
    'import type vm = require("node:vm");',
    'import fs from "node:fs";',
    'export * from "node:fs";',
    'import fs = require("node:fs");',
    'require2("node:fs");',
    "requireThing(name);",
    "require();",
    'require.resolve(name);',
    'import("./a.mjs");',
    "new Function();",
    "Function(`return this`);",
    "new eval(x);",
    // Not read: the name is not the one written at the call.
    "a.eval(x);",
    "globalThis.eval(code);",
    "(0, eval)(code);",
    "new globalThis.Function(body);",
    "Function.apply(this, params);",
    "module.require(name);",
    'process.getBuiltinModule("node:vm");',
    "const load = createRequire(url); load(name);",
    "makeLoader(url)(name);",
  ])("says nothing of %s", (code) => {
    expect(of(code, "a.ts")).toEqual([]);
  });

  it("names a line once and the lines in order", () => {
    expect(lines("eval(a); eval(b);\nx;\nif (y) { eval(c) }\n")).toEqual([1, 3]);
  });

  it("reads the last of two entries with one path, as an install does", () => {
    expect(codeHints([file("a.mjs", "eval(a)"), file("a.mjs", "x")])).toEqual([]);
  });

  it("reads JSX in a .js file", () => {
    expect(lines("export const a = <b c={eval(d)} />;\n", "a.js")).toEqual([1]);
  });

  it.each([
    ["an octal escape", 'var red = "\\033[31m";'],
    ["an escaped 8", 'var a = "\\8";'],
    ["an octal number", "var mode = 0777;"],
    ["a number with a leading zero", "var day = 09;"],
  ])("reads a file with %s, which only code outside strict mode may have", (_, line) => {
    expect(of(`${line}\neval(code);\n`, "node_modules/x/index.js")).toEqual([{ code: "loaded_later", file: "node_modules/x/index.js", line: 2 }]);
  });

  it("reads code below node_modules", () => {
    expect(lines("eval(a)", "node_modules/x/index.js")).toEqual([1]);
  });

  it.each(["a.d.ts", "a.d.mts", "a.test.mjs", "a.spec.ts", "__tests__/a.mjs", "src/test/a.mjs", "tests/a.js", "a.mjs.map", "README.md", "a.json"])(
    "does not read %s",
    (path) => {
      expect(of("eval(a)", path)).toEqual([]);
    },
  );

  it.each(["testing/a.mjs", "latest/a.mjs", "contest.mjs"])("reads %s", (path) => {
    expect(lines("eval(a)", path)).toEqual([1]);
  });

  it.each([`${"a".repeat(520)}.mjs`, " a.mjs", "two\u202eways.mjs", "a\nb.mjs"])("leaves out a file name that the marketplace would not take, and keeps the hint: %j", (path) => {
    expect(of("eval(a)", path)).toEqual([{ code: "loaded_later", line: 1 }]);
  });
});

const long = (bytes) => `const t = "${"z".repeat(bytes - 14)}";\n`;
const short = (bytes) => "const a = 1;\n".repeat(Math.ceil(bytes / 13)).slice(0, bytes - 1) + "\n";

describe("hard to read", () => {
  const hard = (text) => of(text);

  it("names a file of 5 KB with half of it in long lines", () => {
    expect(hard(long(6000))).toEqual([{ code: "hard_to_read", file: "register.mjs" }]);
  });

  it("holds at 5,120 bytes and not below", () => {
    expect(long(5120)).toHaveLength(5120);
    expect(hard(long(5120))).toHaveLength(1);
    expect(hard(long(5119))).toEqual([]);
  });

  it("counts a line of more than 1,000 characters only", () => {
    const line = (chars) => `//${"a".repeat(chars - 2)}\n`;
    expect(hard(line(1001).repeat(6))).toHaveLength(1);
    expect(hard(line(1000).repeat(6))).toEqual([]);
  });

  it("asks for half of the bytes", () => {
    const tail = `//${"a".repeat(2998)}\n`;
    expect(hard(`${tail}${"//b\n".repeat(700)}`)).toHaveLength(1);
    expect(hard(`${tail}${"//b\n".repeat(800)}`)).toEqual([]);
  });

  it("counts bytes, not characters", () => {
    const wide = `//${"é".repeat(1500)}\n`;
    expect(hard(`${wide}${short(2900)}`)).toHaveLength(1);
  });

  it("puts the largest file first, behind code loaded later", () => {
    const hints = codeHints([file("a.mjs", long(6000)), file("b.mjs", long(9000)), file("c.mjs", "eval(a)")]);
    expect(hints.map((hint) => hint.file)).toEqual(["c.mjs", "b.mjs", "a.mjs"]);
  });
});

describe("a file that could not be looked at", () => {
  it("is named as hard to read when it does not parse, and gets no other hint", () => {
    expect(of(`eval(a);\n${long(6000)}const = ;\n`)).toEqual([unread("register.mjs")]);
  });

  it("is named as hard to read when it is over the size limit of one file", () => {
    const entries = [file("a.mjs", "eval(1)"), file("b.mjs", "eval(123456789)"), file("c.mjs", "eval(2)")];
    const hints = codeHints(entries, { limits: { fileBytes: 10, totalBytes: 14 } });
    expect(hints).toEqual([unread("b.mjs"), { code: "loaded_later", file: "a.mjs", line: 1 }, { code: "loaded_later", file: "c.mjs", line: 1 }]);
  });

  it.each([
    ["brackets behind a parenthesis", `const a = (b);\nconst d = ${"[".repeat(200_000)}${"]".repeat(200_000)};\n`],
    ["brackets", `const a = ${"[".repeat(200_000)}${"]".repeat(200_000)};\n`],
    ["parentheses", `const a = ${"(".repeat(200_000)}b${")".repeat(200_000)};\n`],
  ])("is named as hard to read when it is too deep in %s, and the next file is read", (_, deep) => {
    const hints = codeHints([file("a.mjs", deep), file("b.mjs", "const c = (x) => x;\neval(c);\n")]);
    expect(hints).toEqual([unread("a.mjs"), { code: "loaded_later", file: "b.mjs", line: 2 }]);
  });

  it("is every file from the first one that the total size limit leaves out, behind what was found", () => {
    // d.mjs and node_modules/e.mjs would still fit; they are not read either.
    const entries = [file("node_modules/e.mjs", ""), file("d.mjs", ""), file("c.mjs", "eval(3)"), file("a.mjs", "eval(1)"), file("b.mjs", "eval(2)"), file("e.mjs", "eval(123456789)")];
    const hints = codeHints(entries, { limits: { fileBytes: 10, totalBytes: 14 } });
    const later = (path) => ({ code: "loaded_later", file: path, line: 1 });
    expect(hints).toEqual([later("a.mjs"), later("b.mjs"), unread("c.mjs"), unread("d.mjs"), unread("e.mjs"), unread("node_modules/e.mjs")]);
  });

  it("does not stand before what is loaded later in a library, however many library files were not looked at", () => {
    const broken = Array.from({ length: 120 }, (_, at) => file(`node_modules/a/${String(at).padStart(3, "0")}.mjs`, "const = ;"));
    const hints = codeHints([...broken, file("node_modules/b.mjs", "eval(b)"), file("own.mjs", "const = ;")]);
    expect(hints.slice(0, 3)).toEqual([unread("own.mjs"), { code: "loaded_later", file: "node_modules/b.mjs", line: 1 }, unread("node_modules/a/000.mjs")]);
    expect(hints).toHaveLength(122);
  });

  it("puts the extension's own files before node_modules, and keeps the order in each", () => {
    const entries = [
      file("node_modules/a/b.mjs", long(9000)),
      file("node_modules/a/c.mjs", "eval(a)"),
      file("node_modules/a/d.mjs", "const = ;"),
      file("x/node_modules/e.mjs", "eval(a)"),
      file("z.mjs", long(6000)),
      file("y.mjs", "eval(a)"),
      file("w.mjs", "const = ;"),
      file("node_modules.mjs", "eval(a)"),
    ];
    expect(codeHints(entries).map((hint) => hint.file)).toEqual([
      "w.mjs",
      "node_modules.mjs",
      "y.mjs",
      "z.mjs",
      "node_modules/a/c.mjs",
      "x/node_modules/e.mjs",
      "node_modules/a/b.mjs",
      "node_modules/a/d.mjs",
    ]);
  });

  it("reads the extension's own files before the total size limit is used up by a library", () => {
    const entries = [file("node_modules/a.mjs", "eval(1)"), file("z.mjs", "eval(2)")];
    const hints = codeHints(entries, { limits: { fileBytes: 10, totalBytes: 10 } });
    expect(hints).toEqual([{ code: "loaded_later", file: "z.mjs", line: 1 }, unread("node_modules/a.mjs")]);
  });

  it("is a file of more than 3 MiB, and the first one that takes all files over 3 MiB", () => {
    const most = 3 * 1024 * 1024;
    const filled = (bytes) => `eval(a);\n//${"a".repeat(bytes - 11)}`;
    expect(codeHints([file("a.mjs", filled(most))]).map((hint) => hint.code)).toEqual(["loaded_later", "hard_to_read"]);
    expect(codeHints([file("a.mjs", filled(most + 1)), file("b.mjs", "eval(b);")])).toEqual([unread("a.mjs"), { code: "loaded_later", file: "b.mjs", line: 1 }]);
    expect(codeHints([file("a.mjs", filled(most)), file("b.mjs", "eval(b);")]).filter((hint) => hint.file === "b.mjs")).toEqual([unread("b.mjs")]);
  });

  it("stands before every other hint", () => {
    const hints = codeHints([file("a.mjs", "eval(a)"), file("b.mjs", long(6000)), file("c.mjs", "const = ;")]);
    expect(hints.map((hint) => hint.file)).toEqual(["c.mjs", "a.mjs", "b.mjs"]);
  });
});

describe("the hints of the service", () => {
  const entry = (path, text) => {
    const bytes = Buffer.from(text);
    const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
    header.encode();
    return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
  };
  const manifest = { name: "@example-org/sample", version: "0.1.0", cinatra: { kind: "connector", requestedHostPorts: ["nango"] } };

  async function served(files) {
    const all = { "package.json": JSON.stringify(manifest), ...files };
    const bytes = gzipSync(Buffer.concat([...Object.entries(all).map(([path, text]) => entry(path, text)), Buffer.alloc(1024)]));
    return (await checkWithHints({ bytes }, { check: async () => ({ state: "checked", findings: [] }) })).hints;
  }

  it("has the code hints behind the support address and the links", async () => {
    const files = { "README.md": "[a](gone.md)", "register.mjs": "export const register = (c) => eval(c.nango);" };
    expect(await served(files)).toEqual([
      { code: "rights", asked: ["nango"], unused: [] },
      { code: "no_support_address" },
      { code: "readme_link", file: "README.md", target: "gone.md" },
      { code: "loaded_later", file: "register.mjs", line: 1 },
    ]);
  });

  it("are an empty list where there is nothing to say, not a missing field", async () => {
    const manifestOfNothing = { name: "@example-org/sample", version: "0.1.0", bugs: "https://example.com/issues", cinatra: { kind: "connector" } };
    expect(await served({ "package.json": JSON.stringify(manifestOfNothing), "register.mjs": "export default 1;" })).toEqual([]);
  });

  it("are an empty list also in the answer of the service", async () => {
    const server = createCheckServer({ log: () => {}, run: async () => ({ state: "checked", findings: [], hints: [] }) });
    await new Promise((done) => server.listen(0, "localhost", done));
    try {
      const response = await fetch(`http://localhost:${server.address().port}/check`, { method: "POST", body: "x" });
      expect(await response.json()).toHaveProperty("hints", []);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("give no file name that holds an npm token line, as the check finds it in a path", async () => {
    const name = `${["_auth", "Token=", "abc123"].join("")}.mjs`;
    const hints = await served({ [name]: "eval(a);" });
    expect(hints.filter((hint) => hint.code === "loaded_later")).toEqual([{ code: "loaded_later", line: 1 }]);
  });

  it("give no file name that holds a token", async () => {
    // Built here, so that no line of this file is a token.
    const name = `${["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("")}.mjs`;
    const hints = await served({ [name]: "eval(a);", "register.mjs": "eval(b);" });
    expect(hints.filter((hint) => hint.code === "loaded_later")).toEqual([
      { code: "loaded_later", line: 1 },
      { code: "loaded_later", file: "register.mjs", line: 1 },
    ]);
  });

  it("keeps the hints of the extension itself beside a library with more than a hundred", async () => {
    const hints = await served({ "node_modules/a/index.js": "eval(a);\n".repeat(150), "register.mjs": "eval(b);", "README.md": "[a](gone.md)" });
    expect(hints.slice(0, 100)).toContainEqual({ code: "readme_link", file: "README.md", target: "gone.md" });
    expect(hints.slice(0, 100)).toContainEqual({ code: "loaded_later", file: "register.mjs", line: 1 });
  });

  it("keeps an eval beside a README with a hundred broken links, and counts the links left out", async () => {
    const readme = Array.from({ length: 100 }, (_, at) => `[a](${at}.md)`).join("\n");
    const server = createCheckServer({ log: () => {} });
    await new Promise((done) => server.listen(0, "localhost", done));
    try {
      const all = { "package.json": JSON.stringify(manifest), "README.md": readme, "register.mjs": "export const register = (c) => eval(c.nango);" };
      const body = gzipSync(Buffer.concat([...Object.entries(all).map(([path, text]) => entry(path, text)), Buffer.alloc(1024)]));
      const response = await fetch(`http://localhost:${server.address().port}/check`, { method: "POST", body });
      const { hints, hintsLeftOut } = await response.json();
      expect(hints).toContainEqual({ code: "loaded_later", file: "register.mjs", line: 1 });
      expect(hints.filter((hint) => hint.code === "readme_link")).toHaveLength(20);
      expect(hints).toHaveLength(23);
      expect(hintsLeftOut).toBe(80);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("posts the first hundred and only the number of the others", async () => {
    const hints = await served({ "register.mjs": "eval(a);\n".repeat(5000) });
    expect(hints).toHaveLength(5002);
    expect(hints[99]).toEqual({ code: "loaded_later", file: "register.mjs", line: 98 });
    expect(new Set(hints.slice(100))).toEqual(new Set([0]));
  });

  it.each([
    ["does not parse", "const = ;"],
    ["is too deep", `const a = ${"[".repeat(200_000)}${"]".repeat(200_000)};`],
  ])("names a file that %s, behind the other hints", async (_, text) => {
    expect(await served({ "register.mjs": text })).toEqual([
      { code: "rights", asked: ["nango"], unused: ["nango"] },
      { code: "no_support_address" },
      { code: "hard_to_read", file: "register.mjs" },
    ]);
  });
});
