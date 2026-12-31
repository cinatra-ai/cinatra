// One flow of an agent's flow document (cinatra/oas.json) as a graph: its inputs,
// its start and end node, its ApiNodes with the text their placeholders stand
// in, and its data edges. The rules that need the graph read it from here: those
// of agent-flow-runtime.mjs and those that are still in the app
// (packages/agents/src/validate-oas-runtime-invariants.ts, cinatra#7021).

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
 *     sourceOutput: string,
 *     destinationNodeRef: string,
 *     destinationInput: string,
 *   }>,
 * }} FlowComponent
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
  yield* walkFlows(parsed, visited);
}

/**
 * @param {unknown} node
 * @param {Set<object>} visited
 * @returns {Generator<FlowComponent, void, unknown>}
 */
function* walkFlows(node, visited) {
  if (!isPlainObject(node)) return;
  if (visited.has(node)) return;
  visited.add(node);

  if (node.component_type === "Flow") {
    const flow = extractFlow(node);
    if (flow) yield flow;
  }

  // Descend into $referenced_components (where nested Flow components +
  // their own subflows live).
  const refs = node.$referenced_components;
  if (isPlainObject(refs)) {
    for (const value of Object.values(refs)) {
      yield* walkFlows(value, visited);
    }
  }

  // pyagentspec also allows a FlowNode component to embed a subflow
  // directly under a `subflow` field. Descend into that branch too —
  // catches nested-FlowNode cases that don't live under
  // $referenced_components.
  const subflow = node.subflow;
  if (isPlainObject(subflow)) {
    yield* walkFlows(subflow, visited);
  }
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {FlowComponent | null}
 */
export function extractFlow(raw) {
  // The findings show this name; nothing is compared with it.
  const flowId = shortened([raw.id, raw.name].find((name) => typeof name === "string") ?? "<unknown>");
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
  };
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {{ inputTitles: string[] } | null}
 */
function extractIoNode(raw) {
  const inputs = Array.isArray(raw.inputs) ? raw.inputs : [];
  const inputTitles = inputs
    .filter(isPlainObject)
    .map((i) => i.title)
    .filter((t) => typeof t === "string");
  return { inputTitles };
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
