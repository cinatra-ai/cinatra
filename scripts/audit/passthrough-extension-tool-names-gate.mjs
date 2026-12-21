#!/usr/bin/env node
// CI gate: THE PASSTHROUGH ROUTE NAMES NO TOOL OF AN INSTALLED EXTENSION (cinatra#4513).
//
// The agents passthrough route (src/app/api/agents/passthrough/) admits a flow step's tool
// call, reshapes its input and its answer, and converts a failed answer into an error. Where
// it does any of that BY THE NAME of one extension's tool, the extension's knowledge lives in
// core. This check finds those names by where the code matches the tool name. The names that
// stand on main when the check lands are recorded once, each with its issue, and that record
// only shrinks.
//
// WHAT IS READ (the stated scope): every `.ts` file directly in src/app/api/agents/passthrough/
// (not its folders, not declaration files, not tests), with the TypeScript parser. The tool name
// of the request is the identifier `tool` or a property `.tool` (the route reads `body.tool`
// into `tool`; the provenance module takes `tool` as its parameter). Four positions:
//   (1) admission set: each string member of a set or a list declared in the same file whose
//       `.has(<tool name>)` the file calls (a member may be a same-file `const` of one string);
//   (2) input shaper table: each key of an object-literal table declared in the same file that
//       the file looks up as `<table>[<tool name>]`, and each name assigned to it later as
//       `<table>.<name> = ...` or `<table>["<name>"] = ...`;
//   (3) tool comparison: each string compared (`===`, `!==`, `==`, `!=`) with the tool name, and
//       each `case` string of a `switch` on it;
//   (4) shape value: each string compared with, or a `case` string of a `switch` on, the field
//       `_shape` or `result_shape` (the two shape fields of a passthrough step's data, as the
//       core/extension border gate names them).
//
// A TOOL OF AN INSTALLED EXTENSION. A name at (1), (2) or (3) is one when it carries the leading
// words (two or more) of a package that a committed extension lock pins, read by the same
// functions the core/extension border gate uses for its passthrough rule (loadPackUniverse over
// cinatra-required-extensions.lock.json and cinatra-dev-extensions.lock.json, packNameTokens,
// admissionCrossesBorder): for the package `@scope/email-outreach-agent` a name holding
// `email_outreach` as whole `_`-separated words. No list of words is kept here. A value at (4) is
// one whatever its text: a shape value is the opt-in of one flow; a generic shaper of the route
// reads no discriminator. A recorded name stays an item while it stands at its position, also
// when its package leaves the locks, so an unpinned package does not hide a name core still holds.
//
// JUDGMENT: an item not on the list fails; a listed item that is gone fails (remove its entry);
// a listed item that stands more often than its count fails as widened, less often until its
// count is lowered. Against the base branch (scripts/audit/lib/floor-base-guard.mjs,
// PASSTHROUGH_EXTENSION_TOOL_NAMES_BASE, else the pull request's base branch) a new entry or a
// raised count fails. A base that holds neither this script nor its list is the change that
// introduces the check.
//
// NOT READ (stated limits): a name held in a variable other than `tool` or a `.tool` property; a
// set or a table declared in another file (the generic lists the route spreads or imports from
// src/lib; the border gate reads the sets among them); a spread member; a name built at run time;
// a tool named after a domain word that no pinned package name carries (for example the plan
// tool of the campaign test send); files outside the folder (the agents tool table in
// packages/agents, which the border gate reads); deliberate disguise.
//
// DATA (beside this script): passthrough-extension-tool-names-gate.recorded.json,
//   `entries`: { file, position, name, count, issue }.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tsDefault from "typescript";

import { admissionCrossesBorder, loadPackUniverse, packNameTokens } from "../ci/core-extension-border-gate.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
const TAG = "[passthrough-extension-tool-names]";
export const RECORDED_REL = "scripts/audit/passthrough-extension-tool-names-gate.recorded.json";
export const GATE_REL = "scripts/audit/passthrough-extension-tool-names-gate.mjs";
export const FOLDER_REL = "src/app/api/agents/passthrough";
const BASE_VAR = "PASSTHROUGH_EXTENSION_TOOL_NAMES_BASE";

export const POSITIONS = ["admission set", "input shaper table", "tool comparison", "shape value"];
const SHAPE_FIELDS = new Set(["_shape", "result_shape"]);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function unwrap(node) {
  let n = node;
  while (
    n &&
    (ts.isParenthesizedExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isTypeAssertionExpression(n) ||
      ts.isNonNullExpression(n))
  ) {
    n = n.expression;
  }
  return n;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

function stringOf(node) {
  const n = unwrap(node);
  return n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
}

/** The request's tool name: the identifier `tool` or a property access `.tool`. */
function isToolName(node) {
  const n = unwrap(node);
  if (!n) return false;
  if (ts.isIdentifier(n)) return n.text === "tool";
  return ts.isPropertyAccessExpression(n) && n.name.text === "tool";
}

/** A shape field: a property `._shape` / `.result_shape`, or `x["_shape"]` / `x["result_shape"]`. */
function isShapeField(node) {
  const n = unwrap(node);
  if (!n) return false;
  if (ts.isPropertyAccessExpression(n)) return SHAPE_FIELDS.has(n.name.text);
  if (ts.isElementAccessExpression(n)) return SHAPE_FIELDS.has(stringOf(n.argumentExpression) ?? "");
  return false;
}

/** The files the check reads: the `.ts` files directly in the folder, without declaration and test files. */
export function passthroughFiles(repoRoot) {
  const dir = join(repoRoot, FOLDER_REL);
  if (!existsSync(dir)) return null;
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".ts") && !d.name.endsWith(".d.ts") && !/\.test\.ts$/.test(d.name))
    .map((d) => `${FOLDER_REL}/${d.name}`)
    .sort();
}

/** Every name the file matches the tool name or a shape field against, as { position, name, line }. */
export function namesInFile(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = [];
  const add = (position, name, node) =>
    out.push({ position, name, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });

  // Same-file declarations by name, and same-file `const` strings.
  const declarations = new Map();
  const constStrings = new Map();
  walk(sf, (n) => {
    if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !n.initializer) return;
    const list = declarations.get(n.name.text) ?? [];
    list.push(n);
    declarations.set(n.name.text, list);
    const isConst = ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0;
    const s = stringOf(n.initializer);
    if (isConst && s !== null) constStrings.set(n.name.text, s);
  });
  const memberName = (el) => {
    const s = stringOf(el);
    if (s !== null) return s;
    const e = unwrap(el);
    return e && ts.isIdentifier(e) && constStrings.has(e.text) ? constStrings.get(e.text) : null;
  };

  const sets = new Set();
  const tables = new Set();
  walk(sf, (n) => {
    // (1) `<set>.has(<tool name>)`
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "has" &&
      ts.isIdentifier(unwrap(n.expression.expression)) &&
      n.arguments.length === 1 &&
      isToolName(n.arguments[0])
    ) {
      sets.add(unwrap(n.expression.expression).text);
    }
    // (2) `<table>[<tool name>]`
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(unwrap(n.expression)) && isToolName(n.argumentExpression)) {
      tables.add(unwrap(n.expression).text);
    }
    // (3) and (4): equality comparisons with a string.
    if (ts.isBinaryExpression(n) && EQUALITY.has(n.operatorToken.kind)) {
      for (const [a, b] of [
        [n.left, n.right],
        [n.right, n.left],
      ]) {
        const s = stringOf(b);
        if (s === null) continue;
        if (isToolName(a)) add("tool comparison", s, b);
        else if (isShapeField(a)) add("shape value", s, b);
      }
    }
    if (ts.isSwitchStatement(n)) {
      const position = isToolName(n.expression) ? "tool comparison" : isShapeField(n.expression) ? "shape value" : null;
      if (position) {
        for (const clause of n.caseBlock.clauses) {
          if (!ts.isCaseClause(clause)) continue;
          const s = stringOf(clause.expression);
          if (s !== null) add(position, s, clause.expression);
        }
      }
    }
  });

  for (const name of [...sets].sort()) {
    for (const decl of declarations.get(name) ?? []) {
      let init = unwrap(decl.initializer);
      if (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "Set") {
        init = init.arguments?.[0] ? unwrap(init.arguments[0]) : null;
      }
      if (!init || !ts.isArrayLiteralExpression(init)) continue;
      for (const el of init.elements) {
        if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) continue;
        const s = memberName(el);
        if (s !== null) add("admission set", s, el);
      }
    }
  }
  for (const name of [...tables].sort()) {
    for (const decl of declarations.get(name) ?? []) {
      const init = unwrap(decl.initializer);
      if (!init || !ts.isObjectLiteralExpression(init)) continue;
      for (const p of init.properties) {
        if (ts.isSpreadAssignment(p) || !p.name) continue;
        const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
        if (key !== null) add("input shaper table", key, p.name);
      }
    }
    walk(sf, (n) => {
      if (!ts.isBinaryExpression(n) || n.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
      const left = unwrap(n.left);
      if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === name) {
        add("input shaper table", left.name.text, left.name);
      } else if (ts.isElementAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === name) {
        const s = stringOf(left.argumentExpression);
        if (s !== null) add("input shaper table", s, left.argumentExpression);
      }
    });
  }
  return { names: out, sets: sets.size, tables: tables.size };
}

const keyOf = (e) => `${e.file} :: ${e.position} :: ${e.name}`;

/** Read the folder: every item, with what was read. */
export function scan(repoRoot, recordedEntries = []) {
  const errors = [];
  const files = passthroughFiles(repoRoot);
  if (files === null || !files.includes(`${FOLDER_REL}/route.ts`)) {
    return { items: [], errors: [`${FOLDER_REL}/route.ts is not there`], counts: { filesRead: 0, sets: 0, tables: 0 } };
  }
  let tokens;
  try {
    tokens = packNameTokens(loadPackUniverse(repoRoot).pinnedPacks);
  } catch (err) {
    return { items: [], errors: [err.message], counts: { filesRead: 0, sets: 0, tables: 0 } };
  }
  const recorded = new Set(recordedEntries.map(keyOf));
  const counts = new Map();
  let sets = 0;
  let tables = 0;
  for (const file of files) {
    const r = namesInFile(file, readFileSync(join(repoRoot, file), "utf8"));
    sets += r.sets;
    tables += r.tables;
    for (const { position, name, line } of r.names) {
      const key = keyOf({ file, position, name });
      const token = position === "shape value" ? "" : admissionCrossesBorder(name, tokens);
      if (token === null && !recorded.has(key)) continue;
      const c = counts.get(key) ?? { file, position, name, count: 0, lines: [] };
      c.count += 1;
      c.lines.push(line);
      counts.set(key, c);
    }
  }
  if (sets === 0) errors.push(`no admission set was read in ${FOLDER_REL} (no \`<set>.has(tool)\` over a same-file set)`);
  if (tables === 0) errors.push(`no input shaper table was read in ${FOLDER_REL} (no \`<table>[tool]\` over a same-file table)`);
  const items = [...counts.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  return { items, errors, counts: { filesRead: files.length, sets, tables } };
}

/** Problems of the recorded list's form. */
export function dataProblems(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.entries)) return ["the list has no `entries` array"];
  const out = [];
  const seen = new Set();
  for (const [i, e] of doc.entries.entries()) {
    const at = `entries[${i}]`;
    if (!e || typeof e !== "object") {
      out.push(`${at} is not an object`);
      continue;
    }
    if (typeof e.file !== "string" || typeof e.name !== "string" || !POSITIONS.includes(e.position)) {
      out.push(`${at} needs a file, a name and a position (${POSITIONS.join(", ")})`);
    }
    if (!Number.isInteger(e.count) || e.count < 1) out.push(`${at} needs a whole count of at least 1`);
    if (typeof e.issue !== "string" || !/^cinatra#\d+$/.test(e.issue)) out.push(`${at} needs its issue (cinatra#<n>)`);
    const k = keyOf(e);
    if (seen.has(k)) out.push(`${at} is recorded twice: ${k}`);
    seen.add(k);
  }
  return out;
}

/** The growth of the list against its base copy: a new entry or a raised count. A shrink is no growth. */
export function recordedGrowth(base, head) {
  const b = new Map((Array.isArray(base?.entries) ? base.entries : []).map((e) => [keyOf(e), e]));
  const out = [];
  for (const e of Array.isArray(head?.entries) ? head.entries : []) {
    const be = b.get(keyOf(e));
    if (!be) out.push(`${keyOf(e)} (new)`);
    else if (e.count > be.count) out.push(`${keyOf(e)} (count ${be.count} -> ${e.count})`);
  }
  return out.sort();
}

/** Compare the items with the list. */
export function judge(items, entries) {
  const listed = new Map(entries.map((e) => [keyOf(e), e]));
  const seen = new Set();
  const newItems = [];
  const widened = [];
  const narrowed = [];
  for (const it of items) {
    const k = keyOf(it);
    seen.add(k);
    const e = listed.get(k);
    const where = `${it.file}:${it.lines.join(",")}`;
    if (!e) newItems.push(`${k} (${where})`);
    else if (it.count > e.count) widened.push(`${k} (count ${e.count} -> ${it.count}; ${where})`);
    else if (it.count < e.count) narrowed.push(`${k} (count ${e.count} -> ${it.count})`);
  }
  const gone = entries.filter((e) => !seen.has(keyOf(e))).map(keyOf);
  return { newItems, widened, narrowed, gone };
}

/** Run the whole check on one tree. Returns { ok, lines, counts }; failures start with FAIL. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  const recordedPath = join(repoRoot, RECORDED_REL);
  if (!existsSync(recordedPath)) return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} must exist.`], counts: null };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(recordedPath, "utf8"));
  } catch (err) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} does not parse: ${err.message}`], counts: null };
  }
  const shape = dataProblems(recorded);
  if (shape.length) {
    fail(`${RECORDED_REL} is not well formed`, shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: "passthrough-extension-tool-names",
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    // The change that introduces this check: neither the check nor its list is on the base.
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(
        `${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} ` +
          "(the change that introduces the check); the recorded list is not compared on this run.",
      );
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  const found = scan(repoRoot, recorded.entries);
  fail("the check cannot read what it needs (a reading error is never a pass)", found.errors, "!");
  const v = judge(found.items, recorded.entries);
  fail(
    "the passthrough names a tool of an installed extension and the name is not on the list (serve the step " +
      "through the generic roads: a declared step of the extension's own registration, or a generic host tool)",
    v.newItems,
    "+",
  );
  fail("a listed name stands more often than its entry (the list only shrinks)", v.widened, "+");
  fail(`a listed name is gone (remove its entry from ${RECORDED_REL})`, v.gone, "-");
  fail(`a listed name stands less often than its entry (lower its count in ${RECORDED_REL})`, v.narrowed, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { ...found.counts, items: found.items.length, recorded: recorded.entries.length };
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}; admission sets ${counts.sets}, shaper tables ` +
      `${counts.tables}; items ${counts.items}; recorded ${counts.recorded}. See ${GATE_REL} (cinatra#4513).`,
  );
  return { ok, lines, counts };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  if (args.includes("--census")) {
    const f = scan(repoRoot);
    const entries = f.items.map(({ file, position, name, count }) => ({ file, position, name, count, issue: "cinatra#4513" }));
    console.log(JSON.stringify({ entries, errors: f.errors, counts: f.counts }, null, 2));
    return;
  }
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
