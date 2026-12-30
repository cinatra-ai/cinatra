// The rules OAS-RUNTIME-001 to 005 on made-up flows (cinatra#7021): one flow
// that passes them all, and one change for each finding.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

type Json = Record<string, unknown>;

const ref = (id: string) => ({ $component_ref: id });
const text = (title: string, more: Json = {}) => ({ title, type: "string", ...more });
const edge = (from: string, output: string, to: string, input: string) => ({
  component_type: "DataFlowEdge",
  source_node: ref(from),
  source_output: output,
  destination_node: ref(to),
  destination_input: input,
});

/** A flow whose one call sends the topic and the run, and whose end gives the topic on. */
function flow(change: { inputs?: Json[]; start?: Json[]; call?: Json; end?: Json[]; edges?: Json[]; components?: Json; root?: Json } = {}): Json {
  const inputs = change.inputs ?? [text("topic"), text("cinatra_run_id")];
  return {
    component_type: "Flow",
    id: "made-up-flow",
    start_node: ref("start"),
    inputs,
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", inputs: change.start ?? inputs },
      call: {
        component_type: "ApiNode",
        id: "call",
        url: "{{CINATRA_BASE_URL}}/api/plum",
        data: { topic: "{{ topic }}", run: "{{ agent_run_id }}" },
        inputs: [text("topic"), text("agent_run_id")],
        ...change.call,
      },
      end: { component_type: "EndNode", id: "end", outputs: change.end ?? [text("topic")] },
      ...change.components,
    },
    data_flow_connections: change.edges ?? [edge("start", "topic", "call", "topic"), edge("start", "cinatra_run_id", "call", "agent_run_id")],
    ...change.root,
  };
}

const RULES = ["OAS-RUNTIME-001", "OAS-RUNTIME-002", "OAS-RUNTIME-003", "OAS-RUNTIME-004", "OAS-RUNTIME-005"];
const found = (document: Json) =>
  scanOasForRuntimeInvariantFindings(document)
    .filter((finding) => RULES.includes(finding.code))
    .map((finding) => [finding.code, finding.location, finding.severity, finding.message]);

const CALL = '$referenced_components.call (Flow "made-up-flow")';
const says = (code: string, location: string, message: string) => [code, location, "blocker", expect.stringContaining(message)];

const topicEdge = edge("start", "topic", "call", "topic");
const NO_WAY = "agent_run_id DataFlowEdge does not resolve to a StartNode output backed by a matching Flow input";

const CASES: Array<[string, Json, unknown[]]> = [
  ["nothing in a flow that is right", flow(), []],
  ["nothing when the call declares no inputs", flow({ call: { inputs: undefined } }), []],
  ["a placeholder that is not declared", flow({ call: { inputs: [text("agent_run_id")] } }), [says("OAS-RUNTIME-001", CALL, 'does not declare ["topic"] in inputs[]')]],
  [
    "a declared input without a placeholder",
    flow({ call: { inputs: [text("topic"), text("agent_run_id"), text("tone")] } }),
    [says("OAS-RUNTIME-001", CALL, 'declares ["tone"] in inputs[] but the template body has no matching')],
  ],
  [
    "a JavaScript condition",
    flow({ root: { description: "{{ topic ? 'a' : 'b' }}" } }),
    [says("OAS-RUNTIME-002", "$.description", `"{{ topic ? 'a' : 'b' }}"`)],
  ],
  [
    "a whole number as the default of a number",
    flow({ root: { outputs: [{ title: "score", type: "number", default: 3 }, { title: "share", type: "number", default: 0.5 }, { title: "count", type: "integer", default: 3 }] } }),
    [says("OAS-RUNTIME-003", "$.outputs[0]", 'Property "score"')],
  ],
  [
    "agent_run_id that is not declared",
    flow({ call: { inputs: [text("topic")] } }),
    [says("OAS-RUNTIME-001", CALL, 'does not declare ["agent_run_id"]'), says("OAS-RUNTIME-004", CALL, 'does not declare "agent_run_id" in inputs[]')],
  ],
  ["agent_run_id without an edge", flow({ edges: [topicEdge] }), [says("OAS-RUNTIME-004", CALL, "no DataFlowEdge feeds it")]],
  [
    "nothing when agent_run_id has a default, an empty one too",
    flow({ edges: [topicEdge], call: { inputs: [text("topic"), text("agent_run_id", { default: "" })] } }),
    [],
  ],
  [
    "nothing when the start node gives agent_run_id under its own name",
    flow({ inputs: [text("topic"), text("agent_run_id")], edges: [topicEdge, edge("start", "agent_run_id", "call", "agent_run_id")] }),
    [],
  ],
  ["agent_run_id from another output of the start node", flow({ edges: [topicEdge, edge("start", "topic", "call", "agent_run_id")] }), [says("OAS-RUNTIME-004", CALL, NO_WAY)]],
  ["agent_run_id from another node", flow({ edges: [topicEdge, edge("end", "cinatra_run_id", "call", "agent_run_id")] }), [says("OAS-RUNTIME-004", CALL, NO_WAY)]],
  ["agent_run_id that the start node does not take", flow({ start: [text("topic")] }), [says("OAS-RUNTIME-004", CALL, NO_WAY)]],
  ["agent_run_id that the flow does not take", flow({ inputs: [text("topic")], start: [text("topic"), text("cinatra_run_id")] }), [says("OAS-RUNTIME-004", CALL, NO_WAY)]],
  [
    "an output of the end node without a source",
    flow({ end: [text("topic"), text("answer")] }),
    [says("OAS-RUNTIME-005", '$referenced_components.end (Flow "made-up-flow")', 'EndNode declares output "answer"')],
  ],
  ["nothing when an edge gives the output", flow({ end: [text("answer")], edges: [topicEdge, edge("start", "cinatra_run_id", "call", "agent_run_id"), edge("call", "body", "end", "answer")] }), []],
  [
    "an output that the flow takes and the start node does not",
    flow({ inputs: [text("topic"), text("cinatra_run_id"), text("tone")], start: [text("topic"), text("cinatra_run_id")], end: [text("tone")] }),
    [says("OAS-RUNTIME-005", '$referenced_components.end (Flow "made-up-flow")', 'EndNode declares output "tone"')],
  ],
  [
    "a fault in a flow that a step contains",
    flow({ components: { step: { component_type: "FlowNode", id: "step", subflow: { ...flow({ end: [text("answer")] }), id: "inner-flow" } } } }),
    [says("OAS-RUNTIME-005", '$referenced_components.end (Flow "inner-flow")', 'EndNode declares output "answer"')],
  ],
];

describe("the runtime rules OAS-RUNTIME-001 to 005", () => {
  // The code moved; each case passes before the move too.
  // red-first-pin: finds nothing in a flow that is right
  // red-first-pin: finds nothing when the call declares no inputs
  // red-first-pin: finds a placeholder that is not declared
  // red-first-pin: finds a declared input without a placeholder
  // red-first-pin: finds a JavaScript condition
  // red-first-pin: finds a whole number as the default of a number
  // red-first-pin: finds agent_run_id that is not declared
  // red-first-pin: finds agent_run_id without an edge
  // red-first-pin: finds nothing when agent_run_id has a default, an empty one too
  // red-first-pin: finds nothing when the start node gives agent_run_id under its own name
  // red-first-pin: finds agent_run_id from another output of the start node
  // red-first-pin: finds agent_run_id from another node
  // red-first-pin: finds agent_run_id that the start node does not take
  // red-first-pin: finds agent_run_id that the flow does not take
  // red-first-pin: finds an output of the end node without a source
  // red-first-pin: finds nothing when an edge gives the output
  // red-first-pin: finds an output that the flow takes and the start node does not
  // red-first-pin: finds a fault in a flow that a step contains
  it.each(CASES)("finds %s", (_name, document, expected) => {
    expect(found(document)).toEqual(expected);
  });

  it("reads each case with the functions of the check package", async () => {
    for (const file of ["agent-flow-graph.mjs", "agent-flow-runtime.mjs"]) {
      expect(existsSync(new URL(`../../../extensions/check/src/${file}`, import.meta.url)), `${file} stands in the check package`).toBe(true);
    }
    const { iterFlowComponents } = await import("../../../extensions/check/src/agent-flow-graph.mjs");
    const rules = await import("../../../extensions/check/src/agent-flow-runtime.mjs");
    for (const [name, document, expected] of CASES) {
      const findings = [
        ...rules.scanForJsTernaryPlaceholders(document),
        ...rules.scanForFloatPropertyIntegerDefault(document),
        ...[...iterFlowComponents(document)].flatMap((component) => [
          ...rules.scanApiNodePlaceholderInputsParity(component),
          ...rules.scanAgentRunIdPropagation(component),
          ...rules.scanEndNodeOutputSources(component),
        ]),
      ];
      expect(findings.map((finding) => [finding.code, finding.location, finding.severity, finding.message]), name).toEqual(expected);
    }
  });
});
