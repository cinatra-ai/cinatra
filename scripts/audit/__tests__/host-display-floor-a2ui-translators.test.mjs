// host-display-floor-gate, A2UI translators that serve one extension family
// (cinatra#5361, stage 1).
//
// An agent's binding names an `a2uiTranslator`; core's lookup reads that name in
// a table and runs core's own function, which builds the step's whole component
// tree. The check reads exactly the table that this lookup reads, followed
// through imports and re-exports. A table entry is a finding when the pinned
// extensions that name it form one family. The families come from the
// manifests alone; no list of names or words is used. Every package, table and
// translator name here is made up.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../host-display-floor-gate.mjs";

const LOOKUP = "packages/agents/src/field-renderer-bindings.server.ts";
const PROTOCOL_INDEX = "packages/example-protocol/src/index.ts";
const TABLE_MODULE = "packages/example-protocol/src/example-adapter.ts";

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022",
    lib: ["esnext"],
    strict: true,
    module: "esnext",
    moduleResolution: "bundler",
    noEmit: true,
    types: [],
  },
});

/** The table module: a table EXAMPLE_TRANSLATORS with the given value. */
const tableModule = (value) =>
  [
    "export type Translator = (surfaceId: string) => unknown[];",
    "declare const t: Translator;",
    "declare const key: string;",
    "declare function more(): Record<string, Translator>;",
    "declare const registry: { freeze<T>(x: T): T };",
    "declare function make(): Record<string, Translator>;",
    "const ledgerOutput = t;",
    `export const EXAMPLE_TRANSLATORS: Record<string, Translator> = ${value};`,
    "void key; void more; void registry; void make; void ledgerOutput;",
    "",
  ].join("\n");
const objectOf = (members) => `{\n${members.map((m) => `  ${m},`).join("\n")}\n}`;
const LOOKUP_TEXT = [
  'import { EXAMPLE_TRANSLATORS } from "../../example-protocol/src/index";',
  "export function resolve(binding: { a2uiTranslator?: string }) {",
  "  if (!binding.a2uiTranslator) return undefined;",
  "  return EXAMPLE_TRANSLATORS[binding.a2uiTranslator];",
  "}",
  "",
].join("\n");
const bind = (pkg, translator, local = "output") => ({
  cinatra: { fieldRenderers: [{ id: `${pkg}:${local}`, kind: "example-review", priority: 50, a2uiTranslator: translator }] },
});
const familiesOf = (manifests) =>
  Object.fromEntries([...(gate.translatorFamilies?.(new Map(Object.entries(manifests))) ?? new Map())]);

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A made-up tree: tsconfig, the two locks, a manifest per package under extensions/, the lookup, a re-export and the table. */
function makeTree(
  manifests,
  { table = objectOf(['"ledger-output": t']), lookup = LOOKUP_TEXT, tableText = null, index = 'export { EXAMPLE_TRANSLATORS } from "./example-adapter";\n' } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "a2ui-translators-"));
  roots.push(root);
  const put = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put("tsconfig.json", TSCONFIG);
  const lock = JSON.stringify({ packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
  for (const l of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) put(l, lock);
  for (const [name, m] of Object.entries(manifests)) {
    put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...m }));
  }
  if (lookup !== null) put(LOOKUP, lookup);
  put(PROTOCOL_INDEX, index);
  put(TABLE_MODULE, tableText ?? tableModule(table));
  return root;
}
const cacheOf = (root) => ({
  text: (rel) => readFileSync(join(root, rel), "utf8"),
  sf: (rel) => gate.parseModule(root, rel),
});
const readTree = (root, opts) => gate.findTranslators?.(root, opts) ?? { translators: {}, translatorCounts: {}, counts: {} };
/** The outcome of reading a tree: its sections, or the scanner error's message. */
const outcome = (root) => {
  try {
    const r = readTree(root);
    return { translators: r.translators, translatorCounts: r.translatorCounts, counts: r.counts };
  } catch (e) {
    return e instanceof gate.ScannerError ? `scanner error: ${e.message}` : `other error: ${e.message}`;
  }
};
/** The scanner error's message of reading a tree, or "no scanner error". */
const errorOf = (root) => {
  const r = outcome(root);
  return typeof r === "string" ? r : "no scanner error";
};
/** The entry names and the count of members without a fixed name, for one table value. */
const entriesOf = (members) => {
  const root = makeTree({ "@example-org/quill-agent": {} }, { table: objectOf(members) });
  const r = outcome(root);
  if (typeof r === "string") return r;
  const sf = gate.parseModule(root, TABLE_MODULE);
  const decl = sf.statements.flatMap((st) => st.declarationList?.declarations ?? []).find((d) => d.name.text === "EXAMPLE_TRANSLATORS");
  const t = gate.readTranslatorTable?.(TABLE_MODULE, decl) ?? { names: [], unread: 0 };
  return { names: t.names, unread: t.unread };
};

describe("the members of the looked-up table", () => {
  it("reads every member form that gives the table a named entry", () => {
    expect(
      entriesOf([
        '"quill-output": t',
        "ledgerOutput",
        '"maple-output"(surfaceId: string) { return t(surfaceId); }',
        'get "fern-output"() { return t; }',
        'set "fern-output"(_v: unknown) {}',
        'set "only-setter-output"(_v: unknown) {}',
      ]),
    ).toEqual({ names: ["quill-output", "ledgerOutput", "maple-output", "fern-output"], unread: 0 });
  });

  it("reads every key form under the name the runtime uses", () => {
    expect(
      entriesOf(["quillOutput: t", '"maple-output": t', "42: t", '["birch-output"]: t', "[7]: t", "[`cedar-output`]: t"]),
    ).toEqual({ names: ["quillOutput", "maple-output", "42", "birch-output", "7", "cedar-output"], unread: 0 });
  });

  it("counts a computed member and a spread, and still reads the fixed entries", () => {
    expect(entriesOf(['"quill-output": t', "[key]: t", "...more()"])).toEqual({ names: ["quill-output"], unread: 2 });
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

describe("the table the lookup reads, in a made-up tree", () => {
  const manifests = {
    "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output"),
    "@example-org/maple-agent": bind("@example-org/maple-agent", "row-output"),
    "@other-org/fern-agent": bind("@other-org/fern-agent", "row-output"),
  };
  const THREE = objectOf(['"ledger-output": t', '"row-output": t', '"spare-output": t']);

  it("follows the lookup through an import and a re-export, and finds the one-family entry", () => {
    expect(outcome(makeTree(manifests, { table: THREE }))).toEqual({
      translators: { [`${TABLE_MODULE} :: EXAMPLE_TRANSLATORS :: ledger-output`]: { users: ["@example-org/quill-agent"] } },
      translatorCounts: {},
      counts: { single: 1, shared: 1, unnamed: 1 },
    });
  });

  it("reads a table under exactly Object.freeze", () => {
    const r = outcome(makeTree(manifests, { table: `Object.freeze(${THREE}) satisfies Record<string, Translator>` }));
    expect(r.translators).toEqual({ [`${TABLE_MODULE} :: EXAMPLE_TRANSLATORS :: ledger-output`]: { users: ["@example-org/quill-agent"] } });
  });

  it("counts the members without a fixed name of the looked-up table", () => {
    const r = outcome(makeTree(manifests, { table: objectOf(['"ledger-output": t', "[key]: t"]) }));
    expect(r.translatorCounts).toEqual({ [`${TABLE_MODULE} :: EXAMPLE_TRANSLATORS`]: { count: 1 } });
  });

  it("fails closed when the lookup is gone", () => {
    const lookup = LOOKUP_TEXT.replace("EXAMPLE_TRANSLATORS[binding.a2uiTranslator]", "undefined");
    expect(errorOf(makeTree(manifests, { lookup }))).toMatch(/^scanner error: .*holds no lookup .*cannot see which translator table/);
  });

  it("fails closed when the lookup module is absent", () => {
    expect(errorOf(makeTree(manifests, { lookup: null }))).toMatch(/^scanner error: .*is absent/);
  });

  it("fails closed when the looked-up value is a call", () => {
    expect(errorOf(makeTree(manifests, { table: "make()" }))).toMatch(/^scanner error: .*EXAMPLE_TRANSLATORS.*has no object literal/);
  });

  it("does not take a freeze of another object for Object.freeze", () => {
    expect(errorOf(makeTree(manifests, { table: `registry.freeze(${THREE})` }))).toMatch(/^scanner error: .*has no object literal/);
  });

  it("fails closed when a locked package has no readable manifest", () => {
    const root = makeTree(manifests, { table: THREE });
    rmSync(join(root, "extensions", "other-org"), { recursive: true, force: true });
    expect(errorOf(root)).toMatch(/^scanner error: cannot read the translators/);
  });
});

describe("every import and export form the compiler resolves is followed to the table", () => {
  const manifests = { "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output") };
  const FOUND = { [`${TABLE_MODULE} :: EXAMPLE_TRANSLATORS :: ledger-output`]: { users: ["@example-org/quill-agent"] } };
  const lookupOf = (importLine, target) =>
    [importLine, `export const resolve = (b: { a2uiTranslator: string }) => ${target}[b.a2uiTranslator];`, ""].join("\n");
  const FORMS = [
    ["a named import of the declaring module", { lookup: lookupOf('import { EXAMPLE_TRANSLATORS } from "../../example-protocol/src/example-adapter";', "EXAMPLE_TRANSLATORS") }],
    ["a named import through a re-export", { lookup: LOOKUP_TEXT }],
    [
      "a default re-export of a default-exported variable",
      {
        index: 'export { default as EXAMPLE_TRANSLATORS } from "./example-adapter";\n',
        tableText: `${tableModule(objectOf(['"ledger-output": t']))}export default EXAMPLE_TRANSLATORS;\n`,
      },
    ],
    [
      "a namespace re-export and a property access",
      {
        index: 'export * as ns from "./example-adapter";\n',
        lookup: lookupOf('import { ns } from "../../example-protocol/src/index";', "ns.EXAMPLE_TRANSLATORS"),
      },
    ],
    ["a namespace import and a property access", { lookup: lookupOf('import * as m from "../../example-protocol/src/example-adapter";', "m.EXAMPLE_TRANSLATORS") }],
    [
      "a local alias",
      {
        lookup: [
          'import { EXAMPLE_TRANSLATORS } from "../../example-protocol/src/index";',
          "const ALIAS = EXAMPLE_TRANSLATORS;",
          "export const resolve = (b: { a2uiTranslator: string }) => ALIAS[b.a2uiTranslator];",
          "",
        ].join("\n"),
      },
    ],
  ];
  it.each(FORMS)("%s", (_label, opts) => {
    expect(outcome(makeTree(manifests, opts)).translators).toEqual(FOUND);
  });

  it("fails closed when a property of a namespace does not resolve", () => {
    const lookup = lookupOf('import * as m from "../../example-protocol/src/example-adapter";', "(m as any).MISSING_TABLE");
    expect(errorOf(makeTree(manifests, { lookup }))).toMatch(/^scanner error: /);
  });
});

describe("each looked-up table keeps its own identity", () => {
  const manifests = { "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output") };

  it("two tables in one module that hold the same name give two findings", () => {
    const tableText = [
      "type Translator = (surfaceId: string) => unknown[];",
      "declare const t: Translator;",
      'export const FIRST: Record<string, Translator> = { "ledger-output": t };',
      'export const SECOND: Record<string, Translator> = { "ledger-output": t };',
      "",
    ].join("\n");
    const lookup = [
      'import { FIRST, SECOND } from "../../example-protocol/src/example-adapter";',
      "export const resolve = (b: { a2uiTranslator: string }) => FIRST[b.a2uiTranslator] ?? SECOND[b.a2uiTranslator];",
      "",
    ].join("\n");
    const r = outcome(makeTree(manifests, { tableText, lookup }));
    expect(Object.keys(r.translators ?? {}).sort()).toEqual([
      `${TABLE_MODULE} :: FIRST :: ledger-output`,
      `${TABLE_MODULE} :: SECOND :: ledger-output`,
    ]);
  });
});

describe("the looked-up name is resolved by scope from the lookup", () => {
  const manifests = { "@example-org/quill-agent": bind("@example-org/quill-agent", "ledger-output") };
  const lookupWith = (body) =>
    [
      'import { EXAMPLE_TRANSLATORS } from "../../example-protocol/src/index";',
      "type Translator = (surfaceId: string) => unknown[];",
      "declare const t: Translator;",
      "void EXAMPLE_TRANSLATORS;",
      body,
      "",
    ].join("\n");

  it("reads a table declared inside the function of the lookup", () => {
    const lookup = lookupWith(
      'export function resolve(b: { a2uiTranslator: string }) {\n  const LOCAL_TABLE: Record<string, Translator> = { "ledger-output": t };\n  return LOCAL_TABLE[b.a2uiTranslator];\n}',
    );
    const r = outcome(makeTree(manifests, { lookup, table: objectOf([]) }));
    expect(r.translators).toEqual({ [`${LOOKUP} :: resolve.LOCAL_TABLE :: ledger-output`]: { users: ["@example-org/quill-agent"] } });
  });

  it("reads the local table that shadows a module-level table of the same name", () => {
    const lookup = lookupWith(
      'export function resolve(b: { a2uiTranslator: string }) {\n  const EXAMPLE_TRANSLATORS: Record<string, Translator> = { "ledger-output": t };\n  return EXAMPLE_TRANSLATORS[b.a2uiTranslator];\n}',
    ).replace("void EXAMPLE_TRANSLATORS;", "");
    const r = outcome(makeTree(manifests, { lookup, table: objectOf(['"spare-output": t']) }));
    expect(r.translators).toEqual({ [`${LOOKUP} :: resolve.EXAMPLE_TRANSLATORS :: ledger-output`]: { users: ["@example-org/quill-agent"] } });
  });

  it("fails closed when the looked-up name is a parameter", () => {
    const lookup = lookupWith(
      "export function resolve(LOCAL_TABLE: Record<string, Translator>, b: { a2uiTranslator: string }) {\n  return LOCAL_TABLE[b.a2uiTranslator];\n}",
    );
    expect(errorOf(makeTree(manifests, { lookup }))).toMatch(/^scanner error: .*LOCAL_TABLE.*is a parameter/);
  });
});

describe("a section absent from the base is seeded only when the base's script does not know it", () => {
  const SCRIPT = "scripts/audit/host-display-floor-gate.mjs";
  const COUNT_KEY = `${TABLE_MODULE} :: EXAMPLE_TRANSLATORS`;
  const committed = () => {
    const f = Object.fromEntries((gate.SECTIONS ?? []).map((s) => [s, {}]));
    f.translatorCounts = { [COUNT_KEY]: { count: 1, owner: "cinatra#1" } };
    return f;
  };
  const baseRepo = (scriptText) => {
    const repo = mkdtempSync(join(tmpdir(), "a2ui-translators-base-"));
    roots.push(repo);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    const base = committed();
    delete base.translatorCounts;
    for (const [rel, text] of [
      [gate.BASELINE_REL, JSON.stringify(base)],
      [SCRIPT, scriptText],
    ]) {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    return { repo, ref: git("rev-parse", "HEAD") };
  };

  it("refuses an entry when the base's script knows the section", () => {
    const { repo, ref } = baseRepo(readFileSync(join(String(gate.REPO_ROOT), SCRIPT), "utf8"));
    expect(gate.checkBaseGuard(repo, ref, committed()).ok).toBe(false);
  });

  it("seeds the section once when the base's script does not know it", () => {
    const { repo, ref } = baseRepo("// a check of an earlier stage\n");
    expect(gate.checkBaseGuard(repo, ref, committed()).ok).toBe(true);
  });
});

describe("the recorded lists only shrink", () => {
  const KEY = `${TABLE_MODULE} :: EXAMPLE_TRANSLATORS :: ledger-output`;
  const floor = (translators, translatorCounts = {}) => {
    const f = Object.fromEntries((gate.SECTIONS ?? []).map((s) => [s, {}]));
    f.translators = translators;
    f.translatorCounts = translatorCounts;
    return f;
  };

  it("a new entry is refused and a recorded one passes", () => {
    const live = floor({ [KEY]: { users: ["@example-org/quill-agent"] } });
    expect(gate.checkFloor(floor({}), live).grown).toEqual([`translators :: ${KEY} (0 -> 1)`]);
    expect(gate.checkFloor(floor({ [KEY]: { owner: "cinatra#1" } }), live).grown).toEqual([]);
  });

  it("a second member without a fixed name is refused", () => {
    const COUNT_KEY = `${TABLE_MODULE} :: EXAMPLE_TRANSLATORS`;
    const committed = floor({}, { [COUNT_KEY]: { count: 1, owner: "cinatra#1" } });
    expect(gate.checkFloor(committed, floor({}, { [COUNT_KEY]: { count: 2 } })).grown).toEqual([
      `translatorCounts :: ${COUNT_KEY} (1 -> 2)`,
    ]);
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
  it("gives exactly the recorded entries, the recorded count values and the matching outcome counts", () => {
    const root = String(gate.REPO_ROOT);
    const r = readTree(root);
    const recorded = JSON.parse(readFileSync(join(root, gate.BASELINE_REL), "utf8"));
    const entries = Object.keys(recorded.translators ?? { missing: 1 }).sort();
    expect(Object.keys(r.translators).sort()).toEqual(entries);
    const countsOf = (section) => Object.fromEntries(Object.entries(section ?? { missing: { count: -1 } }).map(([k, v]) => [k, v.count]));
    expect(countsOf(r.translatorCounts)).toEqual(countsOf(recorded.translatorCounts));
    expect(r.counts?.single).toBe(entries.length);
  });
});
