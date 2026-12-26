/**
 * Confirmation card content row check (cinatra#7511, check 1, stage A).
 *
 * THE RULE. Core puts the approved artifact on the confirmation card. An agent
 * with its own artifact review may not repeat that content in a text or list row.
 *
 * WHAT IT READS. forEachPinnedAgentFlow reads cinatra/oas.json at each agent's
 * pinned commit. In the root and embedded flows, readArtifactReviewTargetsInput
 * identifies a review on an InputMessageNode. Follow each publishRows input
 * backwards over data_flow_connections to artifact reads and to the steps
 * supplying artifact_materialize. A content alternative suffices for a finding.
 *
 * STATED LIMITS. Only declared text and list rows of publishing steps, only
 * agents with their own review. A value combining content with other values
 * is not judged. We follow a model's inputs without judging what it writes.
 * Only pinned versions count. A pack not checked out is not judged. The shared
 * reader names missing development packs and fails on a missing required pack.
 *
 * WHERE IT RUNS. The root vitest suite (pnpm test:root) through its test of
 * record scripts/audit/__tests__/card-content-row-gate.test.mjs. See
 * scripts/audit/extension-coupling-gates.md. No recorded findings or exceptions.
 */
import { FLOW_REL, forEachPinnedAgentFlow, REPO_ROOT } from "./outward-tool-publishing-step-gate.mjs";
import { loadProduct } from "./input-step-before-outward-step-gate.mjs";

export { REPO_ROOT, loadProduct };
export const GATE = "card-content-row";
export const ISSUE = "cinatra#7511";
const TAG = `[${GATE}]`;

const CONTENT = "CONTENT";
const OTHER = "OTHER";
const NEUTRAL = "NEUTRAL";
const MIXED = "MIXED";

function combine(values) {
  const sources = new Set(values);
  sources.delete(NEUTRAL);
  if (!sources.size) return NEUTRAL;
  return sources.size === 1 ? sources.values().next().value : MIXED;
}

function alternatives(values) {
  return values.includes(CONTENT) ? CONTENT : combine(values);
}

const listOf = (value) => Array.isArray(value) ? value : [];
const idOf = (value) => typeof value === "string" ? value : value?.$component_ref ?? value?.id;

function resolve(value, scopes) {
  const ref = typeof value === "string" ? value : value?.$component_ref;
  if (typeof ref !== "string") return value;
  return scopes.find((scope) => Object.hasOwn(scope, ref))?.[ref];
}

/** Each embedding gets its own steps, even when two nodes reference the same flow. */
function indexDocument(product, document) {
  const steps = [];
  function visit(flow, parent, prefix, outer, ancestors) {
    const scopes = [flow.$referenced_components ?? {}, ...outer];
    const nodes = new Map();
    for (const entry of listOf(flow.nodes)) {
      const node = resolve(entry, scopes);
      const id = idOf(entry);
      if (!node || typeof id !== "string") continue;
      const review = node.component_type === "InputMessageNode" && product.readArtifactReviewTargetsInput(node) !== undefined;
      const step = { node, path: prefix + id, parent, review, inputs: new Map(), ends: null, feedsArtifact: false };
      nodes.set(id, step);
      steps.push(step);
    }
    for (const entry of listOf(flow.data_flow_connections)) {
      const edge = resolve(entry, scopes);
      const source = nodes.get(idOf(edge?.source_node));
      const target = nodes.get(idOf(edge?.destination_node));
      if (!source || !target) continue;
      // Filing one output marks the producer, including its sibling outputs.
      if (target.node.data?.tool === "artifact_materialize") source.feedsArtifact = true;
      const input = edge.destination_input;
      if (!target.inputs.has(input)) target.inputs.set(input, []);
      target.inputs.get(input).push({ source, output: edge.source_output });
    }
    for (const step of nodes.values()) {
      const { node } = step;
      if (parent && node.component_type === "EndNode") parent.ends.push(step);
      const children = [["", node.subflow], ...listOf(node.subflows).map((child, i) => [`[${i}]`, child])];
      if (node.component_type === "PluginCatchExceptionNode") children.push(["", node.flow]);
      for (const [part, entry] of children) {
        const child = resolve(entry, scopes);
        if (child?.component_type !== "Flow") continue;
        step.ends ??= [];
        if (ancestors.includes(child)) continue;
        visit(child, step, `${step.path}${part}/`, scopes, [...ancestors, child]);
      }
    }
  }
  visit(document, null, "", [], [document]);
  return steps;
}

/** Track outputs on this path only. A cycle cannot erase a sibling alternative. */
function rowValue(product, publisher, input) {
  const active = new Map();
  function inputValue(step, name) {
    return alternatives((step.inputs.get(name) ?? []).map(({ source, output }) => {
      if (!active.has(source)) active.set(source, new Set());
      const outputs = active.get(source);
      if (outputs.has(output)) return NEUTRAL;
      outputs.add(output);
      const value = outputValue(source, output);
      outputs.delete(output);
      return value;
    }));
  }

  function outputValue(step, name) {
    const { node, parent, inputs, ends } = step;
    const kind = node.component_type;
    const tool = node.data?.tool;
    if (kind === "StartNode") return parent ? inputValue(parent, name) : NEUTRAL;
    if (kind === "InputMessageNode") return step.review ? NEUTRAL : OTHER;
    if (step.feedsArtifact || (kind === "ApiNode" && (tool === "artifact_content_read" || tool === "artifacts_get"))) return CONTENT;
    if (node.metadata?.cinatra?.publishes === true || (kind === "ApiNode" && tool)) return OTHER;
    if (ends) return alternatives(ends.map((end) => inputValue(end, name)));
    if (!inputs.size && (product.isModelBridgeApiNode(node) || kind === "AgentNode")) return OTHER;
    return combine([...inputs.keys()].map((key) => inputValue(step, key)));
  }

  return inputValue(publisher, input);
}

/** null means no review anywhere in the agent. A reviewed agent may have zero rows. */
export function judgeDocument(product, document) {
  const steps = indexDocument(product, document);
  if (!steps.some((step) => step.review)) return null;
  const rows = [];
  for (const step of steps) {
    const declaration = step.node.metadata?.cinatra;
    if (declaration?.publishes !== true) continue;
    for (const row of listOf(declaration.publishRows)) {
      if (typeof row?.input !== "string" || (row.kind !== undefined && row.kind !== "text" && row.kind !== "list")) continue;
      rows.push({ step: step.path, input: row.input, value: rowValue(product, step, row.input) });
    }
  }
  return rows;
}

export function scan(root, product) {
  const judged = [];
  const rows = [];
  const found = new Map();
  const { counts, notRead } = forEachPinnedAgentFlow(root, (name, flow) => {
    const result = judgeDocument(product, flow);
    if (result === null) return;
    judged.push(name);
    for (const { step, input, value } of result) {
      const item = `${name}: ${FLOW_REL} ${step} ${input}`;
      rows.push({ item, value });
      if (value === CONTENT) found.set(item, "the row repeats the approved artifact's content");
    }
  });
  return { judged, rows, found, notRead, counts: { ...counts, agentsJudged: judged.length, rowsRead: rows.length, found: found.size } };
}

export async function runCheck({ repoRoot = REPO_ROOT, product } = {}) {
  let scanned;
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { judged, rows, found, notRead } = scanned;
  const lines = [`${TAG} agents judged (${judged.length}): ${judged.join(", ") || "none"}`, `${TAG} rows read (${rows.length}):`];
  for (const { item, value } of rows) lines.push(`  ${item} — ${value}${value === MIXED ? " (not judged)" : ""}`);
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}`);
  const empty = !judged.length && !notRead.length;
  if (empty) lines.push(`${TAG} FAIL — all pinned packs are present but no agent was judged.`);
  for (const [item, why] of found) lines.push(`${TAG} FAIL — ${item} — ${why}`);
  const ok = !empty && !found.size;
  lines.push(ok ? `${TAG} OK` : `${TAG} See ${ISSUE} and scripts/audit/extension-coupling-gates.md.`);
  return { ok, lines, ...scanned };
}
