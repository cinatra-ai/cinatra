// The two rules about the inputs of an agent's flow, and the readings of a flow
// document they need. The app's compile and install roads, the CI gate and the
// check of a file list read the rule about the visible inputs from here
// (cinatra#3759, cinatra#7020). The rule about the hidden inputs
// (OAS-RUNTIME-014) is run by the app's authoring roads (cinatra#7021). Each
// function takes its values from the caller and reads nothing else.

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

/**
 * A HIDDEN input is satisfiable at dispatch through exactly three doors:
 *   (a) it declares a `default` — the runtime accepts a start message without
 *       it and substitutes the default;
 *   (b) the PLATFORM writes it unprompted — the shared set in
 *       `scripts/extensions/platform-supplied-flow-inputs.mjs`, which is the
 *       same constant `buildWayflowInitialMessagePayload` keys its writes off;
 *   (c) a KNOWN CALLER always pre-supplies it, recorded as a bounded
 *       per-(package, input) exemption in that same module.
 *
 * `metadata.cinatra.required` is deliberately NOT a door. Naming a hidden input
 * required does not get it collected — `execution.ts`'s `pendingFields` drops
 * every `x-hidden` field before it checks presence, and neither the `agent_run`
 * tool nor the published agent tools enforce a template's required list — so
 * honouring it here would silence the check without making the run satisfiable.
 *
 * A hidden input through none of these is dead on arrival: the package installs,
 * arms a schedule, the tick fires, a child run is created, and the runtime
 * refuses the conversation naming an input nobody was ever shown. Catch it
 * here, where the message can name the agent and the field.
 *
 * The FLOW's own `inputs` is the authoritative descriptor: pyagentspec starts
 * the conversation from it, so a default there — not on the StartNode copy the
 * host compiler reads — is what makes the runtime accept an omission.
 *
 * The exemptions name packages, so the caller reads them and says for a title
 * whether it is exempt. Only the root flow is read: give no other.
 * @param {{ flowId: string, flowInputTitles: string[], flowInputDefaults: Set<string>, startHidden: string[] }} flow
 * @param {string} agentLabel
 * @param {(title: string) => boolean} isExempt
 * @returns {import("./agent-flow.mjs").FlowFinding[]}
 */
export function unsatisfiableHiddenInputFindings(flow, agentLabel, isExempt) {
  /** @type {import("./agent-flow.mjs").FlowFinding[]} */
  const findings = [];
  for (const title of flow.startHidden) {
    if (!flow.flowInputTitles.includes(title)) continue;
    if (flow.flowInputDefaults.has(title)) continue;
    if (PLATFORM_FILLED_INPUTS.includes(title)) continue;
    if (isExempt(title)) continue;
    findings.push({
      code: "OAS-RUNTIME-014",
      severity: "blocker",
      message:
        `${agentLabel}: hidden Flow input "${title}" can never be supplied ` +
        `at run time. It is in the StartNode's metadata.cinatra.hidden (so no ` +
        `operator is ever shown it), the Flow declares it with no "default" ` +
        `(so the runtime demands it in the start message anyway), and it is ` +
        `not one of the inputs the platform writes unprompted ` +
        `(${PLATFORM_FILLED_INPUTS.join(", ")}). A run of this agent ` +
        `arms, fires, reaches the runtime and is refused there with ` +
        `\`Cannot start conversation because of missing inputs ` +
        `"${title}"\`, before any model call. Fix with ONE of: (a) give the ` +
        `Flow input a "default" — \`"default": ""\` is the shape every other ` +
        `bundled runtime agent uses for its hidden inputs (mirror it onto the ` +
        `StartNode descriptor, whose inputs and outputs pyagentspec requires to ` +
        `stay equal); (b) drop it from the Flow inputs[] if nothing consumes ` +
        `it; (c) if one specific caller always pre-supplies it on the run, ` +
        `record that as a bounded exemption in ` +
        `scripts/extensions/platform-supplied-flow-inputs.mjs. Naming it in ` +
        `metadata.cinatra.required does NOT work: the setup loop drops every ` +
        `hidden field whether or not it is required. See ` +
        `docs/developing-agents.md.`,
      location: `inputs[] "${title}" (Flow "${flow.flowId}")`,
      source: "deterministic",
    });
  }
  return findings;
}
