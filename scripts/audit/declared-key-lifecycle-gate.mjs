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
 * The set is the union of
 *   - each key a TypeScript or JavaScript file of `src/` and `packages/<name>/src/`
 *     reads on a `metadata.cinatra` value: a property, a text or constant
 *     index, a destructuring, `"key" in`, `Object.hasOwn`. The value is
 *     followed through casts, `??`, `||`, `&&`, `? :`, variables, and the
 *     parameters and results of named functions. A function of another file is
 *     the one its import leads to (named, default, whole-module and awaited
 *     dynamic imports; re-exports), not one of the same name elsewhere. A
 *     computed key is read through its constant, the text list its loop goes
 *     through, or the texts the callers pass. A key only written or deleted is
 *     no read;
 *   - each key a zod shape written in place admits at
 *     `metadata: z.object({ cinatra: z.object({ … }) })`;
 *   - each key the flow runtime (`docker/wayflow/`, Python) reads on
 *     `.get("cinatra")` or `["cinatra"]`, directly, through a variable or
 *     through a function of the same file that returns such a variable. A field
 *     taken from the value is not the value.
 * Test files, fixtures and declaration files are not read. The set covers the
 * flow root and every component of the flow, and holds the keys read when a
 * package is checked, installed or published beside those a run reads.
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
 *   - Next stage, because no code of core has the form today: a zod shape kept in
 *     a constant (`z.object(shape)`), a function that takes the value apart in
 *     its parameter list (`function plan({ key })`), and a Python function that
 *     returns `.get("cinatra")` itself and not a variable.
 *   - A test that a condition registers, or that returns early, is taken as run.
 *   - Not read: a key tested only by a loop over a list (`for (f of LIST) f in
 *     cinatra`, how the validator refuses keys of a former format), a method
 *     that hands the value on, a value kept in an object's field, and a key
 *     that is worked out.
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

/** Every declared key core reads or admits, as a Map from the key to its files. */
export function scan(root) {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "packages", "docker/wayflow"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const files = [...new Set(listed.split("\0"))].filter((f) => f && !NOT_PRODUCT.test(f) && existsSync(join(root, f))).sort();
  const texts = (re) => files.filter((f) => re.test(f)).map((rel) => ({ rel, text: readFileSync(join(root, rel), "utf8") }));
  const packages = files.filter((f) => /^packages\/[^/]+\/package\.json$/.test(f)).map((rel) => ({ ...JSON.parse(readFileSync(join(root, rel), "utf8")), dir: dirname(rel) }));
  const tsconfig = existsSync(join(root, "tsconfig.json")) ? ts.parseConfigFileTextToJson("tsconfig.json", readFileSync(join(root, "tsconfig.json"), "utf8")).config : {};
  const { reads, admits } = tsFlowKeys(texts(TS_FILE), { paths: tsconfig?.compilerOptions?.paths, packages });
  const keys = new Map();
  for (const map of [reads, admits, pyFlowKeys(texts(PY_FILE))]) {
    for (const [key, at] of map) keys.set(key, [...new Set([...(keys.get(key) ?? []), ...at])].sort());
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

const PY_SKIP = /\bskip(?:if|unless|test)?\b|\bxfail\b|\bexpectedFailure\b/i;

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
      const it = { indent, name: (def ?? cls)[1], up, isClass: !def, isRun: def ? isRun : isRun && (cls[1].startsWith("Test") || Boolean(cls[2])), off: marks.some((m) => PY_SKIP.test(m)) };
      stack.push(it);
      if (def && isRun && it.name.startsWith("test_")) tests.push(it);
      marks = [];
      continue;
    }
    // A mark or a skip call: of the file, of the class (its set-up functions
    // included), or of the test it stands in. Another function's is its own.
    if (/^pytestmark\b/.test(code) ? PY_SKIP.test(code) : /\b(?:pytest\.(?:skip|xfail|importorskip)|\w+\.skipTest|(?:unittest\.)?SkipTest)\b/.test(code)) {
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
