// red-first-expect: passthrough_step_argument_not_shown
/**
 * cinatra#3745 — the arguments of a publishing step's own call are built from the step's written flow and the frozen
 * values of the released decision; a sent argument that differs, or a written form the host cannot read, is refused.
 * The road around it runs on a database in passthrough-declared-step-3745.integration.test.ts.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../agent-run-serde", () => ({
  RunStepToolPolicyRefusal: class extends Error { constructor(readonly code: string) { super(code); } },
}));

type Args = { source: string; stepId: string; toolName: string; sent: unknown; declared: unknown; surfaced: object;
  itemsShown: boolean; approvedItemShown?: boolean };
let mod: { reviewedStepArguments: (i: Args) => unknown; assertPassthroughStepTool: (s: string, id: string, tool: string) => unknown };
beforeAll(async () => {
  // Through a name, so a tree without the module fails by the assertions below and not by the import.
  const path = "../run-action-decision-consumption";
  mod = await import(/* @vite-ignore */ path).catch(() => ({}));
});

const URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const api = (data: object, url = URL) => ({ component_type: "ApiNode", url, data });
const publishes = { metadata: { cinatra: { publishes: true } } };
const outputs = (...titles: string[]) => titles.map((title) => ({ title }));
const ref = (key: string) => ({ $component_ref: key });
const edge = (from: string, input: string, to = "w") =>
  ({ source_node: ref(from), source_output: input, destination_node: ref(to), destination_input: input });

/** What the host sends for the step's argument written as `written` when `sent` came in, or the refusal's code. */
function args(written: unknown, sent: unknown, over: {
  surfaced?: object; itemsShown?: boolean; edges?: unknown[]; from?: object; collision?: boolean } = {}) {
  expect(typeof mod.reviewedStepArguments).toBe("function");
  const nodes = {
    w: { ...api({ tool: "t", input: { a: written } }), id: "step-w", ...publishes },
    r: { ...(over.from ?? api({ tool: "code" })), id: "step-r", outputs: outputs("x", "y") },
    start: { component_type: "StartNode", id: "step-start", outputs: outputs("y") },
    ...(over.collision ? { "step-w": { ...api({ tool: "other" }), id: "other" } } : {}),
  };
  const source = JSON.stringify({ component_type: "Flow", nodes: Object.keys(nodes).map(ref),
    data_flow_connections: over.edges ?? [edge("r", "x"), edge("r", "y")], $referenced_components: nodes });
  try {
    return (mod.reviewedStepArguments({ source, stepId: "step-w", toolName: "t", sent: { a: sent },
      surfaced: over.surfaced ?? { x: "one", y: { b: [1, "é<"] } }, declared: [{ label: "x", input: "x" }],
      itemsShown: over.itemsShown ?? true }) as { a: unknown }).a;
  } catch (err) { return (err as { code?: string }).code; }
}
const UNREADABLE = "passthrough_step_argument_unreadable";
const DIFFERS = "passthrough_step_argument_not_released";
const NOT_SHOWN = "passthrough_step_argument_not_shown";

describe("values from the step that made the reviewed item", () => {
  const link = (from: string, output: string | null, to: string, input: string) => ({
    source_node: ref(from), source_output: output ?? undefined, destination_node: ref(to), destination_input: input,
  });
  const extract = { component_type: "PluginExtractNode", outputs: outputs("title", "text", "item") };
  const file = (content = "{# {{ draft }} #}{{ draft | tojson }}") =>
    ({ ...api({ tool: "artifact_materialize", input: { content, memberContentField: "text", memberTitleField: "title" } }),
      outputs: outputs("reviewTargets", "other") });
  const nested = (second: object) => ({ component_type: "FlowNode", subflow: {
    component_type: "Flow", nodes: [ref("second")], $referenced_components: { second: { id: "step-second", ...second } },
  } });
  const review = { component_type: "InputMessageNode",
    metadata: { cinatra: { artifactReview: { targetsInput: "items" } } } };
  const frozen = { title: "New title", text: "First\nsecond" };
  const sent = { ...frozen, json: JSON.stringify(frozen) };

  function publish(over: { nodes?: Record<string, object>; extra?: unknown[]; draftFrom?: string;
    writeOutput?: string | null; draftOutput?: string | null; reviewFrom?: string; output?: string;
    shownItems?: number; omitApproval?: boolean; sent?: object } = {}) {
    const { writeOutput = "title", draftOutput = "item", shownItems = 1 } = over;
    const nodes = {
      make: extract, other: { ...extract, outputs: outputs("text", "item", "reviewTargets") }, file: file(), review,
      w: { ...publishes, ...api({ tool: "write", input: { title: "{{ title }}", text: "{{ text }}",
        json: '{"title":{{ title | tojson }},"text":{{ text | tojson }}}' } }) },
      ...over.nodes,
    };
    const source = JSON.stringify({ component_type: "Flow", nodes: Object.keys(nodes).map(ref),
      $referenced_components: Object.fromEntries(Object.entries(nodes).map(([key, node]) =>
        [key, { id: `step-${key}`, ...node }])),
      data_flow_connections: [
        link("make", writeOutput, "w", "title"), link("make", "text", "w", "text"),
        link(over.draftFrom ?? "make", draftOutput, "file", "draft"),
        link(over.reviewFrom ?? "file", over.output ?? "reviewTargets", "review", "items"),
        ...(over.extra ?? []),
      ] });
    return mod.reviewedStepArguments({ source, stepId: "step-w", toolName: "write", sent: over.sent ?? sent,
      declared: [{ kind: "artifacts", input: "items", label: "Items" }], surfaced: frozen,
      itemsShown: shownItems > 0, ...(over.omitApproval ? {} : { approvedItemShown: shownItems === 1 }) });
  }

  it("serves the frozen title and text directly and as JSON", () => {
    expect(publish({ sent: { ...sent, json: JSON.stringify(frozen, null, 2) } })).toEqual(sent);
  });
  it("allows a null model configuration", () => {
    expect(publish({ nodes: { make: { ...extract, llm_config: null } } })).toEqual(sent);
  });
  it("still compares the sent text", () => {
    expect(() => publish({ sent: { ...sent, text: "changed" } })).toThrow(DIFFERS);
  });

  const refused: [string, Parameters<typeof publish>[0]][] = [
    ["no shown items", { shownItems: 0 }],
    ["two shown items", { shownItems: 2 }],
    ["no approval flag", { omitApproval: true }],
    ["a single filing", { nodes: { file: { ...file(),
      ...api({ tool: "artifact_materialize", input: { content: "{{ draft | tojson }}" } }) } } }],
    ["an undeclared output to the publishing step", { writeOutput: "unknown" }],
    ["an undeclared output to the filing step", { draftOutput: "unknown" }],
    ["an undeclared output to the review step", { nodes: { file: { ...file(), outputs: outputs("other") } } }],
    ["a blank output", { writeOutput: " ", nodes: { make: { ...extract, outputs: outputs(" ", "text", "item") } } }],
    ["a doubled declaration", { nodes: { make: { ...extract, outputs: outputs("title", "title", "text", "item") } } }],
    ["a missing output to the publishing step", { writeOutput: null }],
    ["an empty output to the publishing step", { writeOutput: "" }],
    ["a missing output to the filing step", { draftOutput: null }],
    ["an empty output to the filing step", { draftOutput: "" }],
    ["a second source", { extra: [link("other", "text", "w", "text")] }],
    ["an extract with a model", { nodes: { make: { ...extract, llm_config: {} } } }],
    ["a template", { nodes: { make: { ...extract, component_type: "PluginTemplateNode" } } }],
    ["a model step", { nodes: { make: { ...extract, ...api({}, "{{CINATRA_BASE_URL}}/api/llm-bridge") } } }],
    ["the start input", { nodes: { make: { ...extract, component_type: "StartNode" } } }],
    ["an echo", { nodes: { make: { ...extract, ...api({ tool: "echo", result_input_passthrough: ["text"] }) } } }],
    ["content from another step", { draftFrom: "other" }],
    ["a second content source", { extra: [link("other", "item", "file", "draft")] }],
    ["extra content", { nodes: { file: file("[{{ draft | tojson }}]") } }],
    ["plain content", { nodes: { file: file("{{ draft }}") } }],
    ["a second filing step", { nodes: { second: file() } }],
    ["a nested filing step", { nodes: { inner: nested(file()) } }],
    ["a dynamic tool", { nodes: { second: api({ tool: "{{ tool }}" }) } }],
    ["a dynamic filing tool", { nodes: { file: { ...file(),
      data: { ...file().data, tool: "{{ tool }}" } } } }],
    ["a second review", { nodes: { second: review } }],
    ["a nested review", { nodes: { inner: nested(review) } }],
    ["review from another step", { reviewFrom: "other" }],
    ["review from another output", { output: "other" }],
    ["a second review source", { extra: [link("other", "reviewTargets", "review", "items")] }],
    ["an unreadable edge", { extra: [{ odd: true }] }],
  ];
  it.each(refused)("refuses %s", (_, over) => {
    expect(() => publish(over)).toThrow(NOT_SHOWN);
  });
});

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

  it("ignores edges to another component keyed by the writing step's id", () => {
    expect(args("{{ y }}", "one", { surfaced: { y: "one" }, collision: true,
      edges: [edge("r", "y", "step-w")] })).toBe(NOT_SHOWN);
  });

  it("refuses a value the card did not draw unless it stands beside a shown item and only code steps made it", () => {
    const sent = '{"b":[1,"é<"]}';
    const y = (over: Parameters<typeof args>[2]) => args("{{ y | tojson }}", sent, over);
    expect(y({})).toBe(sent);
    expect(y({ itemsShown: false })).toBe(NOT_SHOWN);
    expect(y({ edges: [] })).toBe(NOT_SHOWN);
    expect(y({ edges: [edge("r", "y"), edge("start", "y")] })).toBe(NOT_SHOWN);
    expect(y({ edges: [edge("r", "y"), { odd: true }] })).toBe(NOT_SHOWN);
    expect(y({ from: api({}, "{{CINATRA_BASE_URL}}/api/llm-bridge") })).toBe(NOT_SHOWN);
    expect(y({ from: { component_type: "AgentNode" } })).toBe(NOT_SHOWN);
    expect(y({ from: api({ tool: "code", result_input_passthrough: ["y"] }) })).toBe(NOT_SHOWN);
    // A text row that is blank draws nothing.
    expect(args("{{ x }}", "  ", { surfaced: { x: "  " }, itemsShown: false })).toBe(NOT_SHOWN);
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
