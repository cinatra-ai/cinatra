/**
 * Confirm step kind check (cinatra#6424, step-screen kinds stage; epic cinatra#5056).
 *
 * THE RULE. Core's step-screen kind table keeps no kind that only a gone
 * mid-run step of a publishing agent used. When core's publish card replaced
 * a pack's own confirm step (the step that asked "send this?" in front of the
 * send), the pack dropped the step from its flow, but core's kind for that
 * step stayed: a second implementation of the publish decision, kept in core
 * for a step no flow has any more. This check stops such a kind from staying,
 * and from coming in again, by what the pinned packs declare and use, never by
 * the kind's name.
 *
 * WHAT IT READS (the stated scope of this stage). No word list and no
 * per-extension data in core.
 *   - CORE'S KIND TABLE: the keys of `RENDERER_KIND_TABLE` in
 *     packages/agents/src/register-default-renderers.ts, and the `bareAliases`
 *     of each entry, read from the file's syntax tree. The table must be an
 *     object literal whose keys and aliases are plain text values; anything
 *     else, or a missing table, is a scanner error.
 *   - THE PINNED PACKS: both extension locks and `cinatra.devExtensions`, each
 *     pack at its lock's commit, through the shared reading of the pinned packs
 *     (scripts/audit/lib/assert-extensions-cloned.mjs). Only git objects at the
 *     pinned commit are read.
 *   - THE BINDINGS: `cinatra.fieldRenderers` of every pinned pack's
 *     `package.json` (any pack may declare a binding for an agent's step): each
 *     entry's `id` (`<agent package>:<step>`), `kind` and `midRunHitl`.
 *   - THE FLOWS: `cinatra/oas.json` of every pinned pack whose `package.json`
 *     says `cinatra.kind` "agent".
 *   - A PUBLISHING AGENT: an agent whose flow has a node that declares
 *     `metadata.cinatra.publishes: true` (the JSON boolean). The nodes are the
 *     flow's `nodes` list, inline or by `$component_ref` resolved in the
 *     `$referenced_components` of the flow or of a flow around it, and the
 *     nodes of each flow a node embeds (`subflow`). Metadata elsewhere in the
 *     file (on the flow itself, in example data) is not read.
 *   - A STEP IN USE: a binding is in use when any pinned agent's flow holds,
 *     as a text value anywhere in the file, the binding's id, the kind's name
 *     or one of the kind's bare aliases.
 *
 * A FINDING is a kind of core's table when
 *   1. a pinned binding of the kind is a mid-run step (`midRunHitl: true`)
 *      whose agent (the part of its id before the colon) is a pinned
 *      publishing agent; and
 *   2. no pinned binding of the kind is in use, and no pinned flow names the
 *      kind or one of its bare aliases.
 * A kind that a flow still uses passes: whether that step stands in front of
 * an outward step in place of the card is judged on the flow itself. A kind
 * whose bindings are start inputs (no `midRunHitl`), or whose agents do not
 * publish, is not judged here.
 *
 * STATED LIMITS (this stage).
 *   - The bare aliases are read where the table writes them as a property
 *     `bareAliases` with a plain name; an entry that writes that property
 *     under a computed name is read without aliases (deliberate disguise).
 *   - Only core's step-screen kind table is read; another table, and a kind
 *     a pack installed at run time declares, are not.
 *   - An agent publishes here only when a node of its own flow declares
 *     `publishes: true`. A step that acts outward without it is the outward
 *     tool publishing step check's finding (outward-tool-publishing-step-gate.mjs).
 *   - A binding of an agent that is not pinned is not judged.
 *   - A kind that no pinned binding declares is not judged: once the packs
 *     drop a gone step's bindings, a kind kept for it is not seen (a kind on
 *     the list stays recorded until it leaves core's table).
 *   - A text value in a flow counts as use wherever it stands, also in a
 *     description: the reading errs toward a pass.
 *   - Flow files other than `cinatra/oas.json` are not read.
 *   - Deliberate disguise is outside the rule: a flow that names a binding id
 *     only to keep its kind alive.
 *
 * AN ABSENT PACK. A pack pinned only for development that is not checked out
 * is not read and is named on the run. Its flows could use a kind, and its
 * bindings could make one, so on such a run no kind is judged new (a recorded
 * kind that left core's table still fails). A pack of the required lock that is not checked out is a scanner error.
 *
 * THE LIST. `scripts/audit/confirm-step-kind-gate.recorded.json`: the findings
 * at the pins when the check landed, each `{ item, issue }`, sorted by item,
 * with the issue that removes it. An item is the kind. A finding the list does
 * not hold fails; a listed kind that left core's table fails until its entry
 * is removed; an entry without an issue fails. A listed kind stays recorded
 * while core keeps it, also when the packs drop the bindings that made it a
 * finding (the kind is what core must drop). On a pull request's run the list is
 * compared with the base's copy through the floor base guard
 * (scripts/audit/lib/floor-base-guard.mjs, own variable CONFIRM_STEP_KIND_BASE):
 * an item the base does not hold is growth and fails, and so is an entry of
 * the base removed while core's table still has its key. The list may only
 * shrink, and only with the key.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/confirm-step-kind-gate.test.mjs, and on
 * its own with `node scripts/audit/confirm-step-kind-gate.mjs`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";

export const GATE = "confirm-step-kind";
export const ISSUE = "cinatra#6424";
export const GATE_REL = "scripts/audit/confirm-step-kind-gate.mjs";
export const LIST_REL = "scripts/audit/confirm-step-kind-gate.recorded.json";
export const TABLE_REL = "packages/agents/src/register-default-renderers.ts";
export const TABLE_NAME = "RENDERER_KIND_TABLE";
export const BASE_VAR = "CONFIRM_STEP_KIND_BASE";
export const FLOW_REL = "cinatra/oas.json";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/;
const TAG = `[${GATE}]`;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** An expression without parentheses, `as`, `satisfies`, `!` and `Object.freeze(...)`. */
function unwrap(node) {
  let n = node;
  for (;;) {
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
    else if (
      ts.isCallExpression(n) && n.arguments.length === 1 && ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "Object" && n.expression.name.text === "freeze"
    ) n = n.arguments[0];
    else return n;
  }
}

const textOf = (node) => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null);

/**
 * Core's kind table, read from the syntax tree of `text`: a Map from each kind
 * to its bare aliases. Throws a ScannerError when the table is missing, or an
 * entry or an alias list cannot be read to plain text values.
 */
export function readKindTable(text, label = TABLE_REL) {
  const sf = ts.createSourceFile(label, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const decls = [];
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === TABLE_NAME) decls.push(d);
  }
  if (decls.length !== 1) throw new ScannerError(`${label} declares ${decls.length === 0 ? "no" : "more than one"} top-level ${TABLE_NAME}`);
  const init = decls[0].initializer && unwrap(decls[0].initializer);
  if (!init || !ts.isObjectLiteralExpression(init)) throw new ScannerError(`${label}: ${TABLE_NAME} is not an object literal`);
  const kinds = new Map();
  for (const p of init.properties) {
    const name = ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name)) ? p.name.text : null;
    if (name === null) throw new ScannerError(`${label}: an entry of ${TABLE_NAME} is not a plain key: ${p.getText(sf).slice(0, 80)}`);
    const value = unwrap(p.initializer);
    if (!ts.isObjectLiteralExpression(value)) throw new ScannerError(`${label}: the entry "${name}" of ${TABLE_NAME} is not an object literal`);
    const aliases = [];
    for (const q of value.properties) {
      if (ts.isSpreadAssignment(q)) throw new ScannerError(`${label}: the entry "${name}" of ${TABLE_NAME} spreads another value`);
      const key = q.name && (ts.isIdentifier(q.name) || ts.isStringLiteral(q.name)) ? q.name.text : null;
      if (key !== "bareAliases") continue;
      const list = ts.isPropertyAssignment(q) ? unwrap(q.initializer) : null;
      if (!list || !ts.isArrayLiteralExpression(list)) throw new ScannerError(`${label}: the bareAliases of "${name}" are not an array literal`);
      for (const el of list.elements) {
        const t = textOf(el);
        if (t === null) throw new ScannerError(`${label}: a bare alias of "${name}" is not a text value`);
        aliases.push(t);
      }
    }
    kinds.set(name, aliases);
  }
  return kinds;
}

/** Every text value in a JSON value, keys aside. */
function collectStrings(value, into) {
  if (typeof value === "string") into.add(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, into);
  else if (isPlainObject(value)) for (const v of Object.values(value)) collectStrings(v, into);
  return into;
}

const isFlow = (v) => isPlainObject(v) && v.component_type === "Flow";

/**
 * Whether a flow has a publishing step: a node of the flow that declares
 * `metadata.cinatra.publishes: true` (the JSON boolean). The nodes are the
 * flow's `nodes` list, each inline or a `$component_ref` resolved in the
 * `$referenced_components` of the flow or of a flow around it, as the run
 * resolves them. A node that embeds a flow (`subflow`, inline or by
 * reference) is followed into it. Metadata anywhere else (on the flow itself,
 * in example data, in an unlisted component) is not a node and is not read.
 */
export function declaresPublishing(flow, scopes = [], seen = new Set()) {
  if (!isFlow(flow) || seen.has(flow)) return false;
  seen.add(flow);
  const here = isPlainObject(flow.$referenced_components) ? [flow.$referenced_components, ...scopes] : scopes;
  const resolve = (v) => {
    if (!isPlainObject(v)) return null;
    const ref = v.$component_ref;
    if (typeof ref !== "string") return v;
    const scope = here.find((s) => Object.prototype.hasOwnProperty.call(s, ref));
    return scope && isPlainObject(scope[ref]) ? scope[ref] : null;
  };
  for (const entry of Array.isArray(flow.nodes) ? flow.nodes : []) {
    const node = resolve(entry);
    if (!node) continue;
    if (isPlainObject(node.metadata) && isPlainObject(node.metadata.cinatra) && node.metadata.cinatra.publishes === true) return true;
    const sub = resolve(node.subflow);
    if (sub && declaresPublishing(sub, here, seen)) return true;
  }
  return false;
}

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/**
 * Scan core's kind table and the pinned packs. Returns `{ found, notRead,
 * counts }`; `found` maps each finding (a kind) to its reason.
 */
export function scan(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  let tableText;
  try {
    tableText = readFileSync(join(root, TABLE_REL), "utf8");
  } catch (e) {
    throw new ScannerError(`cannot read ${TABLE_REL}: ${e?.code ?? e?.message ?? e}`);
  }
  const table = readKindTable(tableText);
  const required = requiredNames(root);
  const notRead = [];
  const bindings = [];
  const publishing = new Set();
  const used = new Set();
  const counts = { kinds: table.size, packsRead: 0, agentsRead: 0, bindings: 0 };
  for (const { name, sha } of pinnedPacks(root)) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = new Map(packFiles(dir, sha, rel).map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`);
    counts.packsRead += 1;
    const declared = pkg?.cinatra?.fieldRenderers;
    if (Array.isArray(declared)) {
      for (const b of declared) {
        if (!isPlainObject(b) || typeof b.id !== "string" || typeof b.kind !== "string") continue;
        bindings.push({ id: b.id, kind: b.kind, midRun: b.midRunHitl === true, agent: b.id.slice(0, b.id.indexOf(":")) });
      }
    }
    if (pkg?.cinatra?.kind !== "agent" || !entries.get(FLOW_REL)) continue;
    const flow = readPinnedJson(dir, sha, entries.get(FLOW_REL), `${rel}/${FLOW_REL}`);
    counts.agentsRead += 1;
    collectStrings(flow, used);
    if (declaresPublishing(flow)) publishing.add(name);
  }
  counts.bindings = bindings.length;
  const found = new Map();
  for (const [kind, aliases] of table) {
    const own = bindings.filter((b) => b.kind === kind);
    const confirm = own.filter((b) => b.midRun && publishing.has(b.agent));
    if (confirm.length === 0) continue;
    if ([kind, ...aliases].some((n) => used.has(n)) || own.some((b) => used.has(b.id))) continue;
    found.set(kind, `kept for the mid-run step ${confirm.map((b) => b.id).sort().join(", ")} of a publishing agent; no pinned flow uses the kind or any binding of it (${own.map((b) => b.id).sort().join(", ")})`);
  }
  return { found, notRead: notRead.sort(), counts, table };
}

/** Parse the recorded list: `findings`, a sorted array of distinct `{ item, issue }`. Throws otherwise. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw) || !Array.isArray(raw.findings)) throw new Error("the list has no array \"findings\"");
  const items = [];
  for (const f of raw.findings) {
    if (!isPlainObject(f) || typeof f.item !== "string" || f.item === "") throw new Error(`an entry names no item: ${JSON.stringify(f)}`);
    if (typeof f.issue !== "string" || !ISSUE_RE.test(f.issue)) throw new Error(`the entry "${f.item}" names no issue (such as "cinatra#123")`);
    items.push(f.item);
  }
  if (new Set(items).size !== items.length) throw new Error("the list names an item twice");
  if (items.some((i, n) => n > 0 && items[n - 1] > i)) throw new Error("the list is not sorted by item");
  return { items };
}

/** Growth of the head list against the base list: an item the base does not hold. */
export function listGrowth(base, head) {
  const was = new Set(base?.items ?? []);
  return head.items.filter((i) => !was.has(i)).map((i) => `${i} (the base does not hold it)`);
}

/**
 * The base comparison of the list: its growth, and each entry of the base
 * that the head removed while core's table (`kinds`, a Set) still has the key.
 * A recorded kind leaves the list only with the key.
 */
export function listChange(kinds) {
  return (base, head) => {
    const now = new Set(head.items);
    const early = (base?.items ?? []).filter((i) => !now.has(i) && kinds.has(i)).map((i) => `${i} (removed from the list while core's table still has the key)`);
    return [...listGrowth(base, head), ...early];
  };
}

/** Run the check. Returns `{ ok, lines, counts, found, notRead }`; never throws for a finding. */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  let list;
  let scanned;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — ${LIST_REL} is not a readable list: ${e?.message ?? e}`], counts: null };
  }
  try {
    scanned = scan(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { found, notRead, counts, table } = scanned;
  let ok = true;

  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseList, grown: listChange(new Set(table.keys())), repoRoot, env });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(LIST_REL)) {
      guardOk = true;
      lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${LIST_REL} (the change that introduces the check); the list is not compared on this run.`);
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);
  ok &&= guardOk;

  const listed = new Set(list.items);
  const judged = notRead.length === 0;
  const fresh = judged ? [...found.keys()].sort().filter((i) => !listed.has(i)) : [];
  // A recorded kind is gone when it left core's table. While core keeps it, it
  // stays recorded, also after the packs dropped the bindings that made it a
  // finding: the kind itself is what core must drop.
  const stale = list.items.filter((i) => !table.has(i));
  if (fresh.length) {
    lines.push(`${TAG} FAIL — core's step-screen kind table keeps a kind that only a gone mid-run step of a publishing agent used (core's publish card stands in front of the publishing step; the agent declares a step it still has with a kind named for the screen's shape):`, ...fresh.map((i) => `  + ${i} — ${found.get(i)}`));
  }
  if (stale.length) lines.push(`${TAG} FAIL — recorded kinds that left core's table (remove them from ${LIST_REL}):`, ...stale.map((i) => `  - ${i}`));
  ok &&= fresh.length + stale.length === 0;
  const recorded = list.items.filter((i) => table.has(i));
  if (recorded.length) lines.push(`${TAG} recorded (each with its issue in ${LIST_REL}):`, ...recorded.map((i) => `  = ${i} — ${found.get(i) ?? "still in core's table; the reading no longer finds it, so it stays recorded until the key leaves the table"}`));
  if (!judged) {
    lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}; no kind is judged new on this run.`);
    for (const i of [...found.keys()].sort().filter((k) => !listed.has(k))) lines.push(`  ? ${i} — ${found.get(i)}`);
  }
  const summary =
    `${counts.kinds} kind(s) in core's table; ${counts.packsRead} pack(s) read, ${counts.agentsRead} agent flow(s) read, ${counts.bindings} binding(s) declared; ` +
    `${found.size} kind(s) kept only for a gone mid-run step of a publishing agent; ${recorded.length} recorded kind(s) in the table.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE}.`);
  return { ok, lines, counts: { ...counts, found: found.size, recorded: recorded.length }, found, notRead };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck();
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
