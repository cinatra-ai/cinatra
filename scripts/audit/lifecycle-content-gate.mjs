#!/usr/bin/env node
/**
 * The agent lifecycle never draws or cuts the content of an item (cinatra#7909).
 *
 * THE RULE. An item handles its content: its own view draws it, in pages when
 * it is long, and that view is the same in the review, on the publish card and
 * on the item's page. The lifecycle (review, publish card, chat views, run
 * page) carries the item and its revision and asks the view to draw it. An
 * agent passes the item on; it does not pass rows to a card. One item gets one
 * review and one publish card, so a flow does not come back to such a step with
 * the next part of it, and does not hand the parts to two steps in one run.
 *
 * WHAT IT READS, exactly: the files of CODE_PATTERNS below (tests excluded) and
 * the flow files of every pinned pack, read at the pinned commit by the same
 * reader as the other checks over pinned packs. The table of what is refused,
 * the recorded list and the stated limits:
 * scripts/audit/lifecycle-content-gate.md.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test of
 * record scripts/audit/__tests__/lifecycle-content-gate.test.mjs, and on its own
 * with `node scripts/audit/lifecycle-content-gate.mjs` (`--census` prints what
 * it finds as list entries). It needs the pinned packs checked out.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { codeKey, flowKey, readRecorded, REASONED, SECTIONS } from "../../packages/extensions/check/src/agent-flow-recorded.mjs";
import { itemRowFaults, listRows, readSteps, stepsWithoutItem } from "../../packages/extensions/check/src/agent-flow-steps.mjs";
import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "lifecycle-content";
export const ISSUE = "cinatra#7909";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/lifecycle-content-gate.mjs";
export const RECORDED_REL = "scripts/audit/lifecycle-content-gate.recorded.json";
export const PERMITS_REL = "scripts/audit/lifecycle-content-gate.permits.json";
export const BASE_VAR = "LIFECYCLE_CONTENT_BASE";
const TAG = `[${GATE}]`;
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const FLOW_RE = /^cinatra\/[^/]+\.json$/;

/** The lifecycle code, by repo-relative path. */
export const CODE_PATTERNS = Object.freeze([
  /^packages\/agents\/src\/(publish-decision|review|agent-hitl|agentic-run|hitl|run|verification|lifecycle|a2ui|schema-field|orchestrator)[^/]*\.[jt]sx?$/,
  /^packages\/agents\/src\/result-renderers\/.+\.[jt]sx?$/,
  /^packages\/chat\/src\/.+\.[jt]sx?$/,
  /^src\/app\/agents\/(.+\/)?review\/.+\.[jt]sx?$/,
  /^src\/app\/lifecycle\/.+\.[jt]sx?$/,
  /^src\/lib\/lifecycle\/.+\.[jt]sx?$/,
]);
const CODE_ROOTS = ["packages/agents/src", "packages/chat/src", "src/app/agents", "src/app/lifecycle", "src/lib/lifecycle"];
const TEST_RE = /(^|\/)__tests__\/|\.test\.[jt]sx?$/;

/** The elements that draw rows or raw content. */
export const DRAWING_ELEMENTS = Object.freeze(new Set(["Table", "PaginatedTable", "table", "pre"]));
/** The modules that read an item's content, by the last part of their path. */
const CONTENT_READER_RE = /(^|\/)(artifact-representation-text|artifact-pinned-text|artifact-content-channel|artifact-content-substance-reader)$/;
/** The SDK holds types and limits, also in a module named like a reader. */
const SDK_RE = /^packages\/sdk-extensions\//;
/** The drawings of rows, cards and text sections a run hands over. */
const RESULT_DRAWING_RE = /(^|\/)result-renderers(\/|$)/;

/**
 * Which module an import in `file` means: a repo-relative path without a file
 * ending for a relative, `@/` or SDK path; any other package name as written.
 */
export function moduleOf(specifier, file) {
  let at = specifier.replace(/\.[jt]sx?$/, "");
  if (at.startsWith(".")) at = posix.join(posix.dirname(file), at);
  else if (at.startsWith("@/")) at = posix.join("src", at.slice(2));
  return at.replace(/^@cinatra-ai\/sdk-extensions(?=\/|$)/, "packages/sdk-extensions/src");
}

export const WHAT_TO_DO =
  "Carry the item and its revision and let the item's own view draw its content; " +
  "an agent files an item and passes that item on instead of rows. " +
  "An import used only for types has to be written `import type`.";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const isLifecycleFile = (rel) => !TEST_RE.test(rel) && CODE_PATTERNS.some((p) => p.test(rel));

/** True for an import or re-export that brings in no value. */
function isTypeOnly(node) {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (ts.isImportDeclaration(node) && clause.name) return false;
  const named = ts.isImportDeclaration(node) ? clause.namedBindings : clause.exportClause;
  return !!named && (ts.isNamedImports(named) || ts.isNamedExports(named)) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
}

/** The names under which a file has `createElement` of React, and React itself, by its imports. */
function reactNames(sf) {
  const made = new Set();
  const react = new Set();
  for (const n of sf.statements) {
    if (!ts.isImportDeclaration(n) || n.moduleSpecifier.text !== "react" || !n.importClause) continue;
    const { name, namedBindings } = n.importClause;
    if (name) react.add(name.text);
    if (namedBindings && ts.isNamespaceImport(namedBindings)) react.add(namedBindings.name.text);
    if (!namedBindings || !ts.isNamedImports(namedBindings)) continue;
    for (const e of namedBindings.elements) {
      const from = (e.propertyName ?? e.name).text;
      if (from === "createElement") made.add(e.name.text);
      if (from === "default") react.add(e.name.text);
    }
  }
  return { made, react };
}

/** The refused places of one lifecycle file: one string per place. */
export function placesIn(source, file) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.jsx?$/.test(file) ? ts.ScriptKind.JSX : file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = [];
  const { made, react } = reactNames(sf);
  /** An element by its name: `Table`, and the member form `Ui.Table`. */
  const drawn = (element) => {
    const tag = ts.isPropertyAccessExpression(element) ? element.name : element;
    if ((ts.isIdentifier(tag) || ts.isStringLiteralLike(tag)) && DRAWING_ELEMENTS.has(tag.text)) out.push(`<${tag.text}>`);
  };
  /** Whether a call makes an element: `createElement(…)` or `React.createElement(…)`, not the one of `document`. */
  const makesElement = ({ expression: e }) =>
    ts.isIdentifier(e) ? made.has(e.text) : ts.isPropertyAccessExpression(e) && e.name.text === "createElement" && ts.isIdentifier(e.expression) && react.has(e.expression.text);
  const imported = (specifier) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return;
    const module = moduleOf(specifier.text, file);
    if (CONTENT_READER_RE.test(module) && !SDK_RE.test(module)) out.push("import of an item content reader");
    // Inside that folder the drawings import one another.
    if (RESULT_DRAWING_RE.test(module) && !file.startsWith("packages/agents/src/result-renderers/")) out.push("import of a run result drawing");
  };
  const walk = (n) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) drawn(n.tagName);
    if (ts.isCallExpression(n) && makesElement(n) && n.arguments.length > 0) drawn(ts.skipOuterExpressions(n.arguments[0]));
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && !isTypeOnly(n)) imported(n.moduleSpecifier);
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
      imported(n.arguments[0]);
    }
    if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference)) imported(n.moduleReference.expression);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

function filesUnder(root, rel) {
  const dir = join(root, rel);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "node_modules" ? [] : filesUnder(root, `${rel}/${e.name}`)) : [`${rel}/${e.name}`],
  );
}

/** Every refused place of the lifecycle code: `{ file, what, count }`, sorted. */
export function scanCode(root) {
  const counts = new Map();
  const files = CODE_ROOTS.flatMap((r) => filesUnder(root, r)).filter(isLifecycleFile).sort();
  for (const file of files) {
    for (const what of placesIn(readFileSync(join(root, file), "utf8"), file)) {
      const key = `${file} :: ${what}`;
      const item = counts.get(key) ?? { file, what, count: 0 };
      item.count += 1;
      counts.set(key, item);
    }
  }
  return { items: [...counts.values()], filesRead: files.length };
}

/**
 * The pinned packs' flow files that declare list rows, `{ pack, file, count }`; the
 * review and publish steps a flow comes back to, `{ pack, file, step }`; two such
 * steps of one kind in one run, `{ pack, file, first, second }`; the publish
 * steps that show no item, `{ pack, file, step }`; the item rows that nothing fills, as text, and
 * those whose item the step does not send, `{ pack, file, step, input }`; and the packs not read.
 */
export function scanFlows(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
  const required = new Set((lock?.packages ?? []).map((p) => p?.packageName));
  const items = [];
  const returns = [];
  const pairs = [];
  const withoutItem = [];
  const notFilled = [];
  const notSent = [];
  const twice = [];
  const notRead = [];
  const packs = pinnedPacks(root);
  const counts = { pinned: packs.length, packsRead: 0, flowsRead: 0 };
  for (const { name, sha } of packs) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    counts.packsRead += 1;
    for (const e of packFiles(dir, sha, rel).filter((x) => FLOW_RE.test(x.rel))) {
      const parsed = readPinnedJson(dir, sha, e, `${rel}/${e.rel}`);
      if (!isPlainObject(parsed) || parsed.component_type !== "Flow") continue;
      counts.flowsRead += 1;
      const count = listRows(parsed);
      if (count) items.push({ pack: name, file: e.rel, count });
      const steps = readSteps(parsed);
      for (const id of steps.twice) twice.push(`${name} :: ${e.rel} :: ${id} (is defined twice; give each its own name)`);
      for (const step of steps.returns) returns.push({ pack: name, file: e.rel, step });
      for (const two of steps.pairs) pairs.push({ pack: name, file: e.rel, ...two });
      for (const step of stepsWithoutItem(parsed)) withoutItem.push({ pack: name, file: e.rel, step });
      const rows = itemRowFaults(parsed);
      for (const { step, input, why } of rows.notFilled) notFilled.push(`${name} :: ${e.rel} :: ${step}, row input ${input} (${why})`);
      for (const row of rows.notSent) notSent.push({ pack: name, file: e.rel, ...row });
    }
  }
  return { items, returns, pairs, withoutItem, notFilled, notSent, twice, notRead: notRead.sort(), counts };
}

const growthLine = (section, key, from, to) => `${section} ${key} (${from} on the base, ${to} now)`;

const PERMIT_ROW_KEYS = "file,from,issue,pack,to";

/**
 * The one growth the row of a record allows, as the line `recordedGrowth` prints
 * for it: this pack, this file, this old and this new count of list rows. Only a
 * count under `flows` has this road. Throws for a row that is not of the form.
 */
export function permittedGrowth(row) {
  if (row === null || typeof row !== "object" || Array.isArray(row) || Object.keys(row).sort().join() !== PERMIT_ROW_KEYS) {
    throw new Error("a row carries exactly pack, file, from, to and issue");
  }
  const { pack, file, from, to, issue } = row;
  if (typeof pack !== "string" || !pack || typeof file !== "string" || !file) throw new Error("a row names its pack and its file");
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from) {
    throw new Error('"from" and "to" are counts, and "to" is the higher one');
  }
  if (typeof issue !== "string" || !/^[a-z0-9._-]+#[1-9]\d*$/.test(issue)) throw new Error('"issue" names an issue, such as cinatra#7909');
  return growthLine("flows", flowKey(row), from, to);
}

/** The growths a record may still stand for: every way up to the count an entry under `flows` has now. */
const standingGrowth = (recorded) =>
  (Array.isArray(recorded?.flows) ? recorded.flows : []).flatMap((e) =>
    Array.from({ length: e.count }, (_, from) => growthLine("flows", flowKey(e), from, e.count)),
  );

/** The record road of `floor-base-guard.mjs` for the counts of list rows. */
const FLOW_PERMITS = Object.freeze({
  path: PERMITS_REL,
  list: "flows",
  rowKey: permittedGrowth,
  keyOfGrowth: (line) => line,
  rowsOf: standingGrowth,
  road:
    `A count under "flows" grows only with its record in ${PERMITS_REL}, ` +
    `{ "list": "flows", "row": { "pack", "file", "from", "to", "issue" }, "reason", "pr" }, ` +
    `and only for a list row that feeds a call which takes its values from a list row. A count under "code" never grows.`,
});

/**
 * The growth of the recorded list against the base's copy: a new entry or a higher
 * count. `returns`, `pairs`, `withoutItem` and `notSent` are not compared: a new entry there needs a reason instead.
 */
export function recordedGrowth(base, head) {
  const out = [];
  for (const [s, keyOf] of SECTIONS) {
    const have = new Map((Array.isArray(base?.[s]) ? base[s] : []).map((e) => [keyOf(e), e.count]));
    for (const e of Array.isArray(head?.[s]) ? head[s] : []) {
      if (!(e.count <= have.get(keyOf(e)))) out.push(growthLine(s, keyOf(e), have.get(keyOf(e)) ?? 0, e.count));
    }
  }
  return out.sort();
}

/** Run the check. A pinned pack that is not checked out fails by name, except in the required-only tree. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env, requiredOnly = false } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  let text;
  try {
    text = readFileSync(join(repoRoot, RECORDED_REL), "utf8");
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${RECORDED_REL} cannot be read: ${e?.message ?? e}`], counts: null };
  }
  const { recorded, problems } = readRecorded(text);
  if (problems.length) {
    fail(`${RECORDED_REL} is not well formed`, problems, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
    permits: FLOW_PERMITS,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const r = readFileAtBase(repoRoot, guard.ref, path);
      return !r.ok && r.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  let code;
  let flows;
  try {
    code = scanCode(repoRoot);
    flows = scanFlows(repoRoot);
  } catch (e) {
    return { ok: false, lines: [...lines, `${TAG} scanner error (never a pass): ${e?.message ?? e}`], counts: null };
  }

  const absent = new Set(requiredOnly ? flows.notRead : []);
  const more = [];
  const fewer = [];
  for (const [s, keyOf, found] of [["code", codeKey, code.items], ["flows", flowKey, flows.items]]) {
    const listed = new Map(recorded[s].filter((e) => !absent.has(e.pack)).map((e) => [keyOf(e), e.count]));
    const seen = new Map(found.map((e) => [keyOf(e), e.count]));
    for (const key of new Set([...listed.keys(), ...seen.keys()])) {
      const [f, l] = [seen.get(key) ?? 0, listed.get(key) ?? 0];
      if (f > l) more.push(`${key} (${f} found, ${l} listed)`);
      if (f < l) fewer.push(`${key} (${f} found, ${l} listed)`);
    }
  }
  const waiting = [];
  const arrived = [];
  /**
   * The found steps or pairs that are not listed. A listed one that is not found goes to `fewer`, or
   * to `waiting` when it is recorded ahead; one that is recorded ahead and found goes to `arrived`.
   */
  const unlisted = ([s, keyOf], why) => {
    const found = new Set(flows[s].map(keyOf));
    const listed = new Map(recorded[s].filter((e) => !absent.has(e.pack)).map((e) => [keyOf(e), e.ahead === true]));
    for (const [key, ahead] of listed) {
      if (ahead) (found.has(key) ? arrived : waiting).push(key);
      else if (!found.has(key)) fewer.push(`${key} (0 found, 1 listed)`);
    }
    return [...found].filter((key) => !listed.has(key)).map((key) => `${key} (${why})`).sort();
  };
  fail("one name of a flow leads to two different components. The runtime refuses a name that it loads twice", flows.twice, "+");
  const [returned, paired] = [unlisted(REASONED[0], "comes back to one review or publish step"), unlisted(REASONED[1], "one run can pass both")];
  const noItem = unlisted(REASONED[2], "shows no item");
  const unsent = unlisted(REASONED[3], "the step does not send it");
  fail(
    "a flow can reach one review or publish step more than once. One item gets one review and one publish card, in one whole revision. " +
      `When the flow has to come back, for example with a new revision after a refusal, record the step with its reason under "returns" in ${RECORDED_REL}`,
    returned,
    "+",
  );
  fail(
    "one run can pass two review steps, or two publish steps. One item gets one review and one publish card, in one whole revision, never one for each part. " +
      `When the two steps are not two parts of one item, record the pair with its reason under "pairs" in ${RECORDED_REL}: say what each of them carries`,
    paired,
    "+",
  );
  fail(
    'a publish step shows no item. One release names one whole item revision, and the publish card shows it: file the item and give the step a publish row of kind "artifacts" with it. ' +
      `When the step releases no item, record it with its reason under "withoutItem" in ${RECORDED_REL}`,
    noItem,
    "+",
  );
  fail(
    "the publish card shows no item in its item row. The stop in front of a publish step takes the values of the card from the data edges into the step, and the row reads a list of items: " +
      "declare the input as a list and lead a data edge into it",
    flows.notFilled,
    "+",
  );
  fail(
    "a publish step does not send the item that its card shows. Use the input of the item row in the call of the step: in data.input of a passthrough call, in data.user or data.system of a call of the model. " +
      `When the call names the item in another way, record the row with its reason under "notSent" in ${RECORDED_REL}`,
    unsent,
    "+",
  );
  fail(`the lifecycle draws or is handed the content of an item in a place that is not on the list. ${WHAT_TO_DO}`, more.sort(), "+");
  fail(`a listed place is gone (lower or remove its entry in ${RECORDED_REL})`, fewer.sort(), "-");
  fail(`a step recorded ahead is at the pin now (remove "ahead" from its entry in ${RECORDED_REL}; the entry stays)`, arrived.sort(), "!");
  if (waiting.length) lines.push(`${TAG} recorded ahead, not at the pin yet: ${waiting.sort().join("; ")}.`);
  if (flows.notRead.length && requiredOnly) lines.push(`${TAG} not read (the tree holds only the required extensions; pinned only for development): ${flows.notRead.join(", ")}.`);
  else fail("a pinned pack is not checked out, so its flows are not read (run `node scripts/ci/sync-dev-extensions.mjs --pinned --shallow`)", flows.notRead, "!");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { ...flows.counts, codeFiles: code.filesRead };
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — lifecycle files read ${counts.codeFiles}, packs read ${counts.packsRead}, flows read ${counts.flowsRead}. See scripts/audit/lifecycle-content-gate.md (${ISSUE}).`);
  return { ok, lines, counts };
}

/** What is found, as list entries (`--census`). */
export function census(repoRoot = REPO_ROOT) {
  const { items, returns, pairs, withoutItem, notSent } = scanFlows(repoRoot);
  const withIssue = (e) => ({ ...e, issue: ISSUE });
  return { code: scanCode(repoRoot).items.map(withIssue), flows: items.map(withIssue), returns: returns.map(withIssue), pairs: pairs.map(withIssue), withoutItem: withoutItem.map(withIssue), notSent: notSent.map(withIssue) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--census")) {
    console.log(JSON.stringify(census(), null, 2));
  } else {
    const r = runCheck();
    for (const l of r.lines) (r.ok ? console.log : console.error)(l);
    process.exit(r.ok ? 0 : 1);
  }
}
