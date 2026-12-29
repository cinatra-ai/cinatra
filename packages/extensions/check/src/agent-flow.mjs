// The rules an agent's flow document (cinatra/oas.json) must pass to install,
// and the one walk over the components of a flow. The app's compile and install
// roads, the CI gate and the check of a file list read them from here
// (cinatra#7020). Each function takes the parsed document and reads nothing else.

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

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
 * entered, so an object that only looks like a component inside it is not visited.
 * @param {unknown} document
 * @param {(value: Record<string, unknown>, path: string, holder: string, refName?: string) => void} visit
 * @returns {void}
 */
export function forEachNestedObject(document, visit) {
  /** @type {(value: unknown, path: string, holder: string, refName?: string) => void} */
  function collect(value, path, holder, refName) {
    if (Array.isArray(value)) {
      value.forEach((v, i) => collect(v, `${path}[${i}]`, holder));
      return;
    }
    if (!isPlainObject(value)) return;
    visit(value, path, holder, refName);
    for (const key of NESTING_KEYS) {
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
