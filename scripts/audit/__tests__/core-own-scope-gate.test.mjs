// core-own-scope-gate tests (cinatra#7871).
//
// The check is imported inside each test, so a checkout without it fails every
// case by an assertion. The fixtures are made-up core files. The last block is
// the TEST OF RECORD: it holds the committed list against the real tree.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, UNREADABLE_BASE_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const LIST = "scripts/audit/core-own-scope-gate.recorded.json";

async function gate() {
  try {
    return await import("../core-own-scope-gate.mjs");
  } catch (err) {
    expect.fail(`the own scope check does not load: ${err?.message ?? err}`);
  }
}

const cleanups = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));

function tree(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "core-own-scope-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const entries = (places) => places.map(([file, code, count = 1, reason = "a made-up reason"]) => ({ file, code, count, reason }));
const listOf = (...places) => JSON.stringify({ places: entries(places), uses: [] });
/** A list with a section `uses`; without one when `uses` is not given, as before the check read them. */
const listWith = (places, uses) => JSON.stringify({ places: entries(places), uses: uses && entries(uses) });
const CUT = '"@cinatra-ai/"';
const CUT_FILE = `export const short = (name) => name.replace(${CUT}, "");\n`;

function run(m, root, env = envWithoutBase()) {
  const lines = [];
  const out = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
  const code = m.main([], { repoRoot: root, out, env });
  return { code, text: lines.join("\n") };
}

describe("the pieces the check reads", () => {
  const T = "`";
  // One case per row of the first table of core-own-scope-gate.md.
  it.each([
    ["a string or a template piece that is the bare scope", {
      '"cinatra-ai"': ['"cinatra-ai"'],
      "'@cinatra-ai'": ["'@cinatra-ai'"],
      [`${T}@cinatra-ai${T}`]: [`${T}@cinatra-ai${T}`],
      [`${T}@cinatra-ai\${rest}${T}`]: [`${T}@cinatra-ai\${`],
      [`${T}\${root}cinatra-ai\${rest}${T}`]: ["}cinatra-ai${"],
      [`${T}\${root}@cinatra-ai${T}`]: [`}@cinatra-ai${T}`],
    }],
    ["a string or a template piece that ends in an open name", {
      '"@cinatra-ai/"': ['"@cinatra-ai/"'],
      '"npm:@cinatra-ai/"': ['"npm:@cinatra-ai/"'],
      '"cinatra-ai/"': ['"cinatra-ai/"'],
      [`${T}cinatra-ai/\${slug}${T}`]: [`${T}cinatra-ai/\${`],
      [`${T}@cinatra-ai/\${slug}${T}`]: [`${T}@cinatra-ai/\${`],
      [`${T}\${kind}:@cinatra-ai/\${slug}${T}`]: ["}:@cinatra-ai/${"],
    }],
    ["a regular expression with the bare scope", Object.fromEntries([
      "/^@cinatra-ai$/i", "/cinatra-ai/", "/^scope:(?!cinatra-ai$)[\\w-]+$/", "/^scope:(?=cinatra-ai$)/", "/(?<=scope:)cinatra-ai$/", "/^@(?:cinatra-ai|acme)$/", "/^@?cinatra-ai$/", "/(?<![\\w-])cinatra-ai(?!-)/", "/^@cinatra-ai(?:-labs)?$/",
    ].map((one) => [one, [one]]))],
    ["a regular expression with an open name", Object.fromEntries([
      "/^@cinatra-ai\\//", "/^cinatra-ai\\//", "/^@cinatra-ai\\/([a-z0-9-]+)$/", "/^@cinatra-ai[/]./", "/^@(?:cinatra-ai|acme)\\//", "/^@cinatra-ai\\/(?:agents|[a-z]+)$/",
      "/^@cinatra-ai\\/(?:agents)?/", "/^@cinatra-ai\\/(?!host)\\w+/", "/^(?!@cinatra-ai\\/)/", "/^@cinatra-ai\\/(?:x-){0,2}[a-z]+/",
      "/^@cinatra-ai\\/(?=.{1,20}$)[a-z]+$/", "/^@(?!cinatra-ai\\/)/", "/^scope:(?!@cinatra-ai\\/)/", "/(?<=@cinatra-ai\\/)[a-z]+/", "/(?<=@)cinatra-ai\\/[a-z]+/",
    ].map((one) => [one, [one]]))],
  ])("reports %s", async (_row, cases) => {
    const m = await gate();
    for (const [code, places] of Object.entries(cases)) expect(m.scanSource("src/lib/made-up.ts", `use(${code});`), code).toEqual(places);
  });

  // One case per row of the second table.
  it.each([
    ["a full package name", ['"@cinatra-ai/host"', `${T}@cinatra-ai/host/\${path}${T}`, `${T}\${kind}:@cinatra-ai/host${T}`]],
    ["a regular expression that names packages in full", [
      "/^@cinatra-ai\\/host$/", "/^@cinatra-ai\\/(?:agents|skills)$/", "/^@cinatra-ai\\/(agents|skills)\\/.+/", "/^(?:@cinatra-ai|@acme)\\/host$/",
      "/^(?:@cinatra-ai\\/)?host$/", "/^@cinatra-ai\\/(?=.{1,20}$)(?:agents|skills)$/", "/^@cinatra-ai\\/(?!.*x)host$/", "/(?<=@cinatra-ai\\/)host$/", "/(?<!@cinatra-ai\\/)host$/", "/^@cinatra-ai\\/dynamic:[a-z]+$/", "/^@cinatra-ai[/]host$/",
    ]],
    ["another scope that starts alike", ['"@cinatra-ai-labs/"', '"cinatra-ai-labs"', "/^@cinatra-ai-labs\\//", "/(?<=cinatra-ai)-labs/", '"@not-cinatra-ai"']],
    ["a longer text with the scope in the middle of it", ['"extensions/cinatra-ai/"', '"a package of @cinatra-ai/ is meant"', "/extensions\\/cinatra-ai\\//"]],
    ["what is no string piece", ["/* @cinatra-ai/ */ name", "cinatra - ai"]],
    ["every scope alike", ["/^@[^/]+\\//", '"@"']],
  ])("passes %s", async (_row, cases) => {
    const m = await gate();
    for (const code of cases) expect(m.scanSource("src/lib/made-up.ts", `use(${code});`), code).toEqual([]);
  });

  it("reads the scope wherever it stands and whatever is done with it", async () => {
    const m = await gate();
    const O = '"@cinatra-ai"';
    for (const code of [
      `if (scope === ${O}) go();`, `switch (scope) { case ${O}: go(); }`, `const OWN = ${O}; export { OWN };`, `new Set([${O}]).has(scope);`,
      `const f = (scope = ${O}) => scope;`, `join(root, ${O}, slug);`, `const x = { scope: ${O} };`, `type Own = ${O};`, `const x = { ${O}: 1 };`,
    ]) expect(m.scanSource("src/lib/made-up.ts", code), code).toEqual([O]);
    expect(m.scanSource("src/lib/made-up.tsx", `const x = <Part scope=${O} />;`)).toEqual([O]);
  });

  it("reads product code only, and a page also in a folder named test", async () => {
    const m = await gate();
    const root = tree({
      "src/lib/a.ts": CUT_FILE,
      "src/lib/__tests__/a.test.ts": CUT_FILE,
      "src/lib/a.test.ts": CUT_FILE,
      "src/lib/generated/a.ts": CUT_FILE,
      "src/app/test/page.tsx": CUT_FILE,
      "scripts/a.mjs": CUT_FILE,
    });
    expect(Object.keys(m.scanTree(root).places)).toEqual([`src/app/test/page.tsx: ${CUT}`, `src/lib/a.ts: ${CUT}`]);
  });
});

describe("the uses of a constant that holds the scope", () => {
  const T = "`";
  const SCOPE = 'export const SCOPE = "@cinatra-ai";\n';
  /** The project's own settings, by which its paths are resolved. */
  const SETTINGS = JSON.stringify({
    compilerOptions: { module: "esnext", moduleResolution: "bundler", allowJs: true, paths: { "@/*": ["./src/*"], "@example-org/mapped/src/update-read-model": ["./packages/mapped/src/update-read-model.ts"] } },
    files: [],
  });
  /** A tree of these files with the settings, and the package made-up installed as the workspace does it. */
  function project(files) {
    const root = tree({ "tsconfig.json": SETTINGS, ...files });
    mkdirSync(join(root, "node_modules/@example-org"), { recursive: true });
    symlinkSync(join(root, "packages/made-up"), join(root, "node_modules/@example-org/made-up"));
    return root;
  }
  /** The uses a tree of these files has, each `file: code` as often as it stands. */
  async function usesOf(files) {
    const m = await gate();
    return Object.entries(m.scanTree(project(files)).uses ?? {}).flatMap(([key, count]) => Array(count).fill(key)).sort();
  }
  const inFile = async (code, first = SCOPE) => (await usesOf({ "src/lib/a.ts": `${first}${code}\n` })).map((key) => key.replace("src/lib/a.ts: ", ""));

  it.each([
    ["a branch on it", "if (scope === SCOPE) go();", ["SCOPE"]],
    ["a cut by its length", "name.slice(SCOPE.length + 1);", ["SCOPE"]],
    ["a cut by the text", 'name.replace(SCOPE, "");', ["SCOPE"]],
    ["a value when there is none", "const own = value ?? SCOPE;", ["SCOPE"]],
    ["a short property", "use({ SCOPE });", ["SCOPE"]],
    ["a parameter's default", "const f = (scope = SCOPE) => scope;", ["SCOPE"]],
    ["a part of a page", "export const x = [...(on ? [SCOPE] : [])];", ["SCOPE"]],
    ["an open name in a template", `name.startsWith(${T}\${SCOPE}/${T});`, [`${T}\${SCOPE}/${T}`]],
    ["an open name before another value", `use(${T}\${SCOPE}/\${slug}${T});`, [`${T}\${SCOPE}/\${slug}${T}`]],
    ["an open name behind another value", `use(${T}\${kind}:\${SCOPE}/\${slug}${T});`, [`${T}\${kind}:\${SCOPE}/\${slug}${T}`]],
    ["an open name with a plus", 'name.startsWith(SCOPE + "/");', ['SCOPE + "/"']],
    ["an open name with a plus and another value", 'use(SCOPE + "/" + slug);', ['SCOPE + "/" + slug']],
    ["an open name before a value and a fixed end", `use(${T}\${SCOPE}\${rest}/host${T});`, [`${T}\${SCOPE}\${rest}/host${T}`]],
    ["an open name that is stored, once", 'const name = SCOPE + "/" + slug; use(name);', ['SCOPE + "/" + slug']],
    ["the constant inside another value of a template", `use(${T}a \${on ? SCOPE : ""} b${T});`, ["SCOPE"]],
  ])("reports %s", async (_what, code, uses) => {
    expect(await inFile(code)).toEqual(uses);
  });

  it.each([
    ["the scope without its sign", 'const OWN = "cinatra-ai";', `use(${T}@\${OWN}/\${slug}${T}, OWN);`, ["OWN", `${T}@\${OWN}/\${slug}${T}`]],
    ["an open name", 'const OWN = "@cinatra-ai/";', `use(OWN, ${T}\${OWN}\${slug}${T});`, ["OWN", `${T}\${OWN}\${slug}${T}`]],
    ["a value with its type", 'const OWN = ("@cinatra-ai" as const) satisfies string;', "use(OWN);", ["OWN"]],
    ["a constant of a function", "", 'function f(scope) { const OWN = "@cinatra-ai"; return scope === OWN; }', ["OWN"]],
    ["a constant with its type in front", 'const OWN = <const>"@cinatra-ai";', "use(OWN);", ["OWN"]],
    ["a call with a type behind it", 'const OWN = "@cinatra-ai";', "const made = make(OWN)<Kind>;", ["OWN"]],
    ["a constant beside a type of its name", 'type OWN = "@acme";\nconst OWN = "@cinatra-ai";', "use(OWN);", ["OWN"]],
    ["a constant made of another one", `${SCOPE}const OPEN = ${T}\${SCOPE}/${T};`, "name.startsWith(OPEN);", ["OPEN", `${T}\${SCOPE}/${T}`]],
    ["a text before the scope", `${SCOPE}const NPM = "npm:" + SCOPE;`, `use(${T}\${NPM}/\${slug}${T});`, [`${T}\${NPM}/\${slug}${T}`]],
  ])("reads a constant that is %s", async (_what, first, code, uses) => {
    expect(await inFile(code, `${first}\n`)).toEqual(uses);
  });

  it.each([
    ["a full package name in a template", `use(${T}\${SCOPE}/host${T}, ${T}\${SCOPE}/host/\${path}${T});`],
    ["a full package name with a plus", 'use(SCOPE + "/host");'],
    ["a full package name of two constants", `const HOST = "host"; use(${T}\${SCOPE}/\${HOST}${T});`],
    ["a constant that is a full package name", `const HOST = ${T}\${SCOPE}/host${T}; use(HOST);`],
    ["the scope in the middle of a longer text", `use(${T}a package of \${SCOPE} is meant${T});`],
    ["a parameter that is spelled alike", "const f = (SCOPE) => SCOPE;"],
    ["an inner constant that is spelled alike", 'function f() { const SCOPE = "@acme"; return SCOPE; }'],
    ["a property that is spelled alike", "use(row.SCOPE, { SCOPE: 1 });"],
    ["a type, an export and a name taken out of a value", "type Own = typeof SCOPE; export { SCOPE as OWN }; const { SCOPE: other } = row;"],
    ["the type of a variable", "const row: typeof SCOPE = other;"],
    ["a type of its name behind implements", "interface SCOPE { a: string }\nclass Made implements SCOPE { a = other; }"],
    ["a written scope beside another constant, which is a place", `const KIND = "npm"; use(${T}\${KIND}:@cinatra-ai/\${slug}${T});`],
    ["a constant with another scope", 'const LABS = "@cinatra-ai-labs"; use(LABS);'],
    ["two constants that hold each other", "const A = B; const B = A; use(A);"],
  ])("passes %s", async (_what, code) => {
    expect(await inFile(code)).toEqual([]);
  });

  describe("through an import inside core", () => {
    const PACKAGE = {
      "packages/made-up/package.json": JSON.stringify({ name: "@example-org/made-up", exports: { ".": "./src/index.ts", "./own": "./src/own.mjs" } }),
      "packages/made-up/src/index.ts": 'export { SCOPE as OWN_SCOPE } from "./scope";\nexport * from "./more";\n',
      "packages/made-up/src/scope.ts": SCOPE,
      "packages/made-up/src/more.ts": 'const inner = "cinatra-ai";\nexport { inner as OWN_FOLDER };\n',
      "packages/made-up/src/own.mjs": 'export const OWN_OPEN = "@cinatra-ai/";\n',
    };
    it.each([
      ["a relative path", 'import { SCOPE } from "./scope";\nuse(SCOPE);', ["SCOPE"]],
      ["a relative path with the ending of the built file", 'import { SCOPE } from "./scope.js";\nuse(SCOPE);', ["SCOPE"]],
      ["the path of the application", 'import { SCOPE } from "@/lib/scope";\nuse(SCOPE);', ["SCOPE"]],
      ["another name", `import { SCOPE as own } from "./scope";\nuse(${T}\${own}/\${slug}${T});`, [`${T}\${own}/\${slug}${T}`]],
      ["a package that passes it on under another name", 'import { OWN_SCOPE } from "@example-org/made-up";\nuse(OWN_SCOPE);', ["OWN_SCOPE"]],
      ["a package that passes on all of a file", 'import { OWN_FOLDER } from "@example-org/made-up";\nuse(OWN_FOLDER);', ["OWN_FOLDER"]],
      ["a second door of a package", 'import { OWN_OPEN } from "@example-org/made-up/own";\nuse(OWN_OPEN);', ["OWN_OPEN"]],
      ["the whole module", 'import * as made from "@example-org/made-up";\nuse(made.OWN_SCOPE, made.OTHER);', ["made.OWN_SCOPE"]],
      ["an import inside a function", 'async function f() { const { OWN_SCOPE, other } = await import("@example-org/made-up"); return `@${x}` === OWN_SCOPE; }', ["OWN_SCOPE"]],
      ["an import inside a function under another name", 'async function f() { const { OWN_SCOPE: own } = await import("@example-org/made-up"); return own; }', ["own"]],
      ["the whole module inside a function", 'async function f() { const made = await import("@example-org/made-up"); return made.OWN_SCOPE; }', ["made.OWN_SCOPE"]],
      ["the whole module without a name", 'async function f() { return (await import("@example-org/made-up")).OWN_SCOPE; }', ['(await import("@example-org/made-up")).OWN_SCOPE']],
      ["the whole module with its type", 'async function f() { const made = (await import("@example-org/made-up")) as Made; return made.OWN_SCOPE; }', ["made.OWN_SCOPE"]],
      ["one of several modules that are loaded together", 'async function f() { const [other, { OWN_SCOPE }] = await Promise.all([import("./other"), import("@example-org/made-up")]); return x === OWN_SCOPE; }', ["OWN_SCOPE"]],
      ["the whole of several modules that are loaded together", 'async function f() { const [other, made] = await Promise.all([import("./other"), import("@example-org/made-up")]); return [other.OWN_SCOPE, made.OWN_SCOPE]; }', ["made.OWN_SCOPE"]],
      ["a class made of it", 'import { SCOPE } from "./scope";\nexport class Made extends make<Kind>(SCOPE)<Kind> {}', ["SCOPE"]],
      ["no module of a call that gives something else", 'async function f() { const [made] = await Promise.allSettled([import("@example-org/made-up")]); return made.OWN_SCOPE; }', []],
      ["a full package name", `import { SCOPE } from "./scope";\nuse(${T}\${SCOPE}/host${T});`, []],
      ["a name of another module", 'import { SCOPE } from "elsewhere";\nimport { OWN_SCOPE } from "./other";\nuse(SCOPE, OWN_SCOPE);', []],
      ["an import that is not used", 'import { SCOPE } from "./scope";\nexport { SCOPE };', []],
    ])("reads %s", async (_what, code, uses) => {
      const files = { ...PACKAGE, "src/lib/scope.ts": SCOPE, "src/lib/other.ts": 'export const OWN_SCOPE = "@acme";\n', "src/lib/a.ts": `${code}\n` };
      expect(await usesOf(files)).toEqual(uses.map((use) => `src/lib/a.ts: ${use}`));
    });

    // A package without an exports map: its inner paths stand in the project's tsconfig.json.
    const MAPPED = {
      "packages/mapped/package.json": JSON.stringify({ name: "@example-org/mapped", main: "./src/index.ts" }),
      "packages/mapped/src/index.ts": "export {};\n",
      "packages/mapped/src/scope.ts": SCOPE,
      "packages/mapped/src/update-read-model.ts": 'export { SCOPE } from "./scope";\n',
    };
    it.each([
      ["a branch on it", 'import { SCOPE } from "@example-org/mapped/src/update-read-model";\nif (scope === SCOPE) go();'],
      ["a branch on it after an import inside a function", 'async function f() { const { SCOPE } = await import("@example-org/mapped/src/update-read-model"); if (scope === SCOPE) go(); }'],
    ])("reads an inner path of a package that only the project's settings name: %s", async (_what, code) => {
      expect(await usesOf({ ...MAPPED, "src/lib/a.ts": `${code}\n` })).toEqual(["src/lib/a.ts: SCOPE"]);
    });

    it("reads the source and not the types that are written beside it", async () => {
      const files = {
        "src/lib/a.ts": 'import { SCOPE } from "./scope.mjs";\nuse(SCOPE);\n',
        "src/lib/scope.mjs": SCOPE,
        "src/lib/scope.d.mts": "export declare const SCOPE: string;\n",
      };
      expect(await usesOf(files)).toEqual(["src/lib/a.ts: SCOPE"]);
    });

    it.each([
      ["in a folder of their own", { ".": { types: "./types/index.d.ts", default: "./src/index.mjs" } }, "packages/made-up/types/index.d.ts", "packages/made-up/src/index.mjs"],
      ["beside a source of another kind", { ".": { types: "./src/index.d.ts", default: "./src/index.mjs" } }, "packages/made-up/src/index.d.ts", "packages/made-up/src/index.mjs"],
      ["in the source, beside a built file that is not there", { ".": { types: "./src/index.ts", default: "./dist/index.js" } }, "packages/made-up/src/more.d.ts", "packages/made-up/src/index.ts"],
    ])("reads the source of a package whose types stand %s", async (_what, exports, types, source) => {
      const files = {
        "packages/made-up/package.json": JSON.stringify({ name: "@example-org/made-up", exports }),
        [types]: "export declare const SCOPE: string;\nexport declare function make(): void;\n",
        [source]: `${SCOPE}export function make() {}\n`,
        "src/lib/a.ts": 'import { SCOPE, make } from "@example-org/made-up";\nmake();\nuse(SCOPE);\n',
      };
      expect(await usesOf(files)).toEqual(["src/lib/a.ts: SCOPE"]);
    });

    it.each([["d.ts", "js"], ["d.mts", "mjs"], ["d.cts", "cjs"]])("reads the source beside types .%s that the project's settings name, and ends red without one", async (types, source) => {
      const m = await gate();
      const own = {
        "tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true, module: "esnext", moduleResolution: "bundler", paths: { "@example-org/mapped/own": [`./packages/mapped/src/own.${types}`] } } }),
        "packages/mapped/package.json": JSON.stringify({ name: "@example-org/mapped", main: "./src/index.ts" }),
        "packages/mapped/src/index.ts": "export {};\n",
        [`packages/mapped/src/own.${types}`]: "export declare const SCOPE: string;\n",
        "src/lib/a.ts": 'import { SCOPE } from "@example-org/mapped/own";\nuse(SCOPE); // cinatra-ai\n',
      };
      expect(await usesOf({ ...own, [`packages/mapped/src/own.${source}`]: SCOPE })).toEqual(["src/lib/a.ts: SCOPE"]);
      const got = run(m, project({ ...own, [LIST]: listOf() }));
      expect(got.code, got.text).toBe(2);
    });

    it("reads a source whose name ends like a style sheet", async () => {
      expect(await usesOf({ "src/lib/theme.css.ts": SCOPE, "src/lib/a.ts": 'import { SCOPE } from "./theme.css";\nuse(SCOPE);\n' })).toEqual(["src/lib/a.ts: SCOPE"]);
    });

    it.each(["css", "module.scss", "less", "json", "svg", "png", "webp", "woff2", "txt", "md", "wasm", "svg?url"])("passes a member of a file .%s, which is no code", async (ending) => {
      const code = `import * as file from "./a.${ending}";\nimport { part } from "@/lib/a.${ending}";\nasync function f() { const { default: one } = await import("./a.${ending}"); return [one, (await import("./a.${ending}")).default]; }\nuse(file.SCOPE, part);\n// cinatra-ai\n`;
      expect(await usesOf({ "src/lib/scope.ts": SCOPE, [`src/lib/a.${ending.split("?")[0]}`]: "{}", "src/lib/a.ts": code })).toEqual([]);
    });

    it("reads a module of the kinds .cts and .cjs", async () => {
      for (const [ending, name] of [["cts", "./scope.cjs"], ["cjs", "./scope.cjs"]]) {
        expect(await usesOf({ "src/lib/a.ts": `import { SCOPE } from "${name}";\nuse(SCOPE);\n`, [`src/lib/scope.${ending}`]: SCOPE }), ending).toEqual(["src/lib/a.ts: SCOPE"]);
      }
    });

    it("ends red for a path inside core that leads to no file, and names it", async () => {
      const m = await gate();
      const own = { ...MAPPED, "src/lib/scope.ts": SCOPE };
      for (const path of ["./gone", "@/lib/gone", "@example-org/mapped/src/gone"]) {
        const got = run(m, project({ ...own, "src/lib/a.ts": `import { SCOPE } from "${path}";\nuse(SCOPE);\n`, [LIST]: listOf() }));
        expect(got.code, got.text).toBe(2);
        expect(got.text).toContain(`src/lib/a.ts: the import "${path}" leads to no file of source code`);
      }
      const types = run(m, project({ ...own, "src/lib/only.d.ts": "export declare const SCOPE: string;\n", "src/lib/a.ts": 'import { SCOPE } from "./only";\nuse(SCOPE);\n', [LIST]: listOf() }));
      expect(types.code, types.text).toBe(2);
    });

    it("passes a type of a file that writes types only", async () => {
      const m = await gate();
      const code = 'import type { Shape } from "./shape";\nimport { type Shape as Same } from "./shape";\nexport interface Wide extends Shape { b: string }\nexport class Made implements Same { a = "" }\nexport const f = (x: Shape, y: Array<Same>): Shape => x satisfies Shape;\n';
      const root = project({ ...MAPPED, "src/lib/scope.ts": SCOPE, "src/lib/shape.d.ts": "export interface Shape { a: string }\n", "src/lib/a.ts": `${code}// cinatra-ai\n`, [LIST]: listOf(["src/lib/scope.ts", '"@cinatra-ai"'], ["packages/mapped/src/scope.ts", '"@cinatra-ai"']) });
      const got = run(m, root);
      expect(got.code, got.text).toBe(0);
    });

    // A file with types only has no source, and none of these forms leaves an import behind in the built code.
    it.each([
      ["a list of types", 'export type { Shape } from "./shape";'],
      ["a list of types under another name", 'export type { Shape as Form } from "./shape";'],
      ["a list whose names are all types", 'export { type Shape } from "./shape";'],
      ["every type of the file", 'export type * from "./shape";'],
      ["every type of the file under one name", 'export type * as shapes from "./shape";'],
      ["a type that was imported", 'import type { Shape } from "./shape";\nexport { Shape };'],
      ["a type that was imported in a list", 'import { type Shape } from "./shape";\nexport { Shape };'],
      ["a type that was imported, in a list of types", 'import type { Shape } from "./shape";\nexport type { Shape };'],
      ["every type that was imported under one name", 'import type * as shapes from "./shape";\nexport { shapes };\nexport type Form = shapes.Shape;'],
      ["a type that was imported, as the default", 'import type { Shape } from "./shape";\nexport default Shape;'],
    ])("passes %s, passed on from a file that writes types only", async (_what, code) => {
      const m = await gate();
      const got = run(m, project({ "src/lib/scope.ts": SCOPE, "src/lib/shape.d.ts": "export interface Shape { a: string }\n", "src/lib/a.ts": `${code}\n// cinatra-ai\n`, [LIST]: listOf(["src/lib/scope.ts", '"@cinatra-ai"']) }));
      expect(got.code, got.text).toBe(0);
    });

    it("reads the constant in a list that passes on types beside it, and no type for it", async () => {
      const files = {
        "src/lib/scope.ts": `${SCOPE}export type Shape = string;\n`,
        "src/lib/b.ts": 'export { SCOPE as OWN, type SCOPE as Kind, type Shape } from "./scope";\n',
        "src/lib/a.ts": 'import { OWN, type Shape } from "./b";\nimport { type SCOPE as Own } from "./scope";\nuse(OWN);\nexport { type OWN as Kind, Own };\n',
        "src/lib/c.ts": 'import { Kind } from "./b";\nuse(Kind); // cinatra-ai\n',
      };
      expect(await usesOf(files)).toEqual(["src/lib/a.ts: OWN"]);
    });

    it("reads through a file that passes on all of a file and all types of another", async () => {
      const files = {
        "src/lib/scope.ts": SCOPE,
        "src/lib/shape.d.ts": "export interface Shape { a: string }\n",
        "src/lib/b.ts": 'export type * from "./shape";\nexport * from "./scope";\n',
        "src/lib/a.ts": 'import { SCOPE } from "./b";\nuse(SCOPE);\n',
      };
      expect(await usesOf(files)).toEqual(["src/lib/a.ts: SCOPE"]);
    });

    it("reads a folder's own file that imports the file beside the folder", async () => {
      const files = {
        "src/lib/scope.ts": SCOPE,
        "src/lib/scope/index.ts": 'import { SCOPE } from "../scope";\nexport * from "../scope";\nexport const own = (one: string) => SCOPE === one;\n',
      };
      expect(await usesOf(files)).toEqual(["src/lib/scope/index.ts: SCOPE"]);
    });

    it("passes an outside package and a style sheet, which no file of core stands for", async () => {
      const code = 'import { SCOPE } from "elsewhere";\nimport * as styles from "./a.css";\nimport { OTHER } from "@example-org/made-up-extension";\nuse(SCOPE, styles.SCOPE, OTHER);\n';
      expect(await usesOf({ "src/lib/scope.ts": SCOPE, "src/lib/a.css": "", "src/lib/a.ts": code })).toEqual([]);
    });

    it("reads on through files that write neither the scope nor its first name", async () => {
      const files = {
        "src/lib/a.ts": 'import { THIRD } from "./b";\nuse(THIRD);\n',
        "src/lib/b.ts": 'import { SECOND } from "./c";\nexport { SECOND as THIRD };\n',
        "src/lib/c.ts": 'export { SCOPE as SECOND } from "./scope";\n',
        "src/lib/scope.ts": SCOPE,
      };
      expect(await usesOf(files)).toEqual(["src/lib/a.ts: THIRD"]);
    });

    it("comes to an end when files pass on each other", async () => {
      const files = {
        "src/lib/a.ts": 'export * from "./b";\nexport * from "./scope";\n',
        "src/lib/b.ts": 'export * from "./a";\nimport { SCOPE, NONE } from "./a";\nuse(SCOPE, NONE);\n',
        "src/lib/scope.ts": SCOPE,
      };
      expect(await usesOf(files)).toEqual(["src/lib/b.ts: SCOPE"]);
    });
  });

  it("does not read a test", async () => {
    expect(await usesOf({ "src/lib/scope.ts": SCOPE, "src/lib/__tests__/a.test.ts": 'import { SCOPE } from "../scope";\nuse(SCOPE);\n' })).toEqual([]);
  });
});

describe("the recorded list", () => {
  it("fails for a new place and names it, and passes when the place is recorded", async () => {
    const m = await gate();
    const open = run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listOf() }));
    expect(open.code).toBe(1);
    expect(open.text).toContain(`+ src/lib/a.ts: ${CUT} (0 -> 1)`);
    expect(run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT]) })).code).toBe(0);
  });

  it("fails for a second equal place in a recorded file", async () => {
    const m = await gate();
    const root = tree({ "src/lib/a.ts": `${CUT_FILE}export const again = (name) => name.split(${CUT});\n`, [LIST]: listOf(["src/lib/a.ts", CUT]) });
    const got = run(m, root);
    expect(got.code).toBe(1);
    expect(got.text).toContain(`+ src/lib/a.ts: ${CUT} (1 -> 2)`);
  });

  it("fails when a recorded piece is written with other spaces", async () => {
    const m = await gate();
    const [one, two] = ['"npm: @cinatra-ai/"', '"npm:  @cinatra-ai/"'];
    const got = run(m, tree({ "src/lib/a.ts": `use(${two});\n`, [LIST]: listOf(["src/lib/a.ts", one]) }));
    expect(got.code).toBe(1);
    expect(got.text).toContain(`+ src/lib/a.ts: ${two} (0 -> 1)`);
    expect(got.text).toContain(`- src/lib/a.ts: ${one}`);
  });

  it("fails for a recorded place that is gone", async () => {
    const m = await gate();
    const got = run(m, tree({ "src/lib/a.ts": "export {};\n", [LIST]: listOf(["src/lib/a.ts", CUT]) }));
    expect(got.code).toBe(1);
    expect(got.text).toContain(`- src/lib/a.ts: ${CUT}`);
  });

  const OWN_FILE = 'const OWN = "@cinatra-ai";\nexport const own = (scope) => scope === OWN;\n';
  const OWN_PLACE = ["src/lib/a.ts", '"@cinatra-ai"'];

  it("fails for a new use of a recorded constant, and passes when the use is recorded", async () => {
    const m = await gate();
    const open = run(m, tree({ "src/lib/a.ts": OWN_FILE, [LIST]: listWith([OWN_PLACE], []) }));
    expect(open.code).toBe(1);
    expect(open.text).toContain("+ src/lib/a.ts: OWN (0 -> 1)");
    expect(run(m, tree({ "src/lib/a.ts": OWN_FILE, [LIST]: listWith([OWN_PLACE], [["src/lib/a.ts", "OWN"]]) })).code).toBe(0);
  });

  it("fails for a recorded use that is gone", async () => {
    const m = await gate();
    const got = run(m, tree({ "src/lib/a.ts": OWN_FILE.split("\n")[0], [LIST]: listWith([OWN_PLACE], [["src/lib/a.ts", "OWN"]]) }));
    expect(got.code).toBe(1);
    expect(got.text).toContain("- src/lib/a.ts: OWN (0 -> 1)");
  });

  it("fails for a list without its section of uses", async () => {
    const m = await gate();
    const got = run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listWith([["src/lib/a.ts", CUT]]) }));
    expect(got.code).toBe(2);
    expect(got.text).toContain("it holds no list `uses`");
  });

  it("fails for an entry without a reason", async () => {
    const m = await gate();
    const got = run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT, 1, " "]) }));
    expect(got.code).toBe(2);
    expect(got.text).toContain("an entry without a reason");
  });
});

describe("the list against the base branch", () => {
  const A = ["src/lib/a.ts", CUT];
  const B = ["src/lib/b.ts", CUT];
  /** A tree whose list holds these places and whose two files write them as often as the list says. */
  function files(places, list = listOf(...places)) {
    const source = (rel) => {
      const count = places.find(([file]) => file === rel)?.[2] ?? (places.some(([file]) => file === rel) ? 1 : 0);
      return `export const cut = [${Array(count).fill(CUT).join(", ")}];\n`;
    };
    return { "src/lib/a.ts": source("src/lib/a.ts"), "src/lib/b.ts": source("src/lib/b.ts"), [LIST]: list };
  }
  /** A pull request's run from a base tree to a head tree. */
  function change(m, base, head, env = PULL_REQUEST_RUN) {
    const repo = makeFloorRepo({ base, head });
    cleanups.push(repo.cleanup);
    return run(m, repo.root, { ...envWithoutBase(), ...env });
  }

  it("fails for a place that the change writes and records at once", async () => {
    const m = await gate();
    const got = change(m, files([A]), files([A, B]));
    expect(got.code, got.text).toBe(1);
    expect(got.text).toContain("GREW");
    expect(got.text).toContain(`src/lib/b.ts: ${CUT} (0 -> 1)`);
  });

  it("fails for a recorded count that the change raises", async () => {
    const m = await gate();
    const got = change(m, files([A]), files([[...A, 2]]));
    expect(got.code, got.text).toBe(1);
    expect(got.text).toContain(`src/lib/a.ts: ${CUT} (1 -> 2)`);
  });

  it("passes a list that stays and a list that shrinks", async () => {
    const m = await gate();
    for (const head of [files([A, B]), files([A])]) {
      const got = change(m, files([A, B]), head);
      expect(got.code, got.text).toBe(0);
    }
  });

  /** One file that writes the scope as a constant and uses it this often, with this list. */
  const constant = (uses, list) => ({ "src/lib/a.ts": `const OWN = "@cinatra-ai";\nuse(${Array(uses).fill("OWN").join(", ")});\n`, [LIST]: list });
  const OWN = ["src/lib/a.ts", '"@cinatra-ai"'];
  const USE = ["src/lib/a.ts", "OWN"];

  it("fails for a use that the change writes and records at once", async () => {
    const m = await gate();
    for (const [before, after] of [[[], [USE]], [[USE], [[...USE, 2]]]]) {
      const got = change(m, constant(before.length, listWith([OWN], before)), constant(before.length + 1, listWith([OWN], after)));
      expect(got.code, got.text).toBe(1);
      expect(got.text).toContain("GREW");
      expect(got.text).toContain(`src/lib/a.ts: OWN (${before.length} -> ${before.length + 1})`);
    }
  });

  it("takes the first uses when the base list is from before the check read them, and still compares the places", async () => {
    const m = await gate();
    const first = change(m, constant(1, listWith([OWN])), constant(1, listWith([OWN], [USE])));
    expect(first.code, first.text).toBe(0);
    expect(first.text).toContain("only the places are compared");
    const place = { ...constant(1, listWith([OWN, B], [USE])), "src/lib/b.ts": CUT_FILE };
    const got = change(m, constant(1, listWith([OWN])), place);
    expect(got.code, got.text).toBe(1);
    expect(got.text).toContain(`src/lib/b.ts: ${CUT} (0 -> 1)`);
  });

  it("ends red when the list on the base cannot be read", async () => {
    const m = await gate();
    for (const [base, env] of [[files([A]), UNREADABLE_BASE_RUN], [files([A], "not json\n"), PULL_REQUEST_RUN], [{ "src/lib/a.ts": "export {};\n" }, PULL_REQUEST_RUN]]) {
      const got = change(m, base, files([A]), env);
      expect(got.code, got.text).toBe(2);
      expect(got.text).toContain("cannot be compared with the base");
    }
  });
});

describe("the tree of record", () => {
  it("holds every place of core on the list, and no more", async () => {
    const m = await gate();
    const lines = [];
    const out = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
    expect(m.main([], { out }), lines.join("\n")).toBe(0);
  }, 120_000);
});
