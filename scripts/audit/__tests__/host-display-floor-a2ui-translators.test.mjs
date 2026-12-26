// host-display-floor-gate, A2UI translators that serve one extension family
// (cinatra#5361, stage 1).
//
// An agent's binding names an `a2uiTranslator`; core looks the name up in its
// translator table and runs its own function, which builds the step's whole
// component tree. The check reads the entries of that one table. An entry is a
// finding when the pinned extensions that name it form one family. The
// families come from the manifests alone; no list of names or words is used.
// Every package and translator name here is made up.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../host-display-floor-gate.mjs";

const TABLE_MODULE = "packages/agent-ui-protocol/src/a2ui-adapter.ts";
const TABLE = "A2UI_MID_RUN_TRANSLATOR_KINDS";
const PREAMBLE = [
  "type Translator = (surfaceId: string) => unknown[];",
  "declare const t: Translator;",
  "declare const key: string;",
  "declare function more(): Record<string, Translator>;",
  "declare const registry: { freeze<T>(x: T): T };",
  "declare function make(): Record<string, Translator>;",
  "const ledgerOutput = t;",
].join("\n");
const objectOf = (members) => `{\n${members.map((m) => `  ${m},`).join("\n")}\n}`;
const moduleOf = (decl) => `${PREAMBLE}\n${decl}\n`;
const tableOf = (value) => moduleOf(`export const ${TABLE}: Record<string, Translator> = ${value};`);

/** The entry names of a table module's text, or the scanner error's message. */
const namesOf = (text) => {
  try {
    return gate.readTranslatorTable?.(text) ?? "no reading";
  } catch (e) {
    return e instanceof gate.ScannerError ? `scanner error: ${e.message}` : `other error: ${e.message}`;
  }
};
const errorOf = (text) => {
  const r = namesOf(text);
  return typeof r === "string" ? r : "no scanner error";
};
const bind = (pkg, translator, local = "output") => ({
  cinatra: { fieldRenderers: [{ id: `${pkg}:${local}`, kind: "example-review", priority: 50, a2uiTranslator: translator }] },
});
const familiesOf = (manifests) =>
  Object.fromEntries([...(gate.translatorFamilies?.(new Map(Object.entries(manifests))) ?? new Map())]);

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("the entries of the table", () => {
  it("reads every member with a fixed name, under the name the runtime looks up", () => {
    expect(
      namesOf(
        tableOf(
          objectOf([
            "quillOutput: t",
            '"maple-output": t',
            "42: t",
            '["birch-output"]: t',
            "[7]: t",
            "ledgerOutput",
            '"fern-output"(surfaceId: string) { return t(surfaceId); }',
            'get "cedar-output"() { return t; }',
            'set "cedar-output"(_v: unknown) {}',
            'set "only-setter-output"(_v: unknown) {}',
          ]),
        ),
      ),
    ).toEqual(["quillOutput", "maple-output", "42", "birch-output", "7", "ledgerOutput", "fern-output", "cedar-output"]);
  });

  // Every property-name form an object literal can have, with the key the runtime uses.
  // A row's expected value is the list of entries it gives, or NOT_FIXED (the check stops).
  const NOT_FIXED = /has no fixed name/;
  const FORMS = [
    ["identifier", "quillOutput: t", ["quillOutput"]],
    ["keyword as identifier", "default: t", ["default"]],
    ["double-quoted string", '"maple-output": t', ["maple-output"]],
    ["single-quoted string", "'maple-output': t", ["maple-output"]],
    ["decimal number", "42: t", ["42"]],
    ["fraction", "0.5: t", ["0.5"]],
    ["hex number", "0x10: t", ["16"]],
    ["octal number", "0o17: t", ["15"]],
    ["binary number", "0b11: t", ["3"]],
    ["exponent", "1e3: t", ["1000"]],
    ["large exponent", "1e21: t", ["1e+21"]],
    ["numeric separators", "1_000: t", ["1000"]],
    ["bigint", "1n: t", ["1"]],
    ["hex bigint", "0x10n: t", ["16"]],
    ["string in brackets", '["birch-output"]: t', ["birch-output"]],
    ["template without substitutions in brackets", "[`cedar-output`]: t", ["cedar-output"]],
    ["number in brackets", "[7]: t", ["7"]],
    ["hex number in brackets", "[0x10]: t", ["16"]],
    ["negative number in brackets", "[-1]: t", ["-1"]],
    ["positive sign in brackets", "[+1]: t", ["1"]],
    ["negative zero in brackets", "[-0]: t", ["0"]],
    ["negative number in parentheses in brackets", "[(-(1))]: t", ["-1"]],
    ["bigint in brackets", "[1n]: t", ["1"]],
    ["negative bigint in brackets", "[-1n]: t", ["-1"]],
    ["positive sign on a bigint (throws at run time)", "[+1n]: t", NOT_FIXED],
    ["template with a substitution in brackets", "[`a-${key}`]: t", NOT_FIXED],
    ["name in brackets", "[key]: t", NOT_FIXED],
    ["two signs in brackets", "[- -1]: t", NOT_FIXED],
    ["sign on a name in brackets", "[-key]: t", NOT_FIXED],
    ["shorthand", "ledgerOutput", ["ledgerOutput"]],
    ["method", '"fern-output"(surfaceId: string) { return t(surfaceId); }', ["fern-output"]],
    ["getter", 'get "cedar-output"() { return t; }', ["cedar-output"]],
    ["setter alone", 'set "only-setter-output"(_v: unknown) {}', []],
    ["spread", "...more()", NOT_FIXED],
    ["__proto__ that sets the prototype", "__proto__: t", NOT_FIXED],
    ["quoted __proto__ that sets the prototype", '"__proto__": t', NOT_FIXED],
    ["__proto__ in brackets (an own entry)", '["__proto__"]: t', ["__proto__"]],
  ];
  it.each(FORMS)("property-name form: %s", (_label, member, expected) => {
    const r = namesOf(tableOf(objectOf([member])));
    if (expected === NOT_FIXED) expect(String(r)).toMatch(NOT_FIXED);
    else expect(r).toEqual(expected);
  });

  it("each fixed form's expected key is the key the JavaScript runtime gives", () => {
    const t = () => [];
    const key = "x";
    void key;
    const runtime = {
      quillOutput: t, default: t, "maple-output": t, 42: t, 0.5: t, 0x10: t, 0o17: t, 0b11: t, 1e3: t, 1e21: t, 1_000: t,
      ["birch-output"]: t, [`cedar-output`]: t, [7]: t, [-1]: t, [+1]: t, [-0]: t, [-1n]: t, ["__proto__"]: t,
    };
    const fixed = FORMS.filter(([, , e]) => Array.isArray(e) && e.length === 1).map(([, , e]) => e[0]);
    for (const k of Object.keys(runtime)) expect(fixed).toContain(k);
  });

  it.each([
    ["as const", `${objectOf(['"quill-output": t'])} as const`],
    ["satisfies", `${objectOf(['"quill-output": t'])} satisfies Record<string, Translator>`],
    ["a type assertion", `<Record<string, Translator>>${objectOf(['"quill-output": t'])}`],
    ["parentheses", `(${objectOf(['"quill-output": t'])})`],
    ["Object.freeze", `Object.freeze(${objectOf(['"quill-output": t'])})`],
    ["wrappers nested", `(Object.freeze(${objectOf(['"quill-output": t'])}) satisfies Readonly<Record<string, Translator>>)`],
  ])("reads the table through %s", (_label, value) => {
    expect(namesOf(tableOf(value))).toEqual(["quill-output"]);
  });

  it("reads a table exported by a local export clause", () => {
    expect(namesOf(moduleOf(`const LOCAL: Record<string, Translator> = ${objectOf(['"quill-output": t'])};\nexport { LOCAL as ${TABLE} };`))).toEqual([
      "quill-output",
    ]);
  });
});

describe("every anchor fails closed with what it could not read", () => {
  it.each([
    ["the module is absent", null, /is absent/],
    ["the module does not parse", "export const = ;", /does not parse/],
    ["no exported const of that name", moduleOf(`const ${TABLE} = ${objectOf(['"quill-output": t'])};`), /holds 0 top-level exported const/],
    ["an exported let", moduleOf(`export let ${TABLE} = ${objectOf(['"quill-output": t'])};`), /holds 0 top-level exported const/],
    ["the value is a call", tableOf("make()"), /is not an object literal/],
    ["a freeze of another object", tableOf(`registry.freeze(${objectOf(['"quill-output": t'])})`), /is not an object literal/],
    ["a spread", tableOf(objectOf(['"quill-output": t', "...more()"])), /has no fixed name/],
    ["a computed key", tableOf(objectOf(['"quill-output": t', "[key]: t"])), /has no fixed name/],
  ])("%s", (_label, text, message) => {
    expect(errorOf(text)).toMatch(message);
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
  const makeTree = () => {
    const root = mkdtempSync(join(tmpdir(), "a2ui-translators-"));
    roots.push(root);
    const put = (rel, text) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    const lock = JSON.stringify({ packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
    for (const l of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) put(l, lock);
    for (const [name, m] of Object.entries(manifests)) put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...m }));
    put(TABLE_MODULE, tableOf(objectOf(['"ledger-output": t', '"row-output": t', '"spare-output": t'])));
    return root;
  };
  const read = (root) => {
    try {
      return gate.findTranslators?.(root) ?? "no reading";
    } catch (e) {
      return e instanceof gate.ScannerError ? `scanner error: ${e.message}` : `other error: ${e.message}`;
    }
  };

  it("finds the one-family entry, and counts the shared and the unnamed ones", () => {
    expect(read(makeTree())).toEqual({
      translators: { [`${TABLE_MODULE} :: ${TABLE} :: ledger-output`]: { users: ["@example-org/quill-agent"] } },
      counts: { single: 1, shared: 1, unnamed: 1 },
    });
  });

  it("fails closed when a locked package has no readable manifest", () => {
    const root = makeTree();
    rmSync(join(root, "extensions", "other-org"), { recursive: true, force: true });
    expect(String(read(root))).toMatch(/^scanner error: cannot read the translators/);
  });
});

describe("the recorded list only shrinks", () => {
  const KEY = `${TABLE_MODULE} :: ${TABLE} :: ledger-output`;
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

describe("a section absent from the base is seeded only when the base's script does not know it", () => {
  const SCRIPT = "scripts/audit/host-display-floor-gate.mjs";
  const KEY = `${TABLE_MODULE} :: ${TABLE} :: ledger-output`;
  const committed = () => {
    const f = Object.fromEntries((gate.SECTIONS ?? []).map((s) => [s, {}]));
    f.translators = { [KEY]: { owner: "cinatra#1" } };
    return f;
  };
  const baseRepo = (scriptText) => {
    const repo = mkdtempSync(join(tmpdir(), "a2ui-translators-base-"));
    roots.push(repo);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    const base = committed();
    delete base.translators;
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

describe("a family is judged only from every locked manifest", () => {
  const REQUIRED = "@example-org/ledger-agent";
  const DEV_ONLY = "@other-org/fern-agent";
  // The reviewer's case: one entry named by one required and one unrelated dev-only package.
  const manifests = {
    [REQUIRED]: bind(REQUIRED, "row-output"),
    [DEV_ONLY]: bind(DEV_ONLY, "row-output"),
  };
  const makeTree = (present, table = objectOf(['"row-output": t'])) => {
    const root = mkdtempSync(join(tmpdir(), "a2ui-translators-present-"));
    roots.push(root);
    const put = (rel, text) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put("cinatra-required-extensions.lock.json", JSON.stringify({ packages: [{ packageName: REQUIRED }] }));
    put("cinatra-dev-extensions.lock.json", JSON.stringify({ packages: [{ packageName: DEV_ONLY }] }));
    for (const name of present) put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...manifests[name] }));
    put(TABLE_MODULE, tableOf(table));
    return root;
  };
  const gateReading = (root) => {
    try {
      return gate.findTranslators?.(root) ?? "no reading";
    } catch (e) {
      return e instanceof gate.ScannerError ? `scanner error: ${e.message}` : `other error: ${e.message}`;
    }
  };
  const presentReading = (root) => gate.translatorReadingForPresentTree?.(root) ?? "no reading";

  it("with every locked manifest, an entry named by a required and an unrelated dev-only package is shared", () => {
    expect(gateReading(makeTree([REQUIRED, DEV_ONLY]))).toEqual({ translators: {}, counts: { single: 0, shared: 1, unnamed: 0 } });
    expect(presentReading(makeTree([REQUIRED, DEV_ONLY]))).toEqual({
      complete: true,
      absent: [],
      tableNames: ["row-output"],
      translators: {},
      counts: { single: 0, shared: 1, unnamed: 0 },
    });
  });

  it("with the dev-only manifest absent, the present-tree reading makes no judgement on it", () => {
    expect(presentReading(makeTree([REQUIRED]))).toEqual({
      complete: false,
      absent: [DEV_ONLY],
      tableNames: ["row-output"],
      translators: null,
      counts: null,
    });
  });

  it("with the dev-only manifest absent, the gate's own reading fails closed", () => {
    expect(String(gateReading(makeTree([REQUIRED])))).toMatch(/^scanner error: cannot read the translators/);
  });

  it("an empty table does not lift the guard: a missing locked manifest still fails closed", () => {
    expect(String(gateReading(makeTree([REQUIRED], "{}")))).toMatch(/^scanner error: cannot read the translators/);
    expect(gateReading(makeTree([REQUIRED, DEV_ONLY], "{}"))).toEqual({ translators: {}, counts: { single: 0, shared: 0, unnamed: 0 } });
  });
});

describe("test of record: the translators of the real tree", () => {
  const root = String(gate.REPO_ROOT);
  const reading = gate.translatorReadingForPresentTree?.(root) ?? { complete: true, absent: [], tableNames: [], translators: {}, counts: {} };
  const recorded = JSON.parse(readFileSync(join(root, gate.BASELINE_REL), "utf8")).translators ?? { missing: {} };
  const entryOf = (key) => key.slice(key.lastIndexOf(" :: ") + 4);

  // Runs in every tree: it needs the table only, no manifest.
  it("every recorded entry is still an entry of the table", () => {
    expect(Object.keys(recorded).map(entryOf).filter((n) => !reading.tableNames.includes(n))).toEqual([]);
  });

  // Needs every locked manifest; a job with only the required extensions skips it under this name.
  const skipped = reading.complete ? "" : ` (skipped: ${reading.absent.length} locked extension(s) absent; the full-tree job runs it)`;
  it.skipIf(!reading.complete)(`gives exactly the recorded findings and the matching outcome count${skipped}`, () => {
    expect(Object.keys(reading.translators ?? {}).sort()).toEqual(Object.keys(recorded).sort());
    expect(reading.counts?.single).toBe(Object.keys(recorded).length);
  });
});
