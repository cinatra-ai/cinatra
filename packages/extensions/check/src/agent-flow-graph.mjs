// One flow of an agent's flow document (cinatra/oas.json) as a graph: its inputs,
// its start and end node, its ApiNodes with the text their placeholders stand
// in, and its data edges. The rules that need the graph read it from here: those
// of agent-flow-runtime.mjs and those that are still in the app
// (packages/agents/src/validate-oas-runtime-invariants.ts, cinatra#7021). It takes
// any document: a value of another type than expected is left out.

import { extractDefaultedTitles, extractStartStringList, resolveComponentRef } from "./agent-flow-inputs.mjs";

// pyagentspec's exact placeholder regex from
// `pyagentspec/templating.TEMPLATE_PLACEHOLDER_REGEXP`. Filtered
// placeholders (`{{ x | tojson }}`), dotted forms (`{{ obj.field }}`),
// and JS-ternaries (`{{ x ? a : b }}`) are intentionally INVISIBLE — the
// inferred placeholder set match must mirror pyagentspec exactly.
const PLACEHOLDER_REGEX = /\{\{\s*(\w+)\s*\}\}/g;

// `docker/wayflow/agent_loader.py::_substitute_placeholders` fills
// `{{CINATRA_BASE_URL}}` BEFORE pyagentspec sees the OAS and refuses any other
// `{{UPPER_CASE}}` name (cinatra#5062; OAS-RUNTIME-017 refuses those here).
// Any all-caps identifier matching this regex is therefore not treated as a
// flow input descriptor. Identifier syntax: starts with uppercase letter or
// underscore; remaining chars are uppercase letters, digits, or underscore
// (matches the regex in agent_loader.py).
const ENV_VAR_PLACEHOLDER = /^[A-Z_][A-Z0-9_]*$/;

// Strings sourced from these ApiNode fields produce pyagentspec's inferred
// placeholder set. Mirrors `ApiNode._get_inferred_inputs()` in the upstream
// implementation.
const APINODE_PLACEHOLDER_SOURCES = [
  "url",
  "http_method",
  "api_spec_uri",
  "data",
  "query_params",
  "headers",
];

// ---------------------------------------------------------------------------
// Graph extraction — builds a normalized view of one Flow component
// (the top-level Flow, plus any subflows nested under $referenced_components).
// ---------------------------------------------------------------------------

/**
 * - `flowInputDefaults`: titles of the Flow inputs that declare an explicit
 *   `default`. The RUNTIME accepts a start message without these; every other
 *   declared input must arrive in the message or `start_conversation` refuses
 *   (OAS-RUNTIME-014).
 * - `startHidden`: the StartNode's `metadata.cinatra.hidden` — the fields the
 *   compiler marks `x-hidden` and the setup form never renders
 *   (`oas-compiler.ts` step 7).
 * - `url` of an ApiNode: null when absent/non-string — passthrough-route detection.
 * - `tool`: the literal `data.tool` selection (null when absent/non-string/templated).
 * @typedef {{
 *   flowId: string,
 *   flowInputTitles: string[],
 *   flowInputDefaults: Set<string>,
 *   startNodeRef: string,
 *   startNode: { inputTitles: string[] } | null,
 *   startHidden: string[],
 *   endNodeRef: string,
 *   endNode: { outputTitles: string[] } | null,
 *   apiNodes: Array<{
 *     id: string,
 *     inputTitles: string[],
 *     inputDefaults: Map<string, unknown>,
 *     inputsExplicit: boolean,
 *     placeholderSourceText: string,
 *     url: string | null,
 *     tool: string | null,
 *   }>,
 *   dfes: Array<{
 *     sourceNodeRef: string,
 *     sourceNamed: boolean,
 *     sourceOutput: string,
 *     destinationNodeRef: string,
 *     destinationInput: string,
 *   }>,
 *   components: ComponentScope,
 * }} FlowComponent
 */

/**
 * The components a flow can refer to: its own, then those of the flows around it.
 * @typedef {{ own: Record<string, unknown>, around: ComponentScope | null }} ComponentScope
 */

/**
 * @param {Record<string, unknown>} parsed
 * @returns {Generator<FlowComponent, void, unknown>}
 */
export function* iterFlowComponents(parsed) {
  // Recursive subflow traversal. Walk the tree of Flow components rooted
  // at `parsed`, yielding every Flow at every depth.
  // A `visited` set protects against `$referenced_components` cycles
  // (`$component_ref` can in principle point at a Flow that already
  // appeared higher in the tree).
  /** @type {Set<object>} */
  const visited = new Set();
  yield* walkFlows(parsed, visited, null);
}

/**
 * @param {unknown} node
 * @param {Set<object>} visited
 * @param {ComponentScope | null} around
 * @returns {Generator<FlowComponent, void, unknown>}
 */
function* walkFlows(node, visited, around) {
  if (!isPlainObject(node)) return;
  if (visited.has(node)) return;
  visited.add(node);

  if (node.component_type === "Flow") {
    const flow = extractFlow(node, around);
    if (flow) yield flow;
  }

  // Descend into $referenced_components (where nested Flow components +
  // their own subflows live).
  const refs = node.$referenced_components;
  const scope = isPlainObject(refs) ? { own: refs, around } : around;
  if (isPlainObject(refs)) {
    for (const value of Object.values(refs)) {
      yield* walkFlows(value, visited, scope);
    }
  }

  // pyagentspec also allows a FlowNode component to embed a subflow
  // directly under a `subflow` field. Descend into that branch too —
  // catches nested-FlowNode cases that don't live under
  // $referenced_components.
  const subflow = node.subflow;
  if (isPlainObject(subflow)) {
    yield* walkFlows(subflow, visited, scope);
  }
}

/**
 * @param {Record<string, unknown>} raw
 * @param {ComponentScope | null} [around] - the components of the flows around this one
 * @returns {FlowComponent | null}
 */
export function extractFlow(raw, around = null) {
  const flowId = [raw.id, raw.name].find((name) => typeof name === "string") ?? "<unknown>";
  const flowInputs = Array.isArray(raw.inputs) ? raw.inputs : [];
  const flowInputTitles = flowInputs
    .filter(isPlainObject)
    .map((i) => i.title)
    .filter((t) => typeof t === "string");
  const flowInputDefaults = extractDefaultedTitles(raw.inputs);

  const startNodeRef = resolveComponentRef(raw.start_node) ?? "start";
  const endNodes = listEndNodes(raw);
  const endNodeRef = endNodes[0]?.id ?? "end";

  const refs = isPlainObject(raw.$referenced_components)
    ? raw.$referenced_components
    : {};

  const startNode = isPlainObject(refs[startNodeRef])
    ? extractIoNode(refs[startNodeRef])
    : null;
  const startHidden = extractStartStringList(refs[startNodeRef], "hidden");
  const endNode = endNodes[0] ?? null;

  /** @type {FlowComponent["apiNodes"]} */
  const apiNodes = [];
  for (const [id, value] of Object.entries(refs)) {
    if (!isPlainObject(value)) continue;
    if (value.component_type !== "ApiNode") continue;
    const apiNode = value;
    // pyagentspec auto-infers placeholder names as string-typed inputs when
    // the `inputs` field is ABSENT from the OAS. Parity (OAS-RUNTIME-001)
    // applies only when `inputs` is explicitly declared as an array — even
    // an empty `inputs: []` is an explicit assertion. See email-outreach
    // context_setup for the canonical "no inputs[]" reference.
    const inputsField = apiNode.inputs;
    const inputsExplicit = Array.isArray(inputsField);
    /** @type {string[]} */
    const inputTitles = [];
    /** @type {Map<string, unknown>} */
    const inputDefaults = new Map();
    if (inputsExplicit) {
      for (const raw of inputsField) {
        if (!isPlainObject(raw)) continue;
        const desc = raw;
        if (typeof desc.title !== "string") continue;
        inputTitles.push(desc.title);
        if ("default" in desc) inputDefaults.set(desc.title, desc.default);
      }
    }
    const url = typeof apiNode.url === "string" ? apiNode.url : null;
    const dataBlock = isPlainObject(apiNode.data) ? apiNode.data : null;
    const tool =
      dataBlock !== null && typeof dataBlock.tool === "string" ? dataBlock.tool : null;
    apiNodes.push({
      id,
      inputTitles,
      inputDefaults,
      inputsExplicit,
      placeholderSourceText: serializeApiNodePlaceholderSources(apiNode),
      url,
      tool,
    });
  }

  const dfesRaw = Array.isArray(raw.data_flow_connections)
    ? raw.data_flow_connections
    : [];
  const dfes = dfesRaw
    .filter(isPlainObject)
    .filter(
      (e) => e.component_type === "DataFlowEdge",
    )
    .map((e) => {
      const o = e;
      return {
        sourceNodeRef: resolveComponentRef(o.source_node) ?? "<unknown>",
        sourceNamed: resolveComponentRef(o.source_node) !== null,
        sourceOutput: typeof o.source_output === "string" ? o.source_output : "",
        destinationNodeRef:
          resolveComponentRef(o.destination_node) ?? "<unknown>",
        destinationInput:
          typeof o.destination_input === "string" ? o.destination_input : "",
      };
    });

  return {
    flowId,
    flowInputTitles,
    flowInputDefaults,
    startNodeRef,
    startNode,
    startHidden,
    endNodeRef,
    endNode: endNode
      ? { outputTitles: endNode.outputs.map((o) => o.title) }
      : null,
    apiNodes,
    dfes,
    components: { own: refs, around },
  };
}

/**
 * The outputs that a step of this type has when it declares none. An InputMessageNode
 * has one of two: the loader makes one with inputs a PluginInputMessageNode
 * (`_reconcile_input_message_gates` in docker/wayflow/agent_loader.py), whose output
 * has the second name.
 * @type {Map<unknown, string[]>}
 */
const DEFAULT_OUTPUTS = new Map([
  ["ApiNode", ["response"]],
  ["BranchingNode", []],
  ["InputMessageNode", ["user_input", "user_provided_input"]],
  ["LlmNode", ["generated_text"]],
  ["OutputMessageNode", []],
]);

/**
 * The names of the outputs that the component with this name has when pyagentspec
 * loads the flow (`_get_inferred_outputs` of each node type). Null when no component
 * has the name. Undefined when the document alone does not say it here: a step that
 * declares no outputs and takes them from the flow, the agent or the tool it holds,
 * or a step of a type that is not known here.
 * @param {ComponentScope | null} components
 * @param {string} name
 * @returns {Set<string> | null | undefined}
 */
export function outputTitlesOf(components, name) {
  for (let scope = components; scope !== null; scope = scope.around) {
    const node = Object.hasOwn(scope.own, name) ? scope.own[name] : undefined;
    if (!isPlainObject(node)) continue;
    const type = node.component_type;
    const declared = Array.isArray(node.outputs) ? titlesOf(node.outputs) : undefined;
    if (declared !== undefined && (declared.length > 0 || type === "ApiNode")) return new Set(declared);
    if (type === "StartNode") return new Set(titlesOf(node.inputs));
    const byDefault = DEFAULT_OUTPUTS.get(type);
    return byDefault && new Set(byDefault);
  }
  return null;
}

/**
 * @param {unknown} properties
 * @returns {string[]}
 */
function titlesOf(properties) {
  if (!Array.isArray(properties)) return [];
  return properties
    .filter(isPlainObject)
    .map((property) => property.title)
    .filter((title) => typeof title === "string");
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {{ inputTitles: string[] } | null}
 */
function extractIoNode(raw) {
  return { inputTitles: titlesOf(raw.inputs) };
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {Array<{ id: string, outputs: Array<{ title: string }> }>}
 */
function listEndNodes(raw) {
  const refs = isPlainObject(raw.$referenced_components)
    ? raw.$referenced_components
    : {};
  /** @type {Array<{ id: string, outputs: Array<{ title: string }> }>} */
  const result = [];
  for (const [id, value] of Object.entries(refs)) {
    if (!isPlainObject(value)) continue;
    const v = value;
    if (v.component_type !== "EndNode") continue;
    const outputs = Array.isArray(v.outputs) ? v.outputs : [];
    const outputTitles = outputs
      .filter(isPlainObject)
      .map((o) => o.title)
      .filter((t) => typeof t === "string")
      .map((t) => ({ title: t }));
    result.push({ id, outputs: outputTitles });
  }
  return result;
}

/**
 * @param {Record<string, unknown>} apiNode
 * @returns {string}
 */
function serializeApiNodePlaceholderSources(apiNode) {
  /** @type {string[]} */
  const parts = [];
  for (const key of APINODE_PLACEHOLDER_SOURCES) {
    const value = apiNode[key];
    if (value === undefined) continue;
    // Serialize JSON so nested fields like `data.user` and `headers["X-Foo"]`
    // contribute their string values. pyagentspec walks the same nested
    // structures; JSON.stringify gives a stable text representation that
    // catches every placeholder regardless of nesting depth.
    parts.push(JSON.stringify(value));
  }
  return parts.join("\n");
}

/**
 * @param {string} text
 * @returns {Set<string>}
 */
export function inferPlaceholderSet(text) {
  /** @type {Set<string>} */
  const result = new Set();
  PLACEHOLDER_REGEX.lastIndex = 0;
  /** @type {RegExpExecArray | null} */
  let m;
  while ((m = PLACEHOLDER_REGEX.exec(text)) !== null) {
    const name = m[1];
    if (!name) continue;
    // Env-var placeholders (`{{CINATRA_BASE_URL}}`, `{{SOME_ENV}}`) are
    // substituted by agent_loader.py BEFORE pyagentspec sees the OAS,
    // so they must NOT be treated as flow input descriptors.
    if (ENV_VAR_PLACEHOLDER.test(name)) continue;
    result.add(name);
  }
  return result;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Visit every plain-object node in the tree (component-shaped or not), with its
 * `$`-rooted path. Used by the riskClass scan, which must find riskClass on a
 * node at any depth. Cycle-safe via a visited set (`$component_ref` graphs can
 * in principle revisit an object).
 * @param {Record<string, unknown>} root
 * @param {(node: Record<string, unknown>, path: string) => void} visit
 */
export function walkComponentObjects(root, visit) {
  /** @type {Set<object>} */
  const seen = new Set();
  /** @type {(value: unknown, path: string) => void} */
  function go(value, path) {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) go(value[i], `${path}[${i}]`);
      return;
    }
    if (!isPlainObject(value)) return;
    if (seen.has(value)) return;
    seen.add(value);
    visit(value, path);
    for (const [k, v] of Object.entries(value)) go(v, `${path}.${k}`);
  }
  go(root, "$");
}
