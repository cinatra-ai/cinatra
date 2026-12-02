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
//        suite on every pull request, so the floor is held there.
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
function makeTree(files = {}, { withExtensions = true, ledger = [] } = {}) {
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
  execFileSync("git", ["init", "-q"], { cwd: root });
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
    const root = makeTree(files);
    const core = scanRepository({ repoRoot: root, baselinePath: join(root, CORE_LEDGER), ports: false });
    expect(core.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([
      "src/lib/widget-store.ts:1 @example-org/widget:card",
      "src/lib/widget-store.ts:2 @example-org/widget:line_item",
    ]);
    const live = scanApplicationBorder(root, { files: codeFiles(files) });
    expect(live.types).toBeUndefined();
    expect(live.ceilings).toEqual({});
  });

  it("the floor keeps no class 1 section, and a floor that carries one fails", () => {
    expect(SECTIONS).toEqual(["ceilings"]);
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

  it("--write-baseline writes a shrunk floor with the ceilings section only and keeps the owners", () => {
    const written = writeBaselineDoc(doc({ "a.ts": 2, "b.ts": 1 }), { ceilings: { "a.ts": 1 } });
    expect(written.ceilings).toEqual({ "a.ts": { count: 1, owner: "@example-org/widget-agent" } });
    expect(Object.keys(written).sort()).toEqual(["ceilings", "note"]);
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

  it("the floor holds class 3 only (class 1 is recorded by pack-type-id-in-core, class 2 is removed)", () => {
    expect(SECTIONS).toEqual(["ceilings"]);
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
});
