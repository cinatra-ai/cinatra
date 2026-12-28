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
 * the next part of it.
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

import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const GATE = "lifecycle-content";
export const ISSUE = "cinatra#7909";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GATE_REL = "scripts/audit/lifecycle-content-gate.mjs";
export const RECORDED_REL = "scripts/audit/lifecycle-content-gate.recorded.json";
export const BASE_VAR = "LIFECYCLE_CONTENT_BASE";
const TAG = `[${GATE}]`;
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const ISSUE_RE = /^cinatra#\d+$/;

/** The lifecycle code, by repo-relative path. */
export const CODE_PATTERNS = Object.freeze([
  /^packages\/agents\/src\/(publish-decision|review|agent-hitl|agentic-run|hitl|run|verification|lifecycle|a2ui|schema-field)[^/]*\.[jt]sx?$/,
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

/** The refused places of one lifecycle file: one string per place. */
export function placesIn(source, file) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.jsx?$/.test(file) ? ts.ScriptKind.JSX : file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = [];
  const imported = (specifier) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return;
    const module = moduleOf(specifier.text, file);
    if (CONTENT_READER_RE.test(module) && !SDK_RE.test(module)) out.push("import of an item content reader");
    // Inside that folder the drawings import one another.
    if (RESULT_DRAWING_RE.test(module) && !file.startsWith("packages/agents/src/result-renderers/")) out.push("import of a run result drawing");
  };
  const walk = (n) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      // `<Table>` and the member form `<Ui.Table>`.
      const tag = ts.isPropertyAccessExpression(n.tagName) ? n.tagName.name : n.tagName;
      if (ts.isIdentifier(tag) && DRAWING_ELEMENTS.has(tag.text)) out.push(`<${tag.text}>`);
    }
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

/** The rows of kind "list" that the steps of a parsed flow declare. */
function listRows(doc) {
  let count = 0;
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isPlainObject(n)) return;
    const rows = n.metadata?.cinatra?.publishRows;
    if (Array.isArray(rows)) count += rows.filter((r) => r?.kind === "list").length;
    for (const v of Object.values(n)) walk(v);
  };
  walk(doc);
  return count;
}

/** The node kinds that run their flow once for each part of a list. */
const MAP_KINDS = new Set(["MapNode", "ParallelMapNode"]);
/** The id a reference names, in either form the loader takes: `{ "$component_ref": id }` or the bare id. */
const refOf = (v) => (typeof v === "string" ? v : v?.$component_ref);

/**
 * The components `value` holds, each `{ id, component }`, in every form the
 * loader follows: a reference in either form, looked up in the nearest of
 * `scopes` that has the name; an entry that is itself a reference; a component
 * written in place; and lists of these at any depth. A name that no scope has
 * gives none.
 */
function held(value, scopes, followed = []) {
  if (Array.isArray(value)) return value.flatMap((v) => held(v, scopes, followed));
  const ref = refOf(value);
  if (ref === undefined) return isPlainObject(value) ? [{ id: value.id, component: value }] : [];
  if (typeof ref !== "string" || followed.includes(ref)) return [];
  const entry = scopes.find((s) => Object.hasOwn(s, ref))?.[ref];
  if (!isPlainObject(entry)) return [];
  return refOf(entry) === undefined ? [{ id: ref, component: entry }] : held(entry, scopes, [...followed, ref]);
}

/** The registries a component's own references are looked up in: its own first, then those around it. */
const scopesOf = (component, outer) => [component.$referenced_components, ...outer].filter(isPlainObject);

/** True for a step that reviews an item, or that publishes. */
function isReviewOrPublishStep(node) {
  const own = node.metadata?.cinatra;
  const targets = own?.artifactReview?.targetsInput;
  return own?.publishes === true || (typeof targets === "string" && targets.length > 0);
}

/**
 * The review and publish steps of a parsed flow that one run can reach more than
 * once: the step, or a node whose flow holds it, stands on a loop of control
 * edges, or a map node runs its flow. Each step is named by the node ids that
 * lead to it.
 */
export function returnedSteps(doc) {
  const out = new Set();
  const visit = (flow, outer, prefix, again, open) => {
    if (!isPlainObject(flow) || flow.component_type !== "Flow" || open.includes(flow)) return;
    const scopes = scopesOf(flow, outer);
    const nodes = held(flow.nodes, scopes);
    // The name a component is listed by under `nodes`: the same object, else the same `id` (a copy written in place).
    const sameId = (n, h) => typeof h.component.id === "string" && n.component.id === h.component.id;
    const listedAs = (h) => (nodes.find((n) => n.component === h.component) ?? nodes.find((n) => sameId(n, h)) ?? h).id;
    // Every node an end names: an end may be a list. A name that no scope has stays as written.
    const endsOf = (v, edge) =>
      [v].flat(Infinity).flatMap((end) => {
        const found = held(end, scopesOf(edge, scopes)).map(listedAs);
        return found.length ? found : [refOf(end)];
      }).filter((id) => typeof id === "string");
    const next = new Map();
    for (const { component: edge } of held(flow.control_flow_connections, scopes)) {
      for (const from of endsOf(edge.from_node, edge)) next.set(from, [...(next.get(from) ?? []), ...endsOf(edge.to_node, edge)]);
    }
    const onLoop = (id) => {
      const seen = new Set();
      const stack = [...(next.get(id) ?? [])];
      while (stack.length) {
        const at = stack.pop();
        if (at === id) return true;
        if (seen.has(at)) continue;
        seen.add(at);
        stack.push(...(next.get(at) ?? []));
      }
      return false;
    };
    for (const { id, component: node } of nodes) {
      const repeated = again || onLoop(id);
      const path = `${prefix}${id}`;
      if (repeated && isReviewOrPublishStep(node)) out.add(path);
      const own = scopesOf(node, scopes);
      const flows = [
        ...[node.subflow, node.flow].flatMap((f) => held(f, own).map((h, n, all) => [all.length > 1 ? `[${n}]` : "", h.component])),
        ...held(node.subflows, own).map((f, n) => [`[${n}]`, f.component]),
      ];
      for (const [part, f] of flows) visit(f, own, `${path}${part}/`, repeated || MAP_KINDS.has(node.component_type), [...open, flow]);
    }
  };
  visit(doc, [], "", false, []);
  return [...out].sort();
}

/**
 * The pinned packs' flow files that declare list rows, `{ pack, file, count }`; the
 * review and publish steps a flow comes back to, `{ pack, file, step }`; and the
 * packs not read.
 */
export function scanFlows(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
  const required = new Set((lock?.packages ?? []).map((p) => p?.packageName));
  const items = [];
  const returns = [];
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
      for (const step of returnedSteps(parsed)) returns.push({ pack: name, file: e.rel, step });
    }
  }
  return { items, returns, notRead: notRead.sort(), counts };
}

const codeKey = (e) => `${e.file} :: ${e.what}`;
const flowKey = (e) => `${e.pack} :: ${e.file}`;
const SECTIONS = [["code", codeKey], ["flows", flowKey]];
const returnKey = (e) => `${e.pack} :: ${e.file} :: ${e.step}`;

/** What is wrong with the shape of the recorded list (one line each). */
export function dataProblems(recorded) {
  if (!isPlainObject(recorded)) return ["the list is not an object"];
  const sections = [...SECTIONS, ["returns", returnKey]];
  const out = sections.filter(([s]) => !Array.isArray(recorded[s])).map(([s]) => `${s} is not an array`);
  if (out.length) return out;
  for (const [s, keyOf] of sections) {
    const seen = new Set();
    recorded[s].forEach((e, i) => {
      const names = { code: ["file", "what"], flows: ["pack", "file"], returns: ["pack", "file", "step"] }[s];
      if (!isPlainObject(e) || names.some((k) => typeof e[k] !== "string")) return out.push(`${s}[${i}] needs ${names.join(" and ")} (strings)`);
      if (s === "returns") {
        if (typeof e.reason !== "string" || !e.reason.trim()) out.push(`${s}[${i}] needs a reason`);
      } else if (!Number.isInteger(e.count) || e.count < 1) out.push(`${s}[${i}] needs a count of 1 or more`);
      if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`${s}[${i}] names no issue (cinatra#<n>)`);
      if (seen.has(keyOf(e))) out.push(`${s}[${i}] records ${keyOf(e)} a second time`);
      seen.add(keyOf(e));
    });
  }
  return out;
}

/**
 * The growth of the recorded list against the base's copy: a new entry or a higher
 * count. `returns` is not compared: a new entry there needs a reason instead.
 */
export function recordedGrowth(base, head) {
  const out = [];
  for (const [s, keyOf] of SECTIONS) {
    const have = new Map((Array.isArray(base?.[s]) ? base[s] : []).map((e) => [keyOf(e), e.count]));
    for (const e of Array.isArray(head?.[s]) ? head[s] : []) {
      if (!(e.count <= have.get(keyOf(e)))) out.push(`${s} ${keyOf(e)} (${have.get(keyOf(e)) ?? 0} on the base, ${e.count} now)`);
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
    gate: GATE,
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
  const steps = new Set(flows.returns.map(returnKey));
  const listedSteps = new Set(recorded.returns.filter((e) => !absent.has(e.pack)).map(returnKey));
  for (const key of listedSteps) if (!steps.has(key)) fewer.push(`${key} (0 found, 1 listed)`);
  const returned = [...steps].filter((key) => !listedSteps.has(key)).map((key) => `${key} (comes back to one review or publish step)`);
  fail(
    "a flow can reach one review or publish step more than once. One item gets one review and one publish card, in one whole revision. " +
      `When the flow has to come back, for example with a new revision after a refusal, record the step with its reason under "returns" in ${RECORDED_REL}`,
    returned.sort(),
    "+",
  );
  fail(`the lifecycle draws or is handed the content of an item in a place that is not on the list. ${WHAT_TO_DO}`, more.sort(), "+");
  fail(`a listed place is gone (lower or remove its entry in ${RECORDED_REL})`, fewer.sort(), "-");
  if (flows.notRead.length && requiredOnly) lines.push(`${TAG} not read (the tree holds only the required extensions; pinned only for development): ${flows.notRead.join(", ")}.`);
  else fail("a pinned pack is not checked out, so its flows are not read (run `node scripts/ci/sync-dev-extensions.mjs --pinned --shallow`)", flows.notRead, "!");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const counts = { ...flows.counts, codeFiles: code.filesRead };
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — lifecycle files read ${counts.codeFiles}, packs read ${counts.packsRead}, flows read ${counts.flowsRead}. See scripts/audit/lifecycle-content-gate.md (${ISSUE}).`);
  return { ok, lines, counts };
}

/** What is found, as list entries (`--census`). */
export function census(repoRoot = REPO_ROOT) {
  const { items, returns } = scanFlows(repoRoot);
  const withIssue = (e) => ({ ...e, issue: ISSUE });
  return { code: scanCode(repoRoot).items.map(withIssue), flows: items.map(withIssue), returns: returns.map(withIssue) };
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
