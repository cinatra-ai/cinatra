// The passthrough steps of a flow, as the core/extension border check reads them (cinatra#5354):
// which components of a flow are steps, which of them call the passthrough route, and how a step's
// `data` is read. The border check's own reader; the pin-advance host-tool check keeps its own.

const PASSTHROUGH_PATH = "/api/agents/passthrough";

/**
 * The URL up to its first `?` or `#`, without trailing slashes: the reading the
 * validator applies to the model bridge route (urlPathOf in
 * packages/agents/src/validate-oas-runtime-invariants.ts). Plain index work.
 */
function urlPathOf(url) {
  const query = url.indexOf("?");
  const fragment = url.indexOf("#");
  let end = url.length;
  if (query !== -1) end = query;
  if (fragment !== -1 && fragment < end) end = fragment;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

/**
 * A step calls the passthrough when its URL's path, without the query, the
 * fragment and the trailing slashes, ends at the route path. The base before
 * the path (the `{{CINATRA_BASE_URL}}` template, an absolute address, or none)
 * is not read. A route whose path only continues past the route path
 * (`/api/agents/passthrough/status`, `/api/agents/passthrough-other`) is another
 * route, and so is a URL that names the route path only inside its query.
 */
export function isPassthroughUrl(url) {
  return typeof url === "string" && urlPathOf(url.trim()).endsWith(PASSTHROUGH_PATH);
}

/**
 * A step's `data` block as the product reads it (collectArtifactMaterializeNodesFromOasDocument
 * in packages/agents/src/artifact-binding.ts): an object as it is, a string that
 * parses once to a JSON object as that object, anything else is no object.
 */
export function readStepData(data) {
  if (data && typeof data === "object" && !Array.isArray(data)) return { data };
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { data: parsed };
    } catch {
      // not JSON: handled as text below
    }
    return { data: null, text: true };
  }
  return { data: null, text: false };
}

/** isPlainObject of packages/agents/src/validate-oas-runtime-invariants.ts. */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * Every flow component of a flow document (an object with a string `component_type`), nested
 * subflows included, in the product's order. A mirror of walkFlowComponents in
 * packages/agents/src/validate-oas-runtime-invariants.ts (the walk under forEachRunStep, the one
 * traversal of the steps the run reads): it follows only the component links (`$referenced_components`,
 * a node's `subflow`, a ParallelFlowNode's `subflows`), never a node's payload (`data`, `metadata`,
 * `inputs`, `outputs`), so an object that merely looks like a step inside a payload is not one. A
 * script cannot import that TypeScript function; the border test compares the two on the same flows.
 */
export function flowComponents(document) {
  const out = [];
  const go = (node) => {
    if (!isPlainObject(node)) return;
    if (typeof node.component_type === "string") out.push(node);
    const refs = node.$referenced_components;
    if (isPlainObject(refs)) for (const v of Object.values(refs)) go(v);
    if (isPlainObject(node.subflow)) go(node.subflow);
    if (node.component_type === "ParallelFlowNode" && Array.isArray(node.subflows)) for (const f of node.subflows) go(f);
  };
  go(document);
  return out;
}

/**
 * Every passthrough ApiNode among a flow's components (flowComponents) with its `data` as the
 * product reads it (readStepData): `{ nodeId, data }`; `{ nodeId, data: null, unreadable }` when
 * `data` is text that is not a JSON object; `{ nodeId, data: null }` when there is no `data` object
 * or text. The border check reads the shape values of the flows with it (cinatra#5354).
 */
export function collectPassthroughSteps(flow) {
  const steps = [];
  for (const node of flowComponents(flow)) {
    if (node.component_type !== "ApiNode" || !isPassthroughUrl(node.url)) continue;
    const nodeId = typeof node.id === "string" && node.id ? node.id : String(node.name ?? "(no id)");
    const reading = readStepData(node.data);
    if (reading.data) steps.push({ nodeId, data: reading.data });
    else if (reading.text) steps.push({ nodeId, data: null, unreadable: "data is text that is not a JSON object" });
    else steps.push({ nodeId, data: null });
  }
  return steps;
}
