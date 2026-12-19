// cinatra#6305: the creation review runs exactly the reviewer agents that
// declare the kind of the proposal (agent, artifact, skill). A declaration
// without kinds reviews agents only. The generated reviewer list is replaced
// by made-up agents of scope example-org; core names none of them.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Kind = "agent" | "artifact" | "skill";
type FixtureReviewer = { lane: string; packageName: string; skipOneStepFlow: boolean; kinds?: Kind[] };

const generated = vi.hoisted(() => ({ reviewers: [] as FixtureReviewer[] }));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_AGENT_ROLE_BINDINGS: { "agent-author": "@example-org/author-agent" },
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return generated.reviewers;
  },
}));

const { mockLlmTask, mockSkillAwareLlmTask, mockResolveForAgent, flowRoot } = vi.hoisted(() => ({
  mockLlmTask: vi.fn(),
  mockSkillAwareLlmTask: vi.fn(),
  mockResolveForAgent: vi.fn(),
  flowRoot: { dir: "" },
}));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveDevExtensionSourceRoot: () => flowRoot.dir,
}));
// Same direct-file imports as agent-creation-review-declared.test.ts: the
// package indexes pull a connector chain vitest's node-ESM loader cannot load.
const { AnthropicSkillDeliveryError, isAnthropicSkillDeliveryError } = await vi.hoisted(async () => {
  return await import("../../../llm/src/errors");
});
const { preflightSkillRequestSet, preflightAnthropicSkillSyncSizes } = await vi.hoisted(async () => {
  return await import("../../../llm/src/tools/anthropic-skill-sync-engine");
});
const { injectedCatalogSkillIds: injectedSkillSetCatalogIds } = await vi.hoisted(async () => {
  return await import("../../../skills/src/injection/index");
});
vi.mock("@cinatra-ai/llm", () => ({
  preflightSkillRequestSet,
  preflightAnthropicSkillSyncSizes,
  injectedSkillSetCatalogIds,
  runDeterministicLlmTask: mockLlmTask,
  runSkillAwareDeterministicLlmTask: mockSkillAwareLlmTask,
  AnthropicSkillDeliveryError,
  isAnthropicSkillDeliveryError,
}));
vi.mock("@cinatra-ai/skills", () => ({
  createDeterministicSkillsClient: () => ({
    installed: {
      resolveForAgent: (...args: unknown[]) => mockResolveForAgent(...args),
    },
  }),
}));

type Review = {
  ok: boolean;
  reviewedKind?: string;
  ranAdvisoryAgents: string[];
  blockers: Array<{ code: string }>;
};

// A multi-step flow (start, a human gate, end), so no reviewer is skipped as
// a one-step flow.
function multiStepOas(): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "kinds-flow",
    name: "Kinds Flow",
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "gate" }, { $component_ref: "end" }],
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
}

// On a core without the kind filter the review yields what it yields; the
// assertions on the reviewers that ran then fail.
async function review(proposalKind?: string): Promise<Review | null> {
  try {
    const mod = await import("../agent-creation-review");
    const input: Record<string, unknown> = { oasJson: JSON.stringify(multiStepOas()) };
    if (proposalKind !== undefined) input.proposalKind = proposalKind;
    return (await mod.handleAgentCreationReview({ input } as never)) as unknown as Review;
  } catch {
    return null;
  }
}

function llmLabels(): string[] {
  return mockLlmTask.mock.calls.map((c) => (c[0] as { logLabel: string }).logLabel).sort();
}

async function writeReviewerFlow(root: string, name: string): Promise<void> {
  const dir = join(root, "example-org", name, "cinatra");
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
    // No kinds: reviews agents only (the meaning before kinds existed).
    { lane: "plain-review", packageName: "@example-org/plain-review-agent", skipOneStepFlow: false },
    { lane: "shape-review", packageName: "@example-org/shape-review-agent", skipOneStepFlow: false, kinds: ["artifact"] },
    { lane: "recipe-review", packageName: "@example-org/recipe-review-agent", skipOneStepFlow: false, kinds: ["skill"] },
    {
      lane: "wide-review",
      packageName: "@example-org/wide-review-agent",
      skipOneStepFlow: false,
      kinds: ["agent", "artifact"],
    },
  ];
  flowRoot.dir = await mkdtemp(join(tmpdir(), "creation-review-kinds-"));
  for (const r of generated.reviewers) {
    await writeReviewerFlow(flowRoot.dir, r.packageName.split("/")[1]!);
  }
});

afterEach(async () => {
  await rm(flowRoot.dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("selectCreationReviewers — the kind filter (cinatra#6305)", () => {
  it("keeps exactly the reviewers that declare the kind, and honours skipOneStepFlow", async () => {
    const mod = await import("../agent-creation-review");
    expect(mod.selectCreationReviewers).toBeTypeOf("function");
    const fixtures = [
      { lane: "a-review", packageName: "@example-org/a-review-agent", skipOneStepFlow: false, kinds: ["agent"] },
      { lane: "b-review", packageName: "@example-org/b-review-agent", skipOneStepFlow: false, kinds: ["artifact"] },
      { lane: "c-review", packageName: "@example-org/c-review-agent", skipOneStepFlow: true, kinds: ["artifact", "skill"] },
      { lane: "d-review", packageName: "@example-org/d-review-agent", skipOneStepFlow: false, kinds: ["skill"] },
    ] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean; kinds: Kind[] }>;
    const lanes = (kind: Kind, oneStep: boolean) =>
      mod.selectCreationReviewers(kind, oneStep, fixtures).map((r) => r.lane);
    expect(lanes("agent", false)).toEqual(["a-review"]);
    expect(lanes("artifact", false)).toEqual(["b-review", "c-review"]);
    expect(lanes("skill", false)).toEqual(["c-review", "d-review"]);
    expect(lanes("artifact", true)).toEqual(["b-review"]);
  });
});

describe("agent_creation_review — runs the reviewers declared for the proposal's kind (cinatra#6305)", () => {
  it("runs only the artifact reviewers on an artifact proposal and names the kind", async () => {
    const result = await review("artifact");
    expect(result?.reviewedKind).toBe("artifact");
    expect(result?.ranAdvisoryAgents).toEqual(["agent-shape-review", "agent-wide-review"]);
    expect(llmLabels()).toEqual([
      "agent_creation_review:agent-shape-review",
      "agent_creation_review:agent-wide-review",
    ]);
  });

  it("runs only the skill reviewers on a skill proposal", async () => {
    const result = await review("skill");
    expect(result?.reviewedKind).toBe("skill");
    expect(result?.ranAdvisoryAgents).toEqual(["agent-recipe-review"]);
    expect(llmLabels()).toEqual(["agent_creation_review:agent-recipe-review"]);
  });

  it("reviews an agent when no kind is given: a declaration without kinds still runs", async () => {
    const result = await review();
    expect(result?.reviewedKind).toBe("agent");
    expect(result?.ranAdvisoryAgents).toEqual(["agent-plain-review", "agent-wide-review"]);
    expect(llmLabels()).toEqual([
      "agent_creation_review:agent-plain-review",
      "agent_creation_review:agent-wide-review",
    ]);
  });

  it("refuses an unknown proposal kind before any reviewer runs", async () => {
    const result = await review("widget");
    expect(result?.ok).toBe(false);
    expect(result?.blockers.map((b) => b.code)).toEqual(["unknown_proposal_kind"]);
    expect(mockLlmTask).not.toHaveBeenCalled();
  });
});
