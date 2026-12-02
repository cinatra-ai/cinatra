// host-display-floor-gate, A2UI translators that serve one extension family
// (cinatra#5361, stage 1).
//
// An agent's binding names an `a2uiTranslator`; core looks the name up in a
// translator table and runs its own function, which builds the step's whole
// component tree. A table entry is a finding when the pinned extensions that
// name it form one family. The families come from the manifests alone; no
// list of names or words is used. Every package and translator name here is
// made up.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../host-display-floor-gate.mjs";

const TABLE_MODULE = "packages/example-protocol/src/example-adapter.ts";
const table = (names, { decl = "const EXAMPLE_TRANSLATORS: Readonly<Record<string, MidRunTranslator>> =" } = {}) =>
  [
    'import type { MidRunTranslator } from "./example-translator";',
    "declare const t: MidRunTranslator;",
    `export ${decl} {`,
    ...names.map((n) => `  "${n}": t,`),
    "};",
    "",
  ].join("\n");
const bind = (pkg, translator, local = "output") => ({
  cinatra: { fieldRenderers: [{ id: `${pkg}:${local}`, kind: "example-review", priority: 50, a2uiTranslator: translator }] },
});
const tablesOf = (text) => {
  try {
    return (gate.translatorTables?.(gate.parseModuleText(TABLE_MODULE, text)) ?? []).map((t) => [t.table, t.names]);
  } catch (e) {
    return `threw: ${e.message}`;
  }
};
const countsOf = (text) => {
  try {
    return gate.translatorCountItems?.(TABLE_MODULE, text) ?? [];
  } catch (e) {
    return `threw: ${e.message}`;
  }
};
/** A typed table whose body is the given member lines, after a few declarations they may use. */
const members = (lines) =>
  [
    'import type { MidRunTranslator } from "./example-translator";',
    "declare const t: MidRunTranslator;",
    "declare const key: string;",
    "declare function more(): Record<string, MidRunTranslator>;",
    "const ledgerOutput = t;",
    "export const EXAMPLE_TRANSLATORS: Record<string, MidRunTranslator> = {",
    ...lines.map((l) => `  ${l},`),
    "};",
    "",
  ].join("\n");
const familiesOf = (manifests) =>
  Object.fromEntries([...(gate.translatorFamilies?.(new Map(Object.entries(manifests))) ?? new Map())]);

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A made-up tree: the two locks, a manifest per package under extensions/, and the table module. */
function makeTree(manifests, tableText) {
  const root = mkdtempSync(join(tmpdir(), "a2ui-translators-"));
  roots.push(root);
  const put = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const lock = JSON.stringify({ packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
  for (const l of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) put(l, lock);
  for (const [name, m] of Object.entries(manifests)) {
    put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...m }));
  }
  if (tableText !== null) put(TABLE_MODULE, tableText);
  return root;
}
const cacheOf = (root) => ({
  text: (rel) => readFileSync(join(root, rel), "utf8"),
  sf: (rel) => gate.parseModule(root, rel),
});
const readTree = (root) => gate.findTranslators?.(root, gate.listTreeFiles(root), cacheOf(root)) ?? { translators: {}, counts: {} };

describe("the translator tables core declares", () => {
  it("reads every table whose declared type names the translator type, under any name", () => {
    expect(tablesOf(table(["ledger-output", "note-output"]))).toEqual([["EXAMPLE_TRANSLATORS", ["ledger-output", "note-output"]]]);
    const second = `${table(["ledger-output"])}const OTHER = { "quill-output": t } satisfies Record<string, MidRunTranslator>;\n`;
    expect(tablesOf(second)).toEqual([
      ["EXAMPLE_TRANSLATORS", ["ledger-output"]],
      ["OTHER", ["quill-output"]],
    ]);
  });

  it("reads every member form that gives the table a named entry", () => {
    const text = members([
      '"quill-output": t',
      "ledgerOutput",
      '"maple-output"(...a: Parameters<MidRunTranslator>) { return t(...a); }',
      'get "fern-output"() { return t; }',
      'set "fern-output"(_v: MidRunTranslator) {}',
      'set "only-setter-output"(_v: MidRunTranslator) {}',
    ]);
    expect(tablesOf(text)).toEqual([["EXAMPLE_TRANSLATORS", ["quill-output", "ledgerOutput", "maple-output", "fern-output"]]]);
    expect(countsOf(text)).toEqual([]);
  });

  it("reads every key form under the name the runtime uses", () => {
    const text = members([
      "quillOutput: t",
      '"maple-output": t',
      "42: t",
      '["birch-output"]: t',
      "[7]: t",
      "[`cedar-output`]: t",
    ]);
    expect(tablesOf(text)).toEqual([
      ["EXAMPLE_TRANSLATORS", ["quillOutput", "maple-output", "42", "birch-output", "7", "cedar-output"]],
    ]);
    expect(countsOf(text)).toEqual([]);
  });

  it("counts a computed member and a spread, and still reads the static entries", () => {
    const text = members(['"quill-output": t', "[key]: t", "...more()"]);
    expect(tablesOf(text)).toEqual([["EXAMPLE_TRANSLATORS", ["quill-output"]]]);
    expect(countsOf(text)).toEqual([`translator-count :: ${TABLE_MODULE} #1`, `translator-count :: ${TABLE_MODULE} #2`]);
  });

  it("counts a typed table whose value is not an object literal; a single translator is no table", () => {
    const text = [
      'import type { MidRunTranslator } from "./example-translator";',
      "declare const t: MidRunTranslator;",
      'export const BUILT: Map<string, MidRunTranslator> = new Map([["quill-output", t]]);',
      "export const ONE: MidRunTranslator | undefined = t;",
      "",
    ].join("\n");
    expect(tablesOf(text)).toEqual([["BUILT", []]]);
    expect(countsOf(text)).toEqual([`translator-count :: ${TABLE_MODULE} #1`]);
  });

  it("reads a namespace-qualified translator type", () => {
    const text = [
      'import type * as A2UI from "./example-translator";',
      "declare const t: A2UI.MidRunTranslator;",
      'export const Q: Record<string, A2UI.MidRunTranslator> = { "quill-output": t };',
      "",
    ].join("\n");
    expect(tablesOf(text)).toEqual([["Q", ["quill-output"]]]);
  });

  it("a refactor of the real table to methods gives the same four items", () => {
    const ADAPTER = "packages/agent-ui-protocol/src/a2ui-adapter.ts";
    const real = readFileSync(join(String(gate.REPO_ROOT), ADAPTER), "utf8");
    const refactored = real.replace(/^(\s+)"([a-z-]+)": (translate\w+),$/gm, '$1"$2"(...a: Parameters<MidRunTranslator>) { return $3(...a); },');
    expect(refactored).not.toBe(real);
    const manifests = gate.loadPinnedManifests(String(gate.REPO_ROOT));
    const keysOf = (text) => {
      const root = mkdtempSync(join(tmpdir(), "a2ui-translators-real-"));
      roots.push(root);
      mkdirSync(dirname(join(root, ADAPTER)), { recursive: true });
      writeFileSync(join(root, ADAPTER), text);
      try {
        return Object.keys(gate.findTranslators?.(root, [ADAPTER], cacheOf(root), { manifests })?.translators ?? {}).sort();
      } catch (e) {
        return `threw: ${e.message}`;
      }
    };
    const before = keysOf(real);
    expect(before.length).toBe(4);
    expect(keysOf(refactored)).toEqual(before);
  });
});

// Every declaration form gives exactly one outcome: read with its entries, or
// counted. A typed table is never skipped. "none" marks a single translator.
const FORM_PREAMBLE = [
  'import type { MidRunTranslator } from "./example-translator";',
  "declare const fn: MidRunTranslator;",
  "declare function make(): Record<string, MidRunTranslator>;",
  "",
].join("\n");
const R = "Record<string, MidRunTranslator>";
const O = '{ "new-output": fn }';
const READ = { read: ["new-output"] };
const COUNTED = "counted";
const FORMS = [
  ["annotation with an object", `const EXTRA: ${R} = ${O};`, READ],
  ["annotation without a value (finding 1)", `let EXTRA: ${R};\nEXTRA = ${O};`, COUNTED],
  ["var with an object", `var EXTRA: ${R} = ${O};`, READ],
  ["let with an object", `let EXTRA: ${R} = ${O};`, READ],
  ["as alone", `const EXTRA = ${O} as ${R};`, READ],
  ["satisfies alone", `const EXTRA = ${O} satisfies ${R};`, READ],
  ["angle-bracket assertion alone", `const EXTRA = <${R}>${O};`, READ],
  ["non-null over a wrapper", `const EXTRA = (${O} satisfies ${R})!;`, READ],
  ["as inside satisfies", `const EXTRA = (${O} as ${R}) satisfies ${R};`, READ],
  ["satisfies inside as", `const EXTRA = (${O} satisfies ${R}) as ${R};`, READ],
  ["satisfies in parentheses (finding 2)", `const EXTRA = (${O} satisfies ${R});`, READ],
  ["as in parentheses", `const EXTRA = (${O} as ${R});`, READ],
  ["annotation with a value in parentheses", `const EXTRA: ${R} = (${O});`, READ],
  ["Object.freeze under satisfies", `const EXTRA = Object.freeze(${O}) satisfies Readonly<${R}>;`, READ],
  ["a call", `const EXTRA: ${R} = make();`, COUNTED],
  ["a call under non-null", `const EXTRA: ${R} = make()!;`, COUNTED],
  ["an identifier", `const base = make();\nconst EXTRA: ${R} = base;`, COUNTED],
  ["new Map", "const EXTRA: Map<string, MidRunTranslator> = new Map();", COUNTED],
  ["a conditional", `const EXTRA: ${R} = make() ?? ${O};`, COUNTED],
  ["a destructured declaration", `const { EXTRA }: { EXTRA: ${R} } = { EXTRA: make() };`, COUNTED],
  ["in a for head", `for (let EXTRA: ${R} = ${O}; ; ) { break; }`, READ],
  ["inside a function body", `export function f() {\n  const EXTRA: ${R} = ${O};\n  return EXTRA;\n}`, READ],
  ["inside a class static block", `export class C {\n  static {\n    const EXTRA: ${R} = ${O};\n    void EXTRA;\n  }\n}`, READ],
  ["a class property with an object", `export class C {\n  EXTRA: ${R} = ${O};\n}`, READ],
  ["a class property without a value", `export class C {\n  EXTRA!: ${R};\n}`, COUNTED],
  ["a function parameter", `export function use(EXTRA: ${R}) {\n  return EXTRA;\n}`, COUNTED],
  ["a single translator", "const one: MidRunTranslator = fn;", "none"],
  ["a parameter of a translator's arguments", "export function g(...a: Parameters<MidRunTranslator>) {\n  return fn(...a);\n}", "none"],
  ["a callback that takes a translator", "export function h(cb: (t: MidRunTranslator) => void) {\n  cb(fn);\n}", "none"],
];
const outcomeOf = (text) => {
  const tables = tablesOf(text);
  const counts = countsOf(text);
  if (typeof tables === "string") return tables;
  if (typeof counts === "string") return counts;
  if (tables.length === 0 && counts.length === 0) return "none";
  if (counts.length === 1 && tables.every(([, names]) => names.length === 0)) return COUNTED;
  if (counts.length === 0 && tables.length === 1) return { read: tables[0][1] };
  return JSON.stringify({ tables, counts });
};

describe("every declaration form of a typed table is read or counted, never skipped", () => {
  it.each(FORMS)("%s", (_label, decl, expected) => {
    expect(outcomeOf(`${FORM_PREAMBLE}${decl}\n`)).toEqual(expected);
  });
});

describe("a non-static member is refused when its count grows against the base", () => {
  const FILES = [
    "packages/agents/src/register-default-renderers.ts",
    "scripts/extensions/agent-binding-kinds.mjs",
    "packages/agents/src/hitl-gate-submit.ts",
    "packages/agents/src/orchestrator-mid-run-hitl.ts",
  ];
  it("a second computed member is a new counted item; a static entry is not", () => {
    const repo = mkdtempSync(join(tmpdir(), "a2ui-translators-base-"));
    roots.push(repo);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], { cwd: repo, encoding: "utf8" }).trim();
    const put = (rel, text) => {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), text);
    };
    git("init", "-q");
    for (const rel of FILES) put(rel, readFileSync(join(String(gate.REPO_ROOT), rel), "utf8"));
    put(TABLE_MODULE, members(['"quill-output": t', "[key]: t"]));
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    put(TABLE_MODULE, members(['"quill-output": t', '"maple-output": t', "[key]: t"]));
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
    put(TABLE_MODULE, members(['"quill-output": t', "[key]: t", "...more()"]));
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`translator-count :: ${TABLE_MODULE} #2`]);
  });
});

describe("the family of a translator, from the pinned manifests", () => {
  it("a translator that one made-up extension names is for one family", () => {
    expect(familiesOf({ "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output"), "@example-org/maple-agent": {} })).toEqual({
      "ledger-output": { users: ["@example-org/quill-agent"], single: true },
    });
  });

  it("a translator that an extension and the package it names use together is for one family", () => {
    expect(
      familiesOf({
        "@example-org/quill-agent": { cinatra: { uses: ["@example-org/quill-views"] } },
        "@example-org/quill-views": bind("@example-org/quill-agent", "ledger-output"),
      }),
    ).toEqual({ "ledger-output": { users: ["@example-org/quill-agent", "@example-org/quill-views"], single: true } });
  });

  it("a translator that two unrelated made-up extensions name is shared", () => {
    expect(
      familiesOf({
        "@example-org/quill-agent": bind("@example-org/quill-agent", "row-output"),
        "@other-org/maple-agent": bind("@other-org/maple-agent", "row-output"),
      }),
    ).toEqual({ "row-output": { users: ["@example-org/quill-agent", "@other-org/maple-agent"], single: false } });
  });
});

describe("the section `translators` of a made-up tree", () => {
  const manifests = {
    "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output"),
    "@example-org/maple-agent": bind("@example-org/maple-agent", "row-output"),
    "@other-org/fern-agent": bind("@other-org/fern-agent", "row-output"),
  };

  it("finds the one-family entry, and counts the shared and the unnamed ones", () => {
    const r = readTree(makeTree(manifests, table(["ledger-output", "row-output", "spare-output"])));
    expect(r.translators).toEqual({ [`ledger-output :: ${TABLE_MODULE}`]: { users: ["@example-org/quill-agent"] } });
    expect(r.counts).toEqual({ single: 1, shared: 1, unnamed: 1 });
  });

  it("fails closed when a locked package has no readable manifest", () => {
    const root = makeTree(manifests, table(["ledger-output"]));
    rmSync(join(root, "extensions", "other-org"), { recursive: true, force: true });
    expect(() => readTree(root)).toThrow(gate.ScannerError);
  });

  it("needs no extension tree when core holds no translator table", () => {
    const root = makeTree(manifests, null);
    rmSync(join(root, "extensions"), { recursive: true, force: true });
    expect(readTree(root).translators).toEqual({});
  });
});

describe("the recorded list only shrinks", () => {
  const KEY = `ledger-output :: ${TABLE_MODULE}`;
  const floor = (translators) => {
    const f = Object.fromEntries((gate.SECTIONS ?? []).map((s) => [s, {}]));
    f.translators = translators;
    return f;
  };

  it("a new entry is refused and a recorded one passes", () => {
    const live = floor({ [KEY]: { users: ["@example-org/quill-agent"] } });
    expect(gate.checkFloor(floor({}), live).grown).toEqual([`translators :: ${KEY} (0 -> 1)`]);
    expect(gate.checkFloor(floor({ [KEY]: { owner: "cinatra#1" } }), live).grown).toEqual([]);
  });

  it("a removed entry is accepted: it is stale until ratcheted, and the ratchet drops it", () => {
    const committed = floor({ [KEY]: { owner: "cinatra#1" } });
    expect(gate.checkFloor(committed, floor({})).stale).toEqual([`translators :: ${KEY} (1 -> 0)`]);
    const { grown, baseline } = gate.composeBaseline(committed, floor({}));
    expect(grown).toEqual([]);
    expect(baseline.translators).toEqual({});
  });
});

describe("test of record: the translators of the real tree", () => {
  it("gives exactly the recorded entries", () => {
    const root = String(gate.REPO_ROOT);
    const files = gate.listTreeFiles(root);
    const r = readTree(root);
    const recorded = JSON.parse(readFileSync(join(root, gate.BASELINE_REL), "utf8")).translators ?? {};
    expect(Object.keys(recorded).length).toBeGreaterThan(0);
    expect(Object.keys(r.translators).sort()).toEqual(Object.keys(recorded).sort());
    expect(files.length).toBeGreaterThan(0);
  });
});
