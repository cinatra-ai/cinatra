// Lifecycle card raised check (cinatra#5941, part of cinatra#5056).
//
// THE RULE. Each card of core's closed set (`LIFECYCLE_CARD_KINDS`,
// packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts) is raised
// by core on the road core declares for it (`LIFECYCLE_CARD_ROAD`, next to the
// closed set, held complete by the compiler), a test proves it, and where a
// flow author can write a declaration that touches the card, a test proves the
// compiler refuses its misuse. A kind without them fails, so a seventh kind
// cannot arrive unprotected. The context step (not a kind of the set: it pauses
// through the agent input card) needs a raising test too.
//
// WHAT IT READS (the full statement and the stated limits are in
// lifecycle-card-raised-gate.md next to this file). Nothing is inferred from
// how the product's code is written:
//   - The closed set `LIFECYCLE_CARD_KINDS`, the moment table
//     `LIFECYCLE_MOMENT_CARD_KIND` and the declared road `LIFECYCLE_CARD_ROAD`
//     of the module above, read with the TypeScript parser as literals.
//   - The tests: every test file (`__tests__/` folders, `*.test.*`, `*.spec.*`
//     under `packages/`, `src/` and `scripts/`, and `docker/wayflow/tests/test_*.py`)
//     and three marker forms in it:
//       `lifecycle-card-raised: <kind> by <moment|read> author <key|none>`
//       `lifecycle-card-misuse: <kind>`
//       `lifecycle-step-raised: context`
//   - The compiler's text (packages/agents/src/oas-compiler.ts), only to see
//     that an author key a marker names is a key the compiler reads.
//
// WHAT FAILS:
//   1. The road table does not hold exactly the kinds of the set, or a road is
//      not `moment` or `read`, or a kind declared `moment` has no moment in the
//      moment table.
//   2. A kind with no `lifecycle-card-raised` marker; a marker naming no kind.
//   3. A marker whose road is not the kind's declared road; a marker in a file
//      that does not name the kind outside the marker lines.
//   4. An `author <key>` the compiler does not read; a kind with an author key
//      and no `lifecycle-card-misuse` marker.
//   5. No `lifecycle-step-raised: context` marker.
//
// It keeps no list and names no extension. Run on its own with
// `node scripts/audit/lifecycle-card-raised-gate.mjs`; its test of record is
// scripts/audit/__tests__/lifecycle-card-raised-gate.test.mjs, in the root
// vitest suite (`pnpm test:root`). That test also holds each declared road true
// against the product (the read road of a kind with a moment: no production
// code refers to the coordinator entry that states it).

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
export const KINDS_MODULE = "packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts";
export const COMPILER_MODULE = "packages/agents/src/oas-compiler.ts";
export const DOC_REL = "scripts/audit/lifecycle-card-raised-gate.md";
export const ROADS = Object.freeze(["moment", "read"]);

const RAISED = /lifecycle-card-raised:\s+(\S+)\s+by\s+(\S+)\s+author\s+(\S+)/g;
const MISUSE = /lifecycle-card-misuse:\s+(\S+)/g;
const STEP_RAISED = /lifecycle-step-raised:\s+context\b/;
const MARKER_LINE = /^.*lifecycle-(?:card|step)-(?:raised|misuse):.*$/gm;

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

export function isTestFile(rel) {
  if (rel.startsWith("docker/wayflow/tests/")) return /\/test_[^/]*\.py$/.test(rel);
  if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel)) return false;
  if (!(rel.startsWith("packages/") || rel.startsWith("src/") || rel.startsWith("scripts/"))) return false;
  return /(^|\/)__tests__\//.test(rel) || /\.(test|spec)\.[^/]+$/.test(rel);
}

/**
 * The verdict over the inputs: the kinds module's text, the compiler's text,
 * and the test files as `{ rel, text }`. Returns `{ failures, roads }`.
 */
export function evaluate({ kindsText, compilerText, tests }) {
  const failures = [];
  const { kinds, momentOfKind, roadOfKind } = readDeclarations(kindsText);

  for (const kind of kinds) {
    const road = roadOfKind.get(kind);
    if (road === undefined) failures.push(`${kind}: LIFECYCLE_CARD_ROAD declares no road for it`);
    else if (!ROADS.includes(road)) failures.push(`${kind}: LIFECYCLE_CARD_ROAD declares the road "${road}"; a road is \`moment\` or \`read\``);
    else if (road === "moment" && !momentOfKind.has(kind)) failures.push(`${kind}: declared raised by a moment, but LIFECYCLE_MOMENT_CARD_KIND gives it none`);
  }
  for (const kind of roadOfKind.keys()) {
    if (!kinds.includes(kind)) failures.push(`LIFECYCLE_CARD_ROAD names "${kind}", which is no kind of LIFECYCLE_CARD_KINDS`);
  }

  const raised = new Map(kinds.map((k) => [k, []]));
  const misuse = new Set();
  let stepRaised = false;
  for (const { rel, text } of tests) {
    for (const m of text.matchAll(RAISED)) {
      const [, kind, road, author] = m;
      if (!raised.has(kind)) {
        failures.push(`${rel}: lifecycle-card-raised names "${kind}", which is no kind of LIFECYCLE_CARD_KINDS`);
        continue;
      }
      // The kind a marker's file must name is read outside the marker lines.
      raised.get(kind).push({ rel, body: text.replace(MARKER_LINE, ""), road, author });
    }
    for (const m of text.matchAll(MISUSE)) misuse.add(m[1]);
    if (STEP_RAISED.test(text)) stepRaised = true;
  }

  const roads = {};
  for (const kind of kinds) {
    const declared = roadOfKind.get(kind) ?? null;
    roads[kind] = { road: declared, moment: momentOfKind.get(kind) ?? null };
    const markers = raised.get(kind);
    if (markers.length === 0) {
      failures.push(`${kind}: no test says it is raised (a \`lifecycle-card-raised: ${kind} by ${declared ?? "<road>"} author <key|none>\` marker on a test that proves it)`);
      continue;
    }
    for (const mk of markers) {
      if (mk.road !== declared) {
        failures.push(`${mk.rel}: ${kind} is said to be raised by ${mk.road}, but LIFECYCLE_CARD_ROAD declares ${declared ?? "no road"}`);
      } else if (!mk.body.includes(kind)) {
        failures.push(`${mk.rel}: ${kind} is said to be raised here, but the file does not name the kind`);
      }
      if (mk.author !== "none") {
        if (!new RegExp(`\\b${mk.author.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(compilerText)) {
          failures.push(`${mk.rel}: ${kind} names the author declaration "${mk.author}", which ${COMPILER_MODULE} does not read`);
        } else if (!misuse.has(kind)) {
          failures.push(`${kind}: a flow author can write "${mk.author}", and no test proves its misuse is refused (a \`lifecycle-card-misuse: ${kind}\` marker)`);
        }
      }
    }
  }
  if (!stepRaised) failures.push("the context step: no test says it is raised (a `lifecycle-step-raised: context` marker)");
  return { failures, roads };
}

function gitFiles(root) {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
    .split("\n")
    .filter(Boolean);
}

/** The inputs of `evaluate`, read from a checkout. */
export function readRepo(root = REPO_ROOT) {
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  return {
    kindsText: read(KINDS_MODULE),
    compilerText: read(COMPILER_MODULE),
    tests: gitFiles(root).filter(isTestFile).map((rel) => ({ rel, text: read(rel) })),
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
  console.log("lifecycle-card-raised-gate: every kind is raised by core on its declared road and held against an author's step");
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
