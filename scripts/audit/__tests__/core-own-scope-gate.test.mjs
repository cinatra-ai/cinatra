// core-own-scope-gate tests (cinatra#7871).
//
// The check is imported inside each test, so a checkout without it fails every
// case by an assertion. The fixtures are made-up core files. The last block is
// the TEST OF RECORD: it holds the committed list against the real tree.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const root = mkdtempSync(join(tmpdir(), "core-own-scope-"));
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
  /** The uses a tree of these files has, each `file: code` as often as it stands. */
  async function usesOf(files) {
    const m = await gate();
    return Object.entries(m.scanTree(tree(files)).uses ?? {}).flatMap(([key, count]) => Array(count).fill(key)).sort();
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
    // A tag gets each value on its own, apart from the text around it.
    ["a value of a tagged template", `rows.where(sql${T}\${slugExpr} = \${SCOPE}${T});`, ["SCOPE"]],
    ["a value of a tagged template with a text behind it", `sql${T}\${SCOPE}/host = \${name}${T};`, ["SCOPE"]],
    ["an open name as a value of a tagged template", `sql${T}\${name} = \${SCOPE + "/"}${T};`, ['SCOPE + "/"']],
    ["a tagged template inside another one", `sql${T}a and \${on ? sql${T}b = \${SCOPE}${T} : sql${T}true${T}}${T};`, ["SCOPE"]],
    ["a tagged template inside a template", `use(${T}a \${sql${T}b = \${SCOPE}${T}} c${T});`, ["SCOPE"]],
    ["a tagged template behind a plus", `use("a " + sql${T}b = \${SCOPE}${T});`, ["SCOPE"]],
    ["both values of one tagged template", `sql${T}\${SCOPE} = any(\${[SCOPE, name]})${T};`, ["SCOPE", "SCOPE"]],
    // The other places where core has a constant today.
    ["an argument, a list and a joined list", 'use(SCOPE, [SCOPE], [SCOPE, slug].join("/"));', ["SCOPE", "SCOPE", "SCOPE"]],
    ["a key of a map and a computed key", "use(map[SCOPE], { [SCOPE]: 1 });", ["SCOPE", "SCOPE"]],
    ["a property and a result", "function f() { use({ scope: SCOPE }); return SCOPE; }", ["SCOPE", "SCOPE"]],
    ["a case", "switch (scope) { case SCOPE: go(); }", ["SCOPE"]],
  ])("reports %s", async (_what, code, uses) => {
    expect(await inFile(code)).toEqual(uses);
  });

  it.each([
    ["the scope without its sign", 'const OWN = "cinatra-ai";', `use(${T}@\${OWN}/\${slug}${T}, OWN);`, ["OWN", `${T}@\${OWN}/\${slug}${T}`]],
    ["an open name", 'const OWN = "@cinatra-ai/";', `use(OWN, ${T}\${OWN}\${slug}${T});`, ["OWN", `${T}\${OWN}\${slug}${T}`]],
    ["written as a template", `const OWN = ${T}@cinatra-ai${T};`, "use(OWN);", ["OWN"]],
    ["a value with its type", 'const OWN = ("@cinatra-ai" as const) satisfies string;', "use(OWN);", ["OWN"]],
    ["a constant of a function", "", 'function f(scope) { const OWN = "@cinatra-ai"; return scope === OWN; }', ["OWN"]],
    ["a constant with its type in front", 'const OWN = <const>"@cinatra-ai";', "use(OWN);", ["OWN"]],
    ["a call with a type behind it", 'const OWN = "@cinatra-ai";', "const made = make(OWN)<Kind>;", ["OWN"]],
    ["a constant beside a type of its name", 'type OWN = "@acme";\nconst OWN = "@cinatra-ai";', "use(OWN);", ["OWN"]],
    ["a constant made of another one", `${SCOPE}const OPEN = ${T}\${SCOPE}/${T};`, "name.startsWith(OPEN);", ["OPEN", `${T}\${SCOPE}/${T}`]],
    ["a constant with another one behind the scope", `const SLASH = "/";\nconst OPEN = ${T}@cinatra-ai\${SLASH}${T};`, "name.startsWith(OPEN);", ["OPEN"]],
    ["a text before the scope", `${SCOPE}const NPM = "npm:" + SCOPE;`, `use(${T}\${NPM}/\${slug}${T});`, [`${T}\${NPM}/\${slug}${T}`]],
  ])("reads a constant that is %s", async (_what, first, code, uses) => {
    expect(await inFile(code, `${first}\n`)).toEqual(uses);
  });

  it.each([
    ["a full package name in a template", `use(${T}\${SCOPE}/host${T}, ${T}\${SCOPE}/host/\${path}${T});`],
    ["a full package name with a plus", 'use(SCOPE + "/host");'],
    ["a full package name as a value of a tagged template", `sql${T}\${name} = \${SCOPE + "/host"} or \${name} = \${${T}\${SCOPE}/host${T}}${T};`],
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

  // Another file of core is known by the name of its constant alone: it is not opened for the import.
  const HOLDER = { "packages/made-up/src/scope.ts": `${SCOPE}export const HOST = "@cinatra-ai/host", OPEN = "@cinatra-ai/";\nconst INNER = "@cinatra-ai";\nexport let CHANGED = "@cinatra-ai";\n` };
  it.each([
    ["a package of core", 'import { SCOPE } from "@cinatra-ai/made-up";\nif (scope === SCOPE) go();', ["SCOPE"]],
    ["a relative path", 'import { SCOPE } from "../../packages/made-up/src/scope";\nuse(SCOPE);', ["SCOPE"]],
    ["the path of the application", 'import { SCOPE } from "@/lib/scope";\nuse(SCOPE);', ["SCOPE"]],
    ["another name", `import { SCOPE as own } from "@cinatra-ai/made-up";\nuse(${T}\${own}/\${slug}${T});`, [`${T}\${own}/\${slug}${T}`]],
    ["the second constant of a line", 'import { OPEN } from "@cinatra-ai/made-up";\nname.startsWith(OPEN);', ["OPEN"]],
    ["an import inside a function", 'async function f() { const { SCOPE, other } = await import("@cinatra-ai/made-up"); return scope === SCOPE; }', ["SCOPE"]],
    ["an import inside a function under another name", 'async function f() { const { SCOPE: own } = await import("@cinatra-ai/made-up"); return own; }', ["own"]],
    ["an import inside a function with its type", 'async function f() { const { SCOPE } = (await import("@cinatra-ai/made-up")) as Made; return SCOPE; }', ["SCOPE"]],
    ["a module that is not there", 'import { SCOPE } from "./gone";\nuse(SCOPE);', ["SCOPE"]],
    ["a constant made of it", `import { SCOPE } from "@cinatra-ai/made-up";\nconst OWN = ${T}\${SCOPE}/${T};\nuse(OWN);`, ["OWN", `${T}\${SCOPE}/${T}`]],
    ["a full package name", `import { SCOPE } from "@cinatra-ai/made-up";\nuse(${T}\${SCOPE}/host${T});`, []],
    ["a constant that is a full package name", 'import { HOST } from "@cinatra-ai/made-up";\nuse(HOST);', []],
    ["a name of an outside package", 'import { SCOPE } from "elsewhere";\nuse(SCOPE);', []],
    ["a name that is imported as a type", 'import { type SCOPE } from "@cinatra-ai/made-up";\nuse(SCOPE);', []],
    ["a name that core does not export as such a constant", 'import { INNER, CHANGED, gone } from "@cinatra-ai/made-up";\nuse(INNER, CHANGED, gone);', []],
    ["a name taken out of another value", "const { SCOPE } = row; use(SCOPE);", []],
    ["a name taken out of a call with the path of a module", 'const { SCOPE } = settingsOf("@/lib/made-up"); use(SCOPE);', []],
    ["a module that is not there, for a name nobody knows", 'import { REGION } from "./gone";\nuse(REGION);', []],
    ["an import that is not used", 'import { SCOPE } from "@cinatra-ai/made-up";\nexport { SCOPE };', []],
  ])("reads by its name, from an import: %s", async (_what, code, uses) => {
    expect(await usesOf({ ...HOLDER, "src/lib/a.ts": `${code}\n` })).toEqual(uses.map((use) => `src/lib/a.ts: ${use}`));
  });

  it.each([
    ["a module imported as a whole", 'import * as made from "@cinatra-ai/made-up";\nif (scope === made.SCOPE) go();', ["made.SCOPE"]],
    ["its length", 'import * as made from "@/lib/scope";\nname.slice(made.SCOPE.length + 1);', ["made.SCOPE"]],
    ["an open name", `import * as made from "./scope";\nuse(${T}\${made.SCOPE}/\${slug}${T}, made.SCOPE + "/");`, [`${T}\${made.SCOPE}/\${slug}${T}`, 'made.SCOPE + "/"']],
    ["a constant made of it", `import * as made from "./scope";\nconst OWN = ${T}\${made.SCOPE}/${T};\nuse(OWN);`, ["OWN", `${T}\${made.SCOPE}/${T}`]],
    ["a module kept in a constant", 'async function f() { const made = await import("@cinatra-ai/made-up"); return scope === made.SCOPE; }', ["made.SCOPE"]],
    ["a module read where it is loaded", 'const own = (await import("@cinatra-ai/made-up")).SCOPE;', ['(await import("@cinatra-ai/made-up")).SCOPE']],
    ["a name taken out of such a module", 'import * as made from "@cinatra-ai/made-up";\nconst { SCOPE: own } = made;\nuse(own);', ["own"]],
    ["a full package name", `import * as made from "@cinatra-ai/made-up";\nuse(${T}\${made.SCOPE}/host${T}, made.HOST);`, []],
    ["an outside package", 'import * as made from "elsewhere";\nuse(made.SCOPE);', []],
    ["a module imported as a type", 'import type * as made from "@cinatra-ai/made-up";\nuse(made.SCOPE);', []],
    ["the type of it", 'import * as made from "@cinatra-ai/made-up";\nlet own: typeof made.SCOPE;', []],
    ["another name of the module", 'import * as made from "@cinatra-ai/made-up";\nuse(made.INNER, made.gone, made);', []],
    ["a parameter that is spelled like the module", 'import * as made from "@cinatra-ai/made-up";\nconst f = (made) => made.SCOPE;', []],
    ["a property of a value of the module", 'import * as made from "@cinatra-ai/made-up";\nuse(made.row.SCOPE);', []],
  ])("reads through the module: %s", async (_what, code, uses) => {
    expect(await usesOf({ ...HOLDER, "src/lib/a.ts": `${code}\n` })).toEqual(uses.map((use) => `src/lib/a.ts: ${use}`));
  });

  it.each([
    ["from the other file", { "b.ts": 'export { SCOPE as OWN } from "./scope";' }],
    ["from an import", { "b.ts": 'import { SCOPE } from "./scope";\nexport { SCOPE as OWN };' }],
    ["from an import that has a name of its own", { "b.ts": 'import { SCOPE as mine } from "./scope";\nexport { mine as OWN };' }],
    ["twice", { "b.ts": 'export { FIRST as OWN } from "./c";', "c.ts": 'export { SCOPE as FIRST } from "./scope";' }],
    ["from the file that declares it", { "b.ts": 'const HELD = "@cinatra-ai";\nexport { HELD as OWN };' }],
    ["from the file that declares it, under its own name", { "b.ts": 'const OWN = "@cinatra-ai";\nexport { OWN };' }],
    ["not: a full package name", { "b.ts": 'export { HOST as OWN } from "./scope";' }, []],
    ["not: a type", { "b.ts": 'export type { SCOPE as OWN } from "./scope";' }, []],
    ["not: a name of an outside package", { "b.ts": 'export { SCOPE as OWN } from "elsewhere";' }, []],
    ["not: another constant", { "b.ts": 'const HELD = "@acme";\nexport { HELD as OWN };' }, []],
  ])("reads a constant that is passed on under another name, %s", async (_what, files, uses = ["src/lib/a.ts: OWN", "src/lib/a.ts: all.OWN"]) => {
    const passed = Object.fromEntries(Object.entries(files).map(([name, text]) => [`src/lib/${name}`, `${text}\n`]));
    expect(await usesOf({ ...HOLDER, ...passed, "src/lib/a.ts": 'import { OWN } from "./b";\nimport * as all from "./b";\nuse(OWN, all.OWN);\n' })).toEqual(uses);
  });

  it("reads a constant that is declared with one of another file as its value", async () => {
    const files = { ...HOLDER, "src/lib/b.ts": 'import { SCOPE } from "./scope";\nexport const OWN = SCOPE;\n', "src/lib/a.ts": 'import { OWN } from "./b";\nuse(OWN);\n' };
    expect(await usesOf(files)).toEqual(["src/lib/a.ts: OWN", "src/lib/b.ts: SCOPE"]);
  });

  it("does not follow a default export", async () => {
    const files = { ...HOLDER, "src/lib/b.ts": 'export { SCOPE as default } from "./scope";\n', "src/lib/a.ts": 'import { default as other } from "./c";\nuse(other);\n' };
    expect(await usesOf(files)).toEqual([]);
  });

  it("reads a folder's own file that imports the file beside the folder", async () => {
    const files = { "src/lib/scope.ts": SCOPE, "src/lib/scope/index.ts": 'import { SCOPE } from "../scope";\nexport * from "../scope";\nexport const own = (one: string) => SCOPE === one;\n' };
    expect(await usesOf(files)).toEqual(["src/lib/scope/index.ts: SCOPE"]);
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
