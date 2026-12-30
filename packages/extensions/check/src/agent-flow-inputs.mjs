// The rule about the visible inputs of an agent's flow (cinatra#3759), and the
// three readings of a flow document it needs. The app's compile and install
// roads, the CI gate and the check of a file list read it from here
// (cinatra#7020). Each function takes parsed values and reads nothing else.

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The inputs the platform writes into every start message itself, so that no
 * setup has to ask for them. The app's list is PLATFORM_SUPPLIED_FLOW_INPUTS
 * (scripts/extensions/platform-supplied-flow-inputs.mjs);
 * packages/agents/src/__tests__/platform-supplied-flow-inputs.test.ts fails when
 * the two differ.
 */
export const PLATFORM_FILLED_INPUTS = Object.freeze(["cinatra_run_id", "agent_run_id"]);

/**
 * Titles of the input descriptors that declare an explicit `default`.
 *
 * `"default" in input` — not a truthiness test. `"default": ""` is the
 * canonical hidden-input declaration across the bundled runtime agent set, and
 * a falsy-but-present default satisfies the runtime exactly like any other.
 * @param {unknown} inputs
 * @returns {Set<string>}
 */
export function extractDefaultedTitles(inputs) {
  /** @type {Set<string>} */
  const titles = new Set();
  for (const input of Array.isArray(inputs) ? inputs : []) {
    if (isPlainObject(input) && "default" in input && typeof input.title === "string") titles.add(input.title);
  }
  return titles;
}

/**
 * One list out of the StartNode's `metadata.cinatra` — `required` (the APP's
 * list, the only fields the setup loop collects; `oas-compiler.ts` step 7
 * copies it verbatim into the compiled `inputSchema.required`) or `hidden`
 * (the fields marked `x-hidden` and never rendered).
 * @param {unknown} startNode
 * @param {"required" | "hidden"} key
 * @returns {string[]}
 */
export function extractStartStringList(startNode, key) {
  const metadata = isPlainObject(startNode) ? startNode.metadata : undefined;
  const cinatra = isPlainObject(metadata) ? metadata.cinatra : undefined;
  const list = isPlainObject(cinatra) ? cinatra[key] : undefined;
  return Array.isArray(list) ? list.filter((title) => typeof title === "string") : [];
}

/**
 * The name a `$component_ref` points to, or null.
 * @param {unknown} value
 * @returns {string | null}
 */
export function resolveComponentRef(value) {
  return isPlainObject(value) && typeof value.$component_ref === "string" ? value.$component_ref : null;
}

/**
 * visible_input_setup_omission (cinatra#3759): an input of the root flow that
 * setup never asks for and that has no default, so a run cannot start. An input
 * passes when the StartNode lists it as required or hidden, when the flow
 * declares a default for it, or when the platform fills it in. A document that
 * is no flow gives nothing.
 * @param {Record<string, unknown>} document
 * @param {string} flowLabel
 * @returns {import("./agent-flow.mjs").FlowFinding[]}
 */
export function visibleInputFindings(document, flowLabel) {
  if (document.component_type !== "Flow") return [];
  const flowId = [document.id, document.name].find((name) => typeof name === "string") ?? "<unknown>";
  const components = isPlainObject(document.$referenced_components) ? document.$referenced_components : {};
  const startNode = components[resolveComponentRef(document.start_node) ?? "start"];
  const passing = new Set([
    ...extractStartStringList(startNode, "hidden"),
    ...extractStartStringList(startNode, "required"),
    ...extractDefaultedTitles(document.inputs),
    ...PLATFORM_FILLED_INPUTS,
  ]);
  /** @type {import("./agent-flow.mjs").FlowFinding[]} */
  const findings = [];
  for (const input of Array.isArray(document.inputs) ? document.inputs : []) {
    const title = isPlainObject(input) ? input.title : undefined;
    if (typeof title !== "string" || passing.has(title)) continue;
    findings.push({
      code: "visible_input_setup_omission",
      severity: "blocker",
      message: `${flowLabel}: visible Flow input "${title}" has no default and is not declared required in the StartNode's metadata.cinatra.required. Setup cannot ask for it as a required field. Declare it required or give the Flow and StartNode input an explicit default before installing.`,
      location: `inputs[] "${title}" (Flow "${flowId}")`,
      source: "deterministic",
    });
  }
  return findings;
}
