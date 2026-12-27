#!/usr/bin/env node
/**
 * Declared key and lifecycle check, stage 1 (cinatra#6457 stage 2; epic
 * cinatra#5056).
 *
 * THE RULE. What a person sets on an agent lifecycle screen takes effect for
 * every agent, whatever the agent declares. So every key a flow can declare
 * under `metadata.cinatra` and core reads is on the recorded list with the
 * lifecycle functions it crosses, and each crossing names the test that proves
 * the person's setting still holds. Somebody who adds a declarable key has to
 * answer that question in the same change.
 *
 * SCOPE. Stage 1 reads exactly this and nothing else.
 *   Files: `.ts` and `.tsx` under `src/` and `packages/<name>/src/`, without
 *   tests, fixtures and declaration files.
 *   The block: `metadata.cinatra` or `<x>.metadata.cinatra`, with `.`, `?.` or
 *   `["…"]`. The fallback `block ?? {}` also counts as the block.
 *   A `const` initialized with the block counts wherever it is in scope,
 *   but we follow it into an inner function only if that function never
 *   declares the same name anywhere inside it.
 *   Brackets and the casts `as`, `<T>`, `!` and `satisfies` are looked through.
 *   A key named directly at the block:
 *     - `block.key`, `block?.key` and `block["key"]`;
 *     - a destructuring directly from the block: `const { key } = block` and
 *       `({ key } = block)`.
 *   A key that is only assigned or deleted, and a method called on the block,
 *   are no read. The check follows no import, no parameter and no call into
 *   another function, and reads no variable that is assigned more than once.
 *   The test named beside a key: its file exists, and a `.ts` or `.tsx` file
 *   holds an `it` or `test` call of exactly that title that is not marked `skip`
 *   or `todo` on the call, nor stands in a `describe` marked so.
 *
 * NEXT STAGE. Not read, and no failure.
 *   - a `const` used in an inner function that declares the same name anywhere;
 *   - `block || {}` and a fallback to a non-empty object or a variable;
 *   - the block through an import, a parameter (also one that takes it apart),
 *     the result of a function, a variable that is no `const`, a choice
 *     (`ok ? block : {}`), a `metadata` kept under another name, a nested
 *     destructuring, and a value kept in an object's field;
 *   - a key named by `"key" in block`, by an own-key test, by a constant or a
 *     loop, or in a zod schema;
 *   - Python: the flow runtime (`docker/wayflow/`), and the title of a named
 *     Python test (only its file is looked for);
 *   - a test that is switched off in another way: an options object, `skipIf`,
 *     `runIf`, `fails`, a renamed `it`, a skip in a set-up function or in the
 *     test itself, a condition around it;
 *   - the `cinatra` blocks of the package manifest and of an input or output;
 *   - the data of a model step (`data.toolbox_ids`, `data.cinatra_llm`).
 *
 * THE LIST. `scripts/audit/declared-key-lifecycle-gate.recorded.json`:
 * `functions` names the lifecycle functions; `keys` holds for each key either
 *   - `crosses`: entries `{ function, tests: [{ file, name }] }`, or
 *     `{ function, item, open: "<issue>", note }` for an item without a proof
 *     (not proved yet, or known to cancel the setting). `item` names the one
 *     thing that is open. An item that got its proof stays, with its `item` and
 *     its `tests` in place of `open`; or
 *   - `crossesNone`: a short reason.
 * A key that core reads only in a form of the next stage is on the list by hand,
 * with the remark "not read by stage 1".
 *
 * FAILS ON: a key stage 1 reads that is not listed; a listed key without the
 * remark that stage 1 does not read; a named test that is not there as stated
 * above; an entry with neither a crossing nor a reason. On a pull request's run
 * the open items are compared with the base's copy
 * (scripts/audit/lib/floor-base-guard.mjs, own variable
 * DECLARED_KEY_LIFECYCLE_BASE): a new one fails; an item of the base stays while
 * its key is read or listed; and an open one closes only with a test the base's
 * list does not name yet.
 *
 * STATED LIMITS.
 *   - The top key only: the fields inside a key (`llm.preferredModel`) are not
 *     listed apart.
 *   - The crossings are a reviewer's judgement: the check holds that the question
 *     was answered and the test exists, not that the test proves the entry.
 *   - An entry with the remark is kept by hand: that core reads it, or stopped
 *     reading it, is not noticed.
 *   - Deliberate disguise is outside the rule.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/declared-key-lifecycle-gate.test.mjs, and
 * on its own with `node scripts/audit/declared-key-lifecycle-gate.mjs`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "declared-key-lifecycle";
export const GATE_REL = "scripts/audit/declared-key-lifecycle-gate.mjs";
export const LIST_REL = "scripts/audit/declared-key-lifecycle-gate.recorded.json";
export const BASE_VAR = "DECLARED_KEY_LIFECYCLE_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ISSUE = "cinatra#6457";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;
const REMARK = "not read by stage 1";
const TS_FILE = /^(?:src|packages\/[^/]+\/src)\/.*\.tsx?$/;
const NOT_PRODUCT = /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/|\.(?:test|spec)\.[^/]+$|\.d\.ts$/;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";

const isLiteral = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
const isCast = (n) => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isTypeAssertionExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n);
const plain = (n) => (isCast(n) ? plain(n.expression) : n);
const parse = (rel, text) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const nameOf = (n) => (n && (ts.isIdentifier(n) || isLiteral(n)) ? n.text : null);

/** `x.name`, `x?.name` and `x["name"]` as `{ of, name }`, else null. */
function access(n) {
  if (ts.isPropertyAccessExpression(n)) return { of: plain(n.expression), name: n.name.text };
  if (ts.isElementAccessExpression(n) && isLiteral(n.argumentExpression)) return { of: plain(n.expression), name: n.argumentExpression.text };
  return null;
}

const isScopeDeclaration = (n) => ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) ||
  ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isEnumDeclaration(n);

/** Include nested functions and the binding elements of destructuring patterns. */
function declaresName(fn, name) {
  const visit = (n) => {
    if (n.name && ts.isIdentifier(n.name) && n.name.text === name &&
        (isScopeDeclaration(n) || ts.isFunctionExpression(n) || ts.isClassExpression(n) ||
         ts.isModuleDeclaration(n) || ts.isImportClause(n) || ts.isImportSpecifier(n) ||
         ts.isNamespaceImport(n) || ts.isImportEqualsDeclaration(n))) return true;
    return ts.forEachChild(n, visit);
  };
  return Boolean(visit(fn));
}

/** The names each scope of a file declares, as a Map from the scope to a Map from the name to its declaration. */
function scopesOf(sf) {
  const scopes = new Map();
  const isScope = (n) => ts.isFunctionLike(n) || ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n) || ts.isCaseBlock(n) || ts.isCatchClause(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n);
  const visit = (n) => {
    if (n.name && ts.isIdentifier(n.name) && isScopeDeclaration(n)) {
      let scope = n.parent;
      while (!isScope(scope)) scope = scope.parent;
      if (!scopes.has(scope)) scopes.set(scope, new Map());
      scopes.get(scope).set(n.name.text, n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return scopes;
}

/** Whether an access is what an assignment or a `delete` changes, or a method that is called. */
function isNoRead(node) {
  let n = node;
  while (isCast(n.parent)) n = n.parent;
  if (ts.isDeleteExpression(n.parent) || (ts.isCallExpression(n.parent) && n.parent.expression === n)) return true;
  // Up through the pattern of a destructuring: `[block.key] = …`, `({ a: block.key } = …)`.
  for (; ; n = n.parent) {
    const p = n.parent;
    if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === n;
    if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === n;
    if (!isCast(p) && !ts.isArrayLiteralExpression(p) && !ts.isObjectLiteralExpression(p) && !ts.isPropertyAssignment(p) && !ts.isSpreadElement(p) && !ts.isSpreadAssignment(p)) return false;
  }
}

/** The keys one TypeScript file names directly at `metadata.cinatra` (the header's scope). */
export function declaredKeys(rel, text) {
  const sf = parse(rel, text);
  const scopes = scopesOf(sf);
  /** Follow the nearest declaration of a name only if it is a `const`. */
  const constOf = (id) => {
    for (let n = id.parent; n; n = n.parent) {
      const d = scopes.get(n)?.get(id.text);
      if (d) return ts.isVariableDeclaration(d) && d.initializer && (d.parent.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const ? d : null;
      if (ts.isFunctionLike(n) && declaresName(n, id.text)) return null;
    }
    return null;
  };
  const isBlock = (node, depth = 0) => {
    const n = plain(node);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      const fallback = plain(n.right);
      return ts.isObjectLiteralExpression(fallback) && fallback.properties.length === 0 && isBlock(n.left, depth);
    }
    if (ts.isIdentifier(n)) {
      const d = depth < 9 ? constOf(n) : null;
      return Boolean(d) && isBlock(d.initializer, depth + 1);
    }
    const a = access(n);
    return a?.name === "cinatra" && (ts.isIdentifier(a.of) ? a.of.text : access(a.of)?.name) === "metadata";
  };
  const keys = new Set();
  const visit = (n) => {
    const a = access(n);
    if (a && isBlock(a.of) && !isNoRead(n)) keys.add(a.name);
    let taken = [];
    if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && isBlock(n.initializer)) {
      taken = n.name.elements.filter((e) => !e.dotDotDotToken).map((e) => nameOf(e.propertyName ?? e.name));
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(plain(n.left)) && isBlock(n.right)) {
      taken = plain(n.left).properties.map((p) => nameOf(p.name));
    }
    for (const key of taken) if (key !== null) keys.add(key);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return keys;
}

/** The keys stage 1 reads in core, as a Map from the key to its files. */
export function scan(root) {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "packages"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const files = [...new Set(listed.split("\0"))].filter((f) => TS_FILE.test(f) && !NOT_PRODUCT.test(f) && existsSync(join(root, f))).sort();
  const keys = new Map();
  for (const rel of files) {
    const text = readFileSync(join(root, rel), "utf8");
    if (text.includes("cinatra")) for (const key of declaredKeys(rel, text)) keys.set(key, [...(keys.get(key) ?? []), rel]);
  }
  return keys;
}

/** Parse the recorded list. Throws when it does not have the form the header states. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !isPlainObject(raw.functions) || !isPlainObject(raw.keys)) throw new Error("the list has no \"functions\" and \"keys\"");
  const names = Object.keys(raw.keys);
  if (names.some((k, i) => i > 0 && names[i - 1] > k)) throw new Error("the keys are not sorted");
  const keys = new Map();
  const byHand = new Set();
  for (const [key, entry] of Object.entries(raw.keys)) {
    if (entry && Object.hasOwn(entry, "remark")) {
      if (entry.remark !== REMARK) throw new Error(`"${key}" has a "remark" other than "${REMARK}"`);
      byHand.add(key);
    }
    const crosses = entry?.crosses;
    if (isText(entry?.crossesNone) === Array.isArray(crosses)) throw new Error(`"${key}" needs either "crosses" or a reason in "crossesNone"`);
    if (crosses && crosses.length === 0) throw new Error(`"${key}" has an empty "crosses"`);
    const seen = new Set();
    for (const c of crosses ?? []) {
      if (!Object.hasOwn(raw.functions, c?.function ?? "")) throw new Error(`"${key}" crosses a function the list does not name: ${JSON.stringify(c?.function)}`);
      const open = Object.hasOwn(c, "open");
      if (open && (!ISSUE_RE.test(c.open) || !isText(c.note) || !Object.hasOwn(c, "item"))) throw new Error(`the open item "${key} x ${c.function}" needs its name in "item", an issue (such as "cinatra#123") and a note`);
      if (Object.hasOwn(c, "item") && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.item)) throw new Error(`"${key} x ${c.function}" has an "item" that is not lower-case words joined by "-"`);
      if (open === Array.isArray(c.tests)) throw new Error(`"${key} x ${c.function}" needs either "tests" or "open"`);
      if (!open && (c.tests.length === 0 || c.tests.some((t) => !isText(t?.file) || !isText(t?.name)))) throw new Error(`"${key} x ${c.function}" needs tests, each with "file" and "name"`);
      const id = `${c.function}${c.item ? ` (${c.item})` : ""}`;
      if (seen.has(id)) throw new Error(`"${key}" lists ${id} twice`);
      seen.add(id);
    }
    keys.set(key, crosses ?? []);
  }
  return { keys, byHand };
}

const itemsOf = (list) => [...list.keys].flatMap(([key, crosses]) => crosses.map((c) => ({ key, id: `${key} x ${c.function}${c.item ? ` (${c.item})` : ""}`, item: c.item, open: Object.hasOwn(c, "open"), tests: (c.tests ?? []).map((t) => `${t.file}\n${t.name}`) })));

/**
 * The base comparison: a new open item; an item of the base that is gone while
 * its key is still read, or listed with the remark; and one closed with tests the base already names.
 */
export function openChange(read) {
  return (base, head) => {
    const was = itemsOf(base);
    const now = new Map(itemsOf(head).map((o) => [o.id, o]));
    const wasOpen = new Set(was.filter((o) => o.open).map((o) => o.id));
    const known = new Set(was.flatMap((o) => o.tests));
    const kept = was.filter((o) => o.item && (read.has(o.key) || head.byHand.has(o.key)));
    return [
      ...[...now.values()].filter((o) => o.open && !wasOpen.has(o.id)).map((o) => `${o.id} (a new open item: write the test for this crossing and name it)`),
      ...kept.filter((o) => !now.has(o.id)).map((o) => `${o.id} (removed, and the key is still read or listed: an item stays on the list, with the test that proves it)`),
      ...kept.filter((o) => o.open && now.get(o.id)?.open === false && now.get(o.id).tests.every((t) => known.has(t))).map((o) => `${o.id} (closed without a new test: the base's list names each of its tests already)`),
    ];
  };
}

/** The titles of the `it` and `test` calls of a TypeScript file that are not marked `skip` or `todo`, on the call or on a `describe` around it. */
export function testNames(rel, text) {
  const names = new Set();
  /** The words of a callee: `it.skip.each([…])` gives it, skip, each. */
  const words = (e) => {
    if (ts.isIdentifier(e)) return [e.text];
    if (ts.isPropertyAccessExpression(e)) return [...words(e.expression), e.name.text];
    if (ts.isCallExpression(e)) return words(e.expression);
    return ts.isTaggedTemplateExpression(e) ? words(e.tag) : [""];
  };
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const [root, ...marks] = words(n.expression);
      const isTest = root === "it" || root === "test";
      if ((isTest || root === "describe") && (marks.includes("skip") || marks.includes("todo"))) return;
      if (isTest && n.arguments[0] && isLiteral(n.arguments[0])) names.add(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(parse(rel, text));
  return names;
}

/** Run the check. Returns `{ ok, lines, counts }`; never throws for a finding. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  let list;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL: ${LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  const keys = scan(repoRoot);
  const lines = [];
  let ok = true;
  const fail = (what, items) => {
    if (!items.length) return;
    ok = false;
    lines.push(`${TAG} FAIL: ${what}:`, ...items.map((i) => `  ${i}`));
  };

  fail(
    `core reads a key a flow declares under metadata.cinatra, and ${LIST_REL} does not hold it (say which settings of a person it meets on the way to a run, each with the test that proves the setting still holds, or why it meets none)`,
    [...keys.keys()].sort().filter((k) => !list.keys.has(k)).map((k) => `+ ${k}, read in ${keys.get(k).join(", ")}`),
  );
  fail(
    `a listed key that stage 1 does not read (remove its entry, or give it the remark "${REMARK}" when core still reads it in another form)`,
    [...list.keys.keys()].filter((k) => !keys.has(k) && !list.byHand.has(k)).map((k) => `- ${k}`),
  );

  const names = new Map();
  const missing = [];
  let tests = 0;
  for (const [key, crosses] of list.keys) {
    for (const c of crosses) {
      for (const { file, name } of c.tests ?? []) {
        tests += 1;
        if (!existsSync(join(repoRoot, file))) missing.push(`${key} x ${c.function}: ${file} does not exist`);
        else if (/\.tsx?$/.test(file)) {
          if (!names.has(file)) names.set(file, testNames(file, readFileSync(join(repoRoot, file), "utf8")));
          if (!names.get(file).has(name)) missing.push(`${key} x ${c.function}: ${file} has no test named "${name}" that is not marked skip or todo`);
        }
      }
    }
  }
  fail("a named test that is not there, or is marked skip or todo", missing);

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: openChange(keys), repoRoot, env });
  const introduces = !guard.ok && guard.status === "unreadable" && guard.ref && [GATE_REL, LIST_REL].every((path) => {
    const read = readFileAtBase(repoRoot, guard.ref, path);
    return !read.ok && read.reason.includes("is not on the base");
  });
  if (introduces) lines.push(`${TAG} the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the open items are not compared on this run.`);
  else {
    lines.push(...guard.lines);
    ok &&= guard.ok;
  }

  const items = itemsOf(list);
  const counts = { keys: list.keys.size, byHand: list.byHand.size, crossings: items.length, open: items.filter((o) => o.open).length, tests };
  lines.push(`${TAG} ${ok ? "OK" : `see ${ISSUE}`}: ${counts.keys} declared key(s) listed, ${counts.byHand} of them by hand (${REMARK}); ${counts.crossings} crossing(s), ${counts.open} of them open; ${counts.tests} named test(s).`);
  return { ok, lines, counts };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck();
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
