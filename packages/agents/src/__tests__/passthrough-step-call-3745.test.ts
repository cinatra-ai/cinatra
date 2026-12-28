/**
 * cinatra#3745 — the arguments of a publishing step's own call are built from the step's written flow and the frozen
 * values of the released decision; a sent argument that differs, or a written form the host cannot read, is refused.
 * The road around it runs on a database in passthrough-declared-step-3745.integration.test.ts.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../agent-run-serde", () => ({
  RunStepToolPolicyRefusal: class extends Error { constructor(readonly code: string) { super(code); } },
}));

type Args = { destinationArgument?: string; inputParams?: string; personAnswers?: string | null; source: string; stepId: string; toolName: string; sent: unknown; declared: unknown; surfaced: object; contents: readonly string[] };
let mod: { reviewedStepArguments: (i: Args) => unknown; assertPassthroughStepTool: (s: string, id: string, tool: string) => unknown };
beforeAll(async () => {
  // Through a name, so a tree without the module fails by the assertions below and not by the import.
  const path = "../run-action-decision-consumption";
  mod = await import(/* @vite-ignore */ path).catch(() => ({}));
});

const URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const api = (data: object, url = URL) => ({ component_type: "ApiNode", url, data });

/** What the host sends for the step's argument written as `written` when `sent` came in, or the refusal's code. */
function args(written: unknown, sent: unknown, over: { surfaced?: object; contents?: readonly string[] } = {}) {
  expect(typeof mod.reviewedStepArguments).toBe("function");
  const source = JSON.stringify({ component_type: "Flow",
    $referenced_components: { w: { ...api({ tool: "t", input: { a: written } }), id: "w" } } });
  try {
    return (mod.reviewedStepArguments({ source, stepId: "w", toolName: "t", sent: { a: sent },
      surfaced: over.surfaced ?? { x: "one", y: { b: [1, "é<"] } }, declared: [{ label: "x", input: "x" }],
      contents: over.contents ?? [JSON.stringify({ cinatraCall: { y: { b: [1, "é<"] } } })] }) as { a: unknown }).a;
  } catch (err) { return (err as { code?: string }).code; }
}
const UNREADABLE = "passthrough_step_argument_unreadable";
const DIFFERS = "passthrough_step_argument_not_released";
const NOT_SHOWN = "passthrough_step_argument_not_shown";

describe("the arguments of a publishing step's own call", () => {
  it("reads text, whole numbers, comments, JSON text and nested values", () => {
    expect(args("p-{{ x }}{# {{ y }} #}", "p-one")).toBe("p-one");
    expect(args("{{x}}", "7", { surfaced: { x: 7 } })).toBe("7");
    expect(args("{{ y | tojson }}", '{ "b": [1, "\\u00e9\\u003c"] }')).toBe('{"b":[1,"é<"]}');
    expect(args({ n: [1, true, "{{ x }}"] }, { n: [1, true, "one"] })).toEqual({ n: [1, true, "one"] });
    expect(args("$& {{ x }}", "$& $1$&", { surfaced: { x: "$1$&" } })).toBe("$& $1$&");
  });

  it("refuses a sent value that differs in value, type, length or keys", () => {
    for (const [written, sent] of [["{{ x }}", "two"], ["{{ x }}", "one "], ["{{ y | tojson }}", '{"b":[1]}'], ["{{ y | tojson }}", "no"],
      [[1], [1, 2]], [1, "1"], [{ k: 1 }, { k: 1, l: 2 }], [{ k: 1 }, {}], [null, undefined], ["{{ missing }}", ""]] as const) {
      expect(args(written, sent), JSON.stringify(written)).toBe(DIFFERS);
    }
  });

  it("refuses every form it cannot read, whatever was sent", () => {
    for (const written of ["{% if x %}a{% endif %}", "{{ x | upper }}", "{{ x.b }}", "{{ x ~ 'a' }}", "{{ x", "{# open", "{{- x }}", "{{ y }}",
      "{{ x }}{{ y | tojson }}", "{{ y | tojson }} tail"]) {
      expect(args(written, "a"), written).toBe(UNREADABLE);
    }
    expect(args("{{ x }}", "0.5", { surfaced: { x: 0.5 } })).toBe(UNREADABLE);
    expect(args("{{ y | tojson }}", { b: [1, "é<"] })).toBe(UNREADABLE);
    expect(args("{{ x | tojson }}", "9007199254740992", { surfaced: { x: 9007199254740992 } })).toBe(UNREADABLE);
  });

  it.each([
    ["revision text", "plain text", "plain text"],
    ["whole document", '{"a":1}', '{"a":1}'],
    ["named member", "one", '{"cinatraCall":{"y":"one"}}'],
    ["array", [1, null], '{"cinatraCall":{"y":[1,null]}}'],
    ["object", { a: 1, b: false }, '{"cinatraCall":{"y":{"b":false,"a":1}}}'],
    ["null", null, '{"cinatraCall":{"y":null}}'],
  ] as const)("serves the approved %s", (_, value, text) => {
    const sent = JSON.stringify(value);
    const result = args("{{ y | tojson }}", sent, { surfaced: { y: value }, contents: [text] });
    expect(result, "the approved revision supplies the undrawn input").toBe(sent);
  });

  it.each([
    ["another document member", "y", "one", ['{"y":"one"}']],
    ["another input", "y", "one", ['{"cinatraCall":{"z":"one"}}']],
    ["nested call", "y", "one", ['{"nested":{"cinatraCall":{"y":"one"}}}']],
    ["inherited member", "__proto__", {}, ['{"cinatraCall":{}}']],
    ["missing member", "y", null, ['{"cinatraCall":{}}']],
    ["one character changed", "y", "one", ['{"cinatraCall":{"y":"onE"}}']],
    ["non-JSON fragment", "y", "one", ["one more"]],
    ["no contents", "y", "one", []],
    ["blank text row", "x", "  ", []],
  ] as const)("refuses %s", (_, name, value, contents) => {
    expect(args(`{{ ${name} | tojson }}`, JSON.stringify(value), { surfaced: { [name]: value }, contents })).toBe(NOT_SHOWN);
  });

  // A number is served only when the approved item writes it exactly as it would be sent.
  const servesNumber = (written: string, value: unknown) => args("{{ y | tojson }}", JSON.stringify(value),
    { surfaced: { y: value }, contents: [`{"other":1.0,"cinatraCall":{"y":${written}}}`] });
  it.each([["100", 100], ["0", 0], ["-7", -7], ["0.1", 0.1], ['{"amount":[2,-0.5]}', { amount: [2, -0.5] }]] as const)(
    "serves the number written as %s", (written, value) => {
      expect(servesNumber(written, value)).toBe(JSON.stringify(value));
    });
  it.each([
    ["1.0000000000000001", 1], ["-1.0000000000000001", -1], ["9007199254740993", 9007199254740992], ["1e-400", 0], ["1e400", null],
    ["0.30000000000000001", 0.3], ["1.0", 1], ["1.50", 1.5], ["1e2", 100], ["1E2", 100], ["-0", 0], ["-0", -0], ["-0.0", 0], ["0.0", 0], ["0", -0],
    ['"1"', 1], ["1", "1"], ["1", true], ['{"amount":[1.0]}', { amount: [1] }],
  ] as const)("refuses the approved %s for the frozen %j", (written, value) => {
    expect(servesNumber(written, value)).toBe(NOT_SHOWN);
  });

  const servesFrom = (content: string, value: unknown) => args("{{ y | tojson }}", JSON.stringify(value), { surfaced: { y: value }, contents: [content] });
  const LONG = String.raw`a \"quoted\": part `.repeat(12_000);
  it.each([
    ["true", '{"cinatraCall":{"y":true}}', true],
    ["false", '{"cinatraCall":{"y":false}}', false],
    ["a text with escapes", String.raw`{"cinatraCall":{"y":"\u0041 \"b\": \\"}}`, 'A "b": \\'],
    ["the same name in two objects", '{"y":"A","list":[{"y":"C"},{"y":"D"}],"cinatraCall":{"y":"B"}}', "B"],
    ["a long text", `{"cinatraCall" : {"y":"${LONG}"}}`, JSON.parse(`"${LONG}"`)],
  ])("serves %s", (_name, content, value) => {
    expect(servesFrom(content, value)).toBe(JSON.stringify(value));
  });
  it.each([
    ["a repeated input name", '{"cinatraCall":{"y":"A","y":"B"}}', "B"],
    ["a repeated input name with an escape", String.raw`{"cinatraCall":{"\u0079":"A","y":"B"}}`, "B"],
    ["a repeated call", '{"cinatraCall":{"y":"A"},"cinatraCall":{"y":"B"}}', "B"],
    ["a repeated name inside the value", '{"cinatraCall":{"y":{"to":"A","to":"B"}}}', { to: "B" }],
    ["JSON after a byte order mark", '\uFEFF{"cinatraCall":{"y":"B"}}', "B"],
  ])("refuses %s", (_name, content, value) => {
    expect(servesFrom(content, value)).toBe(NOT_SHOWN);
  });

  it("the step lists a tool only by its own fixed call of the host's route", () => {
    expect(typeof mod.assertPassthroughStepTool).toBe("function");
    const listed = (...nodes: object[]) => {
      const source = JSON.stringify({ component_type: "Flow",
        $referenced_components: Object.fromEntries(nodes.map((n, i) => [`n${i}`, { ...n, id: "w" }])) });
      try { mod.assertPassthroughStepTool(source, "w", "t"); return true; } catch { return false; }
    };
    expect(listed(api({ tool: "t" }))).toBe(true);
    expect(listed(api({ tool: "t" }), api({ tool: "t" }))).toBe(true);
    for (const nodes of [[], [api({ tool: "other" })], [api({ tool: "{{ t }}" })], [api({ tool: "t" }, "https://example.test/api/agents/passthrough")],
      [{ component_type: "AgentNode", url: URL, data: { tool: "t" } }], [api({ tool: "t" }), api({ tool: "other" })]]) {
      expect(listed(...nodes), JSON.stringify(nodes)).toBe(false);
    }
  });
});

describe("a connection chosen at the start", () => {
  const edge = (from: string, input: string) =>
    ({ source_node: { $component_ref: from }, destination_node: { $component_ref: "w" }, destination_input: input });
  const start = { ...edge("entry", "dock"), source_output: "choice" };
  const form = "{# {{ hint }} #}{{ dock }}";
  function review(over: { inputs?: unknown; flowInputs?: unknown; destinationArgument?: string; inputParams?: string; personAnswers?: string | null; edges?: unknown[]; outputs?: unknown;
    written?: object; sent?: object; value?: unknown } = {}) {
    const source = JSON.stringify({ component_type: "Flow", start_node: { $component_ref: "entry" }, inputs: over.flowInputs,
      nodes: ["entry", "other", "model", "w"].map((id) => ({ $component_ref: id })),
      data_flow_connections: over.edges ?? [start, { ...edge("entry", "words"), source_output: "message" }],
      $referenced_components: {
        entry: { id: "entry", component_type: "StartNode", inputs: "inputs" in over ? over.inputs : [{ title: "choice" }, { title: "message" }],
          ...("outputs" in over ? { outputs: over.outputs } : {}) },
        other: { id: "other", component_type: "StartNode", inputs: [{ title: "choice" }] },
        model: { id: "model", component_type: "AgentNode" },
        w: { id: "w", ...api({ tool: "ferry", input: { harbor: form, ...over.written } }) },
      } });
    try {
      return mod.reviewedStepArguments({ source, stepId: "w", toolName: "ferry", declared: [], contents: [],
        destinationArgument: "harbor", inputParams: '{"choice":"7","message":"hello"}', personAnswers: '{"choice":"7"}', ...over,
        surfaced: { dock: over.value ?? "7", words: "hello" }, sent: { harbor: "7", ...over.sent } });
    } catch (err) { return (err as { code?: string }).code; }
  }

  it("serves only the declared argument from the stored start output", () => {
    // red-first-expect: expected 'passthrough_step_argument_not_shown' to deeply equal
    expect(review()).toEqual({ harbor: "7" });
    expect(review({ destinationArgument: undefined })).toBe(NOT_SHOWN);
    expect(review({ destinationArgument: "elsewhere" })).toBe(NOT_SHOWN);
    expect(review({ written: { body: "{{ words }}" }, sent: { body: "hello" } })).toBe(NOT_SHOWN);
    expect(review({ written: { body: ["{{ dock }}"] }, sent: { body: ["7"] } })).toBe(NOT_SHOWN);
    expect(review({ written: { harbor: "x{{ dock }}" }, sent: { harbor: "x7" } })).toBe(NOT_SHOWN);
    expect(review({ written: { harbor: "{{ dock | tojson }}" }, sent: { harbor: '"7"' } })).toBe(NOT_SHOWN);
  });

  it("requires one readable edge from the flow's own start", () => {
    const other = { ...start, source_node: { $component_ref: "other" } };
    const model = { ...start, source_node: { $component_ref: "model" } };
    for (const edges of [[], [model], [other], [start, model], [start, start], [start, {}], [{ ...start, source_output: null }]]) {
      expect(review({ edges })).toBe(NOT_SHOWN);
    }
  });

  /** `review` over a whole flow of the test's own and its step "w". */
  function reviewFlow(flow: object): unknown {
    try {
      return mod.reviewedStepArguments({ source: JSON.stringify(flow), stepId: "w", toolName: "ferry", declared: [], contents: [],
        destinationArgument: "harbor", inputParams: '{"choice":"7"}', personAnswers: '{"choice":"7"}', surfaced: { dock: "7" }, sent: { harbor: "7" } });
    } catch (err) { return (err as { code?: string }).code; }
  }
  const ref = (id: string) => ({ $component_ref: id });
  const ENTRY = { id: "entry", component_type: "StartNode", inputs: [{ title: "choice" }] };
  const STEP = { id: "w", ...api({ tool: "ferry", input: { harbor: "{{ dock }}" } }) };
  const dataEdge = (source_node: unknown, source_output: string, destination_node: unknown, destination_input: string) =>
    ({ component_type: "DataFlowEdge", source_node, source_output, destination_node, destination_input });
  const flowOf = (start_node: unknown, nodes: unknown[], edges: unknown, components: object, id = "flow") =>
    ({ component_type: "Flow", id, start_node, nodes, data_flow_connections: edges, $referenced_components: components });
  const EDGE = dataEdge(ref("entry"), "choice", ref("w"), "dock");
  const NODES = { entry: ENTRY, w: STEP };

  it("reads an edge and its ends in each form that the flow's other readers take", () => {
    const listed = [ref("entry"), ref("w")];
    const inPlace = { component_type: "DataFlowEdge", source_node: ENTRY, source_output: "choice", destination_node: STEP, destination_input: "dock" };
    for (const [name, flow] of Object.entries({
      "in place": flowOf(ref("entry"), listed, [EDGE], NODES),
      "a referenced edge": flowOf(ref("entry"), listed, [ref("e")], { ...NODES, e: EDGE }),
      "an edge by its bare id": flowOf("entry", ["entry", "w"], ["e"], { ...NODES, e: dataEdge("entry", "choice", "w", "dock") }),
      "a start without an id": flowOf(ref("entry"), listed, [EDGE], { ...NODES, entry: { ...ENTRY, id: undefined } }),
      "ends in place": flowOf(ENTRY, [ENTRY, STEP], [inPlace], NODES),
    })) expect(reviewFlow(flow), name).toEqual({ harbor: "7" });
    for (const [name, edges, components] of [
      ["an edge that no entry has", [EDGE, ref("e")], NODES],
      ["a referenced second edge", [EDGE, ref("e")], { ...NODES, e: EDGE }],
      ["an end that no entry has", [EDGE, dataEdge(ref("gone"), "a", ref("w"), "b")], NODES],
      ["no list of edges", undefined, NODES],
      ["a start and a source without an id", [dataEdge(ref("other"), "choice", ref("w"), "dock")],
        { ...NODES, entry: { ...ENTRY, id: undefined }, other: { ...ENTRY, id: undefined } }],
      ["an edge to the same input of another step", [dataEdge(ref("entry"), "choice", ref("other"), "dock")],
        { ...NODES, other: { ...STEP, id: "other" } }],
      ["a start that is another kind of step", [EDGE], { ...NODES, entry: { ...ENTRY, component_type: "AgentNode" } }],
    ] as const) expect(reviewFlow(flowOf(ref("entry"), listed, edges, components)), name).toBe(NOT_SHOWN);
  });

  it("reads the edges of the flow itself, never those of a child flow", () => {
    const run = (edges: unknown[], childEdges: unknown[]) => {
      const child = flowOf(ref("entry"), [ref("entry"), ref("x")], childEdges, { entry: ENTRY, x: { id: "x", component_type: "AgentNode" }, w: STEP }, "child");
      return reviewFlow(flowOf(ref("entry"), [ref("entry"), ref("held"), ref("w")], edges, { ...NODES, held: { id: "held", component_type: "FlowNode", subflow: child } }));
    };
    expect(run([EDGE], [EDGE])).toEqual({ harbor: "7" });
    expect(run([EDGE], [ref("gone")])).toEqual({ harbor: "7" });
    expect(run([], [EDGE])).toBe(NOT_SHOWN);
  });

  it("requires the start to declare the output", () => {
    expect(review({ outputs: [{ title: "choice" }] })).toEqual({ harbor: "7" });
    for (const outputs of [[], [{ title: "message" }], [null], {}, null]) expect(review({ outputs })).toBe(NOT_SHOWN);
    const named = [{ title: "choice" }], unnamed = [{ title: "message" }];
    expect(review({ inputs: undefined, outputs: named, flowInputs: named })).toEqual({ harbor: "7" });
    expect(review({ inputs: undefined })).toBe(NOT_SHOWN);
    expect(review({ inputs: undefined, flowInputs: named })).toBe(NOT_SHOWN);
    expect(review({ inputs: unnamed, outputs: named })).toBe(NOT_SHOWN);
    expect(review({ flowInputs: unnamed })).toBe(NOT_SHOWN);
  });

  it("requires matching non-empty strings", () => {
    for (const inputParams of ['{"choice":"8"}', '{}', '{"choice":7}', 'null', 'broken']) {
      expect(review({ inputParams })).toBe(NOT_SHOWN);
      expect(review({ personAnswers: inputParams })).toBe(NOT_SHOWN);
    }
    expect(review({ personAnswers: null })).toBe(NOT_SHOWN);
    expect(review({ inputParams: '{"dock":"7"}' })).toBe(NOT_SHOWN);
    expect(review({ value: 7, inputParams: '{"choice":7}', personAnswers: '{"choice":7}' })).toBe(NOT_SHOWN);
    expect(review({ value: "", inputParams: '{"choice":""}', personAnswers: '{"choice":""}', sent: { harbor: "" } })).toBe(NOT_SHOWN);
  });
});
