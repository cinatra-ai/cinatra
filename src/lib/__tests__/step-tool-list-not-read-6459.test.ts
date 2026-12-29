// Model offers ignore authored lists. Optional steps get served reads, the skill readers and the web search.
// red-first-expect: readTrustedOptionalModelStep is not a function
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../../../packages/llm/src/registry", () => ({}));
vi.mock("../../../packages/llm/src/mcp-access", () => ({}));
vi.mock("../../../packages/llm/src/tools/skills", () => ({}));

import { READ_ONLY_STEP_BUILTIN_TOOLS, restrictStepToolOffers, stepOffersBuiltinTool } from "../../../packages/llm/src/index";

const STEP = "draft";

/** A bound flow start -> STEP -> end whose model step lists `tools`; `optional` makes it an optional read-only step. */
function source(tools: string[] | undefined, optional = false): string {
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
const outside = { ...server, serverLabel: "outside", allowedTools: ["example_other", "container_skills", "web_search", "sandbox_execute", "bash"] };
const offered = [skillShell, container, webSearch, sandbox, lookup, send, server, outside];
const KINDS = ["shell", "container_skills", "web_search", "sandbox_execution"] as const;

async function policyFor(tools?: string[], optional = false) {
  const { readTrustedOptionalModelStep } = await import("../../../packages/agents/src/agent-run-serde");
  if (!readTrustedOptionalModelStep(source(tools, optional), STEP)) return { kind: "undeclared" } as const;
  const { isMarkedReadOnly } = await import("../../../packages/mcp-server/src/delegated-chat-tool-policy");
  const registrations = {
    example_other: { annotations: { readOnlyHint: true } },
    objects_save: { annotations: { readOnlyHint: false } },
    example_send: {},
  };
  const names = Object.entries(registrations).filter(([, config]) => isMarkedReadOnly(config)).map(([name]) => name);
  return { kind: "declared", tools: names, builtinTools: READ_ONLY_STEP_BUILTIN_TOOLS, ownServer: (tool: unknown) => tool === server } as const;
}

describe("model tool offers ignore flow lists (cinatra#6459)", () => {
  it("an ordinary step gets the default offer with one listed tool or none", async () => {
    for (const tools of [["example_lookup"], []]) {
      const policy = await policyFor(tools);
      expect(policy.kind).toBe("undeclared");
      expect(restrictStepToolOffers(offered as never, policy)).toEqual(offered);
      for (const kind of KINDS) expect(stepOffersBuiltinTool(policy, kind), kind).toBe(true);
    }
  });

  it("an empty read listing removes the server even when its allow-list is unset", async () => {
    const policy = await policyFor([], true);
    const own = { ...server, allowedTools: null };
    expect(restrictStepToolOffers([own, webSearch] as never, {
      ...policy, kind: "declared", tools: [], ownServer: (tool: unknown) => tool === own,
    })).toEqual([webSearch]);
  });

  it("an optional model step keeps served reads, skill readers and web search, and nothing that runs code or touches files, whatever it lists", async () => {
    for (const tools of [undefined, [], ["objects_save", "example_send"], ["web_search"], ["sandbox_execution", "container_skills", "shell"]]) {
      const policy = await policyFor(tools, true);
      expect(restrictStepToolOffers(offered as never, policy)).toEqual([
        skillShell, webSearch, { ...server, allowedTools: ["example_other"] },
      ]);
      expect(KINDS.filter((kind) => stepOffersBuiltinTool(policy, kind))).toEqual(["web_search"]);
    }
  });
});
