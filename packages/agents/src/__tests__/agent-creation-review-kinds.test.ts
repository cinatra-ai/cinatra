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
  resolveAgentRuntimeMountDir: () => flowRoot.dir,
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
  ranPolicyAgent: string | null;
  blockers: Array<{ code: string; message: string }>;
  warnings: Array<{ code: string; message: string }>;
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

// A one-step flow (start, end): a reviewer that declares skipOneStepFlow is
// skipped on it.
function oneStepOas(): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "kinds-trivial",
    name: "Kinds Trivial",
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
      end: { component_type: "EndNode", id: "end", name: "End", outputs: [] },
    },
  };
}

// A proposed artifact type with a display component. The component's code holds
// text a template substitution could rewrite: a placeholder and `$` patterns.
const COMPONENT_PATH = "src/note-view.tsx";
const COMPONENT_CODE = [
  "export function NoteView({ html }: { html: string }) {",
  '  const price = html.replace(/x/, "$& $1 $$");',
  "  // {{ oasJson }} {{ proposalFiles }}",
  "  return <div dangerouslySetInnerHTML={{ __html: price }} />;",
  "}",
].join("\n");
const PROPOSAL_FILES = [
  { path: "package.json", content: '{"name":"@example-org/note-artifact","version":"0.1.0"}' },
  { path: COMPONENT_PATH, content: COMPONENT_CODE },
];

// The kind is the handler's second argument, set by a trusted in-process
// caller; the tool input cannot set it. On a core without the kind filter the
// review yields what it yields; the assertions on what ran then fail.
async function review(
  kind?: string,
  opts: { oas?: Record<string, unknown>; inputKind?: string; files?: unknown } = {},
): Promise<Review | null> {
  try {
    const mod = await import("../agent-creation-review");
    // An agent proposal is its flow; an artifact or skill proposal is its files.
    const input: Record<string, unknown> =
      kind === "artifact" || kind === "skill"
        ? { files: "files" in opts ? opts.files : PROPOSAL_FILES }
        : { oasJson: JSON.stringify(opts.oas ?? multiStepOas()), ...("files" in opts ? { files: opts.files } : {}) };
    if (opts.inputKind !== undefined) input.proposalKind = opts.inputKind;
    const handler = mod.handleAgentCreationReview as unknown as (
      request: unknown,
      kind?: string,
    ) => Promise<unknown>;
    return (await (kind === undefined ? handler({ input }) : handler({ input }, kind))) as Review;
  } catch {
    return null;
  }
}

function llmLabels(): string[] {
  return mockLlmTask.mock.calls.map((c) => (c[0] as { logLabel: string }).logLabel).sort();
}

function promptOf(lane: string): string {
  const call = mockLlmTask.mock.calls.find(
    (c) => (c[0] as { logLabel: string }).logLabel === `agent_creation_review:agent-${lane}`,
  );
  return (call?.[0] as { user?: string } | undefined)?.user ?? "";
}

async function writeReviewerFlow(
  root: string,
  name: string,
  user = "reviewContext: {{ reviewContext }}\nflow: {{ oasJson }}\nfiles:\n{{ proposalFiles }}",
): Promise<void> {
  const dir = join(root, "example-org", name, "cinatra");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "oas.json"),
    JSON.stringify({
      $referenced_components: {
        review: {
          component_type: "ApiNode",
          data: { system: `own prompt of ${name}`, user },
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

describe("agent_creation_review — fail-closed for a kind (cinatra#6305)", () => {
  it("blocks an artifact proposal that no reviewer declares, naming the kind", async () => {
    generated.reviewers = [
      { lane: "plain-review", packageName: "@example-org/plain-review-agent", skipOneStepFlow: false },
    ];
    const result = await review("artifact");
    expect(result?.ok).toBe(false);
    expect(result?.blockers.map((b) => b.code)).toEqual(["no_reviewer_for_kind"]);
    expect(result?.blockers[0]?.message).toContain('"artifact"');
    expect(mockLlmTask).not.toHaveBeenCalled();
  });

  it("runs a reviewer that skips one-step flows on a skill proposal: a skill has no flow", async () => {
    generated.reviewers = [
      { lane: "brief-review", packageName: "@example-org/brief-review-agent", skipOneStepFlow: true, kinds: ["skill"] },
    ];
    const result = await review("skill");
    expect(result?.ok).toBe(true);
    expect(result?.ranAdvisoryAgents).toEqual(["agent-brief-review"]);
  });

  it("keeps the agent road: every agent reviewer skipped on a one-step flow is no blocker", async () => {
    generated.reviewers = [
      { lane: "brief-review", packageName: "@example-org/brief-review-agent", skipOneStepFlow: true },
    ];
    const result = await review("agent", { oas: oneStepOas() });
    expect(result?.ok).toBe(true);
    expect(result?.reviewedKind).toBe("agent");
    expect(result?.ranAdvisoryAgents).toEqual([]);
    expect(result?.blockers).toEqual([]);
  });

  it("says on an artifact proposal that the fixed rule check reads agent flows only", async () => {
    const result = await review("artifact");
    const note = result?.warnings.find((w) => w.code === "rule_check_reads_agent_flows_only");
    expect(note?.message).toContain("did not run on this artifact proposal");
    expect(result?.ranPolicyAgent).toBeNull();
    expect(result?.warnings.map((w) => w.code)).not.toContain("lint_policy_agent_not_dispatched");
  });

  it("adds no such note on an agent proposal", async () => {
    const result = await review("agent");
    expect(result?.reviewedKind).toBe("agent");
    expect(result?.warnings.map((w) => w.code)).not.toContain("rule_check_reads_agent_flows_only");
  });

  it("ignores a proposalKind in the tool input: the tool reviews an agent", async () => {
    const result = await review(undefined, { inputKind: "artifact" });
    expect(result?.reviewedKind).toBe("agent");
    expect(result?.ranAdvisoryAgents).toEqual(["agent-plain-review", "agent-wide-review"]);
  });
});

describe("agent_creation_review — the reviewers read the files of the proposal (cinatra#6305)", () => {
  it("hands an artifact reviewer the display component's code and reports its finding in that code", async () => {
    // The stub finds the flaw only in a prompt that holds the component's code.
    mockLlmTask.mockImplementation(async (call: { logLabel: string; user: string }) => ({
      text:
        call.logLabel.endsWith("agent-shape-review") && call.user.includes(COMPONENT_CODE)
          ? JSON.stringify([
              {
                code: "raw_html_in_component",
                severity: "blocker",
                message: "The component renders raw HTML.",
                location: COMPONENT_PATH,
              },
            ])
          : "[]",
    }));
    const result = await review("artifact");
    // Reviewer advice never blocks: the finding is a warning of the report.
    expect(result?.ok).toBe(true);
    expect(result?.warnings).toContainEqual(
      expect.objectContaining({
        code: "raw_html_in_component",
        location: COMPONENT_PATH,
        source: "agent-shape-review",
      }),
    );
    // A reviewer declared for agents only, or for skills only, does not run.
    expect(llmLabels()).toEqual([
      "agent_creation_review:agent-shape-review",
      "agent_creation_review:agent-wide-review",
    ]);
  });

  it("puts each file under a header line with its path, its content unchanged", async () => {
    await review("artifact");
    const prompt = promptOf("shape-review");
    const mark = /^===== ([0-9a-f]{16}) file 1 of 2: package\.json \(\d+ bytes\) =====$/m.exec(prompt)?.[1];
    expect(mark).toBeTypeOf("string");
    const manifest = PROPOSAL_FILES[0]!.content;
    expect(prompt).toContain(
      `===== ${mark} file 1 of 2: package.json (${Buffer.byteLength(manifest)} bytes) =====\n${manifest}\n===== ${mark} file 2 of 2: `,
    );
    expect(prompt).toContain(
      `===== ${mark} file 2 of 2: ${COMPONENT_PATH} (${Buffer.byteLength(COMPONENT_CODE)} bytes) =====\n${COMPONENT_CODE}\n===== ${mark} end of files =====`,
    );
    expect(prompt).toContain("flow: (none: this artifact proposal has no agent flow)");
  });

  it("says in the report when a reviewer's own prompt has no place for the files", async () => {
    await writeReviewerFlow(flowRoot.dir, "recipe-review-agent", "reviewContext: {{ reviewContext }}");
    const result = await review("skill");
    expect(result?.ranAdvisoryAgents).toEqual(["agent-recipe-review"]);
    expect(promptOf("recipe-review")).toBe("reviewContext: {}");
    expect(result?.warnings.map((w) => w.code)).toContain("review_lane_files_not_read");
  });

  it("hands the files over in the built-in prompt when the reviewer's own flow cannot be read", async () => {
    await rm(join(flowRoot.dir, "example-org", "recipe-review-agent"), { recursive: true, force: true });
    const result = await review("skill");
    expect(promptOf("recipe-review")).toContain(COMPONENT_CODE);
    expect(result?.warnings.map((w) => w.code)).toContain("review_lane_fallback_prompt");
    expect(result?.warnings.map((w) => w.code)).not.toContain("review_lane_files_not_read");
  });

  const sized = (n: number, bytes: number) =>
    Array.from({ length: n }, (_, i) => ({ path: `f${i}.ts`, content: "a".repeat(bytes) }));
  it.each([
    ["no files", undefined, "missing_input", "files is required"],
    ["an empty list", [], "missing_input", "files is required"],
    ["too many files", sized(101, 1), "proposal_files_over_limit", "101 files"],
    ["a file that is too large", sized(1, 256 * 1024 + 1), "proposal_files_over_limit", "f0.ts holds 262145 bytes"],
    ["files that are too large together", sized(3, 200 * 1024), "proposal_files_over_limit", "614400 bytes together"],
    ["a path with a line break", [{ path: "a\nb", content: "" }], "invalid_proposal_files", "path of file 1"],
    ["a path given twice", [...sized(1, 1), ...sized(1, 2)], "invalid_proposal_files", "f0.ts is given twice"],
    ["content that is no text", [{ path: "a.ts", content: 1 }], "invalid_proposal_files", "content of a.ts"],
  ])("refuses %s, with the reason, before any reviewer runs", async (_name, files, code, reason) => {
    const result = await review("artifact", { files });
    expect(result?.ok).toBe(false);
    expect(result?.blockers.map((b) => b.code)).toEqual([code]);
    expect(result?.blockers[0]?.message).toContain(reason);
    expect(mockLlmTask).not.toHaveBeenCalled();
  });

  it("takes files at the limits", async () => {
    // Two different files, each at the file limit, together at the total limit.
    const first = "a".repeat(256 * 1024);
    const second = "b".repeat(256 * 1024);
    const result = await review("artifact", {
      files: [
        { path: "a.ts", content: first },
        { path: "b.ts", content: second },
      ],
    });
    expect(result?.ok).toBe(true);
    const prompt = promptOf("shape-review");
    expect(prompt.includes(first)).toBe(true);
    expect(prompt.includes(second)).toBe(true);
  });

  it.each(["false", "null", "0", "[]", '"a text"'])(
    "refuses an agent proposal whose flow is %s, not a JSON object",
    async (oasJson) => {
      const mod = await import("../agent-creation-review");
      // No license in the package.json: a skipped rule check would lose that blocker.
      const result = await mod
        .handleAgentCreationReview({ input: { oasJson, packageJson: "{}" } })
        .catch((err: unknown) => ({ ok: "threw", blockers: [{ code: String(err), message: "" }] }));
      expect(result.ok).toBe(false);
      expect(result.blockers.map((b) => b.code)).toEqual(["oas_not_an_object"]);
      expect(mockLlmTask).not.toHaveBeenCalled();
    },
  );

  it("runs the fixed rule check on every agent flow that is an object, an empty one included", async () => {
    const mod = await import("../agent-creation-review");
    const result = await mod.handleAgentCreationReview({ input: { oasJson: "{}", packageJson: "{}" } });
    expect(result.ok).toBe(false);
    expect(result.blockers.some((b) => b.source === "agent-lint-policy")).toBe(true);
  });

  it("still needs the flow for an agent proposal, and hands it over with the files given", async () => {
    const mod = await import("../agent-creation-review");
    const noFlow = await mod.handleAgentCreationReview({ input: { files: PROPOSAL_FILES } });
    expect(noFlow.blockers.map((b) => b.code)).toEqual(["missing_input"]);
    expect(mockLlmTask).not.toHaveBeenCalled();

    await review("agent");
    expect(promptOf("plain-review")).toContain(`flow: ${JSON.stringify(multiStepOas())}\nfiles:\n(no files were handed to this review)`);
    mockLlmTask.mockClear();
    await review("agent", { files: PROPOSAL_FILES });
    expect(promptOf("plain-review")).toContain(COMPONENT_CODE);
  });
});

describe("the kind list (cinatra#6305)", () => {
  it("agent-roles.ts lists the same kinds, in the same order, as the generator", async () => {
    const roles = await import("../agent-roles");
    const generator = (await import("../../../../scripts/extensions/agent-binding-kinds.mjs")) as {
      CREATION_REVIEW_KINDS: readonly string[];
    };
    expect([...roles.CREATION_REVIEW_KINDS]).toEqual([...generator.CREATION_REVIEW_KINDS]);
  });
});
