// The rules an agent's flow document (cinatra/oas.json) must pass to install,
// and the one walk over the components of a flow. The app's compile and install
// roads, the CI gate and the check of a file list read them from here
// (cinatra#7020). Each function takes the parsed document and reads nothing else.

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The keys through which a component holds other components (Agent Spec: a
 * flow's start node, nodes and edges with their end nodes, an AgentNode's agent,
 * an agent's tools and toolboxes, a FlowNode's subflow, a ParallelFlowNode's
 * subflows, a ToolNode's tool, a tool's flow, a multi-agent pattern's agents)
 * and `$referenced_components`. Every other key is payload.
 */
export const NESTING_KEYS = Object.freeze(/** @type {const} */ ([
  "$referenced_components",
  "start_node",
  "nodes",
  "control_flow_connections",
  "data_flow_connections",
  "from_node",
  "to_node",
  "source_node",
  "destination_node",
  "subflow",
  "subflows",
  "flow",
  "agent",
  "agents",
  "tools",
  "toolboxes",
  "tool",
  "workers",
  "group_manager",
  "first_agent",
  "relationships",
]));

/**
 * Every object a flow document holds through the nesting keys, with where it is written and its holder; a
 * `$referenced_components` entry also gets its name. A node's payload (data, metadata, headers, ...) is never
 * entered, so an object that only looks like a component inside it is not visited. `keys`: the keys to follow
 * instead, for a reader that takes in more places.
 * @param {unknown} document
 * @param {(value: Record<string, unknown>, path: string, holder: string, refName?: string) => void} visit
 * @param {readonly string[]} [keys]
 * @returns {void}
 */
export function forEachNestedObject(document, visit, keys = NESTING_KEYS) {
  /** @type {(value: unknown, path: string, holder: string, refName?: string) => void} */
  function collect(value, path, holder, refName) {
    if (Array.isArray(value)) {
      value.forEach((v, i) => collect(v, `${path}[${i}]`, holder));
      return;
    }
    if (!isPlainObject(value)) return;
    visit(value, path, holder, refName);
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const child = value[key];
      const childPath = `${path}.${key}`;
      if (key === "$referenced_components") {
        if (isPlainObject(child)) {
          for (const [name, entry] of Object.entries(child)) collect(entry, `${childPath}.${name}`, childPath, name);
        }
      } else {
        collect(child, childPath, childPath);
      }
    }
  }
  collect(document, "$", "$");
}

/**
 * A component the run reads as a step: where it sits, its holder and its identity.
 * `holder` is the path of the holder the step sits in ($referenced_components, subflow, subflows), "$" for
 * the root. `id` is the step's identity at run time; steps that share an id are one step to the run.
 * @typedef {{ node: Record<string, unknown>, path: string, holder: string, id: string | null }} RunStep
 */

/**
 * cinatra#4897: the one traversal of the steps the run reads. The run decides
 * whether a step exists (hasApiNodeStep) and what tools it declares
 * (findStepToolDeclaration) over these components only, by their id; a model
 * step anywhere else is unknown to the run (step_tool_step_unknown).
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

/**
 * Every flow component of a flow document (an object with a string
 * `component_type`), nested subflows included. The walk follows only the
 * component links ($referenced_components, subflow, a ParallelFlowNode's
 * subflows), never a node's payload (data, metadata, inputs, outputs).
 * @param {Record<string, unknown>} parsed
 * @param {(node: Record<string, unknown>, path: string, holder: string) => void} visit
 * @returns {void}
 */
export function walkFlowComponents(parsed, visit) {
  /** @type {(node: unknown, path: string, holder: string) => void} */
  function go(node, path, holder) {
    if (!isPlainObject(node)) return;
    const o = node;
    if (typeof o.component_type === "string") {
      visit(o, path, holder);
    }
    const refs = o.$referenced_components;
    if (isPlainObject(refs)) {
      for (const [k, v] of Object.entries(refs)) {
        go(v, `${path}.$referenced_components.${k}`, `${path}.$referenced_components`);
      }
    }
    // Subflow on a FlowNode
    const subflow = o.subflow;
    if (isPlainObject(subflow)) {
      go(subflow, `${path}.subflow`, `${path}.subflow`);
    }
    // Supported parallel flows may inline Flow objects instead of referencing
    // them from $referenced_components. Keep their indexed paths in findings.
    if (o.component_type === "ParallelFlowNode" && Array.isArray(o.subflows)) {
      o.subflows.forEach((inlineFlow, index) => {
        go(inlineFlow, `${path}.subflows[${index}]`, `${path}.subflows`);
      });
    }
    // cinatra#6415: the runtime library's catch node holds the step it wraps under
    // `flow` (the loader's wrapping of an optional step); the loader's own key list
    // (_NESTING_KEYS) and NESTING_KEYS include it.
    if (o.component_type === "PluginCatchExceptionNode" && isPlainObject(o.flow)) {
      go(o.flow, `${path}.flow`, `${path}.flow`);
    }
  }
  go(parsed, "$", "$");
}

/**
 * A url that ends at the app's bridge to the model.
 * @param {unknown} url
 * @returns {boolean}
 */
export function isLlmBridgeUrl(url) {
  return typeof url === "string" && url.endsWith("/api/llm-bridge");
}

// A model step is an ApiNode whose url PATH ends at the bridge route: the
// predicate above, which the app's llm-bridge wiring scan reads too, on the url
// without its query, fragment and trailing slash (WayFlow signs a step's call by
// the url it requests, and the bridge answers it whatever follows the path).
// `/api/llm-bridge?x=1`, `/api/llm-bridge#a` and `/api/llm-bridge/` are model
// steps; an ordinary ApiNode such as `/api/llm-bridge/status` is not one.
/**
 * @param {Record<string, unknown>} node
 * @returns {boolean}
 */
export function isModelBridgeApiNode(node) {
  return (
    node.component_type === "ApiNode" &&
    typeof node.url === "string" &&
    isLlmBridgeUrl(urlPathOf(node.url))
  );
}

/**
 * The url up to its first `?` or `#`, without trailing slashes. Plain index work, no pattern.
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
 * How a finding names a component: its id, else its name.
 * @param {Record<string, unknown>} node
 * @returns {string}
 */
export function gateLabel(node) {
  const id = node["id"];
  if (typeof id === "string" && id.length > 0) return id;
  const name = node["name"];
  if (typeof name === "string" && name.length > 0) return name;
  return "<unnamed>";
}

// ---------------------------------------------------------------------------
// cinatra#5062: the one environment placeholder a flow may carry.
//
// The flow service (docker/wayflow/agent_loader.py, `_substitute_placeholders`)
// fills `{{CINATRA_BASE_URL}}` from its environment and refuses a flow that
// carries any other `{{UPPER_CASE}}` placeholder: a flow is data that comes
// with an extension and must not read that service's environment. The host
// refuses the same flows first (the compile and OAS-RUNTIME-017 below), so a
// refused flow is never imported, installed or published. The form below is the
// loader's form, character for character. Lower-case and spaced `{{ name }}`
// forms are template inputs the flow engine renders itself; they never match.
// ---------------------------------------------------------------------------

export const ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER = "CINATRA_BASE_URL";

const ENVIRONMENT_PLACEHOLDER_FORM = /\{\{([A-Z_][A-Z0-9_]*)\}\}/g;

/**
 * The environment placeholder names other than the base URL that `text`
 * carries, each once, in order of first appearance.
 * @param {string} text
 * @returns {string[]}
 */
export function findRefusedEnvironmentPlaceholders(text) {
  /** @type {Set<string>} */
  const refused = new Set();
  for (const match of text.matchAll(ENVIRONMENT_PLACEHOLDER_FORM)) {
    const name = match[1];
    if (name && name !== ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER) refused.add(name);
  }
  return [...refused];
}

/**
 * The refused names in a parsed flow document, its keys included. The
 * document is read as JSON text, so a name written with a JSON escape in the
 * file is read in its decoded form (stricter than the loader, which reads the
 * raw text).
 * @param {unknown} document
 * @returns {string[]}
 */
export function findRefusedEnvironmentPlaceholdersInDocument(document) {
  /** @type {string | undefined} */
  const text = JSON.stringify(document);
  return typeof text === "string" ? findRefusedEnvironmentPlaceholders(text) : [];
}

/** A refusal names at most this many placeholders, then the count of the rest (as the loader does). */
const MAX_LISTED_NAMES = 10;

/**
 * The refusal sentence; it names the flow and the placeholders, never a value.
 * @param {string} flowLabel
 * @param {string[]} names
 * @returns {string}
 */
export function describeRefusedEnvironmentPlaceholders(flowLabel, names) {
  let listed = names.slice(0, MAX_LISTED_NAMES).map((name) => `{{${name}}}`).join(", ");
  if (names.length > MAX_LISTED_NAMES) listed += ` and ${names.length - MAX_LISTED_NAMES} more`;
  return (
    `${flowLabel}: the flow carries ${listed}; the only environment placeholder a flow may ` +
    `carry is {{${ALLOWED_FLOW_ENVIRONMENT_PLACEHOLDER}}} (cinatra#5062). The flow service ` +
    `refuses to load it. Remove the placeholder, or pass the value as a flow input.`
  );
}

/** cinatra#6415: the prefix of the ids and keys the loader's wrapping of an optional step uses. */
export const OPTIONAL_RESERVED_PREFIX = "cinatra_optional_";
/**
 * cinatra#6415: the runtime library's catch nodes; only the loader writes one.
 * @type {ReadonlySet<string>}
 */
export const CATCH_NODE_KINDS = new Set(["PluginCatchExceptionNode", "CatchExceptionNode"]);

/**
 * What an install road refuses in a flow document, found by the document alone.
 * @typedef {{ code: string, severity: "blocker", message: string, location: string, source: "deterministic" }} FlowFinding
 */

// ---------------------------------------------------------------------------
// A model step in a holder the run does not read steps from
// (OAS-RUNTIME-016, cinatra#4897). The run knows a step only through
// forEachRunStep; a model-bridge ApiNode written anywhere else (an inline
// `nodes` entry, an agent's tools, a tool's flow) has its calls refused at run
// time with step_tool_step_unknown, or, when a read step carries the same id,
// answered with that step's declaration. The search follows ONLY the keys
// through which the specification nests components; a node's request payload
// (data, body, config, headers, metadata, ...) is never entered, so an object
// that merely looks like a step inside it is not one. It reports only a step the
// graph can reach: from the root, through those keys and through `$component_ref`
// into `$referenced_components` (every level of which is one registry). An entry
// nothing reachable refers to is never instantiated, so it is not a step of any
// run. Bounded work: one walk of the run's traversal, one walk of the nesting
// keys and one walk of the references, each component once.
// ---------------------------------------------------------------------------

/**
 * @param {unknown} document
 * @returns {FlowFinding[]}
 */
export function modelStepPlaceFindings(document) {
  /** @type {Set<object>} */
  const read = new Set();
  /** @type {Map<string, string>} */
  const readIds = new Map();
  forEachRunStep(document, ({ node, path, id }) => {
    read.add(node);
    if (id !== null && isModelBridgeApiNode(node) && !readIds.has(id)) readIds.set(id, path);
  });

  // One walk of the nesting keys: the registry (every `$referenced_components`
  // entry of every level, by its name) and each model step the run does not read,
  // with where it is written.
  /** @type {Map<string, Record<string, unknown>[]>} */
  const registry = new Map();
  /** @type {Array<{ node: Record<string, unknown>, path: string, holder: string }>} */
  const unread = [];
  forEachNestedObject(document, (value, path, holder, refName) => {
    // A map of components: each entry sits in the map.
    if (refName !== undefined) registry.set(refName, [...(registry.get(refName) ?? []), value]);
    if (isModelBridgeApiNode(value) && !read.has(value)) unread.push({ node: value, path, holder });
  });
  if (unread.length === 0) return [];

  // One walk of the references: from the root, through the nesting keys, and
  // through a `$component_ref` into the registry. `$referenced_components` itself
  // is not entered (an entry is reached only by a reference to it), and a payload
  // key is never followed, so a reference written there reaches nothing. A
  // component is visited once, which also ends a reference cycle.
  /** @type {Set<object>} */
  const reached = new Set();
  /** @type {(value: unknown) => void} */
  function reach(value) {
    if (Array.isArray(value)) {
      value.forEach(reach);
      return;
    }
    if (!isPlainObject(value)) return;
    const ref = value.$component_ref;
    if (typeof ref === "string") {
      for (const target of registry.get(ref) ?? []) reach(target);
      return;
    }
    if (reached.has(value)) return;
    reached.add(value);
    for (const key of NESTING_KEYS) {
      if (key !== "$referenced_components" && Object.prototype.hasOwnProperty.call(value, key)) reach(value[key]);
    }
  }
  reach(document);

  /** @type {FlowFinding[]} */
  const findings = [];
  for (const { node, path, holder } of unread) {
    if (!reached.has(node)) continue;
    const id = typeof node.id === "string" && node.id !== "" ? node.id : null;
    const twin = id !== null ? readIds.get(id) : undefined;
    findings.push({
      code: "OAS-RUNTIME-016",
      severity: "blocker",
      message:
        `Model step "${gateLabel(node)}" at ${path} sits in ${holder}, which the run ` +
        `does not read steps from (the run reads steps only from $referenced_components, ` +
        `a subflow and a ParallelFlowNode's subflows). ` +
        (twin
          ? `Its id is also carried by the step at ${twin}, so its calls would be answered with that step's declaration. `
          : `Its calls are refused at run time (step_tool_step_unknown). `) +
        `Move the step into $referenced_components and reference it with $component_ref.`,
      location: path,
      source: "deterministic",
    });
  }
  return findings;
}

/**
 * OAS-RUNTIME-017 (cinatra#5062): an environment placeholder other than
 * `{{CINATRA_BASE_URL}}`, anywhere in the document (keys included). One finding
 * names the flow and every refused name; no environment value is read.
 * @param {unknown} document
 * @param {string} flowLabel
 * @returns {FlowFinding[]}
 */
export function environmentPlaceholderFindings(document, flowLabel) {
  const names = findRefusedEnvironmentPlaceholdersInDocument(document);
  if (names.length === 0) return [];
  return [
    {
      code: "OAS-RUNTIME-017",
      severity: "blocker",
      message: describeRefusedEnvironmentPlaceholders(flowLabel, names),
      location: "$",
      source: "deterministic",
    },
  ];
}

/**
 * OAS-RUNTIME-018 (cinatra#6415): a catch node, or an id or a
 * `$referenced_components` key with the reserved prefix, anywhere the nesting
 * keys reach. One finding per component, naming where it is written.
 * @param {unknown} document
 * @returns {FlowFinding[]}
 */
export function authoredCatchFindings(document) {
  /** @type {FlowFinding[]} */
  const findings = [];
  forEachNestedObject(document, (value, path, _holder, refName) => {
    const kind = value.component_type;
    const id = value.id;
    const reserved = [refName, typeof id === "string" ? id : undefined].some(
      (name) => name !== undefined && name.startsWith(OPTIONAL_RESERVED_PREFIX),
    );
    const catchNode = typeof kind === "string" && CATCH_NODE_KINDS.has(kind);
    if (!reserved && !catchNode) return;
    findings.push({
      code: "OAS-RUNTIME-018",
      severity: "blocker",
      message: catchNode
        ? `The component at ${path} is a catch node of the runtime library; a flow does not write one. ` +
          `To let a step fail without stopping the run, declare metadata.cinatra.optional on that step.`
        : `The component at ${path} uses the reserved prefix "${OPTIONAL_RESERVED_PREFIX}" in its id or name; ` +
          `rename it.`,
      location: path,
      source: "deterministic",
    });
  });
  return findings;
}

// ---------------------------------------------------------------------------
// What the compile of an installation asks of the shape of a flow (cinatra#7704).
// `compileOasAgentJson` (packages/agents/src/oas-compiler.ts) refuses through
// these functions, and the check of a package reports what they say.
// ---------------------------------------------------------------------------

/** The one `agentspec_version` the compiler accepts. */
export const OAS_AGENTSPEC_VERSION = "26.1.0";

/** The values the compiler accepts for a Flow's `metadata.cinatra.type`. */
export const OAS_CINATRA_TYPES = Object.freeze(/** @type {const} */ (["orchestrator", "leaf", "node", "flow"]));

/** @typedef {(value: unknown, path: string, faults: string[]) => void} Shape */

/** @param {unknown} value */
const received = (value) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
/** @param {string[]} faults @param {string} path @param {string} what @param {unknown} value */
const wrong = (faults, path, what, value) => void faults.push(`${path}: Invalid input: expected ${what}, received ${received(value)}`);
/** @param {string} path @param {string | number} key */
const under = (path, key) => (path === "" ? String(key) : `${path}.${key}`);

/** @type {Shape} */
const text = (value, path, faults) => {
  if (typeof value !== "string") wrong(faults, path, "string", value);
};
/** @type {Shape} */
const record = (value, path, faults) => {
  if (!isPlainObject(value)) wrong(faults, path, "record", value);
};
/** @param {string} want @returns {Shape} */
const literal = (want) => (value, path, faults) => {
  if (value !== want) faults.push(`${path}: Invalid input: expected "${want}"`);
};
/** @param {readonly unknown[]} values @returns {Shape} */
const oneOf = (values) => (value, path, faults) => {
  if (!values.includes(value)) faults.push(`${path}: Invalid option: expected one of ${values.map((name) => `"${name}"`).join("|")}`);
};
/** @param {Shape} shape @returns {Shape} */
const optional = (shape) => (value, path, faults) => {
  if (value !== undefined) shape(value, path, faults);
};
/** @param {Shape} shape @returns {Shape} */
const nullish = (shape) => (value, path, faults) => {
  if (value !== undefined && value !== null) shape(value, path, faults);
};
/** An object with these keys; other keys are not read. @param {Record<string, Shape>} keys @returns {Shape} */
const object = (keys) => (value, path, faults) => {
  if (!isPlainObject(value)) return wrong(faults, path, "object", value);
  for (const [key, shape] of Object.entries(keys)) shape(value[key], under(path, key), faults);
};
/** @param {Shape} shape @param {number} [atLeast] @returns {Shape} */
const list = (shape, atLeast = 0) => (value, path, faults) => {
  if (!Array.isArray(value)) return wrong(faults, path, "array", value);
  value.forEach((item, index) => shape(item, under(path, index), faults));
  if (value.length < atLeast) faults.push(`${path}: Too small: expected array to have >=${atLeast} items`);
};

const reference = object({ $component_ref: text });
const port = object({ title: text, type: text, format: optional(text), description: optional(text), cinatra: optional(object({ artifact: optional(record) })) });
/** The keys that both kinds of edge have before their ends. */
const edge = (kind) => ({ component_type: literal(kind), name: text, id: optional(text), description: optional(text), metadata: optional(record) });

const flowShape = object({
  agentspec_version: literal(OAS_AGENTSPEC_VERSION),
  component_type: literal("Flow"),
  id: text,
  name: text,
  metadata: object({ cinatra: object({ type: oneOf(OAS_CINATRA_TYPES), hitlScreens: optional(list(text)) }) }),
  inputs: list(port),
  outputs: list(port),
  start_node: reference,
  nodes: list(reference),
  control_flow_connections: list(object({ ...edge("ControlFlowEdge"), from_node: reference, to_node: reference, from_branch: nullish(text) })),
  data_flow_connections: optional(list(object({ ...edge("DataFlowEdge"), source_node: reference, source_output: text, destination_node: reference, destination_input: text }))),
  $referenced_components: record,
});

const parallelShape = object({
  component_type: literal("ParallelFlowNode"),
  id: optional(text),
  name: text,
  description: nullish(text),
  metadata: nullish(record),
  inputs: nullish(list(port)),
  outputs: nullish(list(port)),
  // A reference, or a flow written in place.
  subflows: list((value, path, faults) => {
    if (!isPlainObject(value)) faults.push(`${path}: Invalid input`);
  }, 1),
});

/**
 * Where a flow document has not the shape the compiler reads: one `path: message`
 * each, and none for a flow it goes on to read.
 * @param {unknown} document
 * @returns {string[]}
 */
export function flowShapeErrors(document) {
  /** @type {string[]} */
  const faults = [];
  flowShape(document, "", faults);
  const referenced = isPlainObject(document) || Array.isArray(document) ? /** @type {any} */ (document).$referenced_components : undefined;
  if (referenced === null || typeof referenced !== "object") return faults;
  for (const [id, component] of Object.entries(referenced)) {
    if (component === null || typeof component !== "object") continue;
    if (/** @type {any} */ (component).component_type === "ParallelFlowNode") parallelShape(component, `$referenced_components.${id}`, faults);
  }
  return faults;
}

/**
 * cinatra#3035: the flow's control topology as the compiler reads it: the
 * `control_flow_connections` adjacency (a repeated edge listed once) and the ids
 * reachable from `start_node`, in breadth-first order.
 * @param {Record<string, unknown>} doc
 * @returns {{ adjacency: Map<string, string[]>, reachable: string[] }}
 */
export function readFlowControlTopology(doc) {
  /** @type {Map<string, string[]>} */
  const adjacency = new Map();
  const edges = Array.isArray(doc.control_flow_connections) ? doc.control_flow_connections : [];
  for (const item of edges) {
    const e = /** @type {any} */ (item);
    const fromId = e?.from_node?.$component_ref;
    const toId = e?.to_node?.$component_ref;
    if (!fromId || !toId) continue;
    if (!adjacency.has(fromId)) adjacency.set(fromId, []);
    const neighbors = /** @type {string[]} */ (adjacency.get(fromId));
    if (!neighbors.includes(toId)) neighbors.push(toId);
  }
  const startId = /** @type {any} */ (doc.start_node)?.$component_ref;
  /** @type {string[]} */
  const reachable = [];
  if (typeof startId !== "string") return { adjacency, reachable };
  const visited = new Set();
  const queue = [startId];
  while (queue.length > 0) {
    const id = /** @type {string} */ (queue.shift());
    if (visited.has(id)) continue;
    visited.add(id);
    reachable.push(id);
    for (const n of adjacency.get(id) ?? []) if (!visited.has(n)) queue.push(n);
  }
  return { adjacency, reachable };
}

/**
 * The step ids of a flow in the order the compiler numbers them: those reached
 * from the start, then any other id of `nodes`.
 * @param {Record<string, unknown>} document a flow without `flowShapeErrors`
 * @returns {string[]}
 */
export function flowStepIds(document) {
  const { reachable } = readFlowControlTopology(document);
  const ids = [...reachable];
  const listed = new Set(ids);
  for (const node of /** @type {Array<{ $component_ref: string }>} */ (document.nodes)) if (!listed.has(node.$component_ref)) ids.push(node.$component_ref);
  return ids;
}

/** A node id as a message writes it. @param {string} id */
export function quoteNodeId(id) {
  return JSON.stringify(id.length > 120 ? `${id.slice(0, 120)}...` : id)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** cinatra#5542: the one form of a step `url` that calls the host's passthrough route. */
export const HOST_PASSTHROUGH_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

/** True when a step's `url` calls the host's passthrough route: the exact string, compared whole. The publish check,
 *  the artifact collectors and the runtime lint all read a step through this one function.
 *  @param {unknown} url */
export function isHostPassthroughUrl(url) {
  return url === HOST_PASSTHROUGH_URL;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isFlowRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Every ApiNode on the host's passthrough path, at every depth of components and subflows.
 * @param {Record<string, unknown>} doc
 * @param {(node: Record<string, any>, refKey: string, path: string) => void} visit
 */
export function walkPassthroughApiNodes(
  doc,
  visit,
) {
  function go(value, refKey, path) {
    if (!isFlowRecord(value)) return;
    if (value.component_type === "ApiNode") {
      const url = value.url;
      if (isHostPassthroughUrl(url)) {
        visit(value, refKey, path);
      }
    }
    const refs = value.$referenced_components;
    if (isFlowRecord(refs)) {
      for (const [k, v] of Object.entries(refs)) {
        go(v, k, `${path}.$referenced_components.${k}`);
      }
    }
    // Subflow on a FlowNode.
    if (isFlowRecord(value.subflow)) {
      go(value.subflow, refKey, `${path}.subflow`);
    }
  }
  go(doc, "$", "$");
}

const PASSTHROUGH_SEGMENT = "/agents/passthrough";
const BASE_URL_PREFIX = "{{cinatra_base_url}}";

/** True when a `url` names the passthrough path in any other form, or calls the host on a path known only at run
 *  time. The flow service sends the run's token to every call on the base host and the passthrough headers to every
 *  such call whose URL contains `/agents/passthrough` (docker/wayflow/agent_loader.py), so this reads wider:
 *  - percent-decoded until stable (at most three times), control and space characters removed, case-folded,
 *    backslashes read as slashes; the segment anywhere in that text (path, query or fragment) is refused, because the
 *    flow service's own test reads the whole URL;
 *  - the path resolved as a URL parser resolves it (`new URL`: `.` and `..` segments removed), `;` path parameters
 *    and doubled slashes folded; the segment in that path is refused;
 *  - a `{{` template in the path of a base-host or relative URL is refused: it can render to any host route.
 *  A URL whose host is a template input, or a template in the query, is read at run time only (cinatra#5686).
 *  @param {unknown} url
 *  @returns {boolean} */
export function isOtherPassthroughUrlForm(url) {
  if (typeof url !== "string" || isHostPassthroughUrl(url)) return false;
  let text = url;
  for (let i = 0; i < 3; i++) {
    /** @type {string} */
    let next;
    try {
      next = decodeURIComponent(text);
    } catch {
      break;
    }
    if (next === text) break;
    text = next;
  }
  text = text.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase().replace(/\\/g, "/");
  if (text.includes(PASSTHROUGH_SEGMENT)) return true;
  const rest = text.startsWith(BASE_URL_PREFIX) ? text.slice(BASE_URL_PREFIX.length) : text;
  const pathPart = rest.split(/[?#]/, 1)[0] ?? "";
  const onHost = rest !== text || !/^[a-z][a-z0-9+.-]*:/.test(rest);
  if (onHost && pathPart.includes("{{")) return true;
  /** @type {string} */
  let resolved;
  try {
    resolved = new URL(pathPart, "http://host.invalid").pathname;
  } catch {
    return false;
  }
  return resolved.replace(/;[^/]*/g, "").replace(/\/{2,}/g, "/").includes(PASSTHROUGH_SEGMENT);
}

/** The ids of the components whose `url` is another passthrough form, each once (forEachNestedObject's walk).
 *  @param {unknown} document
 *  @returns {string[]} */
export function findOtherPassthroughUrlForms(document) {
  /** @type {Set<string>} */
  const ids = new Set();
  forEachNestedObject(document, (comp, path) => {
    if (typeof comp.component_type === "string" && isOtherPassthroughUrlForm(comp.url)) {
      ids.add(typeof comp.id === "string" ? comp.id : path);
    }
  });
  return [...ids];
}

/**
 * cinatra#5964: the id of the first `TriggerWaitNode` among the flow document's
 * components, or undefined. No run moves into a wait for a trigger or records
 * one, and nothing releases it, so such a step would park the run as a question
 * nobody can answer. A node's payload is never entered.
 * @param {unknown} doc
 * @returns {{ id: unknown } | undefined}
 */
function findTriggerWaitNode(doc) {
  /** @type {{ id: unknown } | undefined} */
  let found;
  forEachNestedObject(doc, (value) => {
    if (!found && value["component_type"] === "TriggerWaitNode") found = { id: value["id"] };
  });
  return found;
}

// The refusals of the compile about the steps of a flow without `flowShapeErrors`,
// each the message of the installation or null. The compiler asks them in this order.

/** @param {unknown} document @param {string} packageName @returns {string | null} */
export function passthroughFormRefusal(document, packageName) {
  const forms = findOtherPassthroughUrlForms(document);
  if (forms.length === 0) return null;
  return `PASSTHROUGH_URL_FORM_REFUSED: ${packageName}: node ${forms.map(quoteNodeId).join(", ")} calls the passthrough path in a form other than ${HOST_PASSTHROUGH_URL}; write that exact URL.`;
}

/** The steps of one component type, in the compiler's order. @param {Record<string, unknown>} document @param {string} componentType */
function stepsOfType(document, componentType) {
  const components = /** @type {Record<string, any>} */ (document.$referenced_components ?? {});
  return flowStepIds(document)
    .filter((id) => components[id]?.component_type === componentType)
    .map((id) => ({ id, component: components[id] }));
}

/** The end step that the compiler takes, in its order. @param {Record<string, unknown>} document @returns {string | undefined} */
export function endStepId(document) {
  return stepsOfType(document, "EndNode")[0]?.id;
}

export const NO_END_STEP = `flow has no EndNode (expected exactly one node with component_type: "EndNode")`;

/** @param {Record<string, unknown>} document @returns {string | null} */
export function endStepRefusal(document) {
  return endStepId(document) ? null : NO_END_STEP;
}

/** @param {unknown} document @returns {string | null} */
export function triggerWaitRefusal(document) {
  const found = findTriggerWaitNode(document);
  if (!found) return null;
  const nodeId = typeof found.id === "string" ? quoteNodeId(found.id) : "(no id)";
  return `TRIGGER_WAIT_NOT_SUPPORTED: node ${nodeId} waits for a trigger inside the flow, which is not supported; a run is scheduled by the schedule step before the flow starts`;
}

/** @param {Record<string, unknown>} document @returns {string | null} */
export function inputMessageOutputRefusal(document) {
  const silent = stepsOfType(document, "InputMessageNode").find(({ component }) => !Array.isArray(component.outputs) || component.outputs.length === 0);
  return silent ? `MISSING_INPUT_MESSAGE_OUTPUT: InputMessageNode "${silent.id}" must declare at least one output` : null;
}

/**
 * Every message of the compile about the shape and the steps of a flow. A flow
 * whose shape the compiler refuses is not read further.
 * @param {unknown} document
 * @param {string} packageName
 * @returns {string[]}
 */
export function compileShapeRefusals(document, packageName) {
  const shape = flowShapeErrors(document);
  if (shape.length > 0) return shape;
  const flow = /** @type {Record<string, unknown>} */ (document);
  return [passthroughFormRefusal(flow, packageName), endStepRefusal(flow), triggerWaitRefusal(flow), inputMessageOutputRefusal(flow)].filter(
    (message) => message !== null,
  );
}
