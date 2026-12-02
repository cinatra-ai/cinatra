#!/usr/bin/env node
// Application border gate — class 3 (cinatra#3821; class 1 moved to one place, cinatra#4531).
//
// THE RULE. The application offers the same roads to every extension. What an
// artifact holds is the work of the agent extension whose flow creates it; a
// connector gives an agent its connection and tools; an artifact extension
// declares the type and draws it from its content. The application gains no
// function for one artifact type, one agent or one connector.
//
// WHAT THIS GATE REFUSES, over application code (`src/` and every
// `packages/*/src`; .ts .tsx .mts .cts .js .jsx .mjs .cjs):
//   CLASS 1 (`types`) was a stored list of the object type ids an extension
//     claims, spelled in application code. It was removed (cinatra#4531): the
//     same crossings are recorded ONCE, by the rule `pack-type-id-in-core` of
//     the core/extension border gate (scripts/ci/core-extension-border-gate.mjs),
//     which reads the type ids under the lock-derived namespaces and the ids
//     and the namespaces the pinned extensions declare (the last two as whole
//     literals by the product's canonical type id grammar). A type id held in
//     core is reported by that gate only.
//   CLASS 2 (`names`) was a module whose path carried a word of a hand-kept
//     word list. It was removed (cinatra#5060): an extension may have any
//     name, so a list of words cannot be the border. The domain modules that
//     list found are tracked by their clean-up issues (cinatra#4513 to
//     cinatra#4530), not by a check.
//   CLASS 3 (`ceilings`) — every module the core/extension border ledger
//     (scripts/ci/core-extension-border-baseline.json) records under
//     `pack-type-id-in-core` carries a CEILING: its count of top-level value
//     declarations (the names of top-level functions, classes and variables,
//     exported or not). The set of ceilings is DERIVED, not listed: every file
//     that ledger records under that rule which is application code in scope,
//     not exempt and present (today 8 files, 8 ceilings). The floor must hold
//     exactly the keys of that set, whatever their counts (a module that
//     measures 0 needs its key too): a measured module without a ceiling key
//     (a deleted ceiling, a renamed or new module) is MISSING and refused, as
//     is a count above the ceiling; a count below it is a stale entry, and so
//     is a ceiling key whose module the core ledger no longer records (the
//     module left the border debt) or that is gone. So a ceiling leaves
//     the floor only when its reason is gone. A fix inside an existing
//     declaration adds no name, so a listed module stays maintainable while its
//     surface cannot widen. The gate reads the core ledger, never scans for
//     type ids itself, so it needs no extension tree; `--write-baseline` never
//     writes a new ceiling (the core gate refuses a new crossing first).
//
// EXEMPT, each with its reason (also in scripts/audit/extension-coupling-gates.md):
//   - the generator-emitted files (PERMANENT_EXEMPT_FILES): generator output
//     from the manifests, byte-pinned by `generate-extension-manifest.mjs
//     --check`;
//   - tests, specs, `__tests__`, `__fixtures__`, `__mocks__` (the test
//     doubles), `test/` and `tests/`, stories and `.d.ts` declarations: the
//     surfaces that police the boundary or declare types only;
//   - documents (`.md`).
//
// THE FLOOR (application-border-gate.baseline.json) only shrinks, with the
// mechanics of the sibling gates: a grown count or a missing ceiling key fails;
// a ceiling whose count fell, or whose module left the core ledger, is STALE and
// fails until `--write-baseline` ratchets it down; `--write-baseline` refuses to
// write a grown floor and never writes a new ceiling (also at count 0);
// APPLICATION_BORDER_BASE fails closed on a flag-like or unresolvable reference
// and refuses a committed floor that grew against the base (a new ceiling, also
// at count 0, or a raised count; no constraint
// when the base holds no floor). Every entry names its `owner`, the extension
// that will own the code; the check fails on any UNASSIGNED or empty owner.
//
// Usage:
//   node scripts/audit/application-border-gate.mjs                  # check (default)
//   node scripts/audit/application-border-gate.mjs --write-baseline # ratchet the floor down
//   APPLICATION_BORDER_BASE=<ref> node ...   # also fail if the committed floor GREW vs <ref>
// Exit 0 = clean, 1 = findings, 2 = scanner error (the core ledger cannot be read).

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tsDefault from "typescript";
import { PERMANENT_EXEMPT_FILES } from "./lib/extension-reference-classification.mjs";
import { OBJECT_TYPE_ID_RE } from "./lib/artifact-presentation-identity.mjs";
import { namespaceOf } from "./lib/claimed-type-vocabulary.mjs";
import { FLOOR_FILE as CORE_LEDGER_REL, readBaseline as readCoreLedger } from "../ci/core-extension-border-gate.mjs";
const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const BASELINE_REL = "scripts/audit/application-border-gate.baseline.json";
const BASELINE_PATH = join(REPO_ROOT, BASELINE_REL);
const TAG = "[application-border-gate]";

export const SECTIONS = Object.freeze(["ceilings"]);
/** The rule of the core/extension border gate that records a type id held in core. */
export const TYPE_ID_RULE = "pack-type-id-in-core";
export const UNASSIGNED_OWNER = "UNASSIGNED";

const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?)\/)/;
const STORY_RE = /\.stories\.[mc]?[tj]sx?$/;
const DECLARATION_RE = /\.d\.[mc]?ts$/;

/** Is `rel` exempt (generated, test, fixture, double, story, declaration, document)? */
export function isExemptFile(rel) {
  return (
    PERMANENT_EXEMPT_FILES.has(rel) ||
    TEST_PATH_RE.test(rel) ||
    STORY_RE.test(rel) ||
    DECLARATION_RE.test(rel) ||
    rel.endsWith(".md")
  );
}

/** Is `rel` application code in scope: `src/**` or `packages/<name>/src/**`, a code file? */
export function isInScope(rel) {
  if (!CODE_FILE_RE.test(rel)) return false;
  return rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel);
}

function scriptKindOf(rel) {
  if (/\.tsx$/.test(rel)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(rel)) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(rel, text) {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKindOf(rel));
}

function bindingNames(name, out) {
  if (ts.isIdentifier(name)) out.add(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
  }
}

/** Class 3 measure: the number of distinct top-level value names (functions, classes, variables). */
export function countTopLevelValueNames(text, rel) {
  const sf = parse(rel, text);
  const names = new Set();
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) names.add(st.name.text);
    else if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) bindingNames(decl.name, names);
    }
  }
  return names.size;
}

/** Is `value` a claimed id, or the id shape under a claimed namespace? (Read by
 *  connector-artifact-road-gate.mjs for its `typeHint` form; this gate no longer reads type ids.) */
export function isVocabularyId(value, vocabulary) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (vocabulary.ids.has(value)) return true;
  return OBJECT_TYPE_ID_RE.test(value) && vocabulary.namespaces.has(namespaceOf(value));
}

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === ".next" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

/** Candidate files under the scan roots: git's view when `repoRoot` is a checkout, else the file system. */
export function listScanFiles(repoRoot = REPO_ROOT) {
  if (existsSync(join(repoRoot, ".git"))) {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src/", "packages/"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    return out.split("\0").filter(Boolean);
  }
  const files = [];
  for (const top of ["src", "packages"]) {
    for (const abs of walk(join(repoRoot, top), [])) files.push(relative(repoRoot, abs).split("\\").join("/"));
  }
  return files;
}

/** The files the core/extension border ledger records under TYPE_ID_RULE (its key is `<file>::<id>`).
 *  Throws when the ledger is absent: the ceilings cannot be judged without it. */
export function recordedTypeIdFiles(repoRoot = REPO_ROOT) {
  const files = new Set();
  for (const entry of readCoreLedger(join(repoRoot, CORE_LEDGER_REL)).entries) {
    if (entry?.rule === TYPE_ID_RULE) files.add(String(entry.key).split("::")[0]);
  }
  return files;
}

/**
 * Measure class 3. Returns { ceilings: {file: count}, recordedFiles }. THE SET OF
 * CEILINGS is derived, never listed: every file the core ledger records under
 * TYPE_ID_RULE (recordedTypeIdFiles) that is application code in scope
 * (isInScope), not exempt (isExemptFile) and present on disk. The floor does not
 * choose the set: a recorded module with no ceiling in the floor is measured all
 * the same, so the check reads its ceiling as MISSING and fails (ceilingFindings);
 * a ceiling whose module is no longer recorded, or is gone, is left out and is stale.
 * Options (injectable for tests): `recordedFiles` (default: recordedTypeIdFiles).
 */
export function scanApplicationBorder(repoRoot = REPO_ROOT, options = {}) {
  const recordedFiles = options.recordedFiles ?? recordedTypeIdFiles(repoRoot);
  const ceilings = {};
  for (const rel of [...recordedFiles].sort()) {
    if (!isInScope(rel) || isExemptFile(rel)) continue;
    if (!existsSync(join(repoRoot, rel))) continue;
    ceilings[rel] = countTopLevelValueNames(readFileSync(join(repoRoot, rel), "utf8"), rel);
  }
  return { ceilings, recordedFiles };
}

/**
 * The findings of the plain run over the ceilings. The floor must hold exactly the
 * KEYS of the derived set (scanApplicationBorder), whatever their counts, so a
 * module that measures 0 needs its key too:
 *   `missing` — a measured module with no ceiling key (a deleted ceiling whose
 *               module the core ledger still records, a renamed or a new module);
 *   `grown`   — a key in both whose count is above its ceiling;
 *   `stale`   — a key in both whose count is below its ceiling, or a ceiling key
 *               whose module is not measured (no longer recorded, gone, renamed away).
 * Every one fails the run.
 */
export function ceilingFindings(committedDoc, live) {
  const floor = sectionCounts(committedDoc, "ceilings");
  const measured = live.ceilings;
  const missing = [];
  const grown = [];
  const stale = [];
  for (const [k, c] of Object.entries(measured)) {
    if (!Object.hasOwn(floor, k)) missing.push(`${k} (no ceiling; the module measures ${c})`);
    else if (c > floor[k]) grown.push(`${k} (${floor[k]} -> ${c})`);
  }
  for (const [k, c] of Object.entries(floor)) {
    if (!Object.hasOwn(measured, k)) stale.push(`${k} (${c} -> not measured: no longer recorded under ${TYPE_ID_RULE}, or gone)`);
    else if (measured[k] < c) stale.push(`${k} (${c} -> ${measured[k]})`);
  }
  return { missing: missing.sort(), grown: grown.sort(), stale: stale.sort() };
}

/** Keys whose CURRENT count exceeds the baseline count, or are entirely new. */
export function diffGrown(baseline, current) {
  const grown = [];
  for (const [k, c] of Object.entries(current)) {
    const base = baseline[k] ?? 0;
    if (c > base) grown.push(`${k} (${base} -> ${c})`);
  }
  return grown.sort();
}

/** Baseline keys whose CURRENT count fell below the baseline count (stale floor). */
export function diffShrunk(baseline, current) {
  const shrunk = [];
  for (const [k, c] of Object.entries(baseline)) {
    const cur = current[k] ?? 0;
    if (cur < c) shrunk.push(`${k} (${c} -> ${cur})`);
  }
  return shrunk.sort();
}

/** A section of a floor document as {key: count}. */
export function sectionCounts(doc, section) {
  return Object.fromEntries(Object.entries(doc?.[section] ?? {}).map(([k, v]) => [k, Number(v?.count ?? 0)]));
}

/** The file a floor key names. */
export function fileOfKey(key) {
  return key.split(" :: ")[0];
}

/**
 * Every entry whose count is not a non-negative integer. A count such as
 * "invalid" reads as NaN, and NaN compares false both ways, so it would hide
 * growth and staleness alike; such a floor fails instead.
 */
export function countProblems(doc) {
  const problems = [];
  for (const section of SECTIONS) {
    for (const [key, entry] of Object.entries(doc?.[section] ?? {})) {
      const c = entry?.count;
      if (!Number.isInteger(c) || c < 0) problems.push(`${section}: ${key} has an invalid count (${JSON.stringify(c ?? null)})`);
    }
  }
  return problems.sort();
}

/** Every section of a floor document other than `note` and SECTIONS: a `types` section is class 1,
 *  which the core/extension border ledger records (cinatra#4531), so a floor that carries one fails. */
export function sectionProblems(doc) {
  return Object.keys(doc ?? {})
    .filter((k) => k !== "note" && !SECTIONS.includes(k))
    .map((k) => `the floor carries the section "${k}", which this gate does not read (type ids are recorded by ${TYPE_ID_RULE})`)
    .sort();
}

/** Every entry whose owner is empty or UNASSIGNED. */
export function ownerProblems(doc) {
  const problems = [];
  for (const section of SECTIONS) {
    for (const [key, entry] of Object.entries(doc?.[section] ?? {})) {
      const owner = typeof entry?.owner === "string" ? entry.owner.trim() : "";
      if (!owner || owner === UNASSIGNED_OWNER) problems.push(`${section}: ${key} has no owner (${JSON.stringify(entry?.owner ?? null)})`);
    }
  }
  return problems.sort();
}

/** Growth of `committed` against `base`, section by section: a new ceiling or a raised count. An
 *  invalid count on either side fails. */
export function baseGrowth(baseDoc, committedDoc) {
  const grown = [
    ...countProblems(baseDoc).map((p) => `base floor: ${p}`),
    ...countProblems(committedDoc).map((p) => `committed floor: ${p}`),
  ];
  for (const section of SECTIONS) {
    const base = sectionCounts(baseDoc, section);
    const committed = sectionCounts(committedDoc, section);
    for (const entry of diffGrown(base, committed)) grown.push(`${section}: ${entry}`);
    // A new key is growth even at count 0 (diffGrown sees no rise from an absent 0).
    for (const [k, c] of Object.entries(committed)) {
      if (c === 0 && !Object.hasOwn(base, k)) grown.push(`${section}: ${k} (new key at count 0)`);
    }
  }
  return grown.sort();
}

/** Why a base reference cannot be used (flag-like, unresolvable), or null. */
export function baseRefProblem(ref, repoRoot, variable) {
  if (ref.startsWith("-")) return `${variable}="${ref}" is flag-like.`;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return null;
  } catch {
    return `${variable}="${ref}" did not resolve (shallow checkout / misconfig?). Failing closed — fetch the base ref (fetch-depth: 0).`;
  }
}

/**
 * The floor document `--write-baseline` writes: the measured ceilings, which are
 * the committed ones that still stand. Refuses (throws) a floor that grew
 * against `committedDoc`; existing owners are kept.
 */
export function writeBaselineDoc(committedDoc, live) {
  if (committedDoc) {
    const invalid = countProblems(committedDoc);
    if (invalid.length) {
      throw new Error(`refusing to write over a floor with invalid counts:\n${invalid.map((p) => `  ! ${p}`).join("\n")}`);
    }
    const grown = [];
    for (const section of SECTIONS) {
      for (const entry of diffGrown(sectionCounts(committedDoc, section), live[section])) grown.push(`${section}: ${entry}`);
      // A new key is never written, also at count 0.
      for (const [k, c] of Object.entries(live[section])) {
        if (c === 0 && !Object.hasOwn(committedDoc?.[section] ?? {}, k)) grown.push(`${section}: ${k} (new key at count 0)`);
      }
    }
    if (grown.length) {
      const err = new Error(
        `refusing to write a GROWN floor (shrink-only; move the code into the extension that owns it instead):\n` +
          grown.map((g) => `  + ${g}`).join("\n"),
      );
      err.grown = grown;
      throw err;
    }
  }
  const doc = {
    note:
      "Application border floor (cinatra#3821): application code (src/ and packages/*/src) written for one artifact type, " +
      "agent or connector. ceilings = the top-level value declarations of each listed module that the core/extension " +
      "border ledger records under pack-type-id-in-core (class 3; the type ids themselves are recorded there once, " +
      "cinatra#4531). Each entry names its owner, the extension that will own the code. SHRINK-ONLY: regenerate with " +
      "`node scripts/audit/application-border-gate.mjs --write-baseline` (it refuses growth). See " +
      "scripts/audit/extension-coupling-gates.md.",
  };
  for (const section of SECTIONS) {
    const out = {};
    for (const key of Object.keys(live[section]).sort()) {
      const owner = committedDoc?.[section]?.[key]?.owner;
      out[key] = { count: live[section][key], owner: typeof owner === "string" && owner ? owner : UNASSIGNED_OWNER };
    }
    doc[section] = out;
  }
  return doc;
}

function summarize(live) {
  return (
    `class 3: ${Object.keys(live.ceilings).length} ceiling(s) over the modules of ${live.recordedFiles.size} file(s) ` +
    `the core/extension border ledger records under ${TYPE_ID_RULE} (class 1 is recorded there, cinatra#4531)`
  );
}

function main() {
  const args = process.argv.slice(2);
  const baseRef = process.env.APPLICATION_BORDER_BASE;
  if (baseRef) {
    const problem = baseRefProblem(baseRef, REPO_ROOT, "APPLICATION_BORDER_BASE");
    if (problem) {
      console.error(`${TAG} FAIL — ${problem}`);
      process.exit(1);
    }
  }
  const committed = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, "utf8")) : null;
  let live;
  try {
    live = scanApplicationBorder(REPO_ROOT);
  } catch (err) {
    console.error(`${TAG} scanner error: ${err?.message ?? String(err)}`);
    process.exit(2);
  }

  if (args.includes("--write-baseline")) {
    let doc;
    try {
      doc = writeBaselineDoc(committed, live);
    } catch (err) {
      console.error(`${TAG} FAIL — ${err.message}`);
      process.exit(1);
    }
    writeFileSync(BASELINE_PATH, JSON.stringify(doc, null, 2) + "\n");
    const unassigned = ownerProblems(doc).length;
    console.log(`${TAG} floor written — ${summarize(live)}; ${unassigned} entr(ies) without an owner.`);
    return;
  }

  if (!committed) {
    console.error(`${TAG} FAIL — no floor at ${BASELINE_REL}. Run with --write-baseline first.`);
    process.exit(1);
  }
  const sections = sectionProblems(committed);
  if (sections.length) {
    console.error(`${TAG} FAIL — ${sections.length} unknown floor section(s):`);
    sections.forEach((e) => console.error(`  ! ${e}`));
    process.exit(1);
  }
  const invalidCounts = countProblems(committed);
  if (invalidCounts.length) {
    console.error(`${TAG} FAIL — ${invalidCounts.length} floor entr(ies) carry an invalid count (a non-negative integer is required):`);
    invalidCounts.forEach((e) => console.error(`  ! ${e}`));
    process.exit(1);
  }

  if (baseRef) {
    let baseText = null;
    try {
      baseText = execFileSync("git", ["show", `${baseRef}:${BASELINE_REL}`], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      baseText = null; // the reference resolves but holds no floor: the introducing change, no constraint
    }
    if (baseText) {
      const grew = baseGrowth(JSON.parse(baseText), committed);
      if (grew.length) {
        console.error(`${TAG} FAIL — the committed floor GREW vs ${baseRef} (shrink-only; no regenerate can raise it):`);
        grew.forEach((g) => console.error(`  + ${g}`));
        process.exit(1);
      }
    }
  }

  let failed = false;
  const findings = ceilingFindings(committed, live);
  if (findings.missing.length) {
    failed = true;
    console.error(
      `${TAG} FAIL — ${findings.missing.length} MISSING ceiling(s): a module the core ledger records under ${TYPE_ID_RULE} ` +
        "has no ceiling key in the floor (a ceiling leaves the floor only when its module leaves that ledger or is gone):",
    );
    findings.missing.forEach((e) => console.error(`  + ${e}`));
  }
  if (findings.grown.length) {
    failed = true;
    console.error(`${TAG} FAIL — ${findings.grown.length} NEW ceilings finding(s) in application code (a count above its ceiling):`);
    findings.grown.forEach((e) => console.error(`  + ${e}`));
  }
  if (failed) {
    console.error(
      "\nThe application offers the same roads to every extension and gains no function for one artifact type, one\n" +
        "agent or one connector (cinatra#3821). Write the code in the extension that owns it: the agent extension\n" +
        "creates an artifact and its content, a connector gives tools, an artifact extension declares and draws its\n" +
        "type. The committed floor cannot grow. See scripts/audit/extension-coupling-gates.md.",
    );
    process.exit(1);
  }
  if (findings.stale.length) {
    failed = true;
    console.error(
      `${TAG} FAIL — ${findings.stale.length} STALE ceilings floor entr(ies) (the floor shrank — ratchet it down so the ` +
        `headroom cannot be re-spent): node scripts/audit/application-border-gate.mjs --write-baseline`,
    );
    findings.stale.forEach((e) => console.error(`  - ${e}`));
  }
  const owners = ownerProblems(committed);
  if (owners.length) {
    failed = true;
    console.error(`${TAG} FAIL — ${owners.length} floor entr(ies) name no owner (the extension that will own the code):`);
    owners.forEach((e) => console.error(`  - ${e}`));
  }
  if (failed) process.exit(1);

  console.log(`${TAG} OK — ${summarize(live)}; 0 missing, 0 new, 0 stale (shrink-only floor — cinatra#3821; see scripts/audit/extension-coupling-gates.md).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
