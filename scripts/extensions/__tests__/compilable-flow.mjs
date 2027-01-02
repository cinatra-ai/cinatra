// A made-up flow that the compile of an installation takes, as far as the common
// extension check reads it (cinatra#7704). A test of another rule starts from it,
// so that it sees the findings of its own rule only.

const ref = (id) => ({ $component_ref: id });

/** The start step and the end step of the flow. */
export const ENDS = Object.freeze({
  start: Object.freeze({ component_type: "StartNode", id: "start", name: "start" }),
  end: Object.freeze({ component_type: "EndNode", id: "end", name: "end" }),
});

/** The flow, with these top level fields in place of its own. */
export const compilableFlow = (more = {}) => ({
  component_type: "Flow",
  agentspec_version: "26.1.0",
  id: "made-up-flow",
  name: "Made-up flow",
  metadata: { cinatra: { type: "leaf" } },
  inputs: [],
  outputs: [],
  start_node: ref("start"),
  nodes: [ref("start"), ref("end")],
  control_flow_connections: [{ component_type: "ControlFlowEdge", name: "start to end", from_node: ref("start"), to_node: ref("end") }],
  $referenced_components: { ...ENDS },
  ...more,
});
