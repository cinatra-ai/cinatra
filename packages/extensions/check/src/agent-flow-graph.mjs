// One flow of an agent's flow document (cinatra/oas.json) as a graph: its inputs,
// its start and end node, its ApiNodes with the text their placeholders stand
// in, and its data edges. The rules that need the graph read it from here: those
// of agent-flow-runtime.mjs and those that are still in the app
// (packages/agents/src/validate-oas-runtime-invariants.ts, cinatra#7021). It takes
// any document: a value of another type than expected is left out.

import { extractDefaultedTitles, extractStartStringList, resolveComponentRef } from "./agent-flow-inputs.mjs";

/** What `\s` takes in a regular expression of Python; that of JavaScript takes other signs. */
export const PYTHON_SPACE = String.raw`[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;

// pyagentspec's exact placeholder regex from
// `pyagentspec/templating.TEMPLATE_PLACEHOLDER_REGEXP`. Filtered
// placeholders (`{{ x | tojson }}`), dotted forms (`{{ obj.field }}`),
// and JS-ternaries (`{{ x ? a : b }}`) are intentionally INVISIBLE — the
// inferred placeholder set match must mirror pyagentspec exactly.
// Python counts the letters and digits of every script as `\w`, and its `\s` is
// not that of JavaScript: it has U+001C to U+001F and U+0085, and not U+FEFF.
const PLACEHOLDER_REGEX = new RegExp(`\\{\\{${PYTHON_SPACE}*([\\p{L}\\p{N}_]+)${PYTHON_SPACE}*\\}\\}`, "gu");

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
 * - `endNode`: see `EndStep`; one object for all flows that end with the same step.
 * - `endNodeShared`: whether the end step stands with a flow around this one.
 * - `url` of an ApiNode: null when absent/non-string — passthrough-route detection.
 * - `placeholderSourceText`: every text in which pyagentspec looks for the ApiNode's
 *   placeholders, as it stands, with a NUL between two texts.
 * - `listedNodes`: the names of the steps in the flow's `nodes`; null when it is no list.
 * - `tool`: the literal `data.tool` selection (null when absent/non-string/templated).
 * @typedef {{
 *   flowId: string,
 *   flowInputTitles: string[],
 *   flowInputDefaults: Set<string>,
 *   flowInputsDeclared: boolean,
 *   startNodeRef: string,
 *   startHidden: string[],
 *   endNodeRef: string,
 *   endNodeShared: boolean,
 *   endNode: EndStep | null,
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
 *   listedNodes: Set<string> | null,
 * }} FlowComponent
 */

/**
 * What an end step needs. `outputs`: its outputs and its inputs, each with its place;
 * pyagentspec takes the two as one list, and each needs a source. `needed`: those of them
 * without a default.
 * @typedef {{ outputs: Map<string, number>, needed: string[] }} EndStep
 */

/**
 * The components a flow can refer to: its own, then those of the flows around it.
 * `calls` keeps what was read of an ApiNode, so that many flows that list one read it once.
 * @typedef {{ own: Record<string, unknown>, around: ComponentScope | null, calls: Map<string, FlowComponent["apiNodes"][number]> }} ComponentScope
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
  const scope = isPlainObject(refs) ? { own: refs, around, calls: new Map() } : around;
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
  // The findings show this name; nothing is compared with it.
  const flowId = shortened([raw.id, raw.name].find((name) => typeof name === "string") ?? "<unknown>");
  const flowInputs = Array.isArray(raw.inputs) ? raw.inputs : [];
  const flowInputTitles = flowInputs
    .filter(isPlainObject)
    .map((i) => i.title)
    .filter((t) => typeof t === "string");
  const flowInputDefaults = extractDefaultedTitles(raw.inputs);

  const startNodeRef = nameOf(raw.start_node) ?? "start";
  const listedNodes = Array.isArray(raw.nodes) ? new Set(raw.nodes.flatMap(nameOfListedNode)) : null;
  const refs = isPlainObject(raw.$referenced_components)
    ? raw.$referenced_components
    : {};

  const startHidden = extractStartStringList(refs[startNodeRef], "hidden");

  /** @type {ComponentScope} */
  const components = { own: refs, around, calls: new Map() };
  const [endNodeRef, endNode] = endNodeOf(components, listedNodes) ?? ["end", null];

  const apiNodes = Object.entries(refs).flatMap(([id, value]) => (isApiNode(value) ? [extractApiNode(id, value)] : []));

  for (const node of apiNodes) components.calls.set(node.id, node);

  const dfesRaw = Array.isArray(raw.data_flow_connections)
    ? raw.data_flow_connections
    : [];
  const dfes = dfesRaw
    .map((entry) => {
      const name = nameOf(entry);
      return name === null ? entry : componentOf(components, name)?.component;
    })
    .filter(isPlainObject)
    .filter(
      (e) => e.component_type === "DataFlowEdge",
    )
    .map((e) => {
      const o = e;
      return {
        sourceNodeRef: nameOf(o.source_node) ?? "<unknown>",
        sourceNamed: nameOf(o.source_node) !== null,
        sourceOutput: typeof o.source_output === "string" ? o.source_output : "",
        destinationNodeRef: nameOf(o.destination_node) ?? "<unknown>",
        destinationInput:
          typeof o.destination_input === "string" ? o.destination_input : "",
      };
    });

  return {
    flowId,
    flowInputTitles,
    flowInputDefaults,
    flowInputsDeclared: Array.isArray(raw.inputs),
    startNodeRef,
    startHidden,
    endNodeRef,
    endNode: endNode && endStepOf(endNode),
    endNodeShared: endNode !== null && refs[endNodeRef] !== endNode,
    apiNodes,
    dfes,
    components,
    listedNodes,
  };
}

/**
 * The name that a reference to a step holds, or null. A bare id counts, as the
 * compile and the loader read it (`_component_ref_or_id` in docker/wayflow/agent_loader.py).
 * @param {unknown} value
 * @returns {string | null}
 */
function nameOf(value) {
  return typeof value === "string" ? value : resolveComponentRef(value);
}

/**
 * The name under which an entry of a flow's `nodes` stands there: its reference, or
 * the id of a step that is written in place.
 * @param {unknown} entry
 * @returns {string[]}
 */
function nameOfListedNode(entry) {
  const name = nameOf(entry) ?? (isPlainObject(entry) ? entry.id : null);
  return typeof name === "string" ? [name] : [];
}

/** Jinja identifier the loader shim is willing to fold into a synthesized
 *  `message_template` — byte-identical to `_GATE_INPUT_TITLE_RE` in
 *  `docker/wayflow/agent_loader.py`. */
export const GATE_INPUT_TITLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Python truthiness for a JSON value, because the loader shim's
 *  "already templated?" test is `bool(obj.get("message_template"))`. A falsy
 *  value there is OVERWRITTEN by the synthesized template (so the gate mounts);
 *  only a truthy one makes the shim skip the node. Mirroring JS truthiness
 *  instead would red `[]` / `{}`, which Python treats as falsy. */
/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPythonTruthy(value) {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

/**
 * Whether the loader makes this InputMessageNode a PluginInputMessageNode before
 * pyagentspec reads it (`_reconcile_input_message_gates` in docker/wayflow/agent_loader.py).
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
function becomesPluginGate(node) {
  if (!Array.isArray(node.inputs) || node.inputs.length === 0 || isPythonTruthy(node.message_template)) return false;
  const titles = titlesOf(node.inputs);
  return (
    titles.length === node.inputs.length &&
    new Set(titles).size === titles.length &&
    titles.every((title) => GATE_INPUT_TITLE_RE.test(title))
  );
}

/**
 * The outputs that a step of each type has when it declares none
 * (`_get_inferred_outputs` of the type). A type that is not listed has them from the
 * flow, the agent or the tool it holds, or from its other settings.
 * @type {Map<unknown, (node: Record<string, unknown>) => string[]>}
 */
const DEFAULT_OUTPUTS = new Map([
  ["StartNode", (node) => titlesOf(node.inputs)],
  ["ApiNode", () => ["response"]],
  ["LlmNode", () => ["generated_text"]],
  ["InputMessageNode", (node) => [becomesPluginGate(node) ? "user_provided_input" : "user_input"]],
  ["OutputMessageNode", () => []],
  ["BranchingNode", () => []],
]);

/**
 * What the source of a data edge is. `outputs` is absent when the step does not say
 * them itself. A step that declares a list of outputs has these and no other, an
 * empty list too.
 * @typedef {{ kind: "missing" | "no-step" | "not-listed" | "end-step" } | { kind: "step", outputs?: Set<string> }} EdgeSource
 */

/**
 * The component that a data edge of this flow names as its source, as pyagentspec
 * takes it: a step that the flow lists in its nodes.
 * @param {FlowComponent} flow
 * @param {string} name
 * @returns {EdgeSource}
 */
function edgeSourceOf(flow, name) {
  const node = componentOf(flow.components, name)?.component;
  if (!node) return { kind: "missing" };
  // The name of every type of step ends so, and that of no other component.
  if (typeof node.component_type !== "string" || !node.component_type.endsWith("Node")) return { kind: "no-step" };
  if (flow.listedNodes && !flow.listedNodes.has(name)) return { kind: "not-listed" };
  // The flow is over when it runs, so no step gets a value from it.
  if (node.component_type === "EndNode") return { kind: "end-step" };
  return { kind: "step", outputs: outputsOf(node) };
}

// Many flows can name one step of a flow around them, so what is read of a step is kept.
/** @type {WeakMap<object, Set<string> | undefined>} */
const outputsOfSteps = new WeakMap();
/** @type {WeakMap<object, EndStep>} */
const endSteps = new WeakMap();

/**
 * @param {Record<string, unknown>} node
 * @returns {Set<string> | undefined}
 */
function outputsOf(node) {
  if (!outputsOfSteps.has(node)) {
    const titles = outputTitlesOf(node);
    outputsOfSteps.set(node, titles && new Set(titles));
  }
  return outputsOfSteps.get(node);
}

/**
 * @param {Record<string, unknown>} node
 * @returns {EndStep}
 */
function endStepOf(node) {
  let step = endSteps.get(node);
  if (!step) {
    const titles = [...new Set([...titlesOf(node.outputs), ...titlesOf(node.inputs)])];
    const defaulted = new Set([...extractDefaultedTitles(node.inputs), ...extractDefaultedTitles(node.outputs)]);
    step = { outputs: new Map(titles.map((title, place) => [title, place])), needed: titles.filter((title) => !defaulted.has(title)) };
    endSteps.set(node, step);
  }
  return step;
}

/**
 * A reader of the data edges of this flow. For an edge whose source does not give the
 * output that it names, it says why; the flow service does not load a flow with one such
 * edge, also when the input has a default or another edge. Undefined for a sound edge,
 * and for one whose source is written in place.
 * @param {FlowComponent} flow
 * @returns {(edge: FlowComponent["dfes"][number]) => { why: string, cure: string } | undefined}
 */
export function brokenEdgeReaderOf(flow) {
  /** @type {Map<string, EdgeSource>} */
  const sources = new Map();
  return (edge) => {
    if (!edge.sourceNamed) return undefined;
    const source = sources.get(edge.sourceNodeRef) ?? edgeSourceOf(flow, edge.sourceNodeRef);
    sources.set(edge.sourceNodeRef, source);
    const name = shortened(edge.sourceNodeRef);
    if (source.kind === "step") {
      if (!source.outputs || source.outputs.has(edge.sourceOutput)) return undefined;
      return {
        why: `"${name}" has no output of that name`,
        cure:
          `Either name an output that the source node has in source_output, or declare ` +
          `"${shortened(edge.sourceOutput)}" in the outputs[] of the source node if it produces that value. ` +
          `An ApiNode without outputs[] has the one output "response".`,
      };
    }
    const why = {
      missing: `the flow has no component "${name}"`,
      "no-step": `"${name}" is not a step`,
      "not-listed": `the flow does not list "${name}" in its nodes[]`,
      "end-step": `"${name}" is an end step, which gives no value to another step`,
    }[source.kind];
    return { why, cure: `Point source_node at a step in the nodes[] of the flow that produces the value.` };
  };
}

/**
 * The inputs of this flow; a flow that declares none has those of its start step.
 * @param {FlowComponent} flow
 * @returns {Set<string>}
 */
export function flowInputsOf(flow) {
  return flow.flowInputsDeclared ? new Set(flow.flowInputTitles) : startOutputsOf(flow);
}

/**
 * The outputs of a step: those it declares, else those its type has by default;
 * undefined when it does not say them itself. The outputs of a start step are its
 * inputs: pyagentspec refuses one that declares two different lists.
 * @param {Record<string, unknown>} node
 * @returns {string[] | undefined}
 */
function outputTitlesOf(node) {
  if (!Array.isArray(node.outputs)) return DEFAULT_OUTPUTS.get(node.component_type)?.(node);
  const declared = titlesOf(node.outputs);
  if (node.component_type !== "StartNode" || !Array.isArray(node.inputs)) return declared;
  const inputs = new Set(titlesOf(node.inputs));
  return declared.filter((title) => inputs.has(title));
}

/** @type {Set<string>} */
const NONE = new Set();

/**
 * What the start step of this flow gives to its other steps; nothing when the flow
 * names no StartNode that it lists.
 * @param {FlowComponent} flow
 * @returns {Set<string>}
 */
export function startOutputsOf(flow) {
  if (componentOf(flow.components, flow.startNodeRef)?.component.component_type !== "StartNode") return new Set();
  const source = edgeSourceOf(flow, flow.startNodeRef);
  return (source.kind === "step" && source.outputs) || NONE;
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
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isApiNode(value) {
  return isPlainObject(value) && value.component_type === "ApiNode";
}

/**
 * @param {string} id
 * @param {Record<string, unknown>} apiNode
 * @returns {FlowComponent["apiNodes"][number]}
 */
function extractApiNode(id, apiNode) {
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
  return {
    id,
    inputTitles,
    inputDefaults,
    inputsExplicit,
    placeholderSourceText: serializeApiNodePlaceholderSources(apiNode),
    url,
    tool,
  };
}

/**
 * The component of this name that a flow refers to: its own, else that of the nearest
 * flow around it.
 * @param {ComponentScope} components
 * @param {string} name
 * @returns {{ component: Record<string, unknown>, scope: ComponentScope } | undefined}
 */
function componentOf(components, name) {
  for (let scope = /** @type {ComponentScope | null} */ (components); scope !== null; scope = scope.around) {
    const value = Object.hasOwn(scope.own, name) ? scope.own[name] : undefined;
    if (isPlainObject(value)) return { component: value, scope };
  }
  return undefined;
}

/**
 * The calls that this flow runs: the ApiNodes that it lists in its `nodes`, also one
 * that stands with a flow around it. All its own ApiNodes when `nodes` is no list.
 * @param {FlowComponent} flow
 * @returns {FlowComponent["apiNodes"]}
 */
export function listedCallsOf(flow) {
  if (!flow.listedNodes) return flow.apiNodes;
  return [...flow.listedNodes].flatMap((name) => {
    const found = componentOf(flow.components, name);
    if (!found || !isApiNode(found.component)) return [];
    const { calls } = found.scope;
    const call = calls.get(name) ?? extractApiNode(name, found.component);
    calls.set(name, call);
    return [call];
  });
}

/**
 * The end step of a flow with its name: the first that the flow lists in its nodes, also
 * one that stands with a flow around it. When it lists none, the first of its own.
 * @param {ComponentScope} components
 * @param {Set<string> | null} listedNodes
 * @returns {[string, Record<string, unknown>] | undefined}
 */
function endNodeOf(components, listedNodes) {
  for (const name of [...(listedNodes ?? []), ...Object.keys(components.own)]) {
    const node = componentOf(components, name)?.component;
    if (node?.component_type === "EndNode") return [name, node];
  }
  return undefined;
}

/**
 * @param {Record<string, unknown>} apiNode
 * @returns {string}
 */
function serializeApiNodePlaceholderSources(apiNode) {
  // pyagentspec reads each text by itself, the keys of an object too
  // (`get_placeholders_from_json_object`). A NUL can stand in no placeholder, so
  // none is read across two texts.
  /** @type {string[]} */
  const texts = [];
  /** @type {(value: unknown) => void} */
  const collect = (value) => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (isPlainObject(value)) {
      for (const [key, held] of Object.entries(value)) {
        texts.push(key);
        collect(held);
      }
    }
  };
  for (const key of APINODE_PLACEHOLDER_SOURCES) collect(apiNode[key]);
  return texts.join("\0");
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
    // The loader reads the form without spaces only; `{{ TOPIC }}` is an input.
    if (m[0] === `{{${name}}}` && ENV_VAR_PLACEHOLDER.test(name)) continue;
    result.add(name);
  }
  return result;
}

/**
 * A long place or name with its middle left out: a document can have many faults below
 * one long key, and each finding names its place.
 * @param {string} text
 * @returns {string}
 */
export function shortened(text) {
  return text.length <= 500 ? text : `${text.slice(0, 250)}…${text.slice(-249)}`;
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
