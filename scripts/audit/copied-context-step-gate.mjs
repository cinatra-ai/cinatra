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
 * HOW A CONSUMER IS READ, from the document's own edges and component types,
 * along the loader's wiring (`_consumer_edges_for_slot`: a DataFlowEdge from
 * the context FlowNode `context_<slot>` to an executable node of the same
 * definition's `nodes`):
 *   - the copy is the marker node; it sits in the `$referenced_components` of a
 *     Flow definition D (the root flow or a nested one) under a key K;
 *   - its consumers are the destination nodes of every edge in D's
 *     `data_flow_connections` whose `source_node` is K (any output);
 *   - a consumer is an EMBEDDED CHILD AGENT when it is a FlowNode of D's
 *     `$referenced_components` whose `subflow` is a Flow (a `$component_ref`
 *     into D's or the root's `$referenced_components`, or inline), and whose
 *     `metadata.cinatra.packageName` names a package other than the one that
 *     owns D. The owner of D is read as the loader reads it
 *     (`_resolve_owner_package`): D's own `metadata.cinatra.packageName`, else
 *     the `packageName` of the FlowNodes that embed D; for the root flow, else
 *     the pinned package's own name.
 * A copy is ALLOWED when it has at least one consumer and every consumer is an
 * embedded child agent. Everything else is refused: a copy that feeds a step of
 * its own flow (also when it feeds a child too), a copy with no consumer edge,
 * a copy that feeds a FlowNode embedding a sub-flow of the same agent (that
 * sub-flow is the agent's own flow, whose context the loader serves from the
 * start), a FlowNode whose subflow is not a Flow, and a marker that sits in no
 * definition's `$referenced_components`. Each copy is judged on its own.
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

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const refOf = (v) => (isPlainObject(v) && typeof v.$component_ref === "string" ? v.$component_ref : null);
const cinatraOf = (v) => (isPlainObject(v) && isPlainObject(v.metadata) && isPlainObject(v.metadata.cinatra) ? v.metadata.cinatra : {});
const packageNameOf = (v) => (typeof cinatraOf(v).packageName === "string" && cinatraOf(v).packageName ? cinatraOf(v).packageName : null);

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

/** Every Flow definition of a parsed flow file that holds components (the root first), each once. */
function flowDefinitions(doc) {
  const out = [];
  const seen = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isPlainObject(v) || seen.has(v)) return;
    seen.add(v);
    if (v.component_type === "Flow" && isPlainObject(v.$referenced_components)) out.push(v);
    for (const c of Object.values(v)) walk(c);
  };
  walk(doc);
  return out;
}

/** The package that owns a definition, as the loader reads it (`_resolve_owner_package`); null when none is named. */
function ownerOf(definition, doc, packName) {
  const own = packageNameOf(definition);
  if (own) return own;
  const id = definition.id;
  const embedding = new Set();
  if (typeof id === "string") {
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!isPlainObject(v)) return;
      if (refOf(v.subflow) === id && packageNameOf(v)) embedding.add(packageNameOf(v));
      for (const c of Object.values(v)) walk(c);
    };
    walk(doc);
  }
  if (embedding.size === 1) return [...embedding][0];
  if (embedding.size > 1) return null;
  return definition === doc ? packName : null;
}

/** True when a FlowNode's `subflow` is a Flow: a reference into the definition's or the root's components, or inline. */
function embedsFlow(node, definition, doc) {
  const sub = node.subflow;
  const ref = refOf(sub);
  if (ref !== null) {
    const target = definition.$referenced_components[ref] ?? (isPlainObject(doc.$referenced_components) ? doc.$referenced_components[ref] : undefined);
    return isPlainObject(target) && target.component_type === "Flow";
  }
  return isPlainObject(sub) && sub.component_type === "Flow";
}

/**
 * Judge every copy in one parsed flow file. Returns one entry per marker:
 * `{ slotId, family, step, allowed, consumers }`, where `step` is the key of the
 * marker node in its definition (or null) and each consumer is
 * `{ id, kind }` with kind "child agent", "own step", "own sub-flow" or "not a flow".
 */
export function judgeFlow(product, doc, packName) {
  const definitions = flowDefinitions(doc);
  const out = [];
  for (const marker of product.readContextMarkers(doc)) {
    let definition = null;
    let step = null;
    for (const d of definitions) {
      const hit = Object.entries(d.$referenced_components).find(([, comp]) => comp === marker.node);
      if (hit) {
        definition = d;
        step = hit[0];
        break;
      }
    }
    const consumers = [];
    if (definition) {
      const edges = Array.isArray(definition.data_flow_connections) ? definition.data_flow_connections : [];
      const ids = [...new Set(edges.filter((e) => isPlainObject(e) && refOf(e.source_node) === step).map((e) => refOf(e.destination_node) ?? "<unreadable>"))].sort();
      const owner = ownerOf(definition, doc, packName);
      for (const id of ids) {
        const comp = definition.$referenced_components[id];
        let kind = "own step";
        if (isPlainObject(comp) && comp.component_type === "FlowNode") {
          if (!embedsFlow(comp, definition, doc)) kind = "not a flow";
          else kind = packageNameOf(comp) && owner && packageNameOf(comp) !== owner ? "child agent" : "own sub-flow";
        }
        consumers.push({ id, kind });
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
      for (const c of judgeFlow(product, parsed, name)) (c.allowed ? allowed : refused).push(describe(`${name}: ${e.rel}`, c));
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
