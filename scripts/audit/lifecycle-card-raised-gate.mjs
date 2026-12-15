// Lifecycle card raised check (cinatra#5941, part of cinatra#5056).
//
// THE RULE. Each card of core's closed set (`LIFECYCLE_CARD_KINDS`,
// packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts) is raised
// by core at its moment, a test proves it, and where a flow author can write a
// declaration that touches the card, a test proves the compiler refuses its
// misuse. A kind without them fails, so a seventh kind cannot arrive
// unprotected. The context step (not a kind of the set: it pauses through the
// agent input card) needs a raising test too.
//
// WHAT IT READS (the full statement, the roads on main and the stated limits are
// in lifecycle-card-raised-gate.md next to this file):
//   - The kinds and the moments: the array literal `LIFECYCLE_CARD_KINDS` and the
//     object literal `LIFECYCLE_MOMENT_CARD_KIND` (moment -> kind) of the module
//     above, read with the TypeScript parser.
//   - Which coordinator entry states which moment: every exported function of
//     packages/agents/src/lifecycle-coordinator.ts whose body, or the body of a
//     top-level function of that file it calls, passes an object literal with
//     `moment: "<moment>"` as an argument of a call.
//   - Whether the run states a moment (the moment is LIVE): a production file
//     (`.ts .tsx` under `packages/*/src/**` and `src/**`, not a test file and not
//     the coordinator itself) imports one of that moment's entries from a module
//     whose specifier ends in `lifecycle-coordinator` and calls it.
//   - The tests: every test file (`__tests__/` folders, `*.test.*`, `*.spec.*`
//     under `packages/*/src`, `src`, `scripts`, and `docker/wayflow/tests/test_*.py`)
//     and three marker forms in it:
//       `lifecycle-card-raised: <kind> by <moment|read> author <key|none>`
//       `lifecycle-card-misuse: <kind>`
//       `lifecycle-step-raised: context`
// THE ROAD OF A KIND. A kind whose moment is live is raised by that MOMENT; any
// other kind (no moment in the table, or a moment no production code states) is
// raised by a READ of its own record. The check decides the road from core's
// code; a marker states the road its test proves.
//
// WHAT FAILS:
//   1. A kind with no `lifecycle-card-raised` marker; a marker naming no kind of
//      the set.
//   2. A marker whose road is not the kind's road: `by moment` for a kind whose
//      moment is not live, `by read` as the only road of a kind whose moment is
//      live. So a production caller of the audit entry that appears without a
//      moment test fails, and so does a read test that goes.
//   3. A `by moment` marker in a file that names none of the moment's entries; a
//      `by read` marker in a file that does not name the kind (the marker lines
//      themselves are not read for these names).
//   4. An `author <key>` the compiler (packages/agents/src/oas-compiler.ts) does
//      not read; a kind with an author key and no `lifecycle-card-misuse` marker.
//   5. No `lifecycle-step-raised: context` marker.
//
// It keeps no list and names no extension. Run on its own with
// `node scripts/audit/lifecycle-card-raised-gate.mjs`; its test of record is
// scripts/audit/__tests__/lifecycle-card-raised-gate.test.mjs, in the root
// vitest suite (`pnpm test:root`).

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
export const KINDS_MODULE = "packages/agent-ui-protocol/src/renderable-views/lifecycle-cards.ts";
export const COORDINATOR_MODULE = "packages/agents/src/lifecycle-coordinator.ts";
export const COMPILER_MODULE = "packages/agents/src/oas-compiler.ts";
export const DOC_REL = "scripts/audit/lifecycle-card-raised-gate.md";

const RAISED = /lifecycle-card-raised:\s+(\S+)\s+by\s+(\S+)\s+author\s+(\S+)/g;
const MISUSE = /lifecycle-card-misuse:\s+(\S+)/g;
const STEP_RAISED = /lifecycle-step-raised:\s+context\b/;
const MARKER_LINE = /^.*lifecycle-(?:card|step)-(?:raised|misuse):.*$/gm;

function parse(rel, text) {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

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

/** The closed set and the moment table, read from the kinds module's text. */
export function readKinds(text) {
  const sf = parse(KINDS_MODULE, text);
  const list = constInitializer(sf, "LIFECYCLE_CARD_KINDS");
  const table = constInitializer(sf, "LIFECYCLE_MOMENT_CARD_KIND");
  if (!list || !ts.isArrayLiteralExpression(list)) throw new Error(`${KINDS_MODULE}: LIFECYCLE_CARD_KINDS is not an array literal`);
  if (!table || !ts.isObjectLiteralExpression(table)) throw new Error(`${KINDS_MODULE}: LIFECYCLE_MOMENT_CARD_KIND is not an object literal`);
  const kinds = list.elements.map((e) => {
    if (!ts.isStringLiteral(e)) throw new Error(`${KINDS_MODULE}: a member of LIFECYCLE_CARD_KINDS is not a string literal`);
    return e.text;
  });
  const momentOfKind = new Map();
  for (const p of table.properties) {
    if (!ts.isPropertyAssignment(p) || !ts.isStringLiteral(p.initializer)) {
      throw new Error(`${KINDS_MODULE}: a row of LIFECYCLE_MOMENT_CARD_KIND is not \`moment: "kind"\``);
    }
    const moment = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
    if (moment === null) throw new Error(`${KINDS_MODULE}: a moment of LIFECYCLE_MOMENT_CARD_KIND has no plain name`);
    momentOfKind.set(p.initializer.text, moment);
  }
  return { kinds, momentOfKind };
}

/**
 * moment -> the exported coordinator functions that state it: a call whose
 * argument is an object literal with `moment: "<moment>"`, in the function
 * itself or in a top-level function of the same file it calls (followed to
 * any depth).
 */
export function readMomentEntries(text) {
  const sf = parse(COORDINATOR_MODULE, text);
  const fns = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue;
    const states = new Set();
    const calls = new Set();
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression)) calls.add(node.expression.text);
        for (const arg of node.arguments) {
          const lit = unwrap(arg);
          if (!lit || !ts.isObjectLiteralExpression(lit)) continue;
          for (const p of lit.properties) {
            if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name) || p.name.text !== "moment") continue;
            const value = unwrap(p.initializer);
            if (value && ts.isStringLiteral(value)) states.add(value.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(stmt.body);
    fns.set(stmt.name.text, {
      exported: Boolean(ts.getCombinedModifierFlags(stmt) & ts.ModifierFlags.Export),
      states,
      calls,
    });
  }
  const statedBy = (name, seen = new Set()) => {
    if (seen.has(name) || !fns.has(name)) return new Set();
    seen.add(name);
    const out = new Set(fns.get(name).states);
    for (const callee of fns.get(name).calls) for (const m of statedBy(callee, seen)) out.add(m);
    return out;
  };
  const entries = new Map();
  for (const [name, fn] of fns) {
    if (!fn.exported) continue;
    for (const m of statedBy(name)) {
      if (!entries.has(m)) entries.set(m, new Set());
      entries.get(m).add(name);
    }
  }
  return entries;
}

/** The entries a production file imports from the coordinator and calls. */
export function calledEntries(rel, text, names) {
  if (![...names].some((n) => text.includes(n))) return new Set();
  const sf = parse(rel, text);
  const local = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!/lifecycle-coordinator$/.test(stmt.moduleSpecifier.text)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (names.has(imported)) local.set(el.name.text, imported);
    }
  }
  const called = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && local.has(node.expression.text)) {
      called.add(local.get(node.expression.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return called;
}

export function isTestFile(rel) {
  if (rel.startsWith("docker/wayflow/tests/")) return /\/test_[^/]*\.py$/.test(rel);
  if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel)) return false;
  if (!(rel.startsWith("packages/") || rel.startsWith("src/") || rel.startsWith("scripts/"))) return false;
  return /(^|\/)__tests__\//.test(rel) || /\.(test|spec)\.[^/]+$/.test(rel);
}

export function isProductionFile(rel) {
  if (!/\.(ts|tsx)$/.test(rel) || rel.endsWith(".d.ts")) return false;
  if (!(/^packages\/[^/]+\/src\//.test(rel) || rel.startsWith("src/"))) return false;
  if (rel === COORDINATOR_MODULE) return false;
  return !/(^|\/)(__tests__|__fixtures__|__mocks__)\//.test(rel) && !/\.(test|spec)\.[^/]+$/.test(rel);
}

/**
 * The verdict over the inputs. `production` and `tests` are arrays of
 * `{ rel, text }`. Returns `{ failures, roads }`.
 */
export function evaluate({ kindsText, coordinatorText, compilerText, production, tests }) {
  const failures = [];
  const { kinds, momentOfKind } = readKinds(kindsText);
  const entries = readMomentEntries(coordinatorText);
  const allEntries = new Set([...entries.values()].flatMap((s) => [...s]));
  const live = new Set();
  for (const { rel, text } of production) {
    for (const fn of calledEntries(rel, text, allEntries)) {
      for (const [m, fns] of entries) if (fns.has(fn)) live.add(m);
    }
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
      // The names a marker's file must hold are read outside the marker lines.
      raised.get(kind).push({ rel, text: text.replace(MARKER_LINE, ""), road, author });
    }
    for (const m of text.matchAll(MISUSE)) misuse.add(m[1]);
    if (STEP_RAISED.test(text)) stepRaised = true;
  }

  const roads = {};
  for (const kind of kinds) {
    const moment = momentOfKind.get(kind) ?? null;
    const road = moment !== null && live.has(moment) ? "moment" : "read";
    roads[kind] = { road, moment, momentStated: moment !== null && live.has(moment) };
    const markers = raised.get(kind);
    if (markers.length === 0) {
      failures.push(`${kind}: no test says it is raised (a \`lifecycle-card-raised: ${kind} by ${road} author <key|none>\` marker on a test that proves it)`);
      continue;
    }
    for (const mk of markers) {
      if (mk.road !== "moment" && mk.road !== "read") {
        failures.push(`${mk.rel}: ${kind} names the road "${mk.road}"; a road is \`moment\` or \`read\``);
      } else if (mk.road === "moment" && road !== "moment") {
        failures.push(
          moment === null
            ? `${mk.rel}: ${kind} is said to be raised by a moment, but LIFECYCLE_MOMENT_CARD_KIND gives it none`
            : `${mk.rel}: ${kind} is said to be raised by the ${moment} moment, but no production code calls an entry that states it (${[...(entries.get(moment) ?? [])].join(", ") || "none"})`,
        );
      } else if (mk.road === "moment" && ![...(entries.get(moment) ?? [])].some((fn) => mk.text.includes(fn))) {
        failures.push(`${mk.rel}: ${kind} is said to be raised by the ${moment} moment, but the file names none of its entries (${[...(entries.get(moment) ?? [])].join(", ")})`);
      } else if (mk.road === "read" && !mk.text.includes(kind)) {
        failures.push(`${mk.rel}: ${kind} is said to be raised by a read, but the file does not name the kind`);
      }
      if (mk.author !== "none") {
        if (!new RegExp(`\\b${mk.author.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(compilerText)) {
          failures.push(`${mk.rel}: ${kind} names the author declaration "${mk.author}", which ${COMPILER_MODULE} does not read`);
        } else if (!misuse.has(kind)) {
          failures.push(`${kind}: a flow author can write "${mk.author}", and no test proves its misuse is refused (a \`lifecycle-card-misuse: ${kind}\` marker)`);
        }
      }
    }
    if (road === "moment" && !markers.some((mk) => mk.road === "moment")) {
      failures.push(`${kind}: the run states the ${moment} moment, and no test says the moment raises it (only a read)`);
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
  const files = gitFiles(root);
  return {
    kindsText: read(KINDS_MODULE),
    coordinatorText: read(COORDINATOR_MODULE),
    compilerText: read(COMPILER_MODULE),
    production: files.filter(isProductionFile).map((rel) => ({ rel, text: read(rel) })),
    tests: files.filter(isTestFile).map((rel) => ({ rel, text: read(rel) })),
  };
}

export function main(root = REPO_ROOT) {
  const { failures, roads } = evaluate(readRepo(root));
  for (const [kind, r] of Object.entries(roads)) {
    console.log(`${kind}: raised by ${r.road}${r.moment ? ` (moment ${r.moment}${r.momentStated ? "" : ", stated by no production code"})` : ""}`);
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL ${f}`);
    return 1;
  }
  console.log("lifecycle-card-raised-gate: every kind is raised by core and held against an author's step");
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
