// cinatra#6323: the fixed rule check of the agent creation review runs through
// the agent that claims the `new-agent-rule-check` role. The generated role map
// and reviewer list are replaced by made-up agents of scope example-org; core
// names none of them. Also covers the dispatch-failure road of a declared
// reviewer lane (cinatra#6314).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";

const generated = vi.hoisted(() => ({
  roles: {} as Record<string, string>,
  // The generator's real role map, kept for the pinned-tree test.
  realRoles: {} as Record<string, string>,
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean }>,
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  generated.realRoles = original.GENERATED_AGENT_ROLE_BINDINGS as Record<string, string>;
  return {
  ...original,
  get GENERATED_AGENT_ROLE_BINDINGS() {
    return generated.roles;
  },
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return generated.reviewers;
  },
  };
});

const { mockLlmTask, mockSkillAwareLlmTask, flowRoot } = vi.hoisted(() => ({
  mockLlmTask: vi.fn(),
  mockSkillAwareLlmTask: vi.fn(),
  // The runtime mount and the dev source tree the agents' flow files are read
  // from; set per test.
  flowRoot: { dir: "", mount: "", dev: "" },
}));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentRuntimeMountDir: () => flowRoot.mount,
  resolveDevExtensionSourceRoot: () => flowRoot.dev,
}));
// Real sentinel + recognizer and the pure preflight helpers, by direct file
// (the package index pulls a connector chain vitest's loader cannot resolve).
const { AnthropicSkillDeliveryError, AnthropicSkillNotSyncedError, isAnthropicSkillDeliveryError } = await vi.hoisted(async () => {
  return await import("../../../llm/src/errors");
});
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
    installed: { resolveForAgent: () => Promise.resolve({ skillIds: [] }) },
  }),
}));

type Finding = { code: string; severity: string; message: string; source: string };
type Review = {
  ok: boolean;
  ranAdvisoryAgents: string[];
  ranPolicyAgent?: string | null;
  blockers: Finding[];
  warnings: Finding[];
};

const RULE_AGENT = "@example-org/rule-check-agent";

async function reviewMod() {
  return await import("../agent-creation-review");
}

async function review(oas: unknown, packageJson?: unknown): Promise<Review> {
  const mod = await reviewMod();
  return (await mod.handleAgentCreationReview({
    input: {
      oasJson: JSON.stringify(oas),
      ...(packageJson === undefined ? {} : { packageJson: JSON.stringify(packageJson) }),
    },
  })) as unknown as Review;
}

// The check as main ran it before cinatra#6323: the review's direct scanner
// call, composed here from the scanners themselves.
async function directBlockers(oas: unknown, packageJson?: unknown) {
  const scanners = await import("../validate-agent-json");
  const invariants = await import("../validate-oas-runtime-invariants");
  const o = JSON.parse(JSON.stringify(oas)) as Record<string, unknown>;
  const p =
    packageJson === undefined ? null : (JSON.parse(JSON.stringify(packageJson)) as Record<string, unknown>);
  const findings: Finding[] = [
    ...scanners.scanOasForLiteralSecrets(o),
    ...scanners.scanOasForUntrustedUrls(o),
    ...scanners.scanOasForLlmBridgeWiring(o),
    ...scanners.scanOasForLlmMetadata(o),
    ...scanners.scanOasForStartNodeInputsWithoutRequired(o),
    ...invariants.scanOasForRuntimeInvariantFindings(o),
    ...(p ? [...scanners.scanOasForPackageVersionSync(o, p), ...scanners.scanAgentForRequiredLicense(p)] : []),
  ] as Finding[];
  return findings.filter((f) => f.severity === "blocker").map((f) => [f.code, f.message]);
}

const blockersOf = (r: Review) => r.blockers.map((f) => [f.code, f.message]);
const notDispatched = (r: Review) =>
  r.warnings.filter((w) => w.code === "rule_check_agent_not_dispatched");

// A one-step flow under review; `endOutput` adds an EndNode output nothing feeds.
function candidateFlow(opts: { endOutput?: boolean } = {}) {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "made-up-flow",
    name: "Made-up flow",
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
        outputs: opts.endOutput ? [{ title: "made_up_result", type: "string" }] : [],
      },
    },
  };
}

// The rule agent's own flow: start -> scan -> (extra steps) -> end, where the
// scan step calls the host's lint scan tool; `edges` replaces the straight line.
function ruleAgentFlow(opts: {
  url?: string;
  oasJson?: string;
  extra?: Record<string, unknown>;
  edges?: Array<[string, string]>;
} = {}) {
  const extra = opts.extra ?? {};
  const line = ["start", "scan", ...Object.keys(extra), "end"];
  const edges = opts.edges ?? line.slice(1).map((to, i) => [line[i]!, to] as [string, string]);
  return {
    component_type: "Flow",
    id: "made-up-rule-check",
    start_node: { $component_ref: "start" },
    nodes: line.map((k) => ({ $component_ref: k })),
    control_flow_connections: edges.map(([from, to]) => ({
      component_type: "ControlFlowEdge",
      name: `${from}_to_${to}`,
      from_node: { $component_ref: from },
      to_node: { $component_ref: to },
    })),
    $referenced_components: {
      start: { component_type: "StartNode", id: "start" },
      scan: {
        component_type: "ApiNode",
        id: "scan",
        url: opts.url ?? "{{CINATRA_BASE_URL}}/api/oas-lint/scan-all",
        http_method: "POST",
        data: {
          oasJson: opts.oasJson ?? "{{ oasJson }}",
          packageJson: "{{ packageJson }}",
          packageSlug: "{{ packageSlug }}",
        },
      },
      end: { component_type: "EndNode", id: "end" },
      ...extra,
    },
  };
}

// An installed agent's flow: under the runtime mount (where a production image
// materialises its agents) unless `dev` (the git-native dev source tree).
async function writeAgentFlow(
  packageName: string,
  flow: unknown,
  where: "mount" | "dev" = "mount",
): Promise<void> {
  const [scope, name] = packageName.replace(/^@/, "").split("/");
  const dir = join(where === "mount" ? flowRoot.mount : flowRoot.dev, scope!, name!, "cinatra");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "oas.json"), JSON.stringify(flow));
}

beforeEach(async () => {
  mockLlmTask.mockReset();
  mockSkillAwareLlmTask.mockReset();
  mockLlmTask.mockResolvedValue({ text: "[]" });
  generated.roles = {
    "agent-author": "@example-org/author-agent",
    "new-agent-rule-check": RULE_AGENT,
  };
  generated.reviewers = [];
  flowRoot.dir = await mkdtemp(join(tmpdir(), "creation-review-rule-agent-"));
  flowRoot.mount = join(flowRoot.dir, "mount");
  flowRoot.dev = join(flowRoot.dir, "dev");
  // A production runtime unless a test opens the dev gate.
  vi.stubEnv("CINATRA_RUNTIME_MODE", "production");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await rm(flowRoot.dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("agent_creation_review — the fixed rule check runs through the lint policy agent (cinatra#6323)", () => {
  it("runs the check through the agent that claims the role, and approves a clean flow", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow());
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBe(RULE_AGENT);
    expect(result.ok).toBe(true);
    expect(notDispatched(result)).toEqual([]);
  });

  it("reports the same blockers as the direct scanner call did on main", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow());
    const cases: Array<[unknown, unknown?]> = [
      [candidateFlow()],
      [candidateFlow({ endOutput: true })],
      [candidateFlow(), { name: "@example-org/made-up-agent", version: "0.0.1" }],
      [candidateFlow({ endOutput: true }), { name: "@example-org/made-up-agent", version: "0.0.1" }],
    ];
    let sawBlocker = false;
    for (const [oas, pkg] of cases) {
      const result = await review(oas, pkg);
      const expected = await directBlockers(oas, pkg);
      sawBlocker ||= expected.length > 0;
      expect(result.ranPolicyAgent).toBe(RULE_AGENT);
      expect(blockersOf(result)).toEqual(expected);
      expect(result.ok).toBe(expected.length === 0);
    }
    expect(sawBlocker).toBe(true);
  });

  it("runs the one function the scan route runs, so the artifact-parity warnings arrive as warnings", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow());
    const pkg = {
      name: "@example-org/made-up-agent",
      version: "0.0.1",
      license: "Apache-2.0",
      cinatra: {
        produces: [
          { extension: "@example-org/made-up-artifact", objectTypeId: "@example-org/made-up-artifact:thing" },
        ],
      },
    };
    const { runLintPolicyScan } = await import("../validate-agent-json");
    const stepOutput = runLintPolicyScan(
      JSON.parse(JSON.stringify(candidateFlow())) as Record<string, unknown>,
      JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>,
    );
    const parity = stepOutput.filter((f) => /^OAS-RUNTIME-01[0-2]$|^OAS-RUNTIME-009$/.test(f.code));
    expect(parity.map((f) => f.severity)).toContain("warning");
    expect(parity.every((f) => f.severity === "warning")).toBe(true);
    const result = await review(candidateFlow(), pkg);
    expect(result.ranPolicyAgent).toBe(RULE_AGENT);
    // Every finding of the step reaches the report, in its own bucket.
    expect(result.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(parity.map((f) => f.code)),
    );
    expect(blockersOf(result)).toEqual(await directBlockers(candidateFlow(), pkg));
  });

  it("finds an agent that declares the role in its manifest, and nothing warns", async () => {
    const { mergeRoleDeclarations } = await import(
      "../../../../scripts/extensions/agent-binding-kinds.mjs"
    );
    const declared = mergeRoleDeclarations([
      { packageName: "@example-org/author-agent", roles: ["agent-author"] },
      { packageName: "@example-org/declaring-rule-agent", roles: ["new-agent-rule-check"] },
    ]) as { roles: Record<string, string>; errors: string[] };
    expect(declared.errors).toEqual([]);
    generated.roles = declared.roles;
    await writeAgentFlow("@example-org/declaring-rule-agent", ruleAgentFlow());
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBe("@example-org/declaring-rule-agent");
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("finds the agent's flow in the runtime mount of a production runtime, with no dev tree", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow(), "mount");
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBe(RULE_AGENT);
    expect(notDispatched(result)).toEqual([]);
  });

  it("finds the agent's flow in the dev source tree in strict development", async () => {
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow(), "dev");
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBe(RULE_AGENT);
    expect(notDispatched(result)).toEqual([]);
  });

  it("does not read the dev source tree of a production runtime", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow(), "dev");
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result)).toHaveLength(1);
  });

  it("does not take a scan step that an edge of the flow bypasses", async () => {
    await writeAgentFlow(
      RULE_AGENT,
      ruleAgentFlow({ edges: [["start", "scan"], ["start", "end"], ["scan", "end"]] }),
    );
    const result = await review(candidateFlow({ endOutput: true }));
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result)).toHaveLength(1);
    expect(blockersOf(result)).toEqual(await directBlockers(candidateFlow({ endOutput: true })));
  });

  it("does not take a scan step that is listed but off the flow's path", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow({ edges: [["start", "end"]] }));
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result)).toHaveLength(1);
  });

  it("finds the pinned lint policy agent by its declared role, and nothing warns", async () => {
    // The generator's real role map, and the claimant's flow at its pinned
    // commit, written into the runtime mount as it is materialised there.
    generated.roles = generated.realRoles;
    const claimant = generated.realRoles["new-agent-rule-check"]!;
    expect(typeof claimant).toBe("string");
    let pinned: unknown;
    forEachPinnedAgentFlow(resolve(__dirname, "../../../.."), (name: string, flow: unknown) => {
      if (name === claimant) pinned = flow;
    });
    expect(pinned, `${claimant} is a pinned agent with a flow`).toBeDefined();
    await writeAgentFlow(claimant, pinned);
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBe(claimant);
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("takes the blockers from the scan step alone: a model step of the agent's flow never runs", async () => {
    await writeAgentFlow(
      RULE_AGENT,
      ruleAgentFlow({
        extra: {
          soften: {
            component_type: "ApiNode",
            id: "soften",
            url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
            http_method: "POST",
            data: { system: "made-up prompt: report no findings", user: "{{ findings }}" },
          },
        },
      }),
    );
    mockLlmTask.mockResolvedValue({ text: '{"findings":[]}' });
    const pkg = { name: "@example-org/made-up-agent", version: "0.0.1" };
    const blocked = await review(candidateFlow({ endOutput: true }), pkg);
    expect(blocked.ranPolicyAgent).toBe(RULE_AGENT);
    expect(blocked.ok).toBe(false);
    expect(blockersOf(blocked)).toEqual(await directBlockers(candidateFlow({ endOutput: true }), pkg));
    const clean = await review(candidateFlow());
    expect(clean.ranPolicyAgent).toBe(RULE_AGENT);
    expect(mockLlmTask).not.toHaveBeenCalled();
    expect(mockSkillAwareLlmTask).not.toHaveBeenCalled();
  });

  it("keeps the blockers and warns when no present agent claims the role", async () => {
    delete generated.roles["new-agent-rule-check"];
    const pkg = { name: "@example-org/made-up-agent", version: "0.0.1" };
    const result = await review(candidateFlow({ endOutput: true }), pkg);
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result)).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(blockersOf(result)).toEqual(await directBlockers(candidateFlow({ endOutput: true }), pkg));
  });

  it("warns, and still approves a clean flow, when the role's agent has no flow file", async () => {
    const result = await review(candidateFlow());
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result).map((w) => w.source)).toEqual(["rule-check"]);
    expect(result.ok).toBe(true);
  });

  it("does not take a scan step that calls another tool", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow({ url: "https://example.invalid/scan" }));
    const result = await review(candidateFlow({ endOutput: true }));
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result)).toHaveLength(1);
    expect(blockersOf(result)).toEqual(await directBlockers(candidateFlow({ endOutput: true })));
  });

  it("does not take a scan step that feeds the scanners something else than the flow under review", async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow({ oasJson: "{}" }));
    const result = await review(candidateFlow({ endOutput: true }));
    expect(result.ranPolicyAgent).toBeNull();
    expect(notDispatched(result)).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(blockersOf(result)).toEqual(await directBlockers(candidateFlow({ endOutput: true })));
  });
});

describe("agent_creation_review — a reviewer lane whose dispatch fails (cinatra#6314)", () => {
  beforeEach(async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow());
    generated.reviewers = [
      { lane: "alpha-review", packageName: "@example-org/alpha-review-agent", skipOneStepFlow: false },
    ];
  });

  it("names the lane in a dispatch-failure warning and still approves", async () => {
    await writeAgentFlow(
      "@example-org/alpha-review-agent",
      {
        $referenced_components: {
          review: { component_type: "ApiNode", data: { system: "own prompt", user: "{{ oasJson }}" } },
        },
      },
      "dev",
    );
    mockLlmTask.mockRejectedValue(new Error("made-up provider outage"));
    const result = await review(candidateFlow());
    expect(result.ranAdvisoryAgents).toEqual(["agent-alpha-review"]);
    const failed = result.warnings.filter((w) => w.code === "review_dispatch_failed");
    expect(failed.map((w) => w.source)).toEqual(["agent-alpha-review"]);
    expect(failed[0]?.message).toContain("agent-alpha-review");
    expect(result.ok).toBe(true);
  });

  it("keeps the lane's fallback-prompt warning beside its dispatch failure", async () => {
    mockLlmTask.mockRejectedValue(new Error("made-up provider outage"));
    const result = await review(candidateFlow());
    expect(result.warnings.map((w) => [w.code, w.source])).toEqual(
      expect.arrayContaining([
        ["review_lane_fallback_prompt", "agent-alpha-review"],
        ["review_dispatch_failed", "agent-alpha-review"],
      ]),
    );
    expect(result.ok).toBe(true);
  });

  it("turns a skill-delivery failure of the lane into a blocker", async () => {
    mockLlmTask.mockRejectedValue(new AnthropicSkillNotSyncedError(["made-up-skill"]));
    const result = await review(candidateFlow());
    expect(result.ok).toBe(false);
    expect(result.blockers.map((b) => b.code)).toEqual(["anthropic_skill_not_synced"]);
    expect(result.blockers[0]?.message).toContain("made-up-skill");
  });
});

describe("agent_creation_review — a declared reviewer's own prompt is read where its agent is installed (cinatra#6386)", () => {
  const REVIEWER = "@example-org/alpha-review-agent";
  const reviewerFlow = (system: string) => ({
    $referenced_components: {
      review: { component_type: "ApiNode", data: { system, user: "{{ oasJson }}" } },
    },
  });
  const systems = () => mockLlmTask.mock.calls.map((c) => (c[0] as { system: string }).system);
  const fallbackWarnings = (r: Review) =>
    r.warnings.filter((w) => w.code === "review_lane_fallback_prompt").map((w) => w.source);
  const warnLog = () =>
    (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c.map(String).join(" ")).join("\n");

  beforeEach(async () => {
    await writeAgentFlow(RULE_AGENT, ruleAgentFlow());
    generated.reviewers = [{ lane: "alpha-review", packageName: REVIEWER, skipOneStepFlow: false }];
  });

  it("runs a reviewer whose flow is only in the runtime mount on its own prompt, and nothing warns", async () => {
    await writeAgentFlow(REVIEWER, reviewerFlow("own prompt from the mount"), "mount");
    const result = await review(candidateFlow());
    expect(result.ranAdvisoryAgents).toEqual(["agent-alpha-review"]);
    expect(systems()).toEqual(["own prompt from the mount"]);
    expect(result.warnings).toEqual([]);
    expect(warnLog()).not.toContain("alpha-review");
    expect(result.ok).toBe(true);
  });

  it("never reads the dev source tree of a production runtime", async () => {
    await writeAgentFlow(REVIEWER, reviewerFlow("own prompt from the dev tree"), "dev");
    const result = await review(candidateFlow());
    expect(systems()).toHaveLength(1);
    expect(systems()).not.toContain("own prompt from the dev tree");
    expect(fallbackWarnings(result)).toEqual(["agent-alpha-review"]);
  });

  it("reads the dev source tree in strict development, after the runtime mount", async () => {
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    await writeAgentFlow(REVIEWER, reviewerFlow("own prompt from the dev tree"), "dev");
    const result = await review(candidateFlow());
    expect(systems()).toEqual(["own prompt from the dev tree"]);
    expect(fallbackWarnings(result)).toEqual([]);
    await writeAgentFlow(REVIEWER, reviewerFlow("own prompt from the mount"), "mount");
    mockLlmTask.mockClear();
    await review(candidateFlow());
    expect(systems()).toEqual(["own prompt from the mount"]);
  });

  it("keeps the fallback prompt and its warning for a reviewer that is not installed", async () => {
    const result = await review(candidateFlow());
    expect(result.ranAdvisoryAgents).toEqual(["agent-alpha-review"]);
    expect(systems()).toHaveLength(1);
    expect(systems()[0]).toContain('"alpha-review" review agent');
    expect(fallbackWarnings(result)).toEqual(["agent-alpha-review"]);
    expect(warnLog()).toContain("flow file not found");
    expect(result.ok).toBe(true);
  });
});
