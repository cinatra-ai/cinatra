/**
 * Copied context step check (cinatra#5941; epic cinatra#5056).
 *
 * THE RULE. The context step is core's lifecycle screen. An agent declares only
 * its context slots (`metadata.cinatra.contextSlots` in its flow file); core's
 * loader adds the context step from core's own template
 * (docker/wayflow/context_subflow_injection.py, template
 * docker/wayflow/context_subflow_template.json). A pinned flow carries no
 * context step of its own, with ONE allowed kind (below).
 *
 * WHAT A COPY IS. Core's own reading, `readContextMarkers`
 * (src/lib/artifacts/context-attestation.ts), the function the server's context
 * verifier uses for its legacy rule: a node anywhere in the flow file whose
 * `metadata.cinatra.purpose` is `author-placed-context-resolution-for-<slotId>`
 * or `loader-injected-context-resolution-for-<slotId>`. For a slot with such a
 * marker the loader adds no sub-flow (the legacy rule in the loader's header),
 * so the stored bytes run. Both families are judged by the same rule: the
 * loader writes the loader-injected marker only into the document it mounts, so
 * a flow FILE that holds it carries a stored copy of the loader's output.
 *
 * THE ALLOWED KIND (stated limit, ends with the context epic cinatra#5949). A
 * copy whose context is consumed ONLY by embedded child agents. The loader
 * places the step it adds directly after the start node of the definition that
 * declares the slot (`_inject_into_definition`: start -> context_<slot> -> the
 * start's old successors), so it cannot yet show an outer agent's context at
 * the point where the run reaches the child agent that uses it. The owner
 * decided (2026-12-15) that every agent, the outer one and each child, has its
 * own context screen, and a child's appears when the run reaches that child.
 * Until the loader can do that, a copy in that position is the only way to get
 * that behaviour, and a NEW agent may use the same form until then.
 *
 * HOW A CONSUMER IS READ: the document is read as the loader reads it, each
 * reading through ONE helper below that mirrors ONE loader helper of
 * docker/wayflow/context_subflow_injection.py (named in its comment):
 *   - the copy is the marker node; its definition D is the nearest enclosing
 *     flow definition (`_markers_with_definitions`), and the copy's key K is
 *     the key it sits under in D's `$referenced_components` (the loader names a
 *     component of a definition by that key);
 *   - its consumers are the destinations of every edge in D's
 *     `data_flow_connections` whose `source_node` names K (any output), both
 *     ends read by `_component_ref` (an object `{ $component_ref }` or a plain
 *     string);
 *   - a consumer is an EMBEDDED CHILD AGENT when it is a FlowNode of D's
 *     `$referenced_components` that D's `nodes` lists, whose `subflow` is a
 *     reference (`_hand_down_to_child` finds the node running an agent by that
 *     reference) that names exactly one Flow in the document
 *     (`_referenced_flow_definitions`), and whose Flow is owned by another
 *     package than D (`_resolve_owner_package`, read on both definitions; an
 *     owner that is missing or ambiguous decides nothing).
 * A copy is ALLOWED when it has at least one consumer and every consumer is an
 * embedded child agent. Everything else is refused: a copy that feeds a step of
 * its own flow (also when it feeds a child too), a copy with no consumer edge,
 * a copy that feeds a FlowNode embedding a sub-flow of the same agent (that
 * sub-flow is the agent's own flow, whose context the loader serves from the
 * start), a FlowNode whose subflow is inline or names no single Flow, an edge
 * end that is no reference, and a marker that sits in no definition's
 * `$referenced_components`. Each copy is judged on its own.
 *
 * FLOW FILES. `cinatra/*.json` at the pack root, at the lock's pinned commit,
 * through the discovery of the agent code gate (`pinnedPacks`, `packCheckout`,
 * `packFiles`, `readPinnedJson`, scripts/audit/agent-extension-code-gate.mjs).
 * A file whose root object is not a Flow (`component_type` "Flow") is not read.
 *
 * AN ABSENT PACK. A pack pinned only by the dev lock or `cinatra.devExtensions`
 * that is not checked out is not read and is named on the run. A pack pinned by
 * the required lock that is not checked out is a scanner error.
 *
 * WHERE IT RUNS. The check imports core's TypeScript source, so it runs in the
 * root vitest suite (`pnpm test:root`) through its test of record
 * scripts/audit/__tests__/copied-context-step-gate.test.mjs, and on its own with
 * `pnpm exec vitest run scripts/audit/__tests__/copied-context-step-gate.test.mjs`.
 * Document: scripts/audit/copied-context-step-gate.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { packCheckout, packFiles, pinnedPacks, readPinnedJson, ScannerError } from "./agent-extension-code-gate.mjs";

export const GATE = "copied-context-step";
export const ISSUE = "cinatra#5941";
export const CONTEXT_EPIC = "cinatra#5949";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
// The flow files the agent code gate reads (its FLOW_RE).
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const TAG = `[${GATE}]`;

// A JSON object (a Python `dict` after `json.loads`).
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Each helper below mirrors one helper of the loader,
// docker/wayflow/context_subflow_injection.py, rule for rule.

/** Mirrors `_component_ref`: `{ $component_ref: <string> }` or a plain string; anything else is no reference. */
export function componentRef(value) {
  if (isPlainObject(value)) return typeof value.$component_ref === "string" ? value.$component_ref : null;
  return typeof value === "string" ? value : null;
}

/** Mirrors `_metadata_cinatra`: `metadata.cinatra` when both are objects, else null. */
function metadataCinatra(node) {
  return isPlainObject(node.metadata) && isPlainObject(node.metadata.cinatra) ? node.metadata.cinatra : null;
}

/** Mirrors `_is_flow_definition`: a string `id` and an object `$referenced_components`, a string-or-object `start_node`, or an array `nodes`. */
function isFlowDefinition(node) {
  return (
    typeof node.id === "string" &&
    (isPlainObject(node.$referenced_components) || typeof node.start_node === "string" || isPlainObject(node.start_node) || Array.isArray(node.nodes))
  );
}

/** Mirrors the walk of `_markers_with_definitions`: each object node mapped to its nearest enclosing definition (the root document for its own nodes; a nested definition owns itself). */
function enclosingDefinitions(doc) {
  const out = new Map();
  const walk = (node, owner) => {
    if (Array.isArray(node)) return node.forEach((item) => walk(item, owner));
    if (!isPlainObject(node)) return;
    const here = node !== doc && isFlowDefinition(node) ? node : owner;
    out.set(node, here);
    for (const value of Object.values(node)) walk(value, here);
  };
  walk(doc, doc);
  return out;
}

/** Mirrors `_referenced_flow_definitions`: every Flow keyed `key` in any `$referenced_components` of the document. */
function referencedFlowDefinitions(doc, key) {
  const hits = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isPlainObject(node)) return;
    const refs = node.$referenced_components;
    if (isPlainObject(refs) && Object.prototype.hasOwnProperty.call(refs, key)) {
      const target = refs[key];
      if (isPlainObject(target) && target.component_type === "Flow") hits.push(target);
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(doc);
  return hits;
}

/**
 * Mirrors `_resolve_owner_package`: the definition's own `metadata.cinatra.packageName`
 * and the `packageName` of every node whose `subflow` is an OBJECT with `$component_ref`
 * equal to the definition's id (the loader reads `subflow.get("$component_ref")` there,
 * not `_component_ref`). Exactly one package is the owner; none or several give null
 * (where the loader fails the mount).
 */
function ownerPackage(doc, definition) {
  const candidates = new Set();
  const own = metadataCinatra(definition)?.packageName;
  if (typeof own === "string" && own) candidates.add(own);
  const id = definition.id;
  if (typeof id === "string") {
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!isPlainObject(node)) return;
      const ref = isPlainObject(node.subflow) ? node.subflow.$component_ref : null;
      if (typeof ref === "string" && ref === id) {
        const pkg = metadataCinatra(node)?.packageName;
        if (typeof pkg === "string" && pkg) candidates.add(pkg);
      }
      for (const value of Object.values(node)) walk(value);
    };
    walk(doc);
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

/** Mirrors the `node_ids` of `_consumer_edges_for_slot` and `_hand_down_to_child`: the references the definition's `nodes` array lists. */
function listedNodeIds(definition) {
  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  return new Set(nodes.map(componentRef).filter((r) => r !== null));
}

/**
 * The kind of one consumer `id` of definition `definition`:
 *   - "child agent": a FlowNode of the definition's `$referenced_components`
 *     that its `nodes` lists, whose `subflow` is a reference (`_component_ref`,
 *     as `_hand_down_to_child` finds the node running an agent) naming exactly
 *     one Flow (`_referenced_flow_definitions`, as `_plan_token_fill` resolves
 *     a subflow), owned by another package than the definition (both owners
 *     read by `ownerPackage`);
 *   - "own sub-flow": the same, but the Flow's owner is the definition's own,
 *     or either owner cannot be read;
 *   - "not a referenced flow": a FlowNode whose subflow is inline, or a
 *     reference that names no Flow or several;
 *   - "not a step of the flow": no component of that key, or one `nodes` does
 *     not list;
 *   - "own step": any other component.
 */
function consumerKind(doc, definition, id) {
  const refs = definition.$referenced_components;
  const comp = isPlainObject(refs) && Object.prototype.hasOwnProperty.call(refs, id) ? refs[id] : undefined;
  if (!isPlainObject(comp) || !listedNodeIds(definition).has(id)) return "not a step of the flow";
  if (comp.component_type !== "FlowNode") return "own step";
  const ref = componentRef(comp.subflow);
  const targets = ref === null ? [] : referencedFlowDefinitions(doc, ref);
  if (targets.length !== 1) return "not a referenced flow";
  const outer = ownerPackage(doc, definition);
  const inner = ownerPackage(doc, targets[0]);
  return outer && inner && outer !== inner ? "child agent" : "own sub-flow";
}

export const WHAT_TO_DO =
  "Declare the context slot in metadata.cinatra.contextSlots of the flow and remove the copied context step " +
  "(the marker FlowNode and its context-<slotId>-subflow); core adds the context step.";

export const ALLOWED_KIND =
  `a copy whose context only embedded child agents consume is allowed today: core's loader places the context step it adds directly after the start node, ` +
  `so it cannot yet show a child's context where the run reaches that child. This ends with the context epic ${CONTEXT_EPIC}; until then a new agent may use the same form.`;

/** Core's own reading of the context markers. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const attestation = await import("../../src/lib/artifacts/context-attestation.ts");
  return { readContextMarkers: attestation.readContextMarkers };
}

/**
 * Judge every copy in one parsed flow file. Returns one entry per marker of
 * core's `readContextMarkers`: `{ slotId, family, step, allowed, consumers }`,
 * where `step` is the marker's key in its definition's `$referenced_components`
 * (or null) and each consumer is `{ id, kind }` (see `consumerKind`; an edge
 * whose destination is no reference reads `<no reference>` and "not a step of
 * the flow").
 */
export function judgeFlow(product, doc) {
  const enclosing = enclosingDefinitions(doc);
  const out = [];
  for (const marker of product.readContextMarkers(doc)) {
    const definition = enclosing.get(marker.node) ?? null;
    const refs = definition && isPlainObject(definition.$referenced_components) ? definition.$referenced_components : {};
    const step = Object.keys(refs).find((key) => refs[key] === marker.node) ?? null;
    const consumers = [];
    if (step !== null) {
      // The edges as the loader reads them (`_consumer_edges_for_slot`, `_hand_down_to_child`):
      // an array of objects, each end by `_component_ref`.
      const edges = Array.isArray(definition.data_flow_connections) ? definition.data_flow_connections : [];
      const ids = new Set();
      for (const edge of edges) {
        if (!isPlainObject(edge) || componentRef(edge.source_node) !== step) continue;
        ids.add(componentRef(edge.destination_node));
      }
      for (const id of [...ids].sort((a, b) => String(a).localeCompare(String(b)))) {
        consumers.push(id === null ? { id: "<no reference>", kind: "not a step of the flow" } : { id, kind: consumerKind(doc, definition, id) });
      }
    }
    const allowed = consumers.length > 0 && consumers.every((c) => c.kind === "child agent");
    out.push({ slotId: marker.slotId, family: marker.family, step, allowed, consumers });
  }
  return out;
}

const describe = (label, c) => {
  const feeds = c.step === null ? "sits in no flow definition's components" : c.consumers.length === 0 ? "feeds no step" : `feeds ${c.consumers.map((x) => `${x.id} (${x.kind})`).join(", ")}`;
  return `  ${label}: slot ${c.slotId} (${c.family} marker${c.step ? ` on ${c.step}` : ""}) ${feeds}`;
};

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/** Scan the pinned packs. Returns `{ refused, allowed, notRead, counts }`; each item is a line naming the flow and the copy. */
export function scan(root, product) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const refused = [];
  const allowed = [];
  const notRead = [];
  const counts = { packsRead: 0, flowsRead: 0 };
  for (const { name, sha } of pinnedPacks(root)) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new ScannerError(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = packFiles(dir, sha, rel);
    counts.packsRead += 1;
    for (const e of entries.filter((x) => FLOW_RE.test(x.rel)).sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const parsed = readPinnedJson(dir, sha, e, `${rel}/${e.rel}`);
      if (!isPlainObject(parsed) || parsed.component_type !== "Flow") continue;
      counts.flowsRead += 1;
      for (const c of judgeFlow(product, parsed)) (c.allowed ? allowed : refused).push(describe(`${name}: ${e.rel}`, c));
    }
  }
  return { refused, allowed, notRead: notRead.sort(), counts };
}

/**
 * Run the check. `product` defaults to core's own reading. Returns
 * `{ ok, lines, counts, refused, allowed, notRead }`; never throws for a finding.
 */
export async function runCheck({ repoRoot = REPO_ROOT, product } = {}) {
  let scanned;
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { refused, allowed, notRead, counts } = scanned;
  const lines = [];
  const ok = refused.length === 0;
  if (!ok) lines.push(`${TAG} FAIL — a pinned flow carries a context step of its own; the context step is core's. ${WHAT_TO_DO}`, ...refused);
  if (allowed.length) lines.push(`${TAG} allowed (stated limit): ${ALLOWED_KIND}`, ...allowed);
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}.`);
  const summary = `${counts.packsRead} pack(s) read, ${counts.flowsRead} flow(s) read; ${refused.length} copied context step(s) refused, ${allowed.length} allowed.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/copied-context-step-gate.md.`);
  return { ok, lines, counts: { ...counts, refused: refused.length, allowed: allowed.length }, refused, allowed, notRead };
}
