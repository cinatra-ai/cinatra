// The rules OAS-RUNTIME-001 to 005 on made-up flows (cinatra#7021): one flow
// that passes them all, and one change for each finding.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { inputGateMountFindings } from "../../../extensions/check/src/agent-flow-runtime.mjs";
import { unsatisfiableHiddenInputFindings } from "../../../extensions/check/src/agent-flow-inputs.mjs";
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
const found = (document: Json) => scanOasForRuntimeInvariantFindings(document).filter((finding) => RULES.includes(finding.code));

const CALL = '$referenced_components.call (Flow "made-up-flow")';
const says = (code: string, location: string, message: string) => ({ code, severity: "blocker", message, location, source: "deterministic" });

const topicEdge = edge("start", "topic", "call", "topic");

// The complete sentences, as an author reads them.
const notDeclared = (name: string) =>
  `ApiNode "call" references {{ ${name} }} via url/http_method/api_spec_uri/data/query_params/headers but does not declare ["${name}"] in inputs[]. pyagentspec will reject this at mount: "received a property titled '<name>' but expected only properties with the titles: [...]". Either add the missing input(s) to the ApiNode inputs[], or remove the unmatched {{ ... }} placeholder(s) from the template body. (Filtered placeholders like {{ x | tojson }} are invisible to pyagentspec's regex — use a {# pyagentspec-input-hint: {{ name }} #} comment sentinel to expose the names while preserving the filter; see docs/developing-agents.md.)`;
const noWay = (flowInputs: string, startInputs: string) =>
  `ApiNode "call" agent_run_id DataFlowEdge does not resolve to a StartNode output backed by a matching Flow input. The DFE must source from the StartNode (component_ref="start") with source_output "cinatra_run_id" (canonical email-outreach pattern) or "agent_run_id" (legacy variant), and that name must appear in BOTH the Flow root inputs[] AND the StartNode inputs[] (and its outputs[], where it declares them), with the StartNode in the nodes[] of the flow. Flow inputs: [${flowInputs}]. StartNode outputs: [${startInputs}].`;
const noSource = (name: string) =>
  `EndNode declares output "${name}" but no DataFlowEdge sources it and no same-named Flow input is available via the StartNode. pyagentspec's Flow loader will reject this at mount with: "the flow requires the input descriptor ... because some step requires it but that is not available in the StartStep". Three fixes by preference: (a) wire an explicit DataFlowEdge from the upstream node that actually produces "${name}"; (b) declare "${name}" in Flow inputs + StartNode inputs and add a DataFlowEdge start.${name} → end.${name} for trivial pass-through; (c) if nothing produces the value, drop "${name}" from the EndNode outputs[] AND Flow outputs[]. See docs/developing-agents.md.`;
const NOT_IN_THE_TEMPLATE =
  "ApiNode \"call\" declares [\"tone\"] in inputs[] but the template body has no matching bare {{ name }} placeholder for \"tone\". pyagentspec will reject this at mount: \"ApiNode component received a property titled '<name>' \" +\n          \"but expected only properties with the titles: [...]\". Either remove the dead input(s) from inputs[], OR if the value is actually used via a filter (e.g. {{ tone | tojson }}), add a {# pyagentspec-input-hint: {{ tone }} #} comment sentinel to the template body. (Comment sentinels are invisible at render time but match pyagentspec's regex; see docs/developing-agents.md.)";
const JAVASCRIPT_CONDITION =
  "Found JS-style ternary inside Jinja placeholder at $.description: \"{{ topic ? 'a' : 'b' }}\". This is broken twice — (a) Jinja conditional syntax uses {{ a if cond else b }}, not the JS `? :` form, so rendering raises a TemplateSyntaxError at runtime; (b) the names inside the ternary are invisible to pyagentspec's placeholder regex, so inputs declared in inputs[] will look \"extra\" and pyagentspec will reject the ApiNode at mount. Rewrite as {{ ' Title: ' + title if title else '' }} and (if the variable is still declared in inputs[]) add a {# pyagentspec-input-hint: {{ name }} #} comment sentinel. See docs/developing-agents.md.";
const WHOLE_NUMBER =
  "Property \"score\" at $.outputs[0] declares \"type\":\"number\" with an integer literal default (3). pyagentspec maps \"type\":\"number\" to FloatProperty, and constructing FloatProperty(default_value=3) with an integer literal raises \"Error when initializing: FloatProperty(...)\" at mount. Change \"type\":\"integer\" (preferred when the field semantically holds a count), or supply a default with a fraction (e.g. 0.5). Applies to inputs[], outputs[], EndNode passthroughs, and ApiNode inputs/outputs equally — a single missed location is enough to fail the mount. See docs/developing-agents.md.";
const RUN_NOT_DECLARED =
  "ApiNode \"call\" references {{ agent_run_id }} in its template body but does not declare \"agent_run_id\" in inputs[]. pyagentspec will reject this at mount with the same \"expected only properties with the titles: [...]\" error as a normal parity break (OAS-RUNTIME-001). Add { \"title\": \"agent_run_id\", \"type\": \"string\" } to the ApiNode inputs[], and ensure a DataFlowEdge sources it from the StartNode (canonical pattern uses start.cinatra_run_id → call.agent_run_id; any bundled flow agent's cinatra/oas.json shows the shape).";
const RUN_WITHOUT_EDGE =
  "ApiNode \"call\" declares \"agent_run_id\" in inputs[] but no DataFlowEdge feeds it. The Flow loader will reject this at mount with \"the flow requires the input descriptor ... because some step requires it but that is not available in the StartStep\". Add a DataFlowEdge whose destination_node is \"call\" and destination_input is \"agent_run_id\", sourcing it from the StartNode output (either start.cinatra_run_id — canonical email-outreach pattern — or start.agent_run_id — legacy variant).";

const CASES: Array<[string, Json, unknown[]]> = [
  ["nothing in a flow that is right", flow(), []],
  ["nothing when the call declares no inputs", flow({ call: { inputs: undefined } }), []],
  ["a placeholder that is not declared", flow({ call: { inputs: [text("agent_run_id")] } }), [says("OAS-RUNTIME-001", CALL, notDeclared("topic"))]],
  [
    "a declared input without a placeholder",
    flow({ call: { inputs: [text("topic"), text("agent_run_id"), text("tone")] } }),
    [says("OAS-RUNTIME-001", CALL, NOT_IN_THE_TEMPLATE)],
  ],
  [
    "a JavaScript condition",
    flow({ root: { description: "{{ topic ? 'a' : 'b' }}" } }),
    [says("OAS-RUNTIME-002", "$.description", JAVASCRIPT_CONDITION)],
  ],
  [
    "a whole number as the default of a number",
    flow({ root: { outputs: [{ title: "score", type: "number", default: 3 }, { title: "share", type: "number", default: 0.5 }, { title: "count", type: "integer", default: 3 }] } }),
    [says("OAS-RUNTIME-003", "$.outputs[0]", WHOLE_NUMBER)],
  ],
  [
    "agent_run_id that is not declared",
    flow({ call: { inputs: [text("topic")] } }),
    [says("OAS-RUNTIME-001", CALL, notDeclared("agent_run_id")), says("OAS-RUNTIME-004", CALL, RUN_NOT_DECLARED)],
  ],
  ["agent_run_id without an edge", flow({ edges: [topicEdge] }), [says("OAS-RUNTIME-004", CALL, RUN_WITHOUT_EDGE)]],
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
  ["agent_run_id from another output of the start node", flow({ edges: [topicEdge, edge("start", "topic", "call", "agent_run_id")] }), [says("OAS-RUNTIME-004", CALL, noWay("topic, cinatra_run_id", "topic, cinatra_run_id"))]],
  ["agent_run_id from another node", flow({ edges: [topicEdge, edge("end", "cinatra_run_id", "call", "agent_run_id")] }), [says("OAS-RUNTIME-004", CALL, noWay("topic, cinatra_run_id", "topic, cinatra_run_id"))]],
  ["agent_run_id that the start node does not take", flow({ start: [text("topic")] }), [says("OAS-RUNTIME-004", CALL, noWay("topic, cinatra_run_id", "topic"))]],
  ["agent_run_id that the flow does not take", flow({ inputs: [text("topic")], start: [text("topic"), text("cinatra_run_id")] }), [says("OAS-RUNTIME-004", CALL, noWay("topic", "topic, cinatra_run_id"))]],
  [
    "an output of the end node without a source",
    flow({ end: [text("topic"), text("answer")] }),
    [says("OAS-RUNTIME-005", '$referenced_components.end (Flow "made-up-flow")', noSource("answer"))],
  ],
  ["nothing when an edge gives the output", flow({ call: { outputs: [text("body")] }, end: [text("answer")], edges: [topicEdge, edge("start", "cinatra_run_id", "call", "agent_run_id"), edge("call", "body", "end", "answer")] }), []],
  [
    "an output that the flow takes and the start node does not",
    flow({ inputs: [text("topic"), text("cinatra_run_id"), text("tone")], start: [text("topic"), text("cinatra_run_id")], end: [text("tone")] }),
    [says("OAS-RUNTIME-005", '$referenced_components.end (Flow "made-up-flow")', noSource("tone"))],
  ],
  [
    "a fault in a flow that a step contains",
    flow({ components: { step: { component_type: "FlowNode", id: "step", subflow: { ...flow({ end: [text("answer")] }), id: "inner-flow" } } } }),
    [says("OAS-RUNTIME-005", '$referenced_components.end (Flow "inner-flow")', noSource("answer"))],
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
    expect(found(document)).toStrictEqual(expected);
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
      expect(findings, name).toStrictEqual(expected);
    }
  });
});

describe("the hidden inputs of a flow (OAS-RUNTIME-014), read in the check package", () => {
  const read = (more: Json, inputs: Json[]) => ({ flowId: "made-up-flow", flowInputTitles: inputs.map((i) => i.title as string), flowInputDefaults: new Set<string>(), startHidden: inputs.map((i) => i.title as string), ...more });
  const titles = (more: Json, exempt: (title: string) => boolean = () => false) =>
    unsatisfiableHiddenInputFindings(read(more, [text("secret"), text("cinatra_run_id"), text("agent_run_id")]), "made-up-agent", exempt).map((f) => [f.code, f.location]);
  const SECRET = [["OAS-RUNTIME-014", 'inputs[] "secret" (Flow "made-up-flow")']];

  // red-first-expect: is not a function
  it("finds a hidden input that nothing can supply", () => {
    expect(titles({})).toEqual(SECRET);
  });

  // red-first-expect: is not a function
  it("is fine with a default, with an input the platform fills and with one the caller exempts", () => {
    expect(titles({ flowInputDefaults: new Set(["secret"]) })).toEqual([]);
    expect(titles({}, (title) => title === "secret")).toEqual([]);
    expect(titles({ startHidden: ["cinatra_run_id", "agent_run_id"] })).toEqual([]);
  });
});

describe("an input gate of a flow (OAS-RUNTIME-013), read in the check package", () => {
  const gate = (more: Json) => inputGateMountFindings({ component_type: "InputMessageNode", id: "ask", ...more });

  // red-first-expect: is not a function
  it("finds nothing in a gate with one text output and plain input names", () => {
    expect(gate({ inputs: [text("topic")], outputs: [text("answer")] })).toEqual([]);
  });

  // red-first-expect: is not a function
  it("finds a gate with two outputs and one that is authored as the plugin form", () => {
    expect(gate({ outputs: [text("a"), text("b")] }).map((f) => [f.code, f.location])).toEqual([["OAS-RUNTIME-013", "$"]]);
    expect(inputGateMountFindings({ component_type: "PluginInputMessageNode", name: "ask" }).map((f) => f.code)).toEqual(["OAS-RUNTIME-013"]);
  });
});

describe("the declaration of an optional step, read in the check package", () => {
  // red-first-expect: agent-flow-optional.mjs
  it("reads a whole declaration and says what is wrong with another", async () => {
    const { readOptionalStepShape } = await import("../../../extensions/check/src/agent-flow-optional.mjs");
    expect(readOptionalStepShape({ tolerates: ["reported_failure", "could_not_run"], defaults: {} })).toEqual({
      ok: true,
      value: { tolerates: ["could_not_run", "reported_failure"], defaults: {} },
    });
    expect(readOptionalStepShape({ tolerates: ["reported_failure"], defaults: {} })).toEqual({ ok: false, reason: "does not list could_not_run in tolerates" });
  });
});
