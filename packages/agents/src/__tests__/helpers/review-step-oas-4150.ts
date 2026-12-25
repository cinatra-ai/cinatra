/**
 * cinatra#4150: a package's flow with one step marked for artifact review, for
 * the tests of the install roads. `base` is the harness's own document.
 *   - "root": the step is listed in the root flow's nodes;
 *   - "embedded": the step is inside a flow the root flow embeds.
 * `surfaced` sets surfaceGateInputs, which makes the targets input one the run
 * can supply.
 */
export function withReviewStep(
  base: Record<string, unknown>,
  place: "root" | "embedded",
  { surfaced = true }: { surfaced?: boolean } = {},
): Record<string, unknown> {
  const review = {
    component_type: "InputMessageNode",
    id: `${place}-review`,
    name: `${place}-review`,
    inputs: [{ title: "reviewTargets", type: "string" }],
    outputs: [{ title: "user_provided_input", type: "string" }],
    metadata: {
      cinatra: { artifactReview: { targetsInput: "reviewTargets" }, ...(surfaced ? { surfaceGateInputs: true } : {}) },
    },
  };
  const flow = (id: string, stepKey: string, step: Record<string, unknown>) => ({
    component_type: "Flow",
    id,
    name: id,
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: ["start", stepKey].map((key) => ({ $component_ref: key })),
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [] },
      [stepKey]: step,
    },
  });
  const root =
    place === "root"
      ? flow("fixture", "review", review)
      : flow("fixture", "sub", {
          component_type: "FlowNode",
          id: "sub",
          name: "sub",
          subflow: flow("inner", "review", review),
        });
  return { ...base, ...root };
}
