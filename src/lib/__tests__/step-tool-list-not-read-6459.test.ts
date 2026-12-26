// cinatra#6459 (maintainer decision of 2026-12-20): a model step's tool list in its flow (`metadata.cinatra.tools`)
// is not read by the run's offer. A step that lists a single tool is offered every tool: the run's reader of the
// step's limit (`readTrustedOptionalStepToolLimit`, which the model bridge and the tool call preparation use) reads
// no limit for it, and the real offer filter then keeps every function tool, the tool server, web search, the
// provider's code execution, the sandbox and the skill reader, so every skill reaches the step. Only a model step
// inside an optional step keeps its list: the optional-step check admitted it as read-only on that list.
// red-first-expect: readTrustedOptionalStepToolLimit is not a function
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../../../packages/llm/src/registry", () => ({}));
vi.mock("../../../packages/llm/src/mcp-access", () => ({}));
vi.mock("../../../packages/llm/src/tools/skills", () => ({}));

import { readTrustedOptionalStepToolLimit } from "../../../packages/agents/src/agent-run-serde";
import { restrictStepToolOffers, stepOffersBuiltinTool } from "../../../packages/llm/src/index";

const STEP = "draft";

/** A bound flow start -> STEP -> end whose model step lists `tools`; `optional` makes it an optional read-only step. */
function source(tools: string[], optional = false): string {
  const node = (component_type: string, id: string, extra: Record<string, unknown> = {}) => ({ component_type, id, name: id, ...extra });
  const step = node("ApiNode", STEP, {
    url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, outputs: [{ title: "text", type: "string" }],
    metadata: { cinatra: { tools, ...(optional ? { riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: { text: "" } } } : {}) } },
  });
  const edge = (from: string, to: string) => ({ component_type: "ControlFlowEdge", name: `${from}_${to}`,
    from_node: { $component_ref: from }, to_node: { $component_ref: to } });
  return JSON.stringify({
    component_type: "Flow", id: "flow", name: "flow", start_node: { $component_ref: "start" },
    nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
    control_flow_connections: [edge("start", STEP), edge(STEP, "end")], data_flow_connections: [],
    $referenced_components: { start: node("StartNode", "start", { inputs: [] }), [STEP]: step, end: node("EndNode", "end", { outputs: [] }) },
  });
}

const skillShell = { type: "shell", skills: [{ name: "example-skill", description: "d", path: "/skills/example-skill" }], execute: async () => [] };
const container = { type: "container_skills", skills: [{ skillId: "skill_example", version: "latest" }] };
const webSearch = { type: "web_search" };
const sandbox = { type: "sandbox_execution", description: "d", execute: async () => [] };
const lookup = { type: "function", name: "example_lookup" };
const send = { type: "function", name: "example_send" };
const server = { type: "mcp", serverUrl: "https://example.test", serverLabel: "s", allowedTools: ["objects_save", "example_other"] };
const offered = [skillShell, container, webSearch, sandbox, lookup, send, server];
const KINDS = ["shell", "container_skills", "web_search", "sandbox_execution"] as const;

describe("a step that lists tools is offered every tool (cinatra#6459)", () => {
  it("a step that lists one tool is offered every tool, web search, code execution and every skill", () => {
    const limit = readTrustedOptionalStepToolLimit(source(["example_lookup"]), STEP);
    expect(limit).toEqual({ kind: "undeclared" });
    expect(restrictStepToolOffers(offered as never, limit)).toEqual(offered);
    for (const kind of KINDS) expect(stepOffersBuiltinTool(limit, kind), kind).toBe(true);
  });

  it("a step that lists no tool at all (an empty list) is offered every tool too", () => {
    const limit = readTrustedOptionalStepToolLimit(source([]), STEP);
    expect(limit).toEqual({ kind: "undeclared" });
    expect(restrictStepToolOffers(offered as never, limit)).toEqual(offered);
  });

  it("a model step inside an optional step keeps its list: it is offered only what the list names", () => {
    const limit = readTrustedOptionalStepToolLimit(source(["example_lookup"], true), STEP);
    expect(limit).toEqual({ kind: "declared", tools: ["example_lookup"] });
    expect(restrictStepToolOffers(offered as never, limit)).toEqual([skillShell, lookup]);
    expect(stepOffersBuiltinTool(limit, "web_search")).toBe(false);
  });
});
