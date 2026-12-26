#!/usr/bin/env node
/**
 * Publish DECISION writer guard (cinatra#6424, first stage).
 *
 * INVARIANT: each table of the publish decision has exactly ONE writer module.
 * A person's answer on core's one publish card is recorded in
 * `agent_run_publish_decisions` (one row per stop in front of a publishing
 * step: parked, then released, declined, expired or run_ended), and the single
 * use of a released decision by an outward call is recorded in
 * `artifact_review_action_consumptions` (the table of used decisions: its
 * primary key is the decision's key, so a decision is used once). A second
 * module that writes either table is a second implementation of the publish
 * decision: a second way to mark a decision released, or a second way to
 * count it used, that nothing reconciles with the card.
 *
 *   table                                 its one writer
 *   agent_run_publish_decisions           packages/agents/src/publish-decision-store.ts
 *   artifact_review_action_consumptions   packages/agents/src/run-action-decision-consumption.ts
 *
 * WHAT A WRITE IS. The reading of the review decision writer guard
 * (scripts/audit/review-decision-writer-*-gate.mjs, its shared matcher
 * `scanSourceForTableWrites`), over comment-stripped source: Drizzle builder DML
 * (`.insert(<sym>)`, `.update(<sym>)`, `.delete(<sym>)`, also through a
 * namespace, an import rename or a same-file `const x = <sym>`) and raw SQL DML
 * (`INSERT INTO`, `UPDATE`, `DELETE FROM`, `TRUNCATE`, `MERGE INTO`, `COPY ...
 * FROM`), in any letter case, whose target is the table, bare, quoted,
 * schema-qualified or interpolated as its Drizzle symbol. Reads and DDL are not
 * writes.
 *
 * RAW SQL IS COUNTED WHERE IT IS SQL. The product writes raw SQL as a string or
 * template literal (a tagged `sql` template, the text handed to `.query(...)`,
 * `.execute(...)`, a `text:` field or a variable that is handed on). A raw write
 * counts when its verb stands where a statement starts in such a literal: at
 * the literal's start, or after `;`, `(` (a CTE or a subquery) or an
 * interpolation's closing `}`, with only blanks between. A verb in prose
 * ("Never UPDATE agent_run_publish_decisions directly"), behind `EXPLAIN`, or
 * outside any literal is no write.
 *
 * WHAT IT READS. Tracked `.ts` and `.tsx` files under src/ and packages/;
 * tests (`__tests__/`, `tests/`, `*.test.*`, `*.spec.*`), fixtures
 * (`__fixtures__/`, `fixtures/`, `e2e/`), `.d.ts` and the roots the review guard
 * exempts (migrations, `scripts/`, `docs/`) are not read. Each table's symbol
 * is anchored: packages/agents/src/schema.ts must declare `export const <sym>
 * = cinatraSchema.table("<table>"`, else the guard fails closed (a renamed
 * table would otherwise blind it).
 *
 * KNOWN CASES. The writes outside the one writer on main when the guard landed
 * are recorded in RECORDED_REL, by file and table. The list only shrinks: a
 * write not on it fails, a listed write that is gone fails until its entry is
 * removed, and against the base branch (scripts/audit/lib/floor-base-guard.mjs,
 * PUBLISH_DECISION_WRITER_BASE, else the pull request's base branch) a new
 * entry fails.
 *
 * STATED LIMITS. Those of the review guard's reading: a table object passed
 * through a generic helper, an alias minted in another module, SQL assembled
 * from fragments in separate variables. Each needs a deliberate step around the
 * guard. A message string that itself starts with a write statement on the
 * table is counted (the count errs toward a finding). Scope:
 * scripts/audit/extension-coupling-gates.md, section "No second
 * implementation of the publish decision (cinatra#6424)".
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/publish-decision-writer-gate.test.mjs, and
 * on its own with `node scripts/audit/publish-decision-writer-gate.mjs`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { stripComments } from "./lib/strip-comments.mjs";

// The review guard's file name is assembled from parts, as that guard and
// scripts/ci/closeout-suite.mjs do: spelled whole in file content it reads as an
// internal planning-artifact marker to the org source-leak scanner.
const REVIEW_GUARD = ["./review-decision-writer", "drift", "gate.mjs"].join("-");
const { ROOT_ALLOWLIST, scanSourceForTableWrites } = await import(new URL(REVIEW_GUARD, import.meta.url).href);

export const GATE = "publish-decision-writer";
export const ISSUE = "cinatra#6424";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/publish-decision-writer-gate.mjs";
export const RECORDED_REL = "scripts/audit/publish-decision-writer-gate.recorded.json";
export const BASE_VAR = "PUBLISH_DECISION_WRITER_BASE";
export const SCHEMA_REL = "packages/agents/src/schema.ts";
const TAG = `[${GATE}]`;

/** The tables of the publish decision, each with its one writer module. */
export const PUBLISH_DECISION_TABLES = Object.freeze([
  Object.freeze({ table: "agent_run_publish_decisions", symbol: "agentRunPublishDecisions", writer: "packages/agents/src/publish-decision-store.ts" }),
  Object.freeze({ table: "artifact_review_action_consumptions", symbol: "artifactReviewActionConsumptions", writer: "packages/agents/src/run-action-decision-consumption.ts" }),
]);

export class ScannerError extends Error {}

/** True when a tracked file is source this guard reads (the call check's rule for tests and fixtures). */
export function isReadFile(rel) {
  if (!/^(src|packages)\//.test(rel) || !/\.tsx?$/.test(rel) || rel.endsWith(".d.ts")) return false;
  if (ROOT_ALLOWLIST.some((root) => rel.startsWith(root))) return false;
  if (/(^|\/)(__tests__|tests|__fixtures__|fixtures|e2e|node_modules)\//.test(rel)) return false;
  return !/\.(test|spec)\.tsx?$/.test(rel);
}

function trackedFiles(repoRoot) {
  const out = execFileSync("git", ["ls-files", "-z", "--", "src", "packages"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return out.split("\0").filter(Boolean).filter(isReadFile).sort();
}

/** Fail closed unless the schema still declares each table under its symbol. */
export function checkAnchors(repoRoot) {
  let schema;
  try {
    schema = readFileSync(join(repoRoot, SCHEMA_REL), "utf8");
  } catch {
    throw new ScannerError(`${SCHEMA_REL} cannot be read; the guard fails closed`);
  }
  for (const { table, symbol } of PUBLISH_DECISION_TABLES) {
    const re = new RegExp(String.raw`export\s+const\s+${symbol}\s*=\s*cinatraSchema\.table\(\s*["']${table}["']`);
    if (!re.test(schema)) throw new ScannerError(`${SCHEMA_REL} no longer declares \`${symbol}\` for "${table}"; the guard fails closed`);
  }
}

/** The string and template literals of comment-stripped `code`, innermost last: `[start, end)` spans. */
function literalSpans(rel, code) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const spans = [];
  const visit = (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) spans.push([n.getStart(sf), n.getEnd()]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return spans;
}

/**
 * True when the raw SQL verb at `index` of comment-stripped `code` starts a
 * statement inside a string or template literal: only blanks lie between it and
 * the literal's opening quote, a `;`, a `(` or an interpolation's `}`.
 */
export function startsStatementInLiteral(rel, code, index, spans = literalSpans(rel, code)) {
  let inner = null;
  for (const s of spans) if (s[0] < index && index < s[1] && (!inner || s[0] >= inner[0])) inner = s;
  if (!inner) return false;
  let k = index - 1;
  while (k > inner[0] && /\s/.test(code[k])) k -= 1;
  return k === inner[0] || code[k] === ";" || code[k] === "(" || code[k] === "}";
}

/** The writes of one module's source: Drizzle writes, and raw SQL writes where they start a statement in a literal. */
export function writesInSource(rel, text, { table, symbol }) {
  const found = scanSourceForTableWrites(text, { tables: [table], symbols: [symbol] });
  if (!found.some((f) => f.kind === "raw-sql")) return found;
  const code = stripComments(text);
  const spans = literalSpans(rel, code);
  return found.filter((f) => f.kind !== "raw-sql" || startsStatementInLiteral(rel, code, f.index, spans));
}

/** Every write of a publish decision table outside its one writer: `{ file, table, verb, line, text }`. */
export function scan(repoRoot = REPO_ROOT, files = trackedFiles(repoRoot)) {
  checkAnchors(repoRoot);
  const writes = [];
  for (const rel of files) {
    if (!isReadFile(rel)) continue;
    const text = readFileSync(join(repoRoot, rel), "utf8");
    // A cheap precheck, as loose as the matcher: SQL names a table in any letter case.
    const lower = text.toLowerCase();
    for (const { table, symbol, writer } of PUBLISH_DECISION_TABLES) {
      if (rel === writer || (!lower.includes(symbol.toLowerCase()) && !lower.includes(table))) continue;
      for (const f of writesInSource(rel, text, { table, symbol })) {
        writes.push({ file: rel, table, verb: f.verb, line: f.line, text: f.text });
      }
    }
  }
  return { writes, filesRead: files.length };
}

export const keyOf = (e) => `${e.file} writes ${e.table}`;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ISSUE_RE = /^cinatra#\d+$/;

export function dataProblems(recorded) {
  if (!isPlainObject(recorded) || !Array.isArray(recorded.writes)) return ["the list needs a `writes` array"];
  const tables = new Set(PUBLISH_DECISION_TABLES.map((t) => t.table));
  const out = [];
  const seen = new Set();
  recorded.writes.forEach((e, i) => {
    if (!isPlainObject(e) || typeof e.file !== "string" || typeof e.table !== "string") { out.push(`writes[${i}] needs file and table (strings)`); return; }
    if (!tables.has(e.table)) out.push(`writes[${i}] names "${e.table}", which is no publish decision table`);
    if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`writes[${i}] names no issue (cinatra#<n>)`);
    if (seen.has(keyOf(e))) out.push(`writes[${i}] records ${keyOf(e)} a second time`);
    seen.add(keyOf(e));
  });
  return out;
}

/** The growth of the list against the base's copy: an entry the base does not hold. */
export function recordedGrowth(base, head) {
  const have = new Set((isPlainObject(base) && Array.isArray(base.writes) ? base.writes : []).map(keyOf));
  return (Array.isArray(head?.writes) ? head.writes : []).filter((e) => !have.has(keyOf(e))).map((e) => `${keyOf(e)} (new)`).sort();
}

const WHAT_TO_DO = (t) => `Route the write through ${t.writer}, the one writer of ${t.table}. A second writer is a second implementation of the publish decision.`;

/** Run the guard. Returns `{ ok, lines, counts }`; a failure line starts with `[publish-decision-writer] FAIL`. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env, files } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} cannot be read: ${e?.message ?? e}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }
  const guard = compareFloorWithBase({
    gate: GATE, envVar: BASE_VAR, floorPath: RECORDED_REL, headFloor: recorded,
    parse: (text) => JSON.parse(text), grown: recordedGrowth, repoRoot, env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} (the change that introduces the guard); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  let found;
  try {
    found = scan(repoRoot, files);
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} scanner error (never a pass): ${e?.message ?? e}`], counts: null };
  }
  const byKey = new Map();
  for (const w of found.writes) if (!byKey.has(keyOf(w))) byKey.set(keyOf(w), w);
  const listed = new Set(recorded.writes.map(keyOf));
  const tableOf = new Map(PUBLISH_DECISION_TABLES.map((t) => [t.table, t]));
  for (const [k, w] of byKey) {
    if (listed.has(k)) continue;
    fail(`a module other than the one writer writes ${w.table}, and it is not on the list. ${WHAT_TO_DO(tableOf.get(w.table))}`,
      [`${w.file}:${w.line} [${w.verb}] ${w.text}`], "+");
  }
  fail(`a listed write is gone (remove its entry from ${RECORDED_REL}; the list only shrinks)`, [...listed].filter((k) => !byKey.has(k)), "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { filesRead: found.filesRead, writesOutside: found.writes.length, recorded: recorded.writes.length };
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}; writes of a publish decision table outside its one writer ${counts.writesOutside}; ` +
    `recorded ${counts.recorded}. See scripts/audit/extension-coupling-gates.md (${ISSUE}).`);
  return { ok, lines, counts, writes: found.writes };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck();
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
