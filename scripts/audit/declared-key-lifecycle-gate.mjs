#!/usr/bin/env node
/**
 * Declared key and lifecycle check (cinatra#6457 stage 2; epic cinatra#5056).
 *
 * THE RULE. What a person sets on an agent lifecycle screen takes effect for
 * every agent, whatever the agent declares. So every key a flow can declare
 * under `metadata.cinatra` and core reads is on the recorded list with the
 * lifecycle functions it crosses, and each crossing names the test that proves
 * the person's setting still holds. Somebody who adds a declarable key has to
 * answer that question in the same change.
 *
 * WHERE THE KEY SET COMES FROM. From core's source, not from a hand list
 * (scripts/audit/lib/declared-flow-keys.mjs). The compiler's flow schema alone
 * is not the set: core reads most keys (`optional`, `contextSlots`, `llm`,
 * `tools` and more) on the document itself, and the schema does not name them.
 *
 * SCOPE: THE FORMS THAT ARE READ. Every form through which core reads a named key
 * of the block today, and no others.
 * In the TypeScript and JavaScript files of `src/` and `packages/<name>/src/`:
 *   - the block is `<x>.metadata.cinatra` (also `["cinatra"]`), through casts,
 *     brackets, `??` and `? :`; a variable set to it in its declaration and
 *     never again; the result of a function that returns it; or a parameter it
 *     is given to. The function stands in the same file or in the one a named
 *     relative import leads to (`import { f } from "./…"`);
 *   - a key is `block.key`, `block["key"]`, `"key" in block`,
 *     `Object.hasOwn(block, "key")`, `Object.prototype.hasOwnProperty.call(block,
 *     "key")` or a helper named `hasOwn` or `hasOwnKey`; the text a caller
 *     passes to a function that reads `block[key]`; and each key written in
 *     `metadata: z.object({ cinatra: z.object({ … }) })`.
 * In the flow runtime (`docker/wayflow/`, Python):
 *   - the block is `.get("cinatra")`, `.setdefault("cinatra", …)` or
 *     `["cinatra"]`, through brackets, `or` and `a if c else b`; a variable from
 *     the line that sets it to the line that sets it to something else; or the
 *     result of a function of the same file that returns such a variable;
 *   - a key is `.get("key")`, `.setdefault("key")`, `.pop("key")`, `["key"]` or
 *     `"key" in block`.
 * A key that is only written or deleted is no read. Test files, fixtures and
 * declaration files are not read. The set covers the flow root and every
 * component of the flow, and holds the keys read when a package is checked,
 * installed or published beside those a run reads.
 *
 * NEXT STAGE: FORMS THAT ARE NOT READ. Where the block is seen to go into one of
 * the first group, the check says so in one line, with the place, and does not
 * fail:
 *   - an assignment after the declaration (`let c; c = block`), a variable that
 *     is assigned again, a destructuring in a declaration or an assignment, an
 *     object the block is put into, a method called on it
 *     (`block.hasOwnProperty("key")`), `||` and `&&` as the source of the block,
 *     a key that is worked out (a constant, a loop over a list: core has one, the
 *     refusal of old keys in packages/agents/src/validate-agent-json.ts), a
 *     function that is not found as above (a method, a package or path-alias
 *     import, a default, whole-module or dynamic import, a re-export), a schema
 *     shape held in a constant; in Python a loop over the block;
 *   - not seen at all: a function that takes the block apart in its parameter
 *     list, a value kept in an object's field; in Python `and`, `:=`, a name of
 *     an outer function, and a function that returns `.get("cinatra")` itself and
 *     not a variable.
 *
 * THE LIST. `scripts/audit/declared-key-lifecycle-gate.recorded.json`:
 * `functions` names the lifecycle functions; `keys` holds for each key either
 *   - `crosses`: entries `{ function, tests: [{ file, name }] }`, or
 *     `{ function, item, open: "<issue>", note }` for an item without a proof
 *     (not proved yet, or known to cancel the setting). `item` names the one
 *     thing that is open. An item that got its proof stays, with its `item` and
 *     its `tests` in place of `open`; or
 *   - `crossesNone`: a short reason.
 *
 * FAILS ON: a key core reads that is not listed; a listed key core no longer
 * reads; a named test that is not in its file, or that can be skipped there
 * (`skip`, `skipIf`, `runIf`, `todo`, `fails`, on the test or on a block around
 * it, a skip inside the test; in Python a skip or expected-failure mark on the
 * test, its class or its file, or a skip call); a key with neither a crossing
 * nor a reason. On a pull request's run the open items are
 * compared with the base's copy (scripts/audit/lib/floor-base-guard.mjs, own
 * variable DECLARED_KEY_LIFECYCLE_BASE): a new one fails; an item of the base
 * stays on the list while core reads its key; and an open one closes only with
 * a test the base's list does not name yet, so an older test for the same
 * crossing does not close it.
 *
 * STATED LIMITS.
 *   - The top key only: the fields inside a key (`llm.preferredModel`,
 *     `optional.defaults`) are not listed apart.
 *   - The crossings are a reviewer's judgement: the check does not know that a
 *     listed key crosses a further function, nor that a named test proves what
 *     its entry says. It holds that the question was answered and the test exists.
 *   - What makes a test skippable is read where it is written: on the test, on a
 *     block around it (also through a constant such as `ready ? it : it.skip`),
 *     as an option written in the call, or as a skip call inside the test; in
 *     Python as the mark itself. Next stage: options held in a constant, a mark
 *     kept under another name, a mark on one case of a parameter list, a test
 *     that a condition registers or that returns early.
 *   - `cinatra` of the package manifest, of an input or output, and the data of
 *     an ApiNode (`data.toolbox_ids`, `data.cinatra_llm`) are next stages.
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

import { pyFlowKeys, pyLines, tsFlowKeys } from "./lib/declared-flow-keys.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "declared-key-lifecycle";
export const GATE_REL = "scripts/audit/declared-key-lifecycle-gate.mjs";
export const LIST_REL = "scripts/audit/declared-key-lifecycle-gate.recorded.json";
export const BASE_VAR = "DECLARED_KEY_LIFECYCLE_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ISSUE = "cinatra#6457";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;
const TS_FILE = /^(?:src|packages\/[^/]+\/src)\/.*\.[mc]?[jt]sx?$/;
const PY_FILE = /^docker\/wayflow\/.*\.py$/;
const NOT_PRODUCT = /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/|\.(?:test|spec)\.[^/]+$|\.d\.[mc]?ts$/;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";

/** Every declared key core reads or admits, as a Map from the key to its files, and the places whose form is not read. */
export function scan(root) {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "packages", "docker/wayflow"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const files = [...new Set(listed.split("\0"))].filter((f) => f && !NOT_PRODUCT.test(f) && existsSync(join(root, f))).sort();
  const texts = (re) => files.filter((f) => re.test(f)).map((rel) => ({ rel, text: readFileSync(join(root, rel), "utf8") }));
  const found = [tsFlowKeys(texts(TS_FILE)), pyFlowKeys(texts(PY_FILE))];
  const keys = new Map();
  for (const [key, at] of found.flatMap((f) => [...f.keys])) keys.set(key, [...new Set([...(keys.get(key) ?? []), ...at])].sort());
  return { keys, notes: found.flatMap((f) => f.notes) };
}

/** Parse the recorded list. Throws when it does not have the form the header states. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !isPlainObject(raw.functions) || !isPlainObject(raw.keys)) throw new Error("the list has no \"functions\" and \"keys\"");
  const names = Object.keys(raw.keys);
  if (names.some((k, i) => i > 0 && names[i - 1] > k)) throw new Error("the keys are not sorted");
  const keys = new Map();
  for (const [key, entry] of Object.entries(raw.keys)) {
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
  return { keys };
}

const itemsOf = (list) => [...list.keys].flatMap(([key, crosses]) => crosses.map((c) => ({ key, id: `${key} x ${c.function}${c.item ? ` (${c.item})` : ""}`, item: c.item, open: Object.hasOwn(c, "open"), tests: (c.tests ?? []).map((t) => `${t.file}\n${t.name}`) })));

/**
 * The base comparison: a new open item; an item of the base that is gone while
 * core still reads its key; and one closed with tests the base already names.
 */
export function openChange(read) {
  return (base, head) => {
    const was = itemsOf(base);
    const now = new Map(itemsOf(head).map((o) => [o.id, o]));
    const wasOpen = new Set(was.filter((o) => o.open).map((o) => o.id));
    const known = new Set(was.flatMap((o) => o.tests));
    const kept = was.filter((o) => o.item && read.has(o.key));
    return [
      ...[...now.values()].filter((o) => o.open && !wasOpen.has(o.id)).map((o) => `${o.id} (a new open item: write the test for this crossing and name it)`),
      ...kept.filter((o) => !now.has(o.id)).map((o) => `${o.id} (removed, and core still reads the key: an item stays on the list, with the test that proves it)`),
      ...kept.filter((o) => o.open && now.get(o.id)?.open === false && now.get(o.id).tests.every((t) => known.has(t))).map((o) => `${o.id} (closed without a new test: the base's list names each of its tests already)`),
    ];
  };
}

/** The mark itself, not a word in what it is given: `@pytest.mark.skipif(`, `@unittest.skip(`, `pytestmark = [pytest.mark.skip]`. */
const PY_SKIP_MARK = /^@[\w.]*\b(?:skip(?:if|unless)?|xfail|expectedFailure)\b/i;
const PY_FILE_MARK = /^pytestmark\b.*\bmark\.(?:skip(?:if)?|xfail)\b/;
const noTexts = (code) => code.replace(/"[^"]*"|'[^']*'/g, '""');

/** The `test_` functions a Python file always runs: of the file itself or of a test class, with no skip on them, their class or their file. */
function pyTestNames(text) {
  const names = new Set();
  const stack = [];
  let marks = [];
  const tests = [];
  for (const { indent, code } of pyLines(text)) {
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    const up = stack.at(-1);
    if (code.startsWith("@")) {
      marks.push(code);
      continue;
    }
    const def = /^(?:async\s+)?def (\w+)/.exec(code);
    const cls = /^class (\w+)\s*(\()?/.exec(code);
    if (def || cls) {
      const isRun = !up || (up.isClass && up.isRun);
      const it = { indent, name: (def ?? cls)[1], up, isClass: !def, isRun: def ? isRun : isRun && (cls[1].startsWith("Test") || Boolean(cls[2])), off: marks.some((m) => PY_SKIP_MARK.test(m)) };
      stack.push(it);
      if (def && isRun && it.name.startsWith("test_")) tests.push(it);
      marks = [];
      continue;
    }
    // A mark or a skip call: of the file, of the class (its set-up functions
    // included), or of the test it stands in. Another function's is its own.
    if (PY_FILE_MARK.test(noTexts(code)) || /\b(?:pytest\.(?:skip|xfail|importorskip)|\w+\.skipTest|(?:unittest\.)?SkipTest)\b/.test(noTexts(code))) {
      if (!up) return names;
      if (up.isClass || up.name.startsWith("test_")) up.off = true;
      else if (/^(?:setUp|setup)/.test(up.name)) (up.up ?? up).off = true;
    }
  }
  for (const t of tests) if (!t.off && !t.up?.off && !t.up?.up?.off) names.add(t.name);
  return names;
}

const OFF = new Set(["skip", "skipIf", "runIf", "todo", "fails"]);

/** The names of the tests a file always runs: TypeScript `it`/`test` titles written as text, Python `test_` functions. */
export function testNames(rel, text) {
  if (rel.endsWith(".py")) return pyTestNames(text);
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Set();
  const consts = new Map();
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, n.initializer);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  /** `it`, `it.each(…)`, `describe.skip`, `cond ? it : it.skip`, or a constant of one: the first name and whether it can be off. */
  const chain = (e, depth = 0) => {
    if (ts.isParenthesizedExpression(e)) return chain(e.expression, depth);
    if (ts.isPropertyAccessExpression(e)) {
      const c = chain(e.expression, depth);
      return { root: c.root, off: c.off || OFF.has(e.name.text) };
    }
    if (ts.isCallExpression(e) || ts.isTaggedTemplateExpression(e)) return chain(e.expression ?? e.tag, depth);
    if (ts.isConditionalExpression(e)) {
      const [a, b] = [chain(e.whenTrue, depth), chain(e.whenFalse, depth)];
      return { root: a.root || b.root, off: a.off || b.off };
    }
    if (!ts.isIdentifier(e)) return { root: "", off: false };
    return consts.has(e.text) && depth < 5 ? chain(consts.get(e.text), depth + 1) : { root: e.text, off: false };
  };
  const hasOffOption = (call) => call.arguments.some((a) => ts.isObjectLiteralExpression(a) && a.properties.some((p) => p.name && OFF.has(p.name.getText(sf)) && !(ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword)));
  /** A skip the test calls itself: `ctx.skip()`, or `skip()` of its context. */
  const skipsItself = (call) => {
    const fn = call.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
    const ctx = fn?.parameters[0]?.name;
    if (!ctx) return false;
    let found = false;
    const look = (n) => {
      if (ts.isCallExpression(n)) {
        const c = n.expression;
        if (ts.isPropertyAccessExpression(c) && c.name.text === "skip" && c.expression.getText(sf) === ctx.getText(sf)) found = true;
        if (ts.isIdentifier(c) && c.text === "skip" && ts.isObjectBindingPattern(ctx)) found = true;
      }
      ts.forEachChild(n, look);
    };
    look(fn.body);
    return found;
  };
  const visit = (n) => {
    if (ts.isCallExpression(n) && n.arguments[0]) {
      const { root, off } = chain(n.expression);
      const isTest = root === "it" || root === "test";
      if ((isTest || root === "describe" || root === "suite") && (off || hasOffOption(n))) return;
      const title = n.arguments[0];
      if (isTest && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title)) && !skipsItself(n)) names.add(title.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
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
  const { keys, notes } = scan(repoRoot);
  const lines = notes.length ? [`${TAG} not read, and no failure (forms the header lists as next stage): ${notes.join("; ")}`] : [];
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
  fail("a listed key that core no longer reads (remove its entry)", [...list.keys.keys()].filter((k) => !keys.has(k)).map((k) => `- ${k}`));

  const names = new Map();
  const missing = [];
  let tests = 0;
  for (const [key, crosses] of list.keys) {
    for (const c of crosses) {
      for (const { file, name } of c.tests ?? []) {
        tests += 1;
        if (!names.has(file)) names.set(file, existsSync(join(repoRoot, file)) ? testNames(file, readFileSync(join(repoRoot, file), "utf8")) : null);
        const known = names.get(file);
        if (!known?.has(name)) missing.push(`${key} x ${c.function}: ${known ? `${file} has no test named "${name}" that always runs` : `${file} does not exist`}`);
      }
    }
  }
  fail("a named test that does not exist or can be skipped", missing);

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
  const counts = { keys: keys.size, crossings: items.length, open: items.filter((o) => o.open).length, tests };
  lines.push(`${TAG} ${ok ? "OK" : `see ${ISSUE}`}: ${counts.keys} declared key(s) read; ${counts.crossings} crossing(s), ${counts.open} of them open; ${counts.tests} named test(s).`);
  return { ok, lines, counts };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck();
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
