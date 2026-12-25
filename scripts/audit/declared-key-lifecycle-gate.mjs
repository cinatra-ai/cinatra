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
 *     parameters and results of named functions, also across files by their
 *     import. A computed key is read through its constant, the text list its
 *     loop goes through, or the texts the callers pass;
 *   - each key a zod shape admits at `metadata: { cinatra: { … } }`;
 *   - each key the flow runtime (`docker/wayflow/`, Python) reads on
 *     `.get("cinatra")`, directly, through a variable or through a function
 *     that returns it.
 * Test files, fixtures and declaration files are not read. The set covers the
 * flow root and every component of the flow, and holds the keys read when a
 * package is checked, installed or published beside those a run reads.
 *
 * THE LIST. `scripts/audit/declared-key-lifecycle-gate.recorded.json`:
 * `functions` names the lifecycle functions; `keys` holds for each key either
 *   - `crosses`: entries `{ function, tests: [{ file, name }] }`, or
 *     `{ function, open: "<issue>", note }` for a crossing without a proof
 *     (not proved yet, or known to cancel the setting); or
 *   - `crossesNone`: a short reason.
 *
 * FAILS ON: a key core reads that is not listed; a listed key core no longer
 * reads; a named test that is not in its file, or is skipped there; a key with
 * neither a crossing nor a reason. On a pull request's run the open items are
 * compared with the base's copy (scripts/audit/lib/floor-base-guard.mjs, own
 * variable DECLARED_KEY_LIFECYCLE_BASE): a new one fails, and one leaves only
 * with a named test for that crossing, or with its key.
 *
 * STATED LIMITS.
 *   - The top key only: the fields inside a key (`llm.preferredModel`,
 *     `optional.defaults`) are not listed apart.
 *   - The crossings are a reviewer's judgement: the check does not know that a
 *     listed key crosses a further function, nor that a named test proves what
 *     its entry says. It holds that the question was answered and the test exists.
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

import { pyFlowKeys, tsFlowKeys } from "./lib/declared-flow-keys.mjs";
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
  const { reads, admits } = tsFlowKeys(texts(TS_FILE));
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
      if (open && (!ISSUE_RE.test(c.open) || !isText(c.note))) throw new Error(`the open item "${key} x ${c.function}" needs an issue (such as "cinatra#123") and a note`);
      if (open === Array.isArray(c.tests)) throw new Error(`"${key} x ${c.function}" needs either "tests" or "open"`);
      if (!open && (c.tests.length === 0 || c.tests.some((t) => !isText(t?.file) || !isText(t?.name)))) throw new Error(`"${key} x ${c.function}" needs tests, each with "file" and "name"`);
      const id = `${c.function} ${open ? "open" : "tests"}`;
      if (seen.has(id)) throw new Error(`"${key}" lists ${id} twice`);
      seen.add(id);
    }
    keys.set(key, crosses ?? []);
  }
  return { keys };
}

const itemsOf = (list, open) => [...list.keys].flatMap(([key, crosses]) => crosses.filter((c) => Object.hasOwn(c, "open") === open).map((c) => ({ key, id: `${key} x ${c.function}` })));

/** The base comparison: a new open item, and one removed without a test while core still reads its key. */
export function openChange(read) {
  return (base, head) => {
    const was = itemsOf(base, true);
    const now = new Set(itemsOf(head, true).map((o) => o.id));
    const proved = new Set(itemsOf(head, false).map((o) => o.id));
    const before = new Set(was.map((o) => o.id));
    return [
      ...[...now].filter((id) => !before.has(id)).map((id) => `${id} (a new open item: write the test for this crossing and name it)`),
      ...was.filter((o) => !now.has(o.id) && !proved.has(o.id) && read.has(o.key)).map((o) => `${o.id} (removed without a named test, and core still reads the key)`),
    ];
  };
}

/** The names of the tests a file runs: TypeScript `it`/`test` titles written as text, Python `test_` functions. */
export function testNames(rel, text) {
  if (rel.endsWith(".py")) return new Set([...text.matchAll(/^[ \t]*(?:async )?def (test_\w+)\(/gm)].map((m) => m[1]));
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Set();
  /** `it`, `it.each(…)`, `describe.skip`: the first name and the modifiers of a call. */
  const chain = (e) => {
    const mods = [];
    let n = e;
    for (;;) {
      if (ts.isPropertyAccessExpression(n)) {
        mods.push(n.name.text);
        n = n.expression;
      } else if (ts.isCallExpression(n) || ts.isTaggedTemplateExpression(n)) n = n.expression ?? n.tag;
      else return { root: ts.isIdentifier(n) ? n.text : "", mods };
    }
  };
  const visit = (n) => {
    if (ts.isCallExpression(n) && n.arguments[0]) {
      const { root, mods } = chain(n.expression);
      const off = mods.includes("skip") || mods.includes("todo");
      if (root === "describe" && off) return;
      const title = n.arguments[0];
      if ((root === "it" || root === "test") && !off && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) names.add(title.text);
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
        if (!known?.has(name)) missing.push(`${key} x ${c.function}: ${known ? `${file} runs no test named "${name}"` : `${file} does not exist`}`);
      }
    }
  }
  fail("a named test that does not exist or is skipped", missing);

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

  const open = itemsOf(list, true);
  const counts = { keys: keys.size, crossings: open.length + itemsOf(list, false).length, open: open.length, tests };
  lines.push(`${TAG} ${ok ? "OK" : `see ${ISSUE}`}: ${counts.keys} declared key(s) read; ${counts.crossings} crossing(s), ${counts.open} of them open; ${counts.tests} named test(s).`);
  return { ok, lines, counts };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck();
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
