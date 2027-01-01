// cinatra#5378: the agent-creation review takes its reviewers from the agents
// that declare `cinatra.newAgentReview` in their own manifests. The generated
// list (the generator's output) is replaced by made-up agents of scope
// example-org; core names none of them.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const generated = vi.hoisted(() => ({
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean }>,
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_AGENT_ROLE_BINDINGS: {
    "agent-author": "@example-org/author-agent",
    "new-agent-rule-check": "@example-org/rule-check-agent",
  },
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return generated.reviewers;
  },
}));

const { mockLlmTask, mockSkillAwareLlmTask, mockResolveForAgent, flowRoot } = vi.hoisted(() => ({
  mockLlmTask: vi.fn(),
  mockSkillAwareLlmTask: vi.fn(),
  mockResolveForAgent: vi.fn(),
  // The directory the reviewers' flow files are read from; set per test.
  flowRoot: { dir: "" },
}));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveDevExtensionSourceRoot: () => flowRoot.dir,
  resolveAgentRuntimeMountDir: () => flowRoot.dir,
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
      resolveForAgent: (...args: unknown[]) => mockResolveForAgent(...args),
    },
  }),
}));

type Review = { ok: boolean; ranAdvisoryAgents: string[]; blockers: Array<{ code: string }>; warnings: Array<{ code: string; source: string; message: string }> };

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

// The rule-check agent's flow (cinatra#6323): one step that calls the host's
// lint scan tool with the flow's own inputs.
async function writeRuleCheckFlow(root: string): Promise<void> {
  const dir = join(root, "example-org", "rule-check-agent", "cinatra");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "oas.json"),
    JSON.stringify({
      start_node: { $component_ref: "start" },
      nodes: [{ $component_ref: "start" }, { $component_ref: "scan" }, { $component_ref: "end" }],
      control_flow_connections: [
        { from_node: { $component_ref: "start" }, to_node: { $component_ref: "scan" } },
        { from_node: { $component_ref: "scan" }, to_node: { $component_ref: "end" } },
      ],
      $referenced_components: {
        start: { component_type: "StartNode" },
        end: { component_type: "EndNode" },
        scan: {
          component_type: "ApiNode",
          url: "{{CINATRA_BASE_URL}}/api/oas-lint/scan-all",
          http_method: "POST",
          data: { oasJson: "{{ oasJson }}", packageJson: "{{ packageJson }}" },
        },
      },
    }),
  );
}

// A reviewer's own flow file: `<root>/<scope>/<name>/cinatra/oas.json`, with the
// `review` ApiNode that holds its prompt.
async function writeReviewerFlow(root: string, scope: string, name: string): Promise<void> {
  const dir = join(root, scope, name, "cinatra");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "oas.json"),
    JSON.stringify({
      $referenced_components: {
        review: {
          component_type: "ApiNode",
          data: { system: `own prompt of ${name}`, user: "reviewContext: {{ reviewContext }}" },
        },
      },
    }),
  );
}

beforeEach(async () => {
  mockLlmTask.mockReset();
  mockSkillAwareLlmTask.mockReset();
  mockResolveForAgent.mockReset();
  mockLlmTask.mockResolvedValue({ text: "[]" });
  mockResolveForAgent.mockResolvedValue({ skillIds: [] });
  generated.reviewers = [
    { lane: "alpha-review", packageName: "@example-org/alpha-review-agent", skipOneStepFlow: false },
    { lane: "beta-review", packageName: "@example-org/beta-review-agent", skipOneStepFlow: true },
  ];
  flowRoot.dir = await mkdtemp(join(tmpdir(), "creation-review-flows-"));
  await writeReviewerFlow(flowRoot.dir, "example-org", "alpha-review-agent");
  await writeReviewerFlow(flowRoot.dir, "example-org", "beta-review-agent");
  await writeRuleCheckFlow(flowRoot.dir);
});

afterEach(async () => {
  await rm(flowRoot.dir, { recursive: true, force: true });
  vi.restoreAllMocks();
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
      text: JSON.stringify([{ code: "made_up", severity: "blocker", message: "m", source: "rule-check" }]),
    });
    const result = await review(TRIVIAL_OAS);
    expect(result?.ok).toBe(true);
    expect(result?.warnings.map((w) => [w.code, w.source])).toEqual([["made_up", "agent-alpha-review"]]);
  });

  it("gives a lane named like the rule check no right to block", async () => {
    mockLlmTask.mockResolvedValue({
      text: JSON.stringify([{ code: "made_up", severity: "blocker", message: "m", source: "rule-check" }]),
    });
    for (const lane of ["lint-policy", "rule-check"]) {
      generated.reviewers = [{ lane, packageName: "@example-org/alpha-review-agent", skipOneStepFlow: false }];
      const result = await review(TRIVIAL_OAS);
      expect(result?.ok, lane).toBe(true);
      expect(result?.warnings.map((w) => [w.code, w.source])).toEqual([["made_up", `agent-${lane}`]]);
    }
  });

  it("runs no advisory reviewer when no agent declares the review", async () => {
    generated.reviewers = [];
    const result = await review(NON_TRIVIAL_OAS_WITH_HITL_GATE);
    expect(result?.ranAdvisoryAgents).toEqual([]);
    expect(mockLlmTask).not.toHaveBeenCalled();
  });
});

describe("agent_creation_review — a lane that runs short of its prompt or skills (cinatra#6314)", () => {
  const DEGRADED = ["review_lane_skills_unavailable", "review_lane_fallback_prompt"];
  const degraded = (r: Review | null) =>
    (r?.warnings ?? []).filter((w) => DEGRADED.includes(w.code)).map((w) => [w.code, w.source]);

  it("reports no such warning when every lane has its skills and its flow file", async () => {
    const result = await review(NON_TRIVIAL_OAS_WITH_HITL_GATE);
    expect(result?.ranAdvisoryAgents).toEqual(["agent-alpha-review", "agent-beta-review"]);
    expect(degraded(result)).toEqual([]);
  });

  it("names every lane in a warning when the skill catalog read fails, and still approves", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockResolveForAgent.mockRejectedValue(new Error("catalog down"));
    const result = await review(NON_TRIVIAL_OAS_WITH_HITL_GATE);
    expect(degraded(result)).toEqual([
      ["review_lane_skills_unavailable", "agent-alpha-review"],
      ["review_lane_skills_unavailable", "agent-beta-review"],
    ]);
    const messages = (result?.warnings ?? []).map((w) => w.message).join("\n");
    expect(messages).toContain("agent-alpha-review");
    expect(messages).toContain("agent-beta-review");
    // A warning never blocks the approval, and the lanes still ran.
    expect(result?.ok).toBe(true);
    expect(mockLlmTask).toHaveBeenCalledTimes(2);
    // The server log carries the reason; the report does not.
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("catalog down");
    expect(messages).not.toContain("catalog down");
  });

  it("names the lane in a warning when its flow file is missing, and only that lane", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    await rm(join(flowRoot.dir, "example-org", "beta-review-agent"), { recursive: true, force: true });
    const result = await review(NON_TRIVIAL_OAS_WITH_HITL_GATE);
    expect(degraded(result)).toEqual([["review_lane_fallback_prompt", "agent-beta-review"]]);
    const warning = result?.warnings.find((w) => w.code === "review_lane_fallback_prompt");
    expect(warning?.message).toContain("agent-beta-review");
    expect(result?.ok).toBe(true);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toContain("flow file not found");
    // The lane with a flow file ran on its own prompt, the other on the fallback.
    const systems = mockLlmTask.mock.calls.map((c) => (c[0] as { system: string }).system);
    expect(systems.some((t) => t === "own prompt of alpha-review-agent")).toBe(true);
    expect(systems.some((t) => t.includes('"beta-review" review agent'))).toBe(true);
  });

  it("reports both warnings on the lane that lacks both, and keeps the lane's own findings", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockResolveForAgent.mockRejectedValue(new Error("catalog down"));
    await rm(join(flowRoot.dir, "example-org", "alpha-review-agent"), { recursive: true, force: true });
    mockLlmTask.mockResolvedValue({
      text: JSON.stringify([{ code: "made_up", severity: "warning", message: "m" }]),
    });
    const result = await review(TRIVIAL_OAS);
    expect(result?.ranAdvisoryAgents).toEqual(["agent-alpha-review"]);
    expect(degraded(result)).toEqual([
      ["review_lane_skills_unavailable", "agent-alpha-review"],
      ["review_lane_fallback_prompt", "agent-alpha-review"],
    ]);
    expect(result?.warnings.some((w) => w.code === "made_up")).toBe(true);
  });

  it("names the lane when a per-lane catalog read fails inside the prompt loader", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockResolveForAgent.mockRejectedValue(new Error("catalog down"));
    const mod = await import("../agent-creation-review");
    const prompt = await mod.__testOnly.loadReviewerPrompt(
      { lane: "alpha-review", packageName: "@example-org/alpha-review-agent", skipOneStepFlow: false },
      "fallback",
      {} as never,
    );
    expect(prompt.skillIds).toEqual([]);
    expect(prompt.system).toBe("own prompt of alpha-review-agent");
    expect(prompt).toMatchObject({
      degradations: [{ code: "review_lane_skills_unavailable" }],
    });
  });
});
