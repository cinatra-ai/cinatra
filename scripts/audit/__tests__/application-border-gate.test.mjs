// application-border-gate tests (cinatra#3821; class 1 recorded once, cinatra#4531).
//
// Every class of the gate has its own describe block:
//   T-A1 class 1 is recorded once, by `pack-type-id-in-core` of the
//        core/extension border gate; this gate keeps no list of type ids;
//   T-A2 class 2 is removed (cinatra#5060): a module's name is no finding;
//   T-A3 class 3 — growth of a module the core ledger records under
//        `pack-type-id-in-core` (acceptance case one, the growth form);
//   T-A3b every change of a ceiling entry (removed, count lowered, count
//        raised, module renamed, new module) and what the check does;
//   T-A4 the floor mechanics (stale entry, refused growth, the base guard, the
//        owner of every entry);
//   T-A5 the test of record over the real tree — this file runs in the root
//        suite on every pull request, so the floor is held there;
//   T-A6 class 4 — application code that draws a connector's setup page with
//        the SDK's setup-page modules (cinatra#3968);
//   T-A7 class 4 over every file kind and every value form in its scope;
//   T-A8 class 4 names resolve as the language binds them (shadowing forms).
//   T-A9 class 4 reads through the transparent wrappers in every position. It
//        adds tests of what the gate already reads (the change touches the
//        header and the documentation only), so each is declared for the
//        red-first check.
// red-first-pin: a parenthesis, as, satisfies and ! are read through in the tag position
// red-first-pin: a parenthesis, as, satisfies and ! are read through in a constant and in the content value
// red-first-pin: the control: a library element in the same positions gives no finding
//   T-A10 the reading-born admission of the floor: a new setup key of a file
//        unchanged at the base, in an unchanged scanning context (the
//        workspace packages);
//   T-A11 class 4 stage 2: the result of a same-module function (a direct
//        call of a function declaration or a const arrow function, its own
//        returns only).
//   T-A12 class 4 stage 3 (cinatra#6004): content a module forwards into an
//        SDK setup element through a parameter of its own function or a
//        wrapper component used in the same module; one crossing per use site.
//   T-A13 class 4 stage 3 as a table: one test per cell that is read and per
//        cell that is a stated limit, each also with a `this` parameter before
//        it; every inspection point read through parentheses and casts; the
//        object member and default rules.
//
// Fixture trees live under a temporary directory and use an owner outside the
// organisation's shape (`@example-org/...`); they are removed after the suite.
// The functions the change adds are read through the module namespace, so this
// file loads on the tree before the change and fails there by assertion.


import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as gateModule from "../application-border-gate.mjs";
// Class 4 is read through the namespace too.
const gate = gateModule;
import {
  SECTIONS,
  UNASSIGNED_OWNER,
  isExemptFile,
  countTopLevelValueNames,
  scanApplicationBorder,
  diffGrown,
  diffShrunk,
  sectionCounts,
  countProblems,
  ownerProblems,
  baseRefProblem,
  baseGrowth,
  writeBaselineDoc,
  listScanFiles,
} from "../application-border-gate.mjs";
import {
  ClaimedTypeVocabularyError,
  loadClaimedTypeVocabulary,
} from "../lib/claimed-type-vocabulary.mjs";
import { KNOWN_RULES, scanRepository } from "../../ci/core-extension-border-gate.mjs";
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const BASELINE_PATH = join(import.meta.dirname, "..", "application-border-gate.baseline.json");
const CORE_LEDGER = "scripts/ci/core-extension-border-baseline.json";
const RULE = "pack-type-id-in-core";

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A fixture repository: one artifact extension claiming `@example-org/widget:card`, the two locks
 *  naming it, the core/extension border ledger (`ledger` entries, none by default) and the one
 *  step-screen kind table the core gate needs to run. */
function makeTree(files = {}, { withExtensions = true, ledger = [], git = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "application-border-gate-"));
  roots.push(root);
  const lock = JSON.stringify({ packages: withExtensions ? [{ packageName: "@example-org/widget-artifacts" }] : [] });
  const all = {
    "package.json": JSON.stringify({
      name: "example-app",
      cinatra: withExtensions ? { devExtensions: { "@example-org/widget-artifacts": "0.0.0" } } : {},
    }),
    "cinatra-required-extensions.lock.json": lock,
    "cinatra-dev-extensions.lock.json": lock,
    "packages/agents/src/synthetic-kind-table.ts":
      'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
    ...(ledger === null ? {} : { [CORE_LEDGER]: JSON.stringify({ rules: [...KNOWN_RULES], entries: ledger }) }),
    ...(withExtensions
      ? {
          "extensions/example-org/widget-artifacts/package.json": JSON.stringify({
            name: "@example-org/widget-artifacts",
            cinatra: { kind: "artifact", artifact: { objectTypes: [{ type: "@example-org/widget:card" }] } },
          }),
        }
      : {}),
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  if (git) execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

function codeFiles(files) {
  return Object.keys(files).filter((rel) => rel.startsWith("src/") || rel.startsWith("packages/"));
}

function scanFixture(files, options = {}) {
  const root = makeTree(files);
  return scanApplicationBorder(root, { files: codeFiles(files), ...options });
}

describe("T-A1 class 1 is recorded once, by pack-type-id-in-core of the core/extension border gate", () => {
  it("a made-up type id held in core is reported once, by the core gate, and this gate reports nothing for it", () => {
    const files = {
      "src/lib/widget-store.ts": 'export const KIND = "@example-org/widget:card";\nexport const ITEM = "@example-org/widget:line_item";\n',
    };
    const root = makeTree(files, { git: true }); // the core gate lists the tracked extension files through git
    const core = scanRepository({ repoRoot: root, baselinePath: join(root, CORE_LEDGER), ports: false, coreToolRegistrations: [] });
    expect(core.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([
      "src/lib/widget-store.ts:1 @example-org/widget:card",
      "src/lib/widget-store.ts:2 @example-org/widget:line_item",
    ]);
    const live = scanApplicationBorder(root, { files: codeFiles(files) });
    expect(live.types).toBeUndefined();
    expect(live.ceilings).toEqual({});
  });

  it("the floor keeps no class 1 section, and a floor that carries one fails", () => {
    expect(SECTIONS).toEqual(["ceilings", "setup"]);
    expect(typeof gateModule.sectionProblems).toBe("function");
    expect(gateModule.sectionProblems({ note: "x", ceilings: {} })).toEqual([]);
    expect(gateModule.sectionProblems({ ceilings: {}, types: {} })).toHaveLength(1);
  });

  it("the recorded modules are read from the pack-type-id-in-core entries of the core ledger", () => {
    const root = makeTree(
      {},
      {
        ledger: [
          { rule: RULE, key: "src/lib/a.ts::@example-org/widget:card", reason: "fixture" },
          { rule: RULE, key: "src/lib/a.ts::@example-org/widget:other", reason: "fixture" },
          { rule: "pack-table-literal", key: "src/lib/b.ts::ext_cinatra_ai_x", reason: "fixture" },
        ],
      },
    );
    expect(typeof gateModule.recordedTypeIdFiles).toBe("function");
    expect([...gateModule.recordedTypeIdFiles(root)]).toEqual(["src/lib/a.ts"]);
  });

  it("a tree without the core ledger is a scanner error (never a pass)", () => {
    const root = makeTree({ "src/lib/a.ts": "export const a = 1;\n" }, { ledger: null });
    expect(() => scanApplicationBorder(root, { files: ["src/lib/a.ts"], floor: { ceilings: {} } })).toThrow(/ledger .* is missing/);
  });
});

describe("the claimed vocabulary (read by the connector road gate)", () => {
  it("the vocabulary is derived from the claims of the materialized tree", () => {
    const root = makeTree({});
    const vocabulary = loadClaimedTypeVocabulary(root);
    expect([...vocabulary.ids.keys()]).toEqual(["@example-org/widget:card"]);
    expect(vocabulary.ids.get("@example-org/widget:card")).toBe("@example-org/widget-artifacts");
    expect([...vocabulary.namespaces.keys()]).toEqual(["@example-org/widget"]);
  });

  it("an under-populated tree is a scanner error", () => {
    const root = makeTree({
      "package.json": JSON.stringify({
        cinatra: { devExtensions: { "@example-org/widget-artifacts": "0.0.0", "@example-org/other-agent": "0.0.0" } },
      }),
    });
    expect(() => loadClaimedTypeVocabulary(root)).toThrow(ClaimedTypeVocabularyError);
  });

  it("an extension package whose manifest is unreadable is a scanner error (its claims cannot drop silently)", () => {
    const root = makeTree({ "extensions/example-org/broken-artifacts/package.json": "{ not json" });
    expect(() => loadClaimedTypeVocabulary(root)).toThrow(/unreadable or names no package/);
  });
});

describe("T-A2 class 2 is removed (cinatra#5060) — a module's name is no finding", () => {
  it("a module whose path names a domain yields no key and no ceiling, and the scan has no names section", () => {
    const live = scanFixture({
      "src/lib/artifacts/cms-published-words.ts":
        "export function storePublishedWords(pageId: string, words: string) { return { pageId, words }; }\n",
      "packages/trigger-email-send/src/mcp/handlers.ts": "export const a = 1;\n",
    });
    expect(live.names).toBeUndefined();
    expect(live.ceilings).toEqual({});
  });
});

describe("T-A3 class 3 — growth of a module the core ledger records (acceptance case one, the growth form)", () => {
  const source = [
    `import { save } from "./store";`,
    `export function captureSnapshot(input: { id: string }) {`,
    `  return save(input);`,
    `}`,
    `const helper = () => 1;`,
    `export const kind = "@example-org/widget:card";`,
    `export class SnapshotReader {}`,
    `export interface Shape { id: string }`,
    `export type Kind = "a";`,
    "",
  ].join("\n");
  const path = "src/lib/artifacts/widget-snapshot-writer.ts";
  const floor = { ceilings: { [path]: { count: 4, owner: "@example-org/widget-agent" } } };
  const recorded = new Set([path]);
  const measure = (text, options = {}) => scanFixture({ [path]: text }, { floor, recordedFiles: recorded, ...options });

  it("counts top-level value declarations only (functions, classes, variables; not types)", () => {
    expect(countTopLevelValueNames(source, path)).toBe(4);
  });

  it("a new top-level function in a recorded module grows its ceiling, and the check refuses it", () => {
    const before = measure(source);
    const after = measure(source + "export function storePublishedWords() {}\n");
    expect(before.ceilings[path]).toBe(4);
    expect(diffGrown(sectionCounts(floor, "ceilings"), after.ceilings)).toEqual([`${path} (4 -> 5)`]);
  });

  it("a line added inside an existing function leaves the ceiling unchanged", () => {
    const edited = source.replace("  return save(input);", "  const copy = { ...input };\n  return save(copy);");
    expect(measure(edited).ceilings[path]).toBe(4);
    expect(diffGrown(sectionCounts(floor, "ceilings"), measure(edited).ceilings)).toEqual([]);
  });

  it("a ceiling whose module the core ledger no longer records is stale", () => {
    const live = measure(source, { recordedFiles: new Set() });
    expect(live.ceilings).toEqual({});
    expect(diffShrunk(sectionCounts(floor, "ceilings"), live.ceilings)).toEqual([`${path} (4 -> 0)`]);
  });

  // Review one of #5392, finding 1: the floor no longer chooses which modules are measured. The set
  // of ceilings is every file the core ledger records under pack-type-id-in-core (in scope, not
  // exempt, present). (The `floor` option the helper passes is not read by the cured gate; on the
  // tree before the cure it chose the set, which is the blind spot these cases prove closed.)
  it("a deleted ceiling whose module the core ledger still records is refused (0 -> n), with the module unchanged", () => {
    const noCeiling = { ceilings: {} };
    const live = measure(source + "export function storePublishedWords() {}\n", { floor: noCeiling });
    expect(live.ceilings).toEqual({ [path]: 5 });
    expect(diffGrown(sectionCounts(noCeiling, "ceilings"), live.ceilings)).toEqual([`${path} (0 -> 5)`]);
    expect(diffGrown(sectionCounts(noCeiling, "ceilings"), measure(source, { floor: noCeiling }).ceilings)).toEqual([`${path} (0 -> 4)`]);
  });

  it("the plain run's findings come from one function, and a deleted ceiling is among them", () => {
    expect(typeof gateModule.ceilingFindings).toBe("function");
    const live = measure(source, { floor: { ceilings: {} } });
    expect(gateModule.ceilingFindings({ ceilings: {} }, live)).toEqual({
      missing: [`${path} (no ceiling; the module measures 4)`],
      grown: [],
      stale: [],
    });
    expect(gateModule.ceilingFindings(floor, live)).toEqual({ missing: [], grown: [], stale: [] });
  });
});

// Every way an entry of the ceilings floor can change, and what the check does (none lets growth pass).
describe("T-A3b class 3 — every change of a ceiling entry", () => {
  const source = "export function a() {}\nexport const b = 1;\nclass C {}\nlet d = 2;\n"; // 4 names
  const A = "src/lib/widget-a.ts";
  const B = "src/lib/widget-b.ts";
  const doc = (ceilings) => ({
    ceilings: Object.fromEntries(Object.entries(ceilings).map(([k, count]) => [k, { count, owner: "@example-org/widget-agent" }])),
  });
  const check = (files, recorded, floorDoc) => {
    const live = scanFixture(files, { floor: floorDoc, recordedFiles: new Set(recorded) });
    const counts = sectionCounts(floorDoc, "ceilings");
    return { ceilings: live.ceilings, grown: diffGrown(counts, live.ceilings), stale: diffShrunk(counts, live.ceilings) };
  };

  it("removed while the core ledger still records the module: refused as new (0 -> 4)", () => {
    expect(check({ [A]: source }, [A], doc({})).grown).toEqual([`${A} (0 -> 4)`]);
  });

  it("removed after the core ledger stopped recording the module: accepted (no finding)", () => {
    expect(check({ [A]: source }, [], doc({}))).toEqual({ ceilings: {}, grown: [], stale: [] });
  });

  it("removed after the module file is gone: accepted (no finding)", () => {
    expect(check({}, [A], doc({}))).toEqual({ ceilings: {}, grown: [], stale: [] });
  });

  it("kept after the core ledger stopped recording the module, or after the file is gone: stale", () => {
    expect(check({ [A]: source }, [], doc({ [A]: 4 })).stale).toEqual([`${A} (4 -> 0)`]);
    expect(check({}, [A], doc({ [A]: 4 })).stale).toEqual([`${A} (4 -> 0)`]);
  });

  it("count lowered below the module's real count: refused as growth", () => {
    expect(check({ [A]: source }, [A], doc({ [A]: 3 })).grown).toEqual([`${A} (3 -> 4)`]);
  });

  it("count raised above the module's real count: stale in the plain run, and growth against the base", () => {
    expect(check({ [A]: source }, [A], doc({ [A]: 5 })).stale).toEqual([`${A} (5 -> 4)`]);
    expect(baseGrowth(doc({ [A]: 4 }), doc({ [A]: 5 }))).toEqual([`ceilings: ${A} (4 -> 5)`]);
  });

  it("module renamed (the core ledger records the new path): the new path is refused as new, the old ceiling is stale", () => {
    const r = check({ [B]: source }, [B], doc({ [A]: 4 }));
    expect(r.grown).toEqual([`${B} (0 -> 4)`]);
    expect(r.stale).toEqual([`${A} (4 -> 0)`]);
    expect(() => writeBaselineDoc(doc({ [A]: 4 }), { ceilings: r.ceilings })).toThrow(/GROWN/);
  });

  it("new module recorded by the core ledger: refused as new, and --write-baseline will not add its ceiling", () => {
    const r = check({ [A]: source, [B]: source }, [A, B], doc({ [A]: 4 }));
    expect(r.grown).toEqual([`${B} (0 -> 4)`]);
    expect(r.stale).toEqual([]);
    expect(() => writeBaselineDoc(doc({ [A]: 4 }), { ceilings: r.ceilings })).toThrow(/GROWN/);
  });

  // Review two of #5392, finding 2: set equality is on KEYS. A module that measures 0 (only an
  // expression statement, or an anonymous default export) still needs its ceiling key.
  for (const [label, text] of [
    ["only an expression statement", 'console.log("ready");\n'],
    ["an anonymous default export", "export default function () {\n  return 1;\n}\n"],
  ]) {
    it(`a zero-count module (${label}): a deleted key is missing, an unrecorded key is stale, no road adds a new key`, () => {
      expect(countTopLevelValueNames(text, A)).toBe(0);
      const deleted = gateModule.ceilingFindings(doc({}), scanFixture({ [A]: text }, { recordedFiles: new Set([A]) }));
      expect(deleted.missing).toEqual([`${A} (no ceiling; the module measures 0)`]);
      const kept = gateModule.ceilingFindings(doc({ [A]: 0 }), scanFixture({ [A]: text }, { recordedFiles: new Set([A]) }));
      expect(kept).toEqual({ missing: [], grown: [], stale: [] });
      const unrecorded = gateModule.ceilingFindings(doc({ [A]: 0 }), scanFixture({ [A]: text }, { recordedFiles: new Set() }));
      expect(unrecorded.stale).toEqual([`${A} (0 -> not measured: no longer recorded under pack-type-id-in-core, or gone)`]);
      expect(() => writeBaselineDoc(doc({}), { ceilings: { [A]: 0 } })).toThrow(/GROWN/);
      expect(baseGrowth(doc({}), doc({ [A]: 0 }))).toEqual([`ceilings: ${A} (new key at count 0)`]);
    });
  }

  it("a recorded file that is not application code in scope, or is exempt, carries no ceiling", () => {
    const files = { "scripts/x.ts": source, "src/lib/__tests__/x.ts": source };
    expect(check(files, Object.keys(files), doc({})).ceilings).toEqual({});
  });
});

describe("T-A4 the floor mechanics", () => {
  const doc = (ceilings, owner = "@example-org/widget-agent") => ({
    ceilings: Object.fromEntries(Object.entries(ceilings).map(([k, count]) => [k, { count, owner }])),
  });

  it("a stale entry fails (the floor must ratchet down)", () => {
    expect(diffShrunk({ "a.ts": 3 }, { "a.ts": 2 })).toEqual(["a.ts (3 -> 2)"]);
  });

  it("--write-baseline refuses a grown floor", () => {
    expect(() => writeBaselineDoc(doc({ "a.ts": 1 }), { ceilings: { "a.ts": 2 } })).toThrow(/GROWN/);
  });

  it("--write-baseline writes a shrunk floor with the ceilings and setup sections only and keeps the owners", () => {
    const written = writeBaselineDoc(doc({ "a.ts": 2, "b.ts": 1 }), { ceilings: { "a.ts": 1 } });
    expect(written.ceilings).toEqual({ "a.ts": { count: 1, owner: "@example-org/widget-agent" } });
    expect(Object.keys(written).sort()).toEqual(["ceilings", "note", "setup"]);
    expect(writeBaselineDoc(null, { ceilings: { "a.ts": 1 } }).ceilings["a.ts"].owner).toBe(UNASSIGNED_OWNER);
  });

  it("the base guard refuses a flag-like and an unresolvable reference", () => {
    expect(baseRefProblem("-x", REPO_ROOT, "APPLICATION_BORDER_BASE")).toMatch(/flag-like/);
    expect(baseRefProblem("refs/heads/example-org-no-such-ref", REPO_ROOT, "APPLICATION_BORDER_BASE")).toMatch(/did not resolve/);
  });

  it("the base guard refuses a new ceiling and a raised ceiling, and admits a floor without class 1", () => {
    expect(baseGrowth(doc({ "a.ts": 2 }), doc({ "a.ts": 3, "b.ts": 2 }))).toEqual(["ceilings: a.ts (2 -> 3)", "ceilings: b.ts (0 -> 2)"]);
    const base = { types: { "a.ts :: type :: @example-org/widget:card": { count: 1, owner: "x" } }, ...doc({ "a.ts": 2 }) };
    expect(baseGrowth(base, doc({ "a.ts": 2 }))).toEqual([]);
  });

  it("a count that is not a non-negative integer fails (it would hide growth)", () => {
    const bad = { ceilings: { "a.ts": { count: "invalid", owner: "x" }, "b.ts": { owner: "x" } } };
    expect(countProblems(bad)).toHaveLength(2);
    expect(countProblems(doc({ "a.ts": 1 }))).toEqual([]);
    expect(baseGrowth(doc({}), bad).join("\n")).toMatch(/committed floor: .*invalid count/);
    expect(baseGrowth(bad, doc({})).join("\n")).toMatch(/base floor: .*invalid count/);
    expect(() => writeBaselineDoc(bad, { ceilings: {} })).toThrow(/invalid counts/);
  });

  it("an UNASSIGNED or empty owner fails", () => {
    expect(ownerProblems(doc({ "a.ts": 1 }, UNASSIGNED_OWNER))).toHaveLength(1);
    expect(ownerProblems(doc({ "a.ts": 1 }, ""))).toHaveLength(1);
    expect(ownerProblems(doc({ "a.ts": 1 }))).toEqual([]);
  });

  it("tests, fixtures, test doubles, stories, declarations and documents are exempt; a hand-added generated file is not", () => {
    for (const rel of [
      "src/lib/a.test.ts",
      "src/lib/__tests__/a.ts",
      "src/lib/__fixtures__/a.ts",
      "src/lib/__mocks__/a.ts",
      "src/lib/tests/a.ts",
      "src/components/a.stories.tsx",
      "src/types/a.d.ts",
      "packages/x/src/README.md",
      "src/lib/generated/extensions.server.ts",
    ]) {
      expect(isExemptFile(rel), rel).toBe(true);
    }
    expect(isExemptFile("src/lib/generated/cms-smuggle.ts")).toBe(false);
    expect(isExemptFile("src/lib/cms-state.ts")).toBe(false);
  });

  it("a route or page file under src/app in a folder named test is read; a real test there is still exempt (cinatra#5363)", () => {
    for (const rel of ["src/app/settings/probe/test/route.ts", "src/app/settings/probe/tests/page.tsx", "src/app/x/test/layout.tsx"]) {
      expect(isExemptFile(rel), rel).toBe(false);
    }
    for (const rel of [
      "src/app/settings/probe/test/x.test.ts",
      "src/app/settings/probe/test/__tests__/route.ts",
      "src/app/settings/probe/test/route.test.ts",
      "src/app/settings/probe/test/helper.ts",
      "src/app/settings/probe/test/page.mts",
      "src/app/settings/probe/__stubs__/route.ts",
      "src/app/settings/probe/__fixtures__/route.ts",
    ]) {
      expect(isExemptFile(rel), rel).toBe(true);
    }
  });
});

describe("the walk of src/app (cinatra#5363)", () => {
  it.each([
    ["dist", true],
    ["node_modules", false],
    [".next", false],
  ])("walks the folder src/app/%s for its entry files only (route read: %s)", (name, read) => {
    const code = "export const a = 1;\n";
    const root = makeTree({ [`src/app/${name}/route.ts`]: code, [`src/app/${name}/helper.ts`]: code });
    const files = listScanFiles(root);
    expect(files.includes(`src/app/${name}/route.ts`)).toBe(read);
    expect(files.includes(`src/app/${name}/helper.ts`)).toBe(false);
  });
});

describe("T-A6 class 4 — application code draws a connector's setup page (cinatra#3968)", () => {
  const PAGE = "@cinatra-ai/sdk-ui/connector-setup-page";
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const form = `import { ExampleSchemaForm } from "@/components/example-schema-form";`;
  const view = (imports, body) =>
    [...imports, `export function View(p: { ready: boolean; schema: string; label: string }) {`, `  return ${body};`, `}`, ""].join("\n");
  const page = (lines, body) => view([`import { ConnectorSetupPage } from "${PAGE}";`, ...lines], body);
  const columns = (lines, fields, aside = "null") =>
    view([`import { ConnectorSetupColumns } from "${COLUMNS}";`, ...lines], `<ConnectorSetupColumns fields={${fields}} aside={${aside}} />`);
  const files = {
    // READ: the page shell's nested children, its children attribute and its actions.
    "src/r/page-nested.tsx": page([form], `<ConnectorSetupPage title="t"><ExampleSchemaForm /></ConnectorSetupPage>`),
    "src/r/page-children-attribute.tsx": page([form], `<ConnectorSetupPage title="t" children={<ExampleSchemaForm />} />`),
    "src/r/page-actions.tsx": page([form], `<ConnectorSetupPage title="t" actions={<ExampleSchemaForm />}>{null}</ConnectorSetupPage>`),
    // READ: the columns' fields and aside.
    "src/r/columns-fields.tsx": columns([form], `<ExampleSchemaForm />`),
    "src/r/columns-aside.tsx": columns([form], `null`, `p.ready ? <ExampleSchemaForm /> : null`),
    // READ: a lower-case HTML tag.
    "src/r/html-tag.tsx": columns([], `<input name="example" />`),
    // READ: a component declared in the module, through a constant, an array and a fragment.
    "src/r/declared.tsx": columns([`function LocalForm() { return null; }`, `const body = [<LocalForm key="a" />];`], `<>{body}</>`),
    // READ: a renamed import and a namespace import.
    "src/r/renamed.tsx": view([`import { ConnectorSetupColumns as Columns } from "${COLUMNS}";`, form], `<Columns fields={<ExampleSchemaForm />} aside={null} />`),
    "src/r/namespace.tsx": view([`import * as Setup from "${COLUMNS}";`, form], `<Setup.ConnectorSetupColumns fields={<ExampleSchemaForm />} aside={null} />`),
    // READ: a one-level registry, and a library loader with a literal application import.
    "src/r/registry.tsx": columns([form, `const Parts = { Form: ExampleSchemaForm };`], `<Parts.Form />`),
    "src/r/loader-literal.tsx": columns([`import { lazy } from "react";`, `const Own = lazy(() => import("@/components/example-schema-form"));`], `<Own />`),
    // NOT a finding: no content, a library element without application content, a run-time page.
    "src/r/empty.tsx": columns([], `null`),
    "src/r/run-time-page.tsx": [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      `export async function View(p: { load: () => Promise<{ default: () => null }> }) {`,
      `  const mod = await p.load();`,
      `  const LoadedPage = mod.default;`,
      `  return <ConnectorSetupColumns fields={<LoadedPage />} aside={null} />;`,
      `}`,
      "",
    ].join("\n"),
    "src/r/run-time-loader.tsx": columns(
      [`import { lazy } from "react";`, `declare const entry: { load: () => Promise<{ default: () => null }> };`, `const Loaded = lazy(entry.load);`],
      `<Loaded />`,
    ),
    "src/r/other-module.tsx": view([`import { Columns } from "@/components/example-layout";`, form], `<Columns fields={<ExampleSchemaForm />} />`),
    "src/r/__tests__/exempt.test.tsx": page([form], `<ConnectorSetupPage title="t"><ExampleSchemaForm /></ConnectorSetupPage>`),
    // NEXT STAGE (not read): non-JSX values.
    "src/n/string.tsx": columns([], `"setup form"`),
    "src/n/concatenation.tsx": columns([], `"setup " + "form"`),
    "src/n/number.tsx": columns([], `1`),
    "src/n/factory-call.tsx": columns([`import { renderForm } from "@/components/example-form-factory";`], `renderForm(p.schema)`),
    "src/n/prop.tsx": columns([], `p.label`),
    "src/n/imported-value.tsx": columns([`import { FORM_ELEMENT } from "@/components/example-form-element";`], `FORM_ELEMENT`),
    // NEXT STAGE (not read): createElement.
    "src/n/create-element.tsx": view(
      [`import { createElement } from "react";`, `import { ConnectorSetupColumns } from "${COLUMNS}";`, form],
      `createElement(ConnectorSetupColumns, { fields: createElement(ExampleSchemaForm), aside: null })`,
    ),
    // READ (stage 3, cinatra#6004): content through an application wrapper of the module.
    "src/r/wrapper.tsx": [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      form,
      `function Shell(p: { body: unknown }) { return <ConnectorSetupColumns fields={p.body} aside={null} />; }`,
      `export function View() { return <Shell body={<ExampleSchemaForm />} />; }`,
      "",
    ].join("\n"),
  };
  const live = scanFixture(files);
  const found = live.setup ?? {};
  const pageKey = (file) => `src/r/${file}.tsx :: setup :: ConnectorSetupPage`;
  const columnsKey = (file) => `src/r/${file}.tsx :: setup :: ConnectorSetupColumns`;

  it("the page shell's nested children with an application element are a new setup key, and the check refuses it", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    expect(diffGrown({}, found)).toContain(`${pageKey("page-nested")} (0 -> 1)`);
  });

  it("the page shell's children attribute and actions are read", () => {
    expect(found[pageKey("page-children-attribute")]).toBe(1);
    expect(found[pageKey("page-actions")]).toBe(1);
  });

  it("the columns' fields and aside are read", () => {
    expect(found[columnsKey("columns-fields")]).toBe(1);
    expect(found[columnsKey("columns-aside")]).toBe(1);
  });

  it("a lower-case HTML tag is an application element", () => {
    expect(found[columnsKey("html-tag")]).toBe(1);
  });

  it("a component declared in the module is read through a constant, an array literal and a fragment", () => {
    expect(found[columnsKey("declared")]).toBe(1);
  });

  it("a renamed import and a namespace import are keyed by the SDK export name", () => {
    expect(found[columnsKey("renamed")]).toBe(1);
    expect(found[columnsKey("namespace")]).toBe(1);
  });

  it("a component through a one-level registry is an application component", () => {
    expect(found[columnsKey("registry")]).toBe(1);
  });

  it("a component a library makes from a loader with a literal application import is an application component", () => {
    expect(found[columnsKey("loader-literal")]).toBe(1);
  });

  it("empty content, a page loaded at run time, another module's element and a test file yield no setup key", () => {
    expect(Object.keys(found).filter((k) => k.startsWith("src/r/")).sort()).toEqual(
      [
        pageKey("page-nested"),
        pageKey("page-children-attribute"),
        pageKey("page-actions"),
        columnsKey("columns-fields"),
        columnsKey("columns-aside"),
        columnsKey("html-tag"),
        columnsKey("declared"),
        columnsKey("renamed"),
        columnsKey("namespace"),
        columnsKey("registry"),
        columnsKey("loader-literal"),
        columnsKey("wrapper"),
      ].sort(),
    );
  });

  it("next stage: a string, a concatenation, a number, a factory call, a prop and an imported value are not read", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    for (const file of ["string", "concatenation", "number", "factory-call", "prop", "imported-value"]) {
      expect(found[`src/n/${file}.tsx :: setup :: ConnectorSetupColumns`], file).toBeUndefined();
    }
  });

  it("next stage: createElement is not read", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    expect(Object.keys(found).filter((k) => k.startsWith("src/n/"))).toEqual([]);
  });

  it("content passed through an application wrapper of the module is read (stage 3, cinatra#6004)", () => {
    expect(found[columnsKey("wrapper")]).toBe(1);
  });

  it("a loader reached through same-module constants is read like an inline loader", () => {
    const more = scanFixture({
      "src/l/loader-constant.tsx": columns(
        [`import { lazy } from "react";`, `const loadOwn = () => import("@/components/example-schema-form");`, `const Own = lazy(loadOwn);`],
        `<Own />`,
      ),
      "src/l/loader-two-constants.tsx": columns(
        [`import { lazy } from "react";`, `const loadOwn = () => import("@/components/example-schema-form");`, `const loader = loadOwn;`, `const Own = lazy(loader);`],
        `<Own />`,
      ),
      "src/l/loader-declared.tsx": columns(
        [`import { lazy } from "react";`, `function loadOwn() { return import("@/components/example-schema-form"); }`, `const Own = lazy(loadOwn);`],
        `<Own />`,
      ),
    }).setup ?? {};
    expect(more["src/l/loader-constant.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/l/loader-two-constants.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/l/loader-declared.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
  });

  it("a registry member written as a method or a function value is a component declared in the module", () => {
    const more = scanFixture({
      "src/m/method.tsx": columns([`const Parts = { Form() { return <input />; } };`], `<Parts.Form />`),
      "src/m/arrow.tsx": columns([`const Parts = { Form: () => <input /> };`], `<Parts.Form />`),
    }).setup ?? {};
    expect(more["src/m/method.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/m/arrow.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
  });

  it("a parameter shadows a module constant of the same name (next stage: props and parameters)", () => {
    const SETUP = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
    const more = scanFixture({
      "src/s/parameter.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View(body: unknown) {`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
      "src/s/destructured.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View({ body }: { body: unknown }) {`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
      "src/s/inner.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View(p: { x: unknown }) {`, `  const body = p.x;`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
      "src/s/module.tsx": [SETUP, form, `const body = <ExampleSchemaForm />;`, `export function View() {`, `  return <ConnectorSetupColumns fields={body} aside={null} />;`, `}`, ""].join("\n"),
    }).setup ?? {};
    expect(more["src/s/module.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/s/parameter.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
    expect(more["src/s/destructured.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
    expect(more["src/s/inner.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
  });

  it("only a const with an initializer is followed: a let, reassigned or not, gives no finding", () => {
    const SETUP = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
    const local = `function LocalForm() { return null; }`;
    const body = (decl) =>
      [SETUP, local, `export function View() {`, ...decl, `  return <ConnectorSetupColumns fields={content} aside={null} />;`, `}`, ""].join("\n");
    const more = scanFixture({
      "src/v/let-reassigned.tsx": body([`  let content: unknown = <LocalForm />;`, `  content = null;`]),
      "src/v/let-plain.tsx": body([`  let content = <LocalForm />;`]),
      "src/v/const.tsx": body([`  const content = <LocalForm />;`]),
    }).setup ?? {};
    expect(more["src/v/const.tsx :: setup :: ConnectorSetupColumns"]).toBe(1);
    expect(more["src/v/let-reassigned.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
    expect(more["src/v/let-plain.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
  });

  it("a var declared in an inner block hides a module constant in the whole function", () => {
    const SETUP = `import { ConnectorSetupColumns } from "${COLUMNS}";`;
    const more = scanFixture({
      "src/v/var-hoisted.tsx": [
        SETUP,
        form,
        `const content = <ExampleSchemaForm />;`,
        `export function View(p: { ok: boolean; x: unknown }) {`,
        `  if (p.ok) { var content = p.x; }`,
        `  return <ConnectorSetupColumns fields={content} aside={null} />;`,
        `}`,
        "",
      ].join("\n"),
    }).setup ?? {};
    expect(more["src/v/var-hoisted.tsx :: setup :: ConnectorSetupColumns"]).toBeUndefined();
  });

  it("a setup module element counts in a module that holds no claimed type id, and adds no ceiling", () => {
    expect(found[pageKey("page-nested")]).toBe(1);
    expect(live.ceilings).toEqual({});
  });

  it("a new setup key is refused by the base guard and by --write-baseline", () => {
    const key = pageKey("page-nested");
    const base = { ceilings: {}, setup: {} };
    const committed = { ceilings: {}, setup: { [key]: { count: 1, owner: "x" } } };
    expect(baseGrowth(base, committed)).toEqual([`setup: ${key} (0 -> 1)`]);
    expect(() => writeBaselineDoc(base, { ceilings: {}, setup: { [key]: 1 } })).toThrow(/GROWN/);
  });

  it("a setup section the base floor does not hold yet is introduced without a constraint", () => {
    const key = pageKey("page-nested");
    const committed = { ceilings: {}, setup: { [key]: { count: 1, owner: "x" } } };
    expect(baseGrowth({ ceilings: {} }, committed)).toEqual([]);
    const written = writeBaselineDoc({ ceilings: {} }, { ceilings: {}, setup: { [key]: 1 } });
    expect(written.setup?.[key]).toEqual({ count: 1, owner: UNASSIGNED_OWNER });
  });
});


describe("T-A7 class 4 — every file kind and every value form in the stated scope (cinatra#3968)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const form = `import { ExampleSchemaForm } from "@/components/example-schema-form";`;
  // Plain JavaScript (no type annotations), so the same module is valid in every file kind.
  const columns = (lines, fields) =>
    [
      `import { ConnectorSetupColumns } from "${COLUMNS}";`,
      ...lines,
      `export function View(p) {`,
      `  return <ConnectorSetupColumns fields={${fields}} aside={null} />;`,
      `}`,
      "",
    ].join("\n");
  const key = (rel) => `${rel} :: setup :: ConnectorSetupColumns`;
  const scanOne = (rel, text) => scanFixture({ [rel]: text }).setup ?? {};

  it.each(["tsx", "jsx", "js", "mjs", "cjs"])("a .%s file is read with JSX, as the product's build reads it", (ext) => {
    const rel = `src/k/view.${ext}`;
    expect(scanOne(rel, columns([form], `<ExampleSchemaForm />`))[key(rel)]).toBe(1);
  });

  it("a page.js entry file under src/app is read with JSX", () => {
    const rel = "src/app/connectors/example/page.js";
    expect(scanOne(rel, columns([form], `<ExampleSchemaForm />`))[key(rel)]).toBe(1);
  });

  it("an array spread of a same-module constant is read", () => {
    const rel = "src/f/array-spread.tsx";
    const local = [`function LocalForm() { return null; }`, `const nodes = [<LocalForm key="a" />];`];
    expect(scanOne(rel, columns(local, `[...nodes]`))[key(rel)]).toBe(1);
  });

  it("a spread nested in a same-module constant is read", () => {
    const rel = "src/f/nested-spread.tsx";
    const local = [`function LocalForm() { return null; }`, `const nodes = [<LocalForm key="a" />];`, `const all = [null, ...nodes];`];
    expect(scanOne(rel, columns(local, `all`))[key(rel)]).toBe(1);
  });

  it("a comma expression is read through its right operand", () => {
    const rel = "src/f/comma.tsx";
    expect(scanOne(rel, columns([form], `(0, <ExampleSchemaForm />)`))[key(rel)]).toBe(1);
  });

  it("the as, satisfies and non-null casts are read through", () => {
    for (const [name, value] of [
      ["as", `(<ExampleSchemaForm />) as unknown`],
      ["satisfies", `(<ExampleSchemaForm />) satisfies unknown`],
      ["non-null", `nodes!`],
    ]) {
      const rel = `src/f/cast-${name}.tsx`;
      const lines = [form, `const nodes = [<ExampleSchemaForm key="a" />];`];
      expect(scanOne(rel, columns(lines, value))[key(rel)], name).toBe(1);
    }
  });

  it("a component constant made by a conditional, a logical or a comma expression is read", () => {
    for (const [name, init] of [
      ["conditional", `globalThis.ready ? ExampleSchemaForm : Fallback`],
      ["logical", `globalThis.ready && ExampleSchemaForm`],
      ["comma", `(0, ExampleSchemaForm)`],
    ]) {
      const rel = `src/f/component-${name}.tsx`;
      const lines = [form, `import { Fallback } from "example-library";`, `const Picked = ${init};`];
      expect(scanOne(rel, columns(lines, `<Picked />`))[key(rel)], name).toBe(1);
    }
  });

  it("a binding read first as a bare value is still judged as a JSX tag (the reviewer's case)", () => {
    const rel = "src/f/bare-then-tag.tsx";
    const lines = [`import { MaybeForm } from "@/components/example-maybe-form";`];
    expect(scanOne(rel, columns(lines, `MaybeForm && <MaybeForm />`))[key(rel)]).toBe(1);
  });

  it("a constant read first as a bare value is still judged as a JSX tag, in either order", () => {
    const local = [`function LocalForm() { return null; }`, `const Form = LocalForm;`];
    const first = "src/f/bare-constant-first.tsx";
    expect(scanOne(first, columns(local, `[Form, <Form key="a" />]`))[key(first)]).toBe(1);
    const mirror = "src/f/tag-then-bare.tsx";
    const lines = [`import { MaybeForm } from "@/components/example-maybe-form";`];
    expect(scanOne(mirror, columns(lines, `<MaybeForm /> && MaybeForm`))[key(mirror)]).toBe(1);
  });

  it("a cycle of constants ends and gives no finding", () => {
    const rel = "src/f/cycle.tsx";
    const lines = [`function LocalForm() { return null; }`, `const a = [...b];`, `const b = [...a];`];
    // The same module with an element beside the cycle is a finding, so the scan reads it.
    expect(scanOne("src/f/cycle-control.tsx", columns(lines, `[a, <LocalForm key="x" />]`))[key("src/f/cycle-control.tsx")]).toBe(1);
    expect(scanOne(rel, columns(lines, `a`))[key(rel)]).toBeUndefined();
  });

  it("stated limits: array method calls and spread attributes are not read", () => {
    const local = [`function LocalForm() { return null; }`];
    // The element itself, given in place, is a finding, so the scan reads these modules.
    expect(scanOne("src/f/limit-control.tsx", columns(local, `<LocalForm />`))[key("src/f/limit-control.tsx")]).toBe(1);
    const concat = "src/f/limit-concat.tsx";
    expect(scanOne(concat, columns(local, `[].concat(<LocalForm />)`))[key(concat)]).toBeUndefined();
    const map = "src/f/limit-map.tsx";
    expect(scanOne(map, columns(local, `[1].map((i) => <LocalForm key={i} />)`))[key(map)]).toBeUndefined();
    const spread = "src/f/limit-spread-attribute.tsx";
    const text = [`import { ConnectorSetupColumns } from "${COLUMNS}";`, ...local, `export const v = <ConnectorSetupColumns {...{ fields: <LocalForm /> }} aside={null} />;`, ""].join("\n");
    expect(scanOne(spread, text)[key(spread)]).toBeUndefined();
  });
});

describe("T-A8 class 4 — names resolve as the language binds them (cinatra#3968)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = [
    `import { ConnectorSetupColumns } from "${COLUMNS}";`,
    `import { ExampleSchemaForm } from "@/components/example-schema-form";`,
    `function LocalForm() { return null; }`,
  ];
  // The outer constant holds an application element; each inner binding of the same name does not.
  const outer = `const content = <LocalForm />;`;
  const el = (fields) => `<ConnectorSetupColumns fields={${fields}} aside={null} />`;
  const cases = [
    ["the plain same-scope constant", true, [outer, `export const v = ${el("content")};`]],
    ["a var in a class static block (the reviewer's first case)", false, [outer, `export class K { static { var content = null; void ${el("content")}; } }`]],
    ["a named function expression (the reviewer's second case)", false, [outer, `export const build = function content() { return ${el("content && null")}; };`]],
    ["a named class expression", false, [outer, `export const K = class content { m() { return ${el("content")}; } };`]],
    ["a catch clause variable", false, [outer, `export function f() { try { return null; } catch (content) { return ${el("content")}; } }`]],
    ["a for-of head", false, [outer, `export function f() { for (const content of [null]) { return ${el("content")}; } return null; }`]],
    ["a parameter", false, [outer, `export function f(content) { return ${el("content")}; }`]],
    ["a parameter default that refers to an earlier parameter", false, [outer, `export function f(content = null, view = ${el("content")}) { return view; }`]],
    ["a hoisted inner function declaration", false, [outer, `export function f() { const v = ${el("content")}; return v; function content() { return null; } }`]],
    ["an import shadowed by a local", false, [`export function f(ExampleSchemaForm) { return ${el("<ExampleSchemaForm />")}; }`]],
  ];

  it.each(cases)("%s: followed only when the name is the application element (finding: %s)", (_name, finding, lines) => {
    const rel = "src/s/view.tsx";
    const found = scanFixture({ [rel]: [...head, ...lines, ""].join("\n") }).setup ?? {};
    // The control module, the same head with the element given in place, is always a finding.
    const control = "src/s/control.tsx";
    const controlFound = scanFixture({ [control]: [...head, `export const v = ${el("<LocalForm />")};`, ""].join("\n") }).setup ?? {};
    expect(controlFound[`${control} :: setup :: ConnectorSetupColumns`]).toBe(1);
    expect(found[`${rel} :: setup :: ConnectorSetupColumns`]).toBe(finding ? 1 : undefined);
  });

  it("a name with a type or overload signatures of the same name is still followed; a value name declared twice is not", () => {
    const typed = "src/s/typed.tsx";
    const typedText = [...head, `type content = unknown;`, outer, `export const v = ${el("content")};`, ""].join("\n");
    expect((scanFixture({ [typed]: typedText }).setup ?? {})[`${typed} :: setup :: ConnectorSetupColumns`]).toBe(1);
    const overloaded = "src/s/overloaded.tsx";
    const overloadedText = [...head, `function Pick(): null;`, `function Pick() { return null; }`, `export const v = ${el("<Pick />")};`, ""].join("\n");
    expect((scanFixture({ [overloaded]: overloadedText }).setup ?? {})[`${overloaded} :: setup :: ConnectorSetupColumns`]).toBe(1);
    const twice = "src/s/twice.jsx";
    const twiceText = [...head, `function Form() { return null; }`, `function Form() { return null; }`, `export const v = ${el("<Form />")};`, ""].join("\n");
    expect((scanFixture({ [twice]: twiceText }).setup ?? {})[`${twice} :: setup :: ConnectorSetupColumns`]).toBeUndefined();
  });

  it("stated limit: a registry reached through an alias is not read; the direct registry is", () => {
    const direct = "src/s/registry-direct.tsx";
    const directText = [...head, `const Parts = { Form: LocalForm };`, `export const v = ${el("<Parts.Form />")};`, ""].join("\n");
    expect((scanFixture({ [direct]: directText }).setup ?? {})[`${direct} :: setup :: ConnectorSetupColumns`]).toBe(1);
    const alias = "src/s/registry-alias.tsx";
    const aliasText = [...head, `const Registry = { Form: LocalForm };`, `const Parts = Registry;`, `export const v = ${el("<Parts.Form />")};`, ""].join("\n");
    expect((scanFixture({ [alias]: aliasText }).setup ?? {})[`${alias} :: setup :: ConnectorSetupColumns`]).toBeUndefined();
  });
});

describe("T-A9 class 4 — the transparent wrappers in every position (cinatra#3968)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = [
    `import { ConnectorSetupColumns } from "${COLUMNS}";`,
    `import { ExampleSchemaForm } from "@/components/example-schema-form";`,
    `function LocalForm() { return null; }`,
  ];
  const el = (fields) => `<ConnectorSetupColumns fields={${fields}} aside={null} />`;
  const key = (rel) => `${rel} :: setup :: ConnectorSetupColumns`;
  const scanOne = (rel, lines) => scanFixture({ [rel]: [...head, ...lines, ""].join("\n") }).setup ?? {};

  it("a parenthesis, as, satisfies and ! are read through in the tag position", () => {
    for (const [name, lines] of [
      ["parenthesis", [`const Picked = (ExampleSchemaForm);`]],
      ["as", [`const Picked = ExampleSchemaForm as unknown as typeof LocalForm;`]],
      ["satisfies", [`const Picked = ExampleSchemaForm satisfies unknown;`]],
      ["non-null", [`const Picked = ExampleSchemaForm!;`]],
    ]) {
      const rel = `src/w/tag-${name}.tsx`;
      expect(scanOne(rel, [...lines, `export const v = ${el("<Picked />")};`])[key(rel)], name).toBe(1);
    }
  });

  it("a parenthesis, as, satisfies and ! are read through in a constant and in the content value", () => {
    for (const [name, lines, fields] of [
      ["constant-parenthesis", [`const nodes = ((<LocalForm />));`], `nodes`],
      ["constant-as", [`const nodes = [<LocalForm key="a" />] as unknown[];`], `nodes`],
      ["constant-satisfies", [`const nodes = [<LocalForm key="a" />] satisfies unknown[];`], `nodes`],
      ["constant-non-null", [`const nodes = [<LocalForm key="a" />]!;`], `nodes`],
      ["content-parenthesis", [], `((<LocalForm />))`],
      ["content-as", [], `(<LocalForm />) as unknown`],
      ["content-satisfies", [], `(<LocalForm />) satisfies unknown`],
      ["content-non-null", [`const nodes = [<LocalForm key="a" />];`], `nodes!`],
    ]) {
      const rel = `src/w/${name}.tsx`;
      expect(scanOne(rel, [...lines, `export const v = ${el(fields)};`])[key(rel)], name).toBe(1);
    }
  });

  it("the control: a library element in the same positions gives no finding", () => {
    const rel = "src/w/library.tsx";
    const lines = [`import { Spinner } from "example-library";`, `const Picked = Spinner as typeof Spinner;`, `export const v = ${el("(<Picked />)!")};`];
    expect(scanOne(rel, lines)[key(rel)]).toBeUndefined();
  });
});

describe("T-A10 the reading-born admission: a new setup key of a file unchanged at the base (cinatra#3968)", () => {
  const FILE = "src/c/view.tsx";
  const KEY = `${FILE} :: setup :: ConnectorSetupColumns`;
  const OTHER = "src/c/other.tsx :: setup :: ConnectorSetupColumns";
  const floor = (setup) => ({ ceilings: {}, setup: Object.fromEntries(Object.entries(setup).map(([k, count]) => [k, { count, owner: "x" }])) });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
  // A repository whose base commit holds FILE; the worktree then edits or removes files per case.
  const baseRepo = () => {
    const root = makeTree({ [FILE]: "export const v = 1;\n", "packages/kit/package.json": JSON.stringify({ name: "@example-org/kit" }) });
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base");
    return root;
  };

  it("the file test: byte-identical at the base is unchanged; an edited file and a file absent at the base are not", () => {
    expect(typeof gate.fileUnchangedAtRef).toBe("function");
    const root = baseRepo();
    expect(gate.fileUnchangedAtRef(root, "HEAD", FILE)).toBe(true);
    writeFileSync(join(root, "src/c/new.tsx"), "export const w = 1;\n");
    expect(gate.fileUnchangedAtRef(root, "HEAD", "src/c/new.tsx")).toBe(false);
    writeFileSync(join(root, FILE), "export const v = 2;\n");
    expect(gate.fileUnchangedAtRef(root, "HEAD", FILE)).toBe(false);
  });

  it("a new setup key in a file unchanged at the base is admitted by the base guard and written by --write-baseline", () => {
    const unchanged = (rel) => rel === FILE;
    expect(baseGrowth(floor({ [OTHER]: 1 }), floor({ [OTHER]: 1, [KEY]: 1 }), { isUnchangedAtBase: unchanged })).toEqual([]);
    const written = writeBaselineDoc(floor({ [OTHER]: 1 }), { ceilings: {}, setup: { [OTHER]: 1, [KEY]: 1 } }, { isUnchangedAtBase: unchanged });
    expect(written.setup[KEY]).toEqual({ count: 1, owner: UNASSIGNED_OWNER });
    expect(written.setup[OTHER]).toEqual({ count: 1, owner: "x" });
  });

  it("the same key is refused when its file differs from the base or is absent there, and a raised count is always refused", () => {
    expect(typeof gate.fileUnchangedAtRef).toBe("function");
    const root = baseRepo();
    const atBase = (rel) => gate.fileUnchangedAtRef(root, "HEAD", rel);
    // Unchanged file: admitted (the control of this test).
    expect(baseGrowth(floor({}), floor({ [KEY]: 1 }), { isUnchangedAtBase: atBase })).toEqual([]);
    // A raised count on an existing key, file unchanged: refused.
    expect(baseGrowth(floor({ [KEY]: 1 }), floor({ [KEY]: 2 }), { isUnchangedAtBase: atBase })).toEqual([`setup: ${KEY} (1 -> 2)`]);
    expect(() => writeBaselineDoc(floor({ [KEY]: 1 }), { ceilings: {}, setup: { [KEY]: 2 } }, { isUnchangedAtBase: atBase })).toThrow(/GROWN/);
    // A file absent at the base: refused.
    const fresh = "src/c/new.tsx :: setup :: ConnectorSetupColumns";
    writeFileSync(join(root, "src/c/new.tsx"), "export const w = 1;\n");
    expect(baseGrowth(floor({}), floor({ [fresh]: 1 }), { isUnchangedAtBase: atBase })).toEqual([`setup: ${fresh} (0 -> 1)`]);
    // The file changed against the base: refused, by the guard and by --write-baseline.
    writeFileSync(join(root, FILE), "export const v = 2;\n");
    expect(baseGrowth(floor({}), floor({ [KEY]: 1 }), { isUnchangedAtBase: atBase })).toEqual([`setup: ${KEY} (0 -> 1)`]);
    expect(() => writeBaselineDoc(floor({}), { ceilings: {}, setup: { [KEY]: 1 } }, { isUnchangedAtBase: atBase })).toThrow(/GROWN/);
  });

  it("the scanning context: with the workspace packages changed against the base, nothing is admitted, also for an unchanged file", () => {
    expect(typeof gate.baseAdmission).toBe("function");
    const root = baseRepo();
    // Both inputs as at the base: the unchanged file's new key is admitted.
    const same = gate.baseAdmission(root, "HEAD");
    expect(same.packagesChanged).toBe(false);
    expect(baseGrowth(floor({}), floor({ [KEY]: 1 }), { isUnchangedAtBase: same.isUnchangedAtBase })).toEqual([]);
    // A new workspace package: the file is still identical, but nothing is admitted.
    mkdirSync(join(root, "packages/extra"), { recursive: true });
    writeFileSync(join(root, "packages/extra/package.json"), JSON.stringify({ name: "@example-org/extra" }));
    const added = gate.baseAdmission(root, "HEAD");
    expect(gate.fileUnchangedAtRef(root, "HEAD", FILE)).toBe(true);
    expect(added.packagesChanged).toBe(true);
    expect(baseGrowth(floor({}), floor({ [KEY]: 1 }), { isUnchangedAtBase: added.isUnchangedAtBase })).toEqual([`setup: ${KEY} (0 -> 1)`]);
    expect(() => writeBaselineDoc(floor({}), { ceilings: {}, setup: { [KEY]: 1 } }, { isUnchangedAtBase: added.isUnchangedAtBase })).toThrow(/GROWN/);
  });

  it("the scanning context: a renamed workspace package changes it; the same packages in the same paths do not", () => {
    expect(typeof gate.workspacePackagesUnchangedAtRef).toBe("function");
    const root = baseRepo();
    expect(gate.workspacePackagesUnchangedAtRef(root, "HEAD")).toBe(true);
    writeFileSync(join(root, "packages/kit/package.json"), JSON.stringify({ name: "@example-org/kit-renamed" }));
    expect(gate.workspacePackagesUnchangedAtRef(root, "HEAD")).toBe(false);
    expect(gate.baseAdmission(root, "HEAD").isUnchangedAtBase(FILE)).toBe(false);
    writeFileSync(join(root, "packages/kit/package.json"), JSON.stringify({ name: "@example-org/kit" }));
    expect(gate.workspacePackagesUnchangedAtRef(root, "HEAD")).toBe(true);
    expect(gate.baseAdmission(root, "HEAD").isUnchangedAtBase(FILE)).toBe(true);
  });

  it("the admission applies to setup only: a new ceiling key of an unchanged file stays refused", () => {
    const unchanged = () => true;
    const base = { ceilings: { "a.ts": { count: 1, owner: "x" } }, setup: {} };
    const committed = { ceilings: { "a.ts": { count: 1, owner: "x" }, "b.ts": { count: 1, owner: "x" } }, setup: { [KEY]: { count: 1, owner: "x" } } };
    expect(baseGrowth(base, committed, { isUnchangedAtBase: unchanged })).toEqual(["ceilings: b.ts (0 -> 1)"]);
  });
});

describe("T-A11 class 4 — the result of a same-module function (cinatra#3968, stage 2)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = [
    `import { ConnectorSetupColumns } from "${COLUMNS}";`,
    `import { FieldGroup } from "@/components/ui/field";`,
    `import { Library } from "example-library";`,
    `function LocalForm() { return null; }`,
  ];
  const el = (fields) => `<ConnectorSetupColumns fields={${fields}} aside={null} />`;
  const key = (rel) => `${rel} :: setup :: ConnectorSetupColumns`;
  const scanOne = (rel, lines) => scanFixture({ [rel]: [...head, ...lines, ""].join("\n") }).setup ?? {};
  const control = () => {
    const rel = "src/k/control.tsx";
    expect(scanOne(rel, [`export const v = ${el("<LocalForm />")};`])[key(rel)]).toBe(1);
  };

  it("the schema-config form's form: a const arrow with a block body whose own return draws an application element", () => {
    const rel = "src/k/render-group.tsx";
    const lines = [
      `export function Form(p) {`,
      `  const renderGroup = (fields) => {`,
      `    const shown = fields.filter((f) => !!f);`,
      `    const first = shown.findIndex((f) => f.kind === "x");`,
      `    return (`,
      `      <FieldGroup>`,
      `        {shown.map((field, i) => { if (i === first) { return null; } return <Library key={i} />; })}`,
      `      </FieldGroup>`,
      `    );`,
      `  };`,
      `  return ${el("renderGroup(p.fields)")};`,
      `}`,
    ];
    expect(scanOne(rel, lines)[key(rel)]).toBe(1);
  });

  it.each([
    ["a const arrow with an expression body", [`const pick = (x) => (x ? <Library /> : <LocalForm />);`], `pick(1)`],
    ["a function declaration", [`function pick() { return <LocalForm />; }`], `pick()`],
    ["a later return after an early one", [`function pick(x) { if (!x) return null; return <LocalForm />; }`], `pick(1)`],
    ["a return inside switch", [`const pick = (x) => { switch (x) { case 1: return <LocalForm />; default: return null; } };`], `pick(1)`],
    ["a return inside try and a loop", [`function pick(x) { try { for (const i of x) { if (i) return <LocalForm />; } } catch { return null; } return null; }`], `pick([1])`],
    ["a returned constant of the body", [`function pick() { const node = <LocalForm />; return node; }`], `pick()`],
    ["a returned array and fragment", [`const pick = () => [<Library key="a" />, <><LocalForm /></>];`], `pick()`],
    ["a recursive local component judged as a JSX tag while its body is read (review two's case)", [`const Local = ({ d }) => (d ? <Local d={d - 1} /> : <Library />);`], `Local({ d: 1 })`],
    ["a call in parentheses, cast or asserted", [`const pick = () => <LocalForm />;`], `((pick()) as unknown)!`],
  ])("%s is a finding", (_name, lines, fields) => {
    const rel = "src/k/form.tsx";
    expect(scanOne(rel, [...lines, `export const v = ${el(fields)};`])[key(rel)]).toBe(1);
  });

  it.each([
    ["a nested function declaration (review three's case)", [`function pick() { function nested() { return <LocalForm />; } void nested; return null; }`], `pick()`],
    ["a nested function expression", [`function pick() { const nested = function () { return <LocalForm />; }; void nested; return null; }`], `pick()`],
    ["a nested arrow function", [`const pick = () => { const nested = () => { return <LocalForm />; }; void nested; return null; };`], `pick()`],
    ["a method in an object literal", [`function pick() { const o = { m() { return <LocalForm />; } }; void o; return null; }`], `pick()`],
    ["a class method", [`function pick() { class K { m() { return <LocalForm />; } } void K; return null; }`], `pick()`],
    ["a getter", [`function pick() { const o = { get g() { return <LocalForm />; } }; void o; return null; }`], `pick()`],
    ["a constructor", [`function pick() { class K { constructor() { return { v: <LocalForm /> }; } } void K; return null; }`], `pick()`],
  ])("%s: its returns are not the callee's, no finding", (_name, lines, fields) => {
    control();
    const rel = "src/k/nested.tsx";
    expect(scanOne(rel, [...lines, `export const v = ${el(fields)};`])[key(rel)]).toBeUndefined();
  });

  it.each([
    ["a const function expression", [`const pick = function () { return <LocalForm />; };`], `pick()`],
    ["a function reached through an alias", [`const pick = () => <LocalForm />;`, `const alias = pick;`], `alias()`],
    ["a method of a module object", [`const helpers = { render: () => <LocalForm /> };`], `helpers.render()`],
    ["an array method", [], `[1].map((i) => <LocalForm key={i} />)`],
    ["a call inside a returned value (one level deep)", [`const inner = () => <LocalForm />;`, `const outer = () => inner();`], `outer()`],
    ["recursion through calls", [`function a(n) { return n ? b(n - 1) : <Library />; }`, `function b(n) { return a(n); }`], `a(2)`],
    ["an imported function", [`import { renderForm } from "@/components/example-form-factory";`], `renderForm()`],
    ["a callee that returns its parameter", [`const pass = (x) => x;`], `pass(null)`],
  ])("stated limit: %s gives no finding", (_name, lines, fields) => {
    control();
    const rel = "src/k/limit.tsx";
    expect(scanOne(rel, [...lines, `export const v = ${el(fields)};`])[key(rel)]).toBeUndefined();
  });
});

describe("T-A12 class 4 — content a module forwards into an SDK setup element (cinatra#6004, stage 3)", () => {
  const PAGE = "@cinatra-ai/sdk-ui/connector-setup-page";
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = [
    `import { ConnectorSetupPage } from "${PAGE}";`,
    `import { ConnectorSetupColumns } from "${COLUMNS}";`,
    `import { Library, Tabs, TabsContent } from "example-library";`,
    `import { forwardRef, memo } from "react";`,
    `function LocalForm() { return null; }`,
  ];
  const columnsKey = (rel) => `${rel} :: setup :: ConnectorSetupColumns`;
  const pageKey = (rel) => `${rel} :: setup :: ConnectorSetupPage`;
  const scanOne = (rel, lines) => scanFixture({ [rel]: [...head, ...lines, ""].join("\n") }).setup ?? {};
  // The control: the same head with the element given in place is a finding, so the scan reads these modules.
  const control = () => {
    const rel = "src/w/control.tsx";
    expect(scanOne(rel, [`export const v = <ConnectorSetupColumns fields={<LocalForm />} aside={null} />;`])[columnsKey(rel)]).toBe(1);
  };

  it.each([
    [
      "a destructured prop of a wrapper component, given at its JSX use",
      [`function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`, `export const v = <Shell status={<LocalForm />} />;`],
    ],
    [
      "a property read of the props parameter (p.body), given at its JSX use",
      [`function Shell(p) { return <ConnectorSetupColumns fields={p.body} aside={null} />; }`, `export const v = <Shell body={<LocalForm />} />;`],
    ],
    [
      "a wrapper held by a const arrow function",
      [`const Shell = ({ status }) => <ConnectorSetupColumns fields={null} aside={status} />;`, `export const v = <Shell status={<LocalForm />} />;`],
    ],
    [
      "a positional parameter, given by a direct call's argument",
      [`function columns(body) { return <ConnectorSetupColumns fields={body} aside={null} />; }`, `export const v = columns(<LocalForm />);`],
    ],
    [
      "a destructured prop, given by a direct call's object-literal member",
      [`function columns({ body }) { return <ConnectorSetupColumns fields={body} aside={null} />; }`, `export const v = columns({ body: <LocalForm /> });`],
    ],
    [
      "a parameter's own default value",
      [`export function Shell({ status = <LocalForm /> }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`],
    ],
    [
      "a chain of two wrappers of the module",
      [
        `function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`,
        `function Outer({ card }) { return <Shell status={card} />; }`,
        `export const v = <Outer card={<LocalForm />} />;`,
      ],
    ],
    [
      "children nested in the wrapper's use",
      [`function Shell({ children }) { return <ConnectorSetupColumns fields={children} aside={null} />; }`, `export const v = <Shell><LocalForm /></Shell>;`],
    ],
    [
      "a forwarded parameter inside a conditional and a fragment",
      [`function Shell(p) { return <ConnectorSetupColumns fields={p.ready ? <>{p.body}</> : null} aside={null} />; }`, `export const v = <Shell ready body={<LocalForm />} />;`],
    ],
    [
      "a callee of the call reading that returns its parameter, given at that call",
      [`const pass = (x) => x;`, `export const v = <ConnectorSetupColumns fields={pass(<LocalForm />)} aside={null} />;`],
    ],
  ])("%s is one crossing", (_name, lines) => {
    control();
    const rel = "src/w/forwarded.tsx";
    expect(scanOne(rel, lines)[columnsKey(rel)]).toBe(1);
  });

  it("the page shell's nested children forwarded from a wrapper's children are read", () => {
    const rel = "src/w/page-children.tsx";
    const lines = [
      `function Shell({ children }) { return <ConnectorSetupPage title="t">{children}</ConnectorSetupPage>; }`,
      `export const v = <Shell><LocalForm /></Shell>;`,
    ];
    expect(scanOne(rel, lines)[pageKey(rel)]).toBe(1);
  });

  it("a second use site that gives application content raises the count, and the check refuses it", () => {
    const shell = `function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`;
    const one = "src/w/one-use.tsx";
    expect(scanOne(one, [shell, `export const a = <Shell status={<LocalForm />} />;`])[columnsKey(one)]).toBe(1);
    const two = "src/w/two-uses.tsx";
    const found = scanOne(two, [shell, `export const a = <Shell status={<LocalForm />} />;`, `export const b = <Shell status={<input />} />;`]);
    expect(found[columnsKey(two)]).toBe(2);
    expect(diffGrown({ [columnsKey(two)]: 1 }, found)).toContain(`${columnsKey(two)} (1 -> 2)`);
  });

  it("content in place and a forwarding use site of the same element are two crossings", () => {
    const rel = "src/w/both.tsx";
    const lines = [
      `function Shell({ status }) { return <ConnectorSetupColumns fields={<LocalForm />} aside={status} />; }`,
      `export const v = <Shell status={<LocalForm />} />;`,
    ];
    expect(scanOne(rel, lines)[columnsKey(rel)]).toBe(2);
  });

  it("the call reading binds a parameter to that call only: another call elsewhere in the module adds nothing", () => {
    const rel = "src/w/call-only.tsx";
    const lines = [
      `const pass = (x) => x;`,
      `export const other = <div>{pass(<LocalForm />)}</div>;`,
      `export const v = <ConnectorSetupColumns fields={pass(null)} aside={null} />;`,
    ];
    control();
    expect(scanOne(rel, lines)[columnsKey(rel)]).toBeUndefined();
  });

  it.each([
    [
      "the default of a function wrapped in memo",
      [`export const Shell = memo(({ status = <LocalForm /> }) => <ConnectorSetupColumns fields={null} aside={status} />);`],
    ],
    [
      "the default of a function expression wrapped in forwardRef",
      [`export const Shell = forwardRef(function Inner({ status = <LocalForm /> }, ref) { return <ConnectorSetupColumns fields={null} aside={status} />; });`],
    ],
    [
      "the default of a wrapped function, while its use is not read (one crossing, not two)",
      [
        `const Shell = memo(({ status = <LocalForm /> }) => <ConnectorSetupColumns fields={null} aside={status} />);`,
        `export const v = <Shell status={<input />} />;`,
      ],
    ],
    [
      "an explicit undefined argument of the call reading reads the default",
      [`const pass = (x = <LocalForm />) => x;`, `export const v = <ConnectorSetupColumns fields={pass(undefined)} aside={null} />;`],
    ],
    [
      "a void 0 argument of the call reading reads the default",
      [`const pass = (x = <LocalForm />) => x;`, `export const v = <ConnectorSetupColumns fields={pass(void 0)} aside={null} />;`],
    ],
    [
      "an undefined object-literal member of the call reading reads the default",
      [`const pick = ({ body = <LocalForm /> }) => body;`, `export const v = <ConnectorSetupColumns fields={pick({ body: undefined })} aside={null} />;`],
    ],
    [
      "a JSX use with status={undefined}: the default is the one crossing, the use adds none",
      [
        `function Shell({ status = <LocalForm /> }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`,
        `export const a = <Shell status={undefined} />;`,
        `export const b = <Shell status={void 0} />;`,
      ],
    ],
    [
      "a default that names another parameter, in the call reading, reads that call's value",
      [`const pick = (a, b = a) => b;`, `export const v = <ConnectorSetupColumns fields={pick(<LocalForm />)} aside={null} />;`],
    ],
    [
      "a TypeScript this parameter before the props (JSX use)",
      [
        `function Shell(this: void, { status }: { status?: unknown }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`,
        `export const v = <Shell status={<LocalForm />} />;`,
      ],
    ],
    [
      "a TypeScript this parameter before a positional parameter (direct call)",
      [`function columns(this: void, body: unknown) { return <ConnectorSetupColumns fields={body} aside={null} />; }`, `export const v = columns(<LocalForm />);`],
    ],
    [
      "a TypeScript this parameter before a parameter with a default",
      [`export function Shell(this: void, { status = <LocalForm /> }: { status?: unknown }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`],
    ],
    [
      "an optional positional parameter",
      [`function columns(body?: unknown) { return <ConnectorSetupColumns fields={body} aside={null} />; }`, `export const v = columns(<LocalForm />);`],
    ],
    [
      "an optional property read of the props (p?.body)",
      [`function Shell(p) { return <ConnectorSetupColumns fields={p?.body} aside={null} />; }`, `export const v = <Shell body={<LocalForm />} />;`],
    ],
    [
      "an element read of the props with a literal key (p[\"body\"])",
      [`function Shell(p) { return <ConnectorSetupColumns fields={p["body"]} aside={null} />; }`, `export const v = <Shell body={<LocalForm />} />;`],
    ],
  ])("review 1: %s is one crossing", (_name, lines) => {
    control();
    const rel = "src/w/review.tsx";
    expect(scanOne(rel, lines)[columnsKey(rel)]).toBe(1);
  });

  it("a JSX use with an application value beside a default is two crossings; null at a use with a default is one", () => {
    const shell = `function Shell({ status = <LocalForm /> }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`;
    const two = "src/w/default-and-use.tsx";
    expect(scanOne(two, [shell, `export const v = <Shell status={<input />} />;`])[columnsKey(two)]).toBe(2);
    const one = "src/w/default-and-null.tsx";
    expect(scanOne(one, [shell, `export const v = <Shell status={null} />;`])[columnsKey(one)]).toBe(1);
  });

  it("null given to a parameter with a default, in the call reading, is a value: the default is not read", () => {
    control();
    const rel = "src/w/null-is-a-value.tsx";
    const lines = [`const pass = (x = <LocalForm />) => x;`, `export const v = <ConnectorSetupColumns fields={pass(null)} aside={null} />;`];
    expect(scanOne(rel, lines)[columnsKey(rel)]).toBeUndefined();
  });

  it.each([
    [
      "a component that forwards children to an element that is not an SDK setup element",
      [`function Card({ children }) { return <div>{children}</div>; }`, `export const v = <Card><LocalForm /></Card>;`, `export const c = <ConnectorSetupColumns fields={null} aside={null} />;`],
    ],
    [
      "the connector's own page, loaded at run time, forwarded into the columns",
      [
        `function Shell({ page }) { return <ConnectorSetupColumns fields={page} aside={null} />; }`,
        `export async function View(p) { const mod = await p.load(); const Page = mod.default; return <Shell page={<Page />} />; }`,
      ],
    ],
    [
      "Sharing placed beside the SDK element, forwarded by a wrapper",
      [
        `function Shell({ sharing }) { return <><ConnectorSetupColumns fields={null} aside={null} />{sharing}</>; }`,
        `export const v = <Shell sharing={<LocalForm />} />;`,
      ],
    ],
    [
      "Sharing in a tab panel of its own, forwarded by a wrapper",
      [
        `function Shell({ sharing }) { return <Tabs><TabsContent value="s">{sharing}</TabsContent><ConnectorSetupColumns fields={null} aside={null} /></Tabs>; }`,
        `export const v = <Shell sharing={<LocalForm />} />;`,
      ],
    ],
    [
      "Sharing and a crumb island forwarded into the page shell by a component used in another module",
      [`export function Shape({ sharing, crumbTrail }) { return <ConnectorSetupPage title="t">{crumbTrail}{sharing}</ConnectorSetupPage>; }`],
    ],
    [
      "a use site that gives no application content (null, a library element)",
      [
        `function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`,
        `export const a = <Shell status={null} />;`,
        `export const b = <Shell status={<Library />} />;`,
      ],
    ],
    [
      "a parameter given to a prop the SDK does not render as content",
      [`function Shell({ label }) { return <ConnectorSetupColumns fields={null} aside={null} errorLabel={label} />; }`, `export const v = <Shell label={<LocalForm />} />;`],
    ],
    [
      "the same prop name at the use of another function",
      [
        `function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`,
        `function Other({ status }) { return status; }`,
        `export const v = <Other status={<LocalForm />} />;`,
      ],
    ],
  ])("look-alike: %s gives no finding", (_name, lines) => {
    control();
    const rel = "src/w/look-alike.tsx";
    const found = scanOne(rel, lines);
    expect(found[columnsKey(rel)]).toBeUndefined();
    expect(found[pageKey(rel)]).toBeUndefined();
  });

  it.each([
    [
      "a spread attribute at the use site",
      [`function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`, `export const v = <Shell {...{ status: <LocalForm /> }} />;`],
    ],
    [
      "the use of a wrapper made by a call (memo; it names the call's result)",
      [`const Shell = memo(({ status }) => <ConnectorSetupColumns fields={null} aside={status} />);`, `export const v = <Shell status={<LocalForm />} />;`],
    ],
    [
      "a default that names another parameter, outside the call reading",
      [`function columns(a, b = a) { return <ConnectorSetupColumns fields={b} aside={null} />; }`, `export const v = columns(<LocalForm />);`],
    ],
    [
      "a value that is undefined only at run time",
      [`const pass = (x = <LocalForm />) => x;`, `const nothing = undefined;`, `export const v = <ConnectorSetupColumns fields={pass(nothing)} aside={null} />;`],
    ],
    [
      "a parameter after a rest parameter's position (a rest parameter)",
      [`function columns(...body) { return <ConnectorSetupColumns fields={body} aside={null} />; }`, `export const v = columns(<LocalForm />);`],
    ],
    [
      "a use through an alias of the function",
      [`function Shell({ status }) { return <ConnectorSetupColumns fields={null} aside={status} />; }`, `const Alias = Shell;`, `export const v = <Alias status={<LocalForm />} />;`],
    ],
  ])("stated limit: %s is not read", (_name, lines) => {
    control();
    const rel = "src/w/limit.tsx";
    expect(scanOne(rel, lines)[columnsKey(rel)]).toBeUndefined();
  });
});

describe("T-A13 class 4 stage 3 — the reading table: one test per cell (cinatra#6004)", () => {
  const COLUMNS = "@cinatra-ai/sdk-ui/connector-setup-columns";
  const head = [`import { ConnectorSetupColumns } from "${COLUMNS}";`, `function LocalForm() { return null; }`];
  const key = (rel) => `${rel} :: setup :: ConnectorSetupColumns`;
  const scanOne = (rel, lines) => scanFixture({ [rel]: [...head, ...lines, ""].join("\n") }).setup ?? {};
  const el = (fields) => `<ConnectorSetupColumns fields={${fields}} aside={null} />`;
  const control = () => {
    const rel = "src/t/control.tsx";
    expect(scanOne(rel, [`export const v = ${el("<LocalForm />")};`])[key(rel)]).toBe(1);
  };
  // Each cell as a function of what stands before the parameter: nothing, or a TypeScript `this` parameter.
  // Columns: A the attribute at a JSX use, B nested children at a JSX use, C the argument of a direct call,
  // D an object-literal member at a direct call, E the default of a plain parameter (for a property read,
  // that default's member), F the property's default, G the default of a whole destructured parameter.
  const read = {
    "positional `body` | C direct call argument": (t) => [`function columns(${t}body) { return ${el("body")}; }`, `export const v = columns(<LocalForm />);`],
    "positional `body` | E parameter's default": (t) => [`export function columns(${t}body = <LocalForm />) { return ${el("body")}; }`],
    "destructured `{ body }` | A JSX use attribute": (t) => [`function Shell(${t}{ body }) { return ${el("body")}; }`, `export const v = <Shell body={<LocalForm />} />;`],
    "destructured `{ children }` | B nested children": (t) => [`function Shell(${t}{ children }) { return ${el("children")}; }`, `export const v = <Shell><LocalForm /></Shell>;`],
    "destructured `{ body }` | D object-literal member at a call": (t) => [`function columns(${t}{ body }) { return ${el("body")}; }`, `export const v = columns({ body: <LocalForm /> });`],
    "destructured `{ body }` | F property's default": (t) => [`export function Shell(${t}{ body = <LocalForm /> }) { return ${el("body")}; }`],
    "destructured `{ body }` | G whole-parameter default": (t) => [`export function Shell(${t}{ body } = { body: <LocalForm /> }) { return ${el("body")}; }`],
    "`p.body` | A JSX use attribute": (t) => [`function Shell(${t}p) { return ${el("p.body")}; }`, `export const v = <Shell body={<LocalForm />} />;`],
    "`p.children` | B nested children": (t) => [`function Shell(${t}p) { return ${el("p.children")}; }`, `export const v = <Shell><LocalForm /></Shell>;`],
    "`p.body` | D object-literal member at a call": (t) => [`function columns(${t}p) { return ${el("p.body")}; }`, `export const v = columns({ body: <LocalForm /> });`],
    "`p.body` | E parameter's default (its member)": (t) => [`export function columns(${t}p = { body: <LocalForm /> }) { return ${el("p.body")}; }`],
    "`p[\"body\"]` | A JSX use attribute": (t) => [`function Shell(${t}p) { return ${el(`p["body"]`)}; }`, `export const v = <Shell body={<LocalForm />} />;`],
    "`p[\"children\"]` | B nested children": (t) => [`function Shell(${t}p) { return ${el(`p["children"]`)}; }`, `export const v = <Shell><LocalForm /></Shell>;`],
    "`p[\"body\"]` | D object-literal member at a call": (t) => [`function columns(${t}p) { return ${el(`p["body"]`)}; }`, `export const v = columns({ body: <LocalForm /> });`],
    "`p[\"body\"]` | E parameter's default (its member)": (t) => [`export function columns(${t}p = { body: <LocalForm /> }) { return ${el(`p["body"]`)}; }`],
    "optional `body?` | C direct call argument": (t) => [`function columns(${t}body?: unknown) { return ${el("body")}; }`, `export const v = columns(<LocalForm />);`],
    "optional `p?.body` | A JSX use attribute": (t) => [`function Shell(${t}p) { return ${el("p?.body")}; }`, `export const v = <Shell body={<LocalForm />} />;`],
    "optional `p?.children` | B nested children": (t) => [`function Shell(${t}p) { return ${el("p?.children")}; }`, `export const v = <Shell><LocalForm /></Shell>;`],
    "optional `p?.body` | D object-literal member at a call": (t) => [`function columns(${t}p) { return ${el("p?.body")}; }`, `export const v = columns({ body: <LocalForm /> });`],
    "optional `p?.body` | E parameter's default (its member)": (t) => [`export function columns(${t}p = { body: <LocalForm /> }) { return ${el("p?.body")}; }`],
  };
  const limited = {
    "positional `body` | A JSX use attribute": (t) => [`function Shell(${t}props) { return ${el("props")}; }`, `export const v = <Shell body={<LocalForm />} />;`],
    "positional `body` | B nested children": (t) => [`function Shell(${t}props) { return ${el("props")}; }`, `export const v = <Shell><LocalForm /></Shell>;`],
    "optional `body?` | A JSX use attribute": (t) => [`function Shell(${t}props?: unknown) { return ${el("props")}; }`, `export const v = <Shell body={<LocalForm />} />;`],
    "optional `body?` | B nested children": (t) => [`function Shell(${t}props?: unknown) { return ${el("props")}; }`, `export const v = <Shell><LocalForm /></Shell>;`],
  };
  const rows = (cells) =>
    Object.entries(cells).flatMap(([name, lines]) => [
      [name, lines("")],
      [`${name}, with a this parameter before it`, lines("this: void, ")],
    ]);

  it.each(rows(read))("read: %s is one crossing", (_name, lines) => {
    control();
    const rel = "src/t/cell.tsx";
    expect(scanOne(rel, lines)[key(rel)]).toBe(1);
  });

  it.each(rows(limited))("stated limit: %s is not read", (_name, lines) => {
    control();
    const rel = "src/t/cell.tsx";
    expect(scanOne(rel, lines)[key(rel)]).toBeUndefined();
  });

  // Every inspection point of the stage reads through parentheses and casts.
  it.each([
    ["the receiver of p.name cast with as", [`function Shell(p) { return ${el("(p as { body: unknown }).body")}; }`, `export const v = <Shell body={<LocalForm />} />;`]],
    ["the receiver of p.name asserted with !", [`function Shell(p) { return ${el("p!.body")}; }`, `export const v = <Shell body={<LocalForm />} />;`]],
    ["the receiver and the key of p[\"name\"] in parentheses", [`function Shell(p) { return ${el(`(p)[("body")]`)}; }`, `export const v = <Shell body={<LocalForm />} />;`]],
    ["the callee of a direct call in parentheses and cast", [`function columns(body) { return ${el("body")}; }`, `export const v = (columns as typeof columns)(<LocalForm />);`]],
    ["a function held by a const through a cast", [`const Shell = ((p) => ${el("p.body")}) as unknown as (p: unknown) => null;`, `export const v = <Shell body={<LocalForm />} />;`]],
    ["an attribute value cast", [`function Shell({ body }) { return ${el("body")}; }`, `export const v = <Shell body={(<LocalForm />) as unknown} />;`]],
    ["an argument cast", [`function columns(body) { return ${el("body")}; }`, `export const v = columns((<LocalForm />) as unknown);`]],
    ["an object-literal argument cast", [`function columns(p) { return ${el("p.body")}; }`, `export const v = columns(({ body: <LocalForm /> }) as { body: unknown });`]],
    ["a property's default cast", [`export function Shell({ body = (<LocalForm />) as unknown }) { return ${el("body")}; }`]],
    ["a whole-parameter default cast", [`export function columns(p = ({ body: <LocalForm /> }) as { body: unknown }) { return ${el("p.body")}; }`]],
    ["an absent argument cast, in the call reading", [`const pass = (x = <LocalForm />) => x;`, `export const v = ${el("pass(undefined as unknown)")};`]],
  ])("inspection point: %s is read", (_name, lines) => {
    control();
    const rel = "src/t/unwrap.tsx";
    expect(scanOne(rel, lines)[key(rel)]).toBe(1);
  });

  // The object member and the default rules.
  it.each([
    ["a shorthand member", [`function columns(p) { return ${el("p.body")}; }`, `const body = <LocalForm />;`, `export const v = columns({ body });`]],
    ["a member written after a spread", [`function columns(p) { return ${el("p.body")}; }`, `const base = {};`, `export const v = columns({ ...base, body: <LocalForm /> });`]],
    ["a member written before a spread", [`function columns(p) { return ${el("p.body")}; }`, `const base = {};`, `export const v = columns({ body: <LocalForm />, ...base });`]],
    ["an object argument held by a same-module constant", [`function columns(p) { return ${el("p.body")}; }`, `const props = { body: <LocalForm /> };`, `export const v = columns(props);`]],
    ["a whole-parameter default held by a same-module constant", [`const fallback = { body: <LocalForm /> };`, `export function columns(p = fallback) { return ${el("p.body")}; }`]],
    ["a positional default that is a direct call of the module (the call reading)", [`function make() { return <LocalForm />; }`, `export function columns(body = make()) { return ${el("body")}; }`]],
    ["an absent argument in the call reading takes the whole default's member", [`const pick = (p = { body: <LocalForm /> }) => p.body;`, `export const v = ${el("pick()")};`]],
    ["an absent member in the call reading takes the property's default", [`const pick = ({ body = <LocalForm /> }) => body;`, `export const v = ${el("pick({})")};`]],
  ])("default and member rule: %s is read", (_name, lines) => {
    control();
    const rel = "src/t/member.tsx";
    expect(scanOne(rel, lines)[key(rel)]).toBe(1);
  });

  it.each([
    ["a member only a spread gives", [`function columns(p) { return ${el("p.body")}; }`, `const base = { body: <LocalForm /> };`, `export const v = columns({ ...base });`]],
    ["the member of a whole-parameter default that is a call", [`function make() { return { body: <LocalForm /> }; }`, `export function columns(p = make()) { return ${el("p.body")}; }`]],
    ["an object argument that is a parameter of the caller", [`function columns(p) { return ${el("p.body")}; }`, `export function Outer(q) { return columns(q); }`, `export const v = <Outer body={<LocalForm />} />;`]],
    ["a property read two levels deep", [`function Shell(p) { return ${el("p.a.body")}; }`, `export const v = <Shell a={{ body: <LocalForm /> }} />;`]],
  ])("stated limit of the member rule: %s is not read", (_name, lines) => {
    control();
    const rel = "src/t/member-limit.tsx";
    expect(scanOne(rel, lines)[key(rel)]).toBeUndefined();
  });
});

describe("test of record: the application border floor over the real tree", () => {
  let committed;
  let live;

  beforeAll(() => {
    committed = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    live = scanApplicationBorder(REPO_ROOT);
  }, 120_000);

  it("ceilings: no new finding (a grown count fails, naming it)", () => {
    expect(diffGrown(sectionCounts(committed, "ceilings"), live.ceilings)).toEqual([]);
  });

  it("ceilings: the plain run's findings are empty (no missing key, no growth, no stale key)", () => {
    expect(gateModule.ceilingFindings(committed, live)).toEqual({ missing: [], grown: [], stale: [] });
  });

  it("ceilings: no stale floor entry (a fallen count, or a module the core ledger no longer records, fails)", () => {
    expect(diffShrunk(sectionCounts(committed, "ceilings"), live.ceilings)).toEqual([]);
  });

  it("ceilings: the floor holds exactly the derived set (every module the core ledger records under pack-type-id-in-core)", () => {
    expect(Object.keys(committed.ceilings).sort()).toEqual(Object.keys(live.ceilings).sort());
    expect(Object.keys(live.ceilings).sort()).toEqual([...gateModule.recordedTypeIdFiles(REPO_ROOT)].sort());
  });

  it("setup: no new finding and no stale floor entry", () => {
    expect(diffGrown(sectionCounts(committed, "setup"), live.setup)).toEqual([]);
    expect(diffShrunk(sectionCounts(committed, "setup"), live.setup)).toEqual([]);
  });

  it("the sections are exactly classes 3 and 4 (class 1 is recorded by pack-type-id-in-core, class 2 is removed)", () => {
    expect(SECTIONS).toEqual(["ceilings", "setup"]);
    expect(Object.keys(committed.setup ?? {}).length).toBeGreaterThan(0);
    expect(committed.types).toBeUndefined();
    expect(committed.names).toBeUndefined();
    expect(gateModule.sectionProblems(committed)).toEqual([]);
  });

  it("every floor entry names the extension that will own the code", () => {
    expect(ownerProblems(committed)).toEqual([]);
  });

  it("every floor entry carries a valid count", () => {
    expect(countProblems(committed)).toEqual([]);
  });

  it("the CMS snapshot capture left the class 3 ceilings with its module (cinatra#3862)", () => {
    // Built from parts so that this file does not name the retired module
    // (src/lib/__tests__/cms-snapshot-writer-retired-3862.test.ts reads the JS,
    // TS and JSON files under src/, packages/, scripts/ and config/, except
    // inside directories named node_modules, .next, dist, build, coverage or
    // .turbo).
    const writer = "src/lib/artifacts/" + "cms-content-snapshot" + "-capture.ts";
    expect(committed.ceilings[writer]).toBeUndefined();
  });

  it("every class 4 module is a subpath the SDK package exports", () => {
    const modules = gate.CONNECTOR_SETUP_PAGE_MODULES ?? [];
    expect(modules.length).toBeGreaterThan(0);
    const sdk = JSON.parse(readFileSync(join(REPO_ROOT, "packages", "sdk-ui", "package.json"), "utf8"));
    for (const specifier of modules) {
      expect(specifier.startsWith(`${sdk.name}/`), specifier).toBe(true);
      expect(sdk.exports[`.${specifier.slice(sdk.name.length)}`], specifier).toBeTypeOf("string");
    }
  });
});
