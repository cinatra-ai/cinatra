// Two readings of what an agent package declares that the installation and the check share
// (cinatra#7704): which artifact dependencies an installation brings, and whether a
// `cinatra.lifecycle.regenerate` declaration fits the flow. packages/agents/src/verdaccio/package-contract.ts
// imports both from here. Pure: nothing is read and nothing is written.

/** The edges of a `cinatra.dependencies` list that the installation always brings as artifacts: kind artifact, requirement required, edgeType not peer. Each with the raw version that it pins. */
export function requiredArtifactDependencies(cinatraDependencies) {
  if (!Array.isArray(cinatraDependencies)) return [];
  const deps = [];
  for (const raw of cinatraDependencies) {
    if (raw && typeof raw.packageName === "string" && raw.packageName.length > 0 && raw.kind === "artifact" && raw.requirement === "required" && raw.edgeType !== "peer") {
      deps.push({ packageName: raw.packageName, versionConstraint: raw.versionConstraint });
    }
  }
  return deps;
}

const STEP_KINDS = new Set(["ApiNode", "AgentNode", "FlowNode"]);

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function refId(value) {
  const id = isRecord(value) ? value.$component_ref : undefined;
  return typeof id === "string" ? id : null;
}

/** Why `ports` does not carry exactly one canonical string port `name`, or null. */
function portProblem(ports, name, where) {
  const matching = Array.isArray(ports) ? ports.filter((p) => isRecord(p) && p.title === name) : [];
  if (matching.length === 0) return `${where} has no port "${name}"`;
  if (matching.length > 1) return `${where} has two ports titled "${name}"`;
  if (matching[0].type !== "string") return `${where} port "${name}" is not a canonical { title, type: "string" } port`;
  return null;
}

/** Why a node's `inputs` / `outputs` is present but not a list of port objects, or null. An absent list is no problem here; the port checks refuse it where a port is needed. */
function listProblem(node, where) {
  for (const key of ["inputs", "outputs"]) {
    const list = node[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every(isRecord))) return `${where} "${key}" is not a list of ports`;
  }
  return null;
}

/**
 * Why the entries of a regenerate declaration do not fit the flow, or null. The entries have the
 * form of `regenerateDeclarationSchema` already. Per entry:
 *   1. `step` and `artifactNode` are top-level nodes of the flow;
 *   2. `step` is an ApiNode, AgentNode or FlowNode, and `artifactNode` is an ApiNode (only an
 *      ApiNode signs its own step id when it files);
 *   3. a data edge runs from `step` to `artifactNode` (unless they are equal);
 *   4. the step exposes exactly one canonical `{ title: noteInput, type: "string" }` input (for a
 *      FlowNode: on its subflow's StartNode, and on its own `inputs` when it lists them); the step's,
 *      the subflow StartNode's and the StartNode's `inputs` / `outputs`, when present, are lists of ports;
 *   5. exactly one edge ends at (`step`, `noteInput`); it starts at the flow's StartNode on a
 *      canonical string output that the root `inputs` declare, and that output feeds nothing else.
 */
export function regenerateFlowProblem(parsedOas, entries) {
  const oas = isRecord(parsedOas) ? parsedOas : {};
  const refs = isRecord(oas.$referenced_components) ? oas.$referenced_components : {};
  const topIds = new Set((Array.isArray(oas.nodes) ? oas.nodes : []).map(refId));
  const edges = (Array.isArray(oas.data_flow_connections) ? oas.data_flow_connections : []).filter(isRecord);
  const startId = refId(oas.start_node);
  const start = startId !== null ? refs[startId] : undefined;

  for (const entry of entries) {
    const { artifactNode, step, noteInput } = entry;
    const refuse = (why) => `${why} (entry ${JSON.stringify(entry)})`;
    for (const id of [step, artifactNode]) {
      if (!topIds.has(id) || !isRecord(refs[id])) return refuse(`"${id}" is not a top-level node of the flow`);
    }
    const stepNode = refs[step];
    const stepListProblem = listProblem(stepNode, "step");
    if (stepListProblem) return refuse(stepListProblem);
    if (!STEP_KINDS.has(stepNode.component_type)) {
      return refuse(`step must be an ApiNode, AgentNode or FlowNode, not ${String(stepNode.component_type)}`);
    }
    if (refs[artifactNode].component_type !== "ApiNode") return refuse("artifactNode must be an ApiNode");
    const linked = edges.some((e) => refId(e.source_node) === step && refId(e.destination_node) === artifactNode);
    if (artifactNode !== step && !linked) return refuse("no data edge runs from step to artifactNode");

    // The note port.
    let problem;
    if (stepNode.component_type === "FlowNode") {
      const subId = refId(stepNode.subflow);
      const sub = subId !== null ? refs[subId] : undefined;
      if (!isRecord(sub) || sub.component_type !== "Flow") return refuse("step's subflow is missing or not a Flow");
      const subStartId = refId(sub.start_node);
      const subRefs = isRecord(sub.$referenced_components) ? sub.$referenced_components : {};
      const subStart = subStartId !== null ? (subRefs[subStartId] ?? refs[subStartId]) : undefined;
      if (!isRecord(subStart) || subStart.component_type !== "StartNode") return refuse("step's subflow has no StartNode");
      const subStartListProblem = listProblem(subStart, "the subflow's StartNode");
      if (subStartListProblem) return refuse(subStartListProblem);
      problem = portProblem(subStart.inputs, noteInput, "the subflow's StartNode");
      if (!problem && Array.isArray(stepNode.inputs)) problem = portProblem(stepNode.inputs, noteInput, "step");
    } else {
      problem = portProblem(stepNode.inputs, noteInput, "step");
    }
    if (problem) return refuse(problem);

    // Exclusive delivery from the StartNode.
    const incoming = edges.filter((e) => refId(e.destination_node) === step && e.destination_input === noteInput);
    if (incoming.length !== 1) return refuse(`exactly one edge must end at step input "${noteInput}" (found ${incoming.length})`);
    const output = incoming[0].source_output;
    if (refId(incoming[0].source_node) !== startId || !isRecord(start) || typeof output !== "string") {
      return refuse("the note edge must start at the flow's StartNode");
    }
    const startListProblem = listProblem(start, "the StartNode");
    if (startListProblem) return refuse(startListProblem);
    const exposed = Array.isArray(start.outputs) ? start.outputs : start.inputs;
    const startProblem = portProblem(exposed, output, "the StartNode") ?? portProblem(oas.inputs, output, "the flow's root inputs");
    if (startProblem) return refuse(startProblem);
    const fanOut = edges.filter((e) => refId(e.source_node) === startId && e.source_output === output);
    if (fanOut.length !== 1) return refuse(`the StartNode output "${output}" feeds another input too`);
  }
  return null;
}
