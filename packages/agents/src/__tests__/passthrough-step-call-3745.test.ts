// red-first-expect: expected 'undefined' to be 'function'
/**
 * cinatra#3745 — the arguments of a publishing step's own call are built from the step's written flow and the frozen
 * values of the released decision; a sent argument that differs, or a written form the host cannot read, is refused.
 * The road around it runs on a database in passthrough-declared-step-3745.integration.test.ts.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../agent-run-serde", () => ({
  RunStepToolPolicyRefusal: class extends Error { constructor(readonly code: string) { super(code); } },
}));

type Args = { source: string; stepId: string; toolName: string; sent: unknown; declared: unknown; surfaced: object; itemsShown: boolean };
let mod: { reviewedStepArguments: (i: Args) => unknown; assertPassthroughStepTool: (s: string, id: string, tool: string) => unknown };
beforeAll(async () => {
  // Through a name, so a tree without the module fails by the assertions below and not by the import.
  const path = "../run-action-decision-consumption";
  mod = await import(/* @vite-ignore */ path).catch(() => ({}));
});

const URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const api = (data: object, url = URL) => ({ component_type: "ApiNode", url, data });
const edge = (from: string, input: string) =>
  ({ source_node: { $component_ref: from }, destination_node: { $component_ref: "w" }, destination_input: input });

/** What the host sends for the step's argument written as `written` when `sent` came in, or the refusal's code. */
function args(written: unknown, sent: unknown, over: { surfaced?: object; itemsShown?: boolean; edges?: unknown[]; from?: object } = {}) {
  expect(typeof mod.reviewedStepArguments).toBe("function");
  const source = JSON.stringify({ component_type: "Flow", data_flow_connections: over.edges ?? [edge("r", "x"), edge("r", "y")],
    $referenced_components: { w: { ...api({ tool: "t", input: { a: written } }), id: "w" }, r: over.from ?? api({ tool: "code" }) } });
  try {
    return (mod.reviewedStepArguments({ source, stepId: "w", toolName: "t", sent: { a: sent },
      surfaced: over.surfaced ?? { x: "one", y: { b: [1, "é<"] } }, declared: [{ label: "x", input: "x" }],
      itemsShown: over.itemsShown ?? true }) as { a: unknown }).a;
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
