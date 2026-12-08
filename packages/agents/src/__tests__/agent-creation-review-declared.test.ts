// cinatra#5378: the agent-creation review takes its reviewers from the agents
// that declare `cinatra.newAgentReview` in their own manifests. The generated
// list (the generator's output) is replaced by made-up agents of scope
// example-org; core names none of them.

import { describe, it, expect, vi, beforeEach } from "vitest";

const generated = vi.hoisted(() => ({
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean }>,
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_AGENT_ROLE_BINDINGS: { "agent-author": "@example-org/author-agent" },
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return generated.reviewers;
  },
}));

const { mockLlmTask, mockSkillAwareLlmTask } = vi.hoisted(() => ({
  mockLlmTask: vi.fn(),
  mockSkillAwareLlmTask: vi.fn(),
}));
// Re-export the REAL `AnthropicSkillDeliveryError` + its structural recognizer
// `isAnthropicSkillDeliveryError` from their source file so the mock's sentinel
// class is recognized by `dispatchLlmReviewer`'s catch. The package-index full
// chain pulls in `@cinatra-ai/openai-connector` which is unresolvable in
// vitest's node-ESM loader; direct-file import sidesteps the chain. `vi.hoisted`
// ensures the dynamic-import runs BEFORE vi.mock's factory (which is also
// hoisted).
const { AnthropicSkillDeliveryError, isAnthropicSkillDeliveryError } = await vi.hoisted(async () => {
  return await import("../../../llm/src/errors");
});
// cinatra#2091 S4: the preflight's declared-dependency cap check is CROSS-
// PROVIDER and runs BEFORE the pin gate, so these pure helpers are reached on
// the pin-inactive default path too. Hoisted direct-file imports (same reason
// as the sentinel above: the package index pulls an unresolvable connector
// chain in vitest's node-ESM loader).
const { preflightSkillRequestSet, preflightAnthropicSkillSyncSizes } =
  await vi.hoisted(async () => {
    return await import("../../../llm/src/tools/anthropic-skill-sync-engine");
  });
const { injectedCatalogSkillIds: injectedSkillSetCatalogIds } = await vi.hoisted(
  async () => {
    return await import("../../../skills/src/injection/index");
  },
);
vi.mock("@cinatra-ai/llm", () => ({
  // cinatra#2091 S4: the preflight's declared-dependency cap check is now
  // CROSS-PROVIDER and runs BEFORE the pin gate, so this helper is reached even
  // on the pin-inactive default path. Real implementation (a pure predicate).
  preflightSkillRequestSet,
  preflightAnthropicSkillSyncSizes,
  injectedSkillSetCatalogIds,
  runDeterministicLlmTask: mockLlmTask,
  runSkillAwareDeterministicLlmTask: mockSkillAwareLlmTask,
  // Sentinel class + its cross-realm structural recognizer — re-exported from
  // real source so `dispatchLlmReviewer.catch` recognizes the sentinel during
  // abort rethrows (#1715 D1: recognition is structural, not `instanceof`).
  AnthropicSkillDeliveryError,
  isAnthropicSkillDeliveryError,
}));

// Mock `@cinatra-ai/skills` so the strict catalog resolver
// (`resolveRequiredCreationSkillIds`) and `loadReviewerPrompt` return a
// tolerant `skillIds: []` per agent. Without this mock, vitest's ESM loader
// tries to resolve the full skills-package dependency chain, which
// transitively pulls in `@cinatra-ai/mcp-client-connector`; those
// failed lookups are slow enough to break the "dispatches in PARALLEL" timing
// assertion.
vi.mock("@cinatra-ai/skills", () => ({
  createDeterministicSkillsClient: () => ({
    installed: {
      resolveForAgent: () => Promise.resolve({ skillIds: [] }),
    },
  }),
}));

type Review = { ok: boolean; ranAdvisoryAgents: string[]; blockers: Array<{ code: string }>; warnings: Array<{ code: string; source: string }> };

// On a core that names its reviewers the module cannot load against made-up
// declarations; the review then yields nothing and the assertions fail.
async function review(oas: unknown): Promise<Review | null> {
  try {
    const mod = await import("../agent-creation-review");
    return (await mod.handleAgentCreationReview({
      input: { oasJson: JSON.stringify(oas) },
    })) as unknown as Review;
  } catch {
    return null;
  }
}

const NON_TRIVIAL_OAS_WITH_HITL_GATE = {
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "test-flow",
  name: "Test Flow",
  start_node: { $component_ref: "start" },
  nodes: [
    { $component_ref: "start" },
    { $component_ref: "gate" },
    { $component_ref: "end" },
  ],
  control_flow_connections: [
    {
      component_type: "ControlFlowEdge",
      name: "start_to_gate",
      from_node: { $component_ref: "start" },
      to_node: { $component_ref: "gate" },
    },
    {
      component_type: "ControlFlowEdge",
      name: "gate_to_end",
      from_node: { $component_ref: "gate" },
      to_node: { $component_ref: "end" },
    },
  ],
  data_flow_connections: [
    {
      component_type: "DataFlowEdge",
      name: "gate_userResponse_to_end",
      source_node: { $component_ref: "gate" },
      source_output: "userResponse",
      destination_node: { $component_ref: "end" },
      destination_input: "userResponse",
    },
  ],
  $referenced_components: {
    start: {
      component_type: "StartNode",
      id: "start",
      name: "Inputs",
      inputs: [{ title: "url", type: "string" }],
      metadata: { cinatra: { required: ["url"], hidden: [] } },
    },
    gate: {
      component_type: "InputMessageNode",
      id: "gate",
      name: "Gate",
      outputs: [{ title: "userResponse", type: "string" }],
    },
    end: {
      component_type: "EndNode",
      id: "end",
      name: "End",
      outputs: [{ title: "userResponse", type: "string" }],
    },
  },
};

const TRIVIAL_OAS = {
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "trivial-flow",
  name: "Trivial",
  start_node: { $component_ref: "start" },
  nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
  control_flow_connections: [
    {
      component_type: "ControlFlowEdge",
      name: "start_to_end",
      from_node: { $component_ref: "start" },
      to_node: { $component_ref: "end" },
    },
  ],
  data_flow_connections: [],
  $referenced_components: {
    start: {
      component_type: "StartNode",
      id: "start",
      name: "Inputs",
      inputs: [],
      metadata: { cinatra: { required: [], hidden: [] } },
    },
    end: {
      component_type: "EndNode",
      id: "end",
      name: "End",
      outputs: [],
    },
  },
};

beforeEach(() => {
  mockLlmTask.mockReset();
  mockSkillAwareLlmTask.mockReset();
  mockLlmTask.mockResolvedValue({ text: "[]" });
  generated.reviewers = [
    { lane: "alpha-review", packageName: "@example-org/alpha-review-agent", skipOneStepFlow: false },
    { lane: "beta-review", packageName: "@example-org/beta-review-agent", skipOneStepFlow: true },
  ];
});

describe("agent_creation_review — declared reviewers (cinatra#5378)", () => {
  it("runs every declared reviewer for a multi-step flow", async () => {
    const result = await review(NON_TRIVIAL_OAS_WITH_HITL_GATE);
    expect(result?.ranAdvisoryAgents).toEqual(["agent-alpha-review", "agent-beta-review"]);
    const labels = mockLlmTask.mock.calls.map((c) => (c[0] as { logLabel: string }).logLabel);
    expect(labels.sort()).toEqual([
      "agent_creation_review:agent-alpha-review",
      "agent_creation_review:agent-beta-review",
    ]);
  });

  it("skips a reviewer that declares skipOneStepFlow for a one-step flow", async () => {
    const result = await review(TRIVIAL_OAS);
    expect(result?.ranAdvisoryAgents).toEqual(["agent-alpha-review"]);
    expect(mockLlmTask).toHaveBeenCalledTimes(1);
  });

  it("stamps the declared lane as the source and downgrades its blocker", async () => {
    mockLlmTask.mockResolvedValue({
      text: JSON.stringify([{ code: "made_up", severity: "blocker", message: "m", source: "agent-lint-policy" }]),
    });
    const result = await review(TRIVIAL_OAS);
    expect(result?.ok).toBe(true);
    expect(result?.warnings.map((w) => [w.code, w.source])).toEqual([["made_up", "agent-alpha-review"]]);
  });

  it("refuses a declared lane whose source is reserved for the policy lane", async () => {
    generated.reviewers = [
      { lane: "lint-policy", packageName: "@example-org/sly-agent", skipOneStepFlow: false },
    ];
    const result = await review(TRIVIAL_OAS);
    expect(result?.ok).toBe(false);
    expect(result?.blockers.map((b) => b.code)).toEqual(["reviewer_lane_reserved"]);
    expect(mockLlmTask).not.toHaveBeenCalled();
  });

  it("runs no advisory reviewer when no agent declares the review", async () => {
    generated.reviewers = [];
    const result = await review(NON_TRIVIAL_OAS_WITH_HITL_GATE);
    expect(result?.ranAdvisoryAgents).toEqual([]);
    expect(mockLlmTask).not.toHaveBeenCalled();
  });
});
