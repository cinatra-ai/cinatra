// The passthrough steps of a flow, as the core/extension border check reads them (cinatra#5354):
// which components of a flow are steps, which of them call the passthrough route, and how a step's
// `data` is read. The border check's own reader; the pin-advance host-tool check keeps its own.

/**
 * The one URL form the product counts as a call to the host's passthrough route: the exact string
 * `{{CINATRA_BASE_URL}}/api/agents/passthrough`, compared whole (PUBLISH_CALL_ROUTES and
 * checkPublishingCallRoutes in packages/agents/src/oas-compiler.ts:1754-1790: "Only the exact
 * template form counts: the loader sends the run's token and the step's signature only to the
 * CINATRA_BASE_URL host"). Any other URL (another origin, a relative path, a trailing slash, a query,
 * another case) is not counted: the product treats it as a call WayFlow makes itself, outside the
 * host route's checks.
 */
export const HOST_PASSTHROUGH_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

/** True when a step's `url` is the host's passthrough route, by the product's exact comparison. */
export function isPassthroughUrl(url) {
  return url === HOST_PASSTHROUGH_URL;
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
 * product reads it (readStepData): `{ nodeId, data }`, with `data: null` when there is no `data`
 * object, or a `data` text that is not a JSON object before rendering. The border check reads the
 * shape values of the flows with it (cinatra#5354).
 */
export function collectPassthroughSteps(flow) {
  const steps = [];
  for (const node of flowComponents(flow)) {
    if (node.component_type !== "ApiNode" || !isPassthroughUrl(node.url)) continue;
    const nodeId = typeof node.id === "string" && node.id ? node.id : String(node.name ?? "(no id)");
    const reading = readStepData(node.data);
    // A `data` text that is not a JSON object before WayFlow renders its templates can name a shape
    // only after rendering; it is skipped (a stated limit), never failed, so fine work is not refused.
    steps.push({ nodeId, data: reading.data });
  }
  return steps;
}
