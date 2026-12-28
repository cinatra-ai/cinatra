// The steps of a flow document that the run reads, and which of them call a
// model. The one reading of the product: packages/agents reads its flows with
// these functions (validate-oas-runtime-invariants.ts), and the shared check
// reads the flow of a package with them. Plain JavaScript, no disk, no network.

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * True for the bridge address itself and for every address that ends with it.
 *
 * @param {unknown} url
 * @returns {boolean}
 */
export function isLlmBridgeUrl(url) {
  return typeof url === "string" && url.endsWith("/api/llm-bridge");
}

/**
 * The url up to its first `?` or `#`, without trailing slashes. Plain index work, no pattern.
 *
 * @param {string} url
 * @returns {string}
 */
function urlPathOf(url) {
  const query = url.indexOf("?");
  const fragment = url.indexOf("#");
  let end = url.length;
  if (query !== -1) end = query;
  if (fragment !== -1 && fragment < end) end = fragment;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return url.slice(0, end);
}

/**
 * A model step is an ApiNode whose url PATH ends at the bridge route: the
 * predicate of the llm-bridge wiring scan in validate-agent-json, read on the url
 * without its query, fragment and trailing slash (WayFlow signs a step's call by
 * the url it requests, and the bridge answers it whatever follows the path).
 * `/api/llm-bridge?x=1`, `/api/llm-bridge#a` and `/api/llm-bridge/` are model
 * steps; an ordinary ApiNode such as `/api/llm-bridge/status` is not one.
 *
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
export function isModelBridgeApiNode(node) {
  return node.component_type === "ApiNode" && typeof node.url === "string" && isLlmBridgeUrl(urlPathOf(node.url));
}

/**
 * Every flow component of a flow document (an object with a string
 * `component_type`), nested subflows included. The walk follows only the
 * component links ($referenced_components, subflow, a ParallelFlowNode's
 * subflows), never a node's payload (data, metadata, inputs, outputs).
 *
 * @param {Record<string, unknown>} parsed
 * @param {(node: Record<string, unknown>, path: string, holder: string) => void} visit
 * @returns {void}
 */
export function walkFlowComponents(parsed, visit) {
  /** @param {unknown} node @param {string} path @param {string} holder */
  function go(node, path, holder) {
    if (!isPlainObject(node)) return;
    if (typeof node.component_type === "string") visit(node, path, holder);
    const refs = node.$referenced_components;
    if (isPlainObject(refs)) {
      for (const [k, v] of Object.entries(refs)) go(v, `${path}.$referenced_components.${k}`, `${path}.$referenced_components`);
    }
    // Subflow on a FlowNode
    if (isPlainObject(node.subflow)) go(node.subflow, `${path}.subflow`, `${path}.subflow`);
    // Supported parallel flows may inline Flow objects instead of referencing
    // them from $referenced_components. Keep their indexed paths in findings.
    if (node.component_type === "ParallelFlowNode" && Array.isArray(node.subflows)) {
      node.subflows.forEach((inlineFlow, index) => go(inlineFlow, `${path}.subflows[${index}]`, `${path}.subflows`));
    }
    // cinatra#6415: the runtime library's catch node holds the step it wraps under
    // `flow` (the loader's wrapping of an optional step); the loader's own key list
    // (_NESTING_KEYS) and NESTING_KEYS include it.
    if (node.component_type === "PluginCatchExceptionNode" && isPlainObject(node.flow)) go(node.flow, `${path}.flow`, `${path}.flow`);
  }
  go(parsed, "$", "$");
}

/**
 * A component the run reads as a step: where it sits (`path`), the path of the
 * holder it sits in ($referenced_components, subflow, subflows; "$" for the
 * root) and its identity at run time, its `id`. Steps that share an id are one
 * step to the run.
 *
 * @typedef {{ node: Record<string, unknown>, path: string, holder: string, id: string | null }} RunStep
 */

/**
 * cinatra#4897: the one traversal of the steps the run reads. The run decides
 * whether a step exists (hasApiNodeStep) and what tools it declares
 * (findStepToolDeclaration) over these components only, by their id; a model
 * step anywhere else is unknown to the run (step_tool_step_unknown).
 *
 * @param {unknown} document
 * @param {(step: RunStep) => void} visit
 * @returns {void}
 */
export function forEachRunStep(document, visit) {
  if (!isPlainObject(document)) return;
  walkFlowComponents(document, (node, path, holder) =>
    visit({ node, path, holder, id: typeof node.id === "string" && node.id !== "" ? node.id : null }),
  );
}
