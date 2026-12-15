// Lifecycle card raised check (cinatra#5941, part of cinatra#5056).
//
// THE RULE. Each card of core's closed set (`LIFECYCLE_CARD_KINDS`,
// packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts) is raised
// by core on the road core declares for it (`LIFECYCLE_CARD_ROAD`, next to the
// closed set, held complete by the compiler), a named test proves it, and where
// a flow author can write a declaration that touches the card, a named test
// proves the compiler refuses its misuse. A kind without them fails, so a
// seventh kind cannot arrive unprotected. The context step (not a kind of the
// set: it pauses through the agent input card) needs a named raising test too.
//
// THE PROOFS ARE NAMED IN ONE TABLE, `PROOFS` below: per kind, the road its
// tests prove, the author key a flow can write to touch it (or none), and the
// test file and exact test name of each raising and each misuse proof. It names
// core's own test files only. No test file carries anything for this check.
//
// WHAT IT READS (the full statement and the stated limits are in
// lifecycle-card-raised-gate.md next to this file). Nothing is inferred from
// how the product's code is written:
//   - The closed set, the moment table `LIFECYCLE_MOMENT_CARD_KIND` and the
//     declared road `LIFECYCLE_CARD_ROAD`, as literals, with the TypeScript
//     parser.
//   - `PROOFS`, and each test file it names: parsed with the TypeScript parser.
//     A test is a call of `it`, `test`, `it.only` or `test.only` whose first
//     argument is a string literal (a template with no substitution counts).
//     A comment is never read. A test that may not run is not a test: nothing
//     inside a skipped, todo or conditional block counts (`describe.skip`,
//     `it.skip`, `xdescribe`, `describe.skipIf(…)`, `describe.runIf(…)`, …),
//     and a generated name (`it.each(…)("…")`, a template with a substitution)
//     is no exact name. A Python test file is read by its top-level
//     `def <name>(` lines.
//   - The text of packages/agents/src/oas-compiler.ts, only to see that a named
//     author key is a key the compiler reads.
//
// WHAT FAILS:
//   1. The road table does not hold exactly the kinds of the set, a road is not
//      `moment` or `read`, or a kind declared `moment` has no moment.
//   2. `PROOFS` does not hold exactly the kinds of the set, or a row's road is not
//      the kind's declared road.
//   3. A kind or the context step with no raising proof; a proof whose file does
//      not exist or holds no test of exactly that name; a raising proof whose file
//      names the kind in no string literal.
//   4. An author key the compiler does not read; a kind with an author key and no
//      misuse proof.
//
// It keeps no list of findings and names no extension. Run on its own with
// `node scripts/audit/lifecycle-card-raised-gate.mjs`; its test of record is
// scripts/audit/__tests__/lifecycle-card-raised-gate.test.mjs, in the root
// vitest suite (`pnpm test:root`).

import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
export const KINDS_MODULE = "packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts";
export const COMPILER_MODULE = "packages/agents/src/oas-compiler.ts";
export const DOC_REL = "scripts/audit/lifecycle-card-raised-gate.md";
export const ROADS = Object.freeze(["moment", "read"]);

const T = "packages/agents/src/__tests__/";
const RAISE_EXEC = `${T}execution-raises-lifecycle-moments-5941.test.ts`;
const RAISE_SETUP = `${T}execution-setup-raises-hitl-moment-5941.test.ts`;
const RAISE_COORD = `${T}lifecycle-coordinator-raises-cards-5941.test.ts`;

/** The named proofs of each kind of the closed set, and of the context step. */
export const PROOFS = Object.freeze({
  kinds: {
    artifact_review_gate: {
      road: "moment",
      author: "artifactReview",
      raised: [
        { file: RAISE_EXEC, test: "a gate that declares an artifact review states the review moment, whose card is core's review card" },
        { file: RAISE_EXEC, test: "a review gate seen again while the run already waits states the review moment again" },
        { file: RAISE_COORD, test: "the review moment writes core's review card onto the run" },
      ],
      misuse: [{ file: `${T}choice-gate-root-flow-5666.test.ts`, test: "refuses a gate that also declares an artifact review" }],
    },
    verification_summary: {
      road: "read",
      author: "none",
      raised: [
        {
          file: "src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/__tests__/verification-view.test.tsx",
          test: "draws the same card, with the same anchors, on the page's own host",
        },
      ],
      misuse: [],
    },
    recommendation_hold: {
      road: "moment",
      author: "none",
      raised: [{ file: RAISE_COORD, test: "a person's launch held for its skills question states the recommendation moment" }],
      misuse: [],
    },
    trigger_schedule_proposal: {
      road: "moment",
      author: "none",
      raised: [
        { file: RAISE_COORD, test: "the schedule moment writes core's schedule card onto a run waiting at its trigger choice" },
        {
          file: `${T}schedule-moment-carries-its-ref-3044.test.ts`,
          test: "passes a run-scoped schedule reference that decodes back to this run",
          names: "stateRunScheduleMoment",
        },
      ],
      misuse: [],
    },
    agent_hitl_screen: {
      road: "moment",
      author: "none",
      raised: [
        { file: RAISE_SETUP, test: "the per-field question states the hitl moment once the park wins" },
        { file: RAISE_SETUP, test: "the grouped setup form states the hitl moment once the park wins" },
        { file: RAISE_EXEC, test: "a pause that asks which context to use states the hitl moment, whose card is core's agent input card" },
        { file: RAISE_EXEC, test: "a context ask seen again while the run already waits states the hitl moment again" },
        { file: RAISE_COORD, test: "the agent input moment writes core's agent input card onto the run" },
      ],
      misuse: [],
    },
    publish_decision: {
      road: "read",
      author: "publishes",
      raised: [{ file: `${T}execution-publish-gate.test.ts`, test: "writes ONE parked decision first, then waits in pending_approval, with no review offered" }],
      misuse: [
        { file: `${T}oas-compiler-publishing-steps.test.ts`, test: "publishes: true on the StartNode" },
        { file: `${T}oas-compiler-publishing-steps.test.ts`, test: "a top-level node id with the prefix is refused" },
      ],
    },
  },
  steps: {
    context: {
      raised: [
        { file: "docker/wayflow/tests/test_context_subflow_injection.py", test: "test_slim_leaf_injection_structure" },
        { file: RAISE_EXEC, test: "a pause that asks which context to use states the hitl moment, whose card is core's agent input card" },
      ],
      misuse: [{ file: `${T}choice-gate-root-flow-5666.test.ts`, test: "refuses a gate whose inputs carry the context-selector signature" }],
    },
  },
});

function unwrap(node) {
  let n = node;
  while (n && (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n))) n = n.expression;
  return n;
}

function constInitializer(sf, name) {
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return unwrap(d.initializer);
    }
  }
  return null;
}

function stringTable(sf, name) {
  const table = constInitializer(sf, name);
  if (!table || !ts.isObjectLiteralExpression(table)) throw new Error(`${KINDS_MODULE}: ${name} is not an object literal`);
  const rows = new Map();
  for (const p of table.properties) {
    const value = ts.isPropertyAssignment(p) ? unwrap(p.initializer) : null;
    const key = ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
    if (key === null || !value || !ts.isStringLiteral(value)) {
      throw new Error(`${KINDS_MODULE}: a row of ${name} is not \`key: "value"\``);
    }
    rows.set(key, value.text);
  }
  return rows;
}

/** The closed set, the moment of each kind that has one, and each kind's declared road. */
export function readDeclarations(text) {
  const sf = ts.createSourceFile(KINDS_MODULE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const list = constInitializer(sf, "LIFECYCLE_CARD_KINDS");
  if (!list || !ts.isArrayLiteralExpression(list)) throw new Error(`${KINDS_MODULE}: LIFECYCLE_CARD_KINDS is not an array literal`);
  const kinds = list.elements.map((e) => {
    if (!ts.isStringLiteral(e)) throw new Error(`${KINDS_MODULE}: a member of LIFECYCLE_CARD_KINDS is not a string literal`);
    return e.text;
  });
  const momentOfKind = new Map([...stringTable(sf, "LIFECYCLE_MOMENT_CARD_KIND")].map(([moment, kind]) => [kind, moment]));
  const roadOfKind = stringTable(sf, "LIFECYCLE_CARD_ROAD");
  return { kinds, momentOfKind, roadOfKind };
}

function scriptKindOf(rel) {
  if (/\.tsx$/.test(rel)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(rel)) return ts.ScriptKind.JSX;
  if (/\.(mjs|cjs|js)$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

// The member names and the bare names that make a block or a test one that may
// not run: skipped, todo, or run on a condition.
const MAY_NOT_RUN_MEMBERS = new Set(["skip", "todo", "skipIf", "runIf"]);
const MAY_NOT_RUN_NAMES = new Set(["xit", "xtest", "xdescribe"]);

/** Whether a call's callee is a test or block that may not run. */
function mayNotRun(callee) {
  for (let e = callee; e; ) {
    if (ts.isIdentifier(e)) return MAY_NOT_RUN_NAMES.has(e.text);
    if (ts.isPropertyAccessExpression(e)) {
      if (MAY_NOT_RUN_MEMBERS.has(e.name.text)) return true;
      e = e.expression;
    } else if (ts.isCallExpression(e)) e = e.expression;
    else return false;
  }
  return false;
}

/**
 * What a test file holds, read with a parser: the names of its tests and its
 * string literals and identifiers. A test is a call of `it` or `test` (or
 * `it.only`, `test.only`) whose first argument is a string literal; a comment
 * is never read, and nothing inside a call that may not run counts (see
 * `mayNotRun`). A Python test file: its top-level `def <name>(` lines, less
 * those under a skip, skipif or xfail mark.
 */
export function readTestFile(rel, text) {
  if (rel.endsWith(".py")) {
    const tests = new Set();
    let marked = false;
    for (const line of text.split("\n")) {
      if (/^@/.test(line)) {
        if (/^@pytest\.mark\.(skip|skipif|xfail)\b/.test(line)) marked = true;
        continue;
      }
      const def = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(line);
      if (def && !marked) tests.add(def[1]);
      // A decorator's continuation lines are indented or close it; any other
      // top-level line ends the decorators that came before it.
      if (/^[^\s@)#]/.test(line)) marked = false;
    }
    return { tests, strings: [], identifiers: new Set() };
  }
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindOf(rel));
  const tests = new Set();
  const strings = [];
  const identifiers = new Set();
  const isTestCallee = (e) =>
    (ts.isIdentifier(e) && (e.text === "it" || e.text === "test")) ||
    (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && (e.expression.text === "it" || e.expression.text === "test") && e.name.text === "only");
  const visit = (node) => {
    if (ts.isCallExpression(node) && mayNotRun(node.expression)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) strings.push(node.text);
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    if (ts.isCallExpression(node) && isTestCallee(node.expression)) {
      const first = node.arguments[0];
      if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) tests.add(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { tests, strings, identifiers };
}

/**
 * The verdict over the inputs: the kinds module's text, the compiler's text, the
 * proofs table, and `readFile(rel)` (the file's text, or null when it is absent).
 * Returns `{ failures, roads }`.
 */
export function evaluate({ kindsText, compilerText, proofs = PROOFS, readFile }) {
  const failures = [];
  const { kinds, momentOfKind, roadOfKind } = readDeclarations(kindsText);
  const files = new Map();
  const fileOf = (rel) => {
    if (!files.has(rel)) {
      const text = readFile(rel);
      files.set(rel, text === null ? null : readTestFile(rel, text));
    }
    return files.get(rel);
  };
  const checkProof = (who, what, proof, kind) => {
    const read = fileOf(proof.file);
    if (read === null) {
      failures.push(`${who}: the ${what} proof ${proof.file} does not exist`);
      return;
    }
    if (!read.tests.has(proof.test)) {
      failures.push(`${who}: ${proof.file} holds no test named "${proof.test}"`);
      return;
    }
    // A raising proof's file names the kind in a string literal, or names the
    // coordinator entry the row gives (`names`) as an identifier.
    if (kind !== null && !proof.file.endsWith(".py")) {
      const named = proof.names
        ? read.identifiers.has(proof.names) || read.strings.some((s) => s.includes(proof.names))
        : read.strings.some((s) => s.includes(kind));
      if (!named) failures.push(`${who}: the ${what} proof ${proof.file} does not name ${proof.names ?? "the kind"}`);
    }
  };

  for (const kind of kinds) {
    const road = roadOfKind.get(kind);
    if (road === undefined) failures.push(`${kind}: LIFECYCLE_CARD_ROAD declares no road for it`);
    else if (!ROADS.includes(road)) failures.push(`${kind}: LIFECYCLE_CARD_ROAD declares the road "${road}"; a road is \`moment\` or \`read\``);
    else if (road === "moment" && !momentOfKind.has(kind)) failures.push(`${kind}: declared raised by a moment, but LIFECYCLE_MOMENT_CARD_KIND gives it none`);
  }
  for (const kind of roadOfKind.keys()) {
    if (!kinds.includes(kind)) failures.push(`LIFECYCLE_CARD_ROAD names "${kind}", which is no kind of LIFECYCLE_CARD_KINDS`);
  }
  for (const kind of Object.keys(proofs.kinds)) {
    if (!kinds.includes(kind)) failures.push(`PROOFS names "${kind}", which is no kind of LIFECYCLE_CARD_KINDS`);
  }

  const roads = {};
  for (const kind of kinds) {
    const declared = roadOfKind.get(kind) ?? null;
    roads[kind] = { road: declared, moment: momentOfKind.get(kind) ?? null };
    const row = proofs.kinds[kind];
    if (!row) {
      failures.push(`${kind}: PROOFS names no test that it is raised`);
      continue;
    }
    if (row.road !== declared) failures.push(`${kind}: PROOFS proves the road ${row.road}, but LIFECYCLE_CARD_ROAD declares ${declared ?? "no road"}`);
    if (row.raised.length === 0) failures.push(`${kind}: PROOFS names no test that it is raised`);
    for (const proof of row.raised) checkProof(kind, "raising", proof, kind);
    if (row.author !== "none") {
      if (!new RegExp(`\\b${row.author.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(compilerText)) {
        failures.push(`${kind}: the author declaration "${row.author}" is not one ${COMPILER_MODULE} reads`);
      }
      if (row.misuse.length === 0) failures.push(`${kind}: a flow author can write "${row.author}", and PROOFS names no test that its misuse is refused`);
    }
    for (const proof of row.misuse) checkProof(kind, "misuse", proof, null);
  }

  const context = proofs.steps?.context;
  if (!context || context.raised.length === 0) failures.push("the context step: PROOFS names no test that it is raised");
  else {
    for (const proof of context.raised) checkProof("the context step", "raising", proof, null);
    for (const proof of context.misuse ?? []) checkProof("the context step", "misuse", proof, null);
  }
  return { failures, roads };
}

/** The inputs of `evaluate`, read from a checkout. */
export function readRepo(root = REPO_ROOT) {
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  return {
    kindsText: read(KINDS_MODULE),
    compilerText: read(COMPILER_MODULE),
    proofs: PROOFS,
    readFile: (rel) => (existsSync(join(root, rel)) ? read(rel) : null),
  };
}

export function main(root = REPO_ROOT) {
  const { failures, roads } = evaluate(readRepo(root));
  for (const [kind, r] of Object.entries(roads)) {
    console.log(`${kind}: raised by ${r.road ?? "no declared road"}${r.moment ? ` (moment ${r.moment})` : ""}`);
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL ${f}`);
    return 1;
  }
  console.log("lifecycle-card-raised-gate: every kind is raised by core on its declared road, each proof is a named test");
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
