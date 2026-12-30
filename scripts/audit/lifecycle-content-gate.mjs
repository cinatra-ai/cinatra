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

/**
 * The one key under which each kind of node holds its flow, or its list of flows; the runtime drops a
 * flow under any other key. `again`: the node can run it more than once, for each part of a list or
 * after a failure. `trials`: the key with the number of runs, when the node has one. Source: the fields of type `Flow` in the runtime's own component definitions
 * (pyagentspec and wayflowcore 26.1.2, the versions that docker/wayflow/Dockerfile pins), of the kinds
 * that its loader takes in a flow.
 */
const FLOW_PLACES = new Map([
  ["FlowNode", { key: "subflow" }],
  ["MapNode", { key: "subflow", again: true }],
  ["ParallelMapNode", { key: "subflow", again: true }],
  ["ParallelFlowNode", { key: "subflows", list: true }],
  ["ExtendedMapNode", { key: "flow", again: true }],
  ["ExtendedParallelMapNode", { key: "flow", again: true }],
  ["ExtendedParallelFlowNode", { key: "flows", list: true }],
  ["PluginCatchExceptionNode", { key: "flow" }],
  ["PluginRetryNode", { key: "flow", again: true, trials: "max_num_trials" }],
]);
const FLOW_KINDS = new Set(["Flow", "ExtendedFlow"]);
/** The places in which a node, an agent or a group of agents holds agents that a run calls. */
const AGENT_PLACES = new Map([
  ["AgentNode", ["agent"]],
  ["ExtendedAgentNode", ["agent"]],
  ["ExtendedAgent", ["agents"]],
  ["ManagerWorkers", ["group_manager", "workers"]],
  ["Swarm", ["first_agent", "relationships"]],
]);
/** What a step does with an item: "review", "publish", both or nothing. */
function kindsOf(node) {
  const own = node.metadata?.cinatra;
  const targets = own?.artifactReview?.targetsInput;
  return [...(typeof targets === "string" && targets.length > 0 ? ["review"] : []), ...(own?.publishes === true ? ["publish"] : [])];
}

/** A reference: `{ "$component_ref": id }`, whatever stands beside it, as the runtime reads it. */
const isReference = (v) => isPlainObject(v) && Object.hasOwn(v, "$component_ref");
/** The lists of names in which the references of a component are looked up, the nearest first: its own before those around it. */
const namesFor = (component, around) => (isPlainObject(component?.$referenced_components) ? [component.$referenced_components, ...around] : around);

/** A name or an id as it stands in a printed step: in quotes when it has a character that also joins steps. */
const word = (text) => (/^[^/[\](),"]+$/.test(text) ? text : JSON.stringify(text));
/**
 * A step of one flow as it is printed and recorded. No two steps of a flow print alike, because
 * the recorded list matches on this text: the name, with the `id` in brackets when it is another
 * one; the `id` of a node in place; the position of a node in place without an `id`.
 */
function printed(name, component, index) {
  const id = typeof component.id === "string" ? component.id : undefined;
  if (name === undefined) return id === undefined ? `[${index}]` : word(id);
  return name === id ? word(name) : `${word(name)}(${id === undefined ? "" : word(id)})`;
}

/**
 * `returns`: the review and publish steps of a parsed flow that one run can reach
 * more than once. The step, or a node whose flow holds it, stands on a loop of
 * control edges, or its flow is run more than once: by a node that repeats it, or by an
 * agent, which calls its flows as often as it wants. Each step is named by the names of
 * the nodes that lead to it.
 *
 * `pairs`: two steps of one kind (`first`, `second`) that one run can pass both. The
 * second, or the node whose flow holds it, can be reached from the first; or one node
 * holds both, in two of its flows or as a step of its own.
 *
 * A place holds a component or a reference to one, and is read as the runtime reads it;
 * lifecycle-content-gate.md lists the forms and what is not read. A place that leads to no
 * component is passed over and is no finding.
 */
export function readSteps(doc) {
  const returns = new Set();
  const pairs = new Map();
  const pair = (before, after) => {
    for (const a of before) for (const b of after) if (a.kind === b.kind) pairs.set(`${a.step}, then ${b.step}`, { first: a.step, second: b.step });
  };
  /** The components of every list of names in the file, by name. */
  const everywhere = new Map();
  const collect = (value) => {
    if (Array.isArray(value)) return value.forEach(collect);
    if (!isPlainObject(value)) return;
    for (const names of namesFor(value, [])) for (const [id, c] of Object.entries(names)) everywhere.set(id, [...(everywhere.get(id) ?? []), c]);
    Object.values(value).forEach(collect);
  };
  collect(doc);
  /**
   * The component at a place: `name`, the reference there (undefined for a component in
   * place), and `names`, the lists for its own references. A name is looked up in the lists
   * around it, then in the whole file when it stands there once, because the runtime keeps
   * one list. A name can lead to another reference; a circle of names leads nowhere.
   */
  const componentAt = (value, around) => {
    const passed = [];
    let at = value;
    let names = isReference(at) ? around : namesFor(at, around);
    while (isReference(at)) {
      const id = at.$component_ref;
      if (passed.includes(id)) return undefined;
      passed.push(id);
      const list = names.find((n) => Object.hasOwn(n, id));
      const all = everywhere.get(id) ?? [];
      at = list ? list[id] : all.length === 1 ? all[0] : undefined;
      names = namesFor(at, names);
    }
    return isPlainObject(at) ? { component: at, name: passed[0], names } : undefined;
  };
  /** What makes two places of one flow one step: the `id` of the component. Without one, the component itself. */
  const stepOf = ({ component }) => (typeof component.id === "string" ? component.id : component);
  /**
   * The flows of the agents that a component holds, with the place of each as it is printed.
   * An agent that stands in several places is read at the first one.
   */
  const flowsOfAgents = ({ component, names }, path, seen) =>
    (AGENT_PLACES.get(component.component_type) ?? []).flatMap((key) => {
      const value = component[key];
      const held = Array.isArray(value) ? value.flat().map((v, i) => [v, `${path}[${key}][${i}]`]) : [[value, `${path}[${key}]`]];
      return held.flatMap(([v, at]) => {
        const agent = componentAt(v, names);
        if (!agent || seen.has(stepOf(agent))) return [];
        seen.add(stepOf(agent));
        const own = agent.component.component_type === "ExtendedAgent" && Array.isArray(agent.component.flows) ? agent.component.flows : [];
        return [...own.map((flow, i) => [flow, `${at}[flows][${i}]`, agent.names, true]), ...flowsOfAgents(agent, at, seen)];
      });
    });
  /**
   * Reads one flow; answers its review and publish steps, those of the flows it holds
   * included. `flows`: this flow and those that hold it. `names`: the lists of names here.
   */
  const visit = (flow, prefix, again, flows, names) => {
    const listOf = (value) => (Array.isArray(value) ? value : []);
    /** The step at an end of an edge. A name that stands nowhere leads on as itself. */
    const endAt = (value, around) => {
      const found = componentAt(value, around);
      return found ? stepOf(found) : value?.$component_ref;
    };

    const next = new Map();
    for (const edge of listOf(flow.control_flow_connections).map((value) => componentAt(value, names))) {
      if (!edge) continue;
      const [from, to] = [endAt(edge.component.from_node, edge.names), endAt(edge.component.to_node, edge.names)];
      if (from !== undefined && to !== undefined) next.set(from, [...(next.get(from) ?? []), to]);
    }
    /** The nodes a run can come to after this one. */
    const after = (id) => {
      const seen = new Set();
      const stack = [...(next.get(id) ?? [])];
      while (stack.length) {
        const at = stack.pop();
        if (seen.has(at)) continue;
        seen.add(at);
        stack.push(...(next.get(at) ?? []));
      }
      return seen;
    };
    const read = [];

    for (const [index, value] of listOf(flow.nodes).entries()) {
      const found = componentAt(value, names);
      const id = found && stepOf(found);
      // A step that the list names twice is one step.
      if (!found || read.some((r) => r.id === id)) continue;
      const node = found.component;
      const name = printed(found.name, node, index);
      const later = after(id);
      const repeated = again || later.has(id);
      const steps = kindsOf(node).map((kind) => ({ kind, step: `${prefix}${name}` }));
      if (repeated && steps.length) returns.add(steps[0].step);
      const { key, list, again: canRepeat = false, trials } = FLOW_PLACES.get(node.component_type) ?? {};
      const runsAgain = canRepeat && !(trials && node[trials] <= 1);
      const own = list ? listOf(node[key]).map((f, i) => [f, `${name}[${i}]`]) : key ? [[node[key], name]] : [];
      const places = [...own.map((place) => [...place, found.names, runsAgain]), ...flowsOfAgents(found, name, new Set())];
      for (const [place, held, around, calledAgain] of places) {
        const inner = componentAt(place, around);
        // A flow that holds itself ends here; the runtime refuses it.
        if (!FLOW_KINDS.has(inner?.component.component_type) || flows.includes(inner.component)) continue;
        const inside = visit(inner.component, `${prefix}${held}/`, repeated || calledAgain, [inner.component, ...flows], inner.names);
        pair(steps, inside);
        steps.push(...inside);
      }
      for (const other of read) {
        const [on, back] = [other.later.has(id), later.has(other.id)];
        // Two nodes on one loop are named by their names, so the order of `nodes` does not matter.
        if (on && !(back && name < other.name)) pair(other.steps, steps);
        else if (back) pair(steps, other.steps);
      }
      read.push({ id, name, later, steps });
    }
    return read.flatMap((r) => r.steps);
  };
  visit(doc, "", false, [doc], namesFor(doc, []));
  return { returns: [...returns].sort(), pairs: [...pairs.keys()].sort().map((key) => pairs.get(key)) };
}

/**
 * The publish steps of a parsed flow with no publish row of kind "artifacts", the one
 * kind whose value is an item with its revision. Only the flow's own components are
 * read: core's compile accepts a publish step nowhere else.
 */
export function stepsWithoutItem(doc) {
  const names = isPlainObject(doc.$referenced_components) ? doc.$referenced_components : {};
  return Object.keys(names).filter((id) => {
    const own = names[id]?.metadata?.cinatra;
    return own?.publishes === true && !(Array.isArray(own.publishRows) && own.publishRows.some((row) => row?.kind === "artifacts"));
  });
}

/**
 * The pinned packs' flow files that declare list rows, `{ pack, file, count }`; the
 * review and publish steps a flow comes back to, `{ pack, file, step }`; two such
 * steps of one kind in one run, `{ pack, file, first, second }`; the publish
 * steps that show no item, `{ pack, file, step }`; and the packs not read.
 */
export function scanFlows(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
  const required = new Set((lock?.packages ?? []).map((p) => p?.packageName));
  const items = [];
  const returns = [];
  const pairs = [];
  const withoutItem = [];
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
      for (const step of steps.returns) returns.push({ pack: name, file: e.rel, step });
      for (const two of steps.pairs) pairs.push({ pack: name, file: e.rel, ...two });
      for (const step of stepsWithoutItem(parsed)) withoutItem.push({ pack: name, file: e.rel, step });
    }
  }
  return { items, returns, pairs, withoutItem, notRead: notRead.sort(), counts };
}

const codeKey = (e) => `${e.file} :: ${e.what}`;
const flowKey = (e) => `${e.pack} :: ${e.file}`;
const SECTIONS = [["code", codeKey], ["flows", flowKey]];
const returnKey = (e) => `${e.pack} :: ${e.file} :: ${e.step}`;
const pairKey = (e) => `${e.pack} :: ${e.file} :: ${e.first}, then ${e.second}`;
/** The parts whose entries carry a reason instead of a count. */
const REASONED = [["returns", returnKey], ["pairs", pairKey], ["withoutItem", returnKey]];

/** What is wrong with the shape of the recorded list (one line each). */
export function dataProblems(recorded) {
  if (!isPlainObject(recorded)) return ["the list is not an object"];
  const sections = [...SECTIONS, ...REASONED];
  const out = sections.filter(([s]) => !Array.isArray(recorded[s])).map(([s]) => `${s} is not an array`);
  if (out.length) return out;
  for (const [s, keyOf] of sections) {
    const seen = new Set();
    recorded[s].forEach((e, i) => {
      const names = { code: ["file", "what"], flows: ["pack", "file"], returns: ["pack", "file", "step"], pairs: ["pack", "file", "first", "second"], withoutItem: ["pack", "file", "step"] }[s];
      if (!isPlainObject(e) || names.some((k) => typeof e[k] !== "string")) return out.push(`${s}[${i}] needs ${names.join(" and ")} (strings)`);
      if (REASONED.some(([r]) => r === s)) {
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
 * count. `returns`, `pairs` and `withoutItem` are not compared: a new entry there needs a reason instead.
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
  /** The found steps or pairs that are not listed; a listed one that is gone goes to `fewer`. */
  const unlisted = ([s, keyOf], why) => {
    const found = new Set(flows[s].map(keyOf));
    const listed = new Set(recorded[s].filter((e) => !absent.has(e.pack)).map(keyOf));
    for (const key of listed) if (!found.has(key)) fewer.push(`${key} (0 found, 1 listed)`);
    return [...found].filter((key) => !listed.has(key)).map((key) => `${key} (${why})`).sort();
  };
  const [returned, paired] = [unlisted(REASONED[0], "comes back to one review or publish step"), unlisted(REASONED[1], "one run can pass both")];
  const noItem = unlisted(REASONED[2], "shows no item");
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
  const { items, returns, pairs, withoutItem } = scanFlows(repoRoot);
  const withIssue = (e) => ({ ...e, issue: ISSUE });
  return { code: scanCode(repoRoot).items.map(withIssue), flows: items.map(withIssue), returns: returns.map(withIssue), pairs: pairs.map(withIssue), withoutItem: withoutItem.map(withIssue) };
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
