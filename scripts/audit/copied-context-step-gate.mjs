/**
 * Copied context step check (cinatra#5941; epic cinatra#5056).
 *
 * THE RULE. The context step is core's lifecycle screen. An agent declares only
 * its context slots (`metadata.cinatra.contextSlots`); core's loader adds the
 * context step from core's own template (docker/wayflow/context_subflow_injection.py,
 * template docker/wayflow/context_subflow_template.json). The loader places the
 * step it adds DIRECTLY AFTER THE START NODE of the flow definition that
 * declares the slot (`_inject_into_definition`: it takes the start node's
 * outgoing control edges, `original_start_edges`, chains start -> context_<slot1>
 * -> context_<slot2> ... in declaration order, and moves those edges to leave
 * from the last added step). So a copied context step that sits directly after
 * the start of its flow is exactly the step core adds itself: a pinned flow
 * carries none. The message: declare the context slot; core adds the context step.
 *
 * WHAT A COPY IS. Core's own reading, `readContextMarkers`
 * (src/lib/artifacts/context-attestation.ts), the function the server's context
 * verifier uses for its legacy rule: a node whose `metadata.cinatra.purpose` is
 * `author-placed-context-resolution-for-<slotId>` or
 * `loader-injected-context-resolution-for-<slotId>`. Both families follow the
 * same rule (a flow FILE that holds the loader-injected marker carries a stored
 * copy of the loader's output).
 *
 * WHAT "DIRECTLY AFTER THE START" MEANS. Read inside ONE flow definition D, the
 * nearest enclosing definition of the marked node (the loader's
 * `_markers_with_definitions` walk). A copy is directly after the start when it
 * is reachable from D's start node over D's control flow edges through marked
 * steps of D only: the destination of any control edge from the start (the
 * loader chains after the start whatever number of edges leave it), or of a
 * control edge from another copy that is itself directly after the start (the
 * loader chains its added steps one after another).
 * Mirrored from the loader, and nothing else:
 *   - a reference, in both written forms, by `componentRef` (`_component_ref`);
 *   - D's start node: `componentRef(D.start_node)` (`_inject_into_definition`);
 *   - D's control edges: the objects of D's `control_flow_connections` array,
 *     each end by `componentRef` of `from_node` and `to_node`
 *     (`original_start_edges`);
 *   - a step of D is named by its key in D's `$referenced_components` (the key
 *     the loader gives the step it adds and the key its edges name).
 * Every name compared is read from D itself, so no reference is resolved in
 * another scope.
 *
 * STATED LIMIT (ends with the context epic cinatra#5949). A copy that sits
 * later in a flow is not refused: core cannot place a context step there yet
 * (a context step at the point where the run reaches a child agent), and a new
 * flow may still carry a copy later in the flow until then.
 *
 * FLOW FILES. `cinatra/*.json` at the pack root, at the lock's pinned commit,
 * through the shared reading of the pinned packs (`pinnedPacks`, `packCheckout`,
 * `packFiles`, `readPinnedJson`, scripts/audit/lib/assert-extensions-cloned.mjs).
 * A file whose root object is not a Flow (`component_type` "Flow") is not read.
 * A pack pinned only for development that is not checked out is not read and is
 * named on the run; a pack of the required lock that is not checked out is a
 * scanner error.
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

import { ScannerError } from "../../packages/extensions/check/src/conformance-rules.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";

export const GATE = "copied-context-step";
export const ISSUE = "cinatra#5941";
export const CONTEXT_EPIC = "cinatra#5949";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
// The flow files the shared conformance rules read (their FLOW_FILE_RE).
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const TAG = `[${GATE}]`;

// A JSON object (a Python `dict` after `json.loads`).
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const WHAT_TO_DO =
  "Declare the context slot in metadata.cinatra.contextSlots of the flow and remove the copied context step " +
  "(the marker FlowNode and its context-<slotId>-subflow); core adds the context step.";

export const LATER_COPY_LIMIT =
  `a copy later in a flow is not refused: core cannot place a context step there yet (the context epic ${CONTEXT_EPIC}); ` +
  "until then a new flow may still carry a copy later in the flow.";

/** Core's own reading of the context markers. Loaded where the TypeScript sources load (vitest). */
export async function loadProduct() {
  const attestation = await import("../../src/lib/artifacts/context-attestation.ts");
  return { readContextMarkers: attestation.readContextMarkers };
}

/** Mirrors the loader's `_component_ref`: `{ $component_ref: <string> }` or a plain string; anything else is no reference. */
export function componentRef(value) {
  if (isPlainObject(value)) return typeof value.$component_ref === "string" ? value.$component_ref : null;
  return typeof value === "string" ? value : null;
}

/** Mirrors the loader's `_is_flow_definition`: a string `id` and an object `$referenced_components`, a string-or-object `start_node`, or an array `nodes`. */
function isFlowDefinition(node) {
  return (
    typeof node.id === "string" &&
    (isPlainObject(node.$referenced_components) || typeof node.start_node === "string" || isPlainObject(node.start_node) || Array.isArray(node.nodes))
  );
}

/** Mirrors the walk of the loader's `_markers_with_definitions`: each object node mapped to its nearest enclosing definition (the root document for its own nodes). */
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

/** The key a node sits under in a definition's `$referenced_components`, or null. */
function keyIn(definition, node) {
  const refs = isPlainObject(definition.$referenced_components) ? definition.$referenced_components : {};
  return Object.keys(refs).find((key) => refs[key] === node) ?? null;
}

/**
 * Judge every copy in one parsed flow file. Returns one entry per marker of
 * core's `readContextMarkers`: `{ slotId, family, step, afterStart }`, where
 * `step` is the marker's key in its definition's `$referenced_components` (or
 * null) and `afterStart` tells whether it sits directly after the start.
 */
export function judgeFlow(product, doc) {
  const enclosing = enclosingDefinitions(doc);
  const markers = product.readContextMarkers(doc).map((m) => {
    const definition = enclosing.get(m.node) ?? doc;
    return { ...m, definition, step: keyIn(definition, m.node) };
  });
  // Per definition: the steps directly after its start, through marked steps of that definition only.
  const afterStartOf = new Map();
  const afterStart = (definition) => {
    if (afterStartOf.has(definition)) return afterStartOf.get(definition);
    const found = new Set();
    afterStartOf.set(definition, found);
    const start = componentRef(definition.start_node);
    const edges = Array.isArray(definition.control_flow_connections) ? definition.control_flow_connections.filter(isPlainObject) : [];
    const marked = new Set(markers.filter((m) => m.definition === definition && m.step !== null).map((m) => m.step));
    if (start === null) return found;
    const queue = [start];
    const seen = new Set(queue);
    while (queue.length) {
      const from = queue.shift();
      for (const edge of edges) {
        if (componentRef(edge.from_node) !== from) continue;
        const to = componentRef(edge.to_node);
        if (to === null || !marked.has(to) || seen.has(to)) continue;
        seen.add(to);
        found.add(to);
        queue.push(to);
      }
    }
    return found;
  };
  return markers.map((m) => ({ slotId: m.slotId, family: m.family, step: m.step, afterStart: m.step !== null && afterStart(m.definition).has(m.step) }));
}

const line = (label, c) => `  ${label}: slot ${c.slotId} (${c.family} marker${c.step ? ` on ${c.step}` : ""})`;

function requiredNames(root) {
  try {
    const lock = JSON.parse(readFileSync(join(root, REQUIRED_LOCK), "utf8"));
    return new Set((lock?.packages ?? []).map((p) => p?.packageName));
  } catch (e) {
    throw new ScannerError(`cannot read ${REQUIRED_LOCK}: ${e?.message ?? e}`);
  }
}

/** Scan the pinned packs. Returns `{ refused, later, notRead, counts }`; each item is a line naming the flow and the copy. */
export function scan(root, product) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const required = requiredNames(root);
  const refused = [];
  const later = [];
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
      for (const c of judgeFlow(product, parsed)) (c.afterStart ? refused : later).push(line(`${name}: ${e.rel}`, c));
    }
  }
  return { refused, later, notRead: notRead.sort(), counts };
}

/**
 * Run the check. `product` defaults to core's own reading. Returns
 * `{ ok, lines, counts, refused, later, notRead }`; never throws for a finding.
 */
export async function runCheck({ repoRoot = REPO_ROOT, product } = {}) {
  let scanned;
  try {
    scanned = scan(repoRoot, product ?? (await loadProduct()));
  } catch (e) {
    return { ok: false, lines: [`${TAG} scanner error: ${e?.message ?? e}`], counts: null };
  }
  const { refused, later, notRead, counts } = scanned;
  const lines = [];
  const ok = refused.length === 0;
  if (!ok) lines.push(`${TAG} FAIL — a pinned flow carries a copied context step directly after its start, the step core adds itself. ${WHAT_TO_DO}`, ...refused);
  if (later.length) lines.push(`${TAG} not refused (stated limit): ${LATER_COPY_LIMIT}`, ...later);
  if (notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${notRead.join(", ")}.`);
  const summary = `${counts.packsRead} pack(s) read, ${counts.flowsRead} flow(s) read; ${refused.length} copied context step(s) directly after the start, ${later.length} later in a flow.`;
  lines.push(ok ? `${TAG} OK — ${summary}` : `${TAG} ${summary} See ${ISSUE} and scripts/audit/copied-context-step-gate.md.`);
  return { ok, lines, counts: { ...counts, refused: refused.length, later: later.length }, refused, later, notRead };
}
