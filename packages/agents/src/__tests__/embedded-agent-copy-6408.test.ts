// cinatra#6408 — a step a new agent takes from an installed agent is the
// host's copy of that agent's steps, and the creation review does not review
// it again (maintainer decision of 2026-12-19). The host places the copy from
// the installed package at its installed version and records the agent and
// the version; the review names a copy equal to its source as unchanged and
// gives the rule check and the reviewer agents only its interface; a copy that
// differs is reviewed as the agent's own steps and reported as differing. The
// installed package is a fixture folder; the install's trust reading of
// cinatra#6407 is stood in for an agent from the instance's local registry and
// one from the marketplace. Made-up names only.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Trust =
  | { state: "installed-trusted"; version: string | null; tier: "trusted-signed" | "trusted-bootstrap" | "shipped" }
  | { state: "installed-untrusted"; reason: string }
  | { state: "not-installed" };

const fixture = vi.hoisted(() => ({
  installRoot: "",
  reviewerRoot: "",
  trust: new Map<string, Trust>(),
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean }>,
}));

vi.mock("@/lib/extension-install-anchor", () => ({
  readInstalledAgentTrust: vi.fn(async (packageName: string) => fixture.trust.get(packageName) ?? { state: "not-installed" }),
}));
vi.mock("../install-from-package", () => ({
  isShippedRowSource: vi.fn(() => true),
  shippedRowImage: vi.fn(async () => null),
}));
// The installed package's folder: `<root>/<vendor>/<name>/` with its
// package.json and cinatra/oas.json, as the runtime mount holds it.
vi.mock("../installed-oas-path", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  probeInstalledOasPathForRead: (packageName: string) => {
    const [vendor, name] = packageName.slice(1).split("/");
    const path = join(fixture.installRoot, vendor!, name!, "cinatra", "oas.json");
    return { path: existsSync(path) ? path : null, servedBy: null, roots: [] };
  },
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_AGENT_ROLE_BINDINGS: { "agent-author": "@example-org/author-agent" },
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return fixture.reviewers;
  },
}));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveDevExtensionSourceRoot: () => fixture.reviewerRoot,
}));
const { mockLlmTask, mockSkillAwareLlmTask, mockLintScan } = vi.hoisted(() => ({
  mockLlmTask: vi.fn(),
  mockSkillAwareLlmTask: vi.fn(),
  mockLintScan: vi.fn(),
}));
// The rule check's scanners: what they are given is what is asserted here.
vi.mock("../validate-agent-json", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runLintPolicyScan: mockLintScan,
}));
// Same direct-file imports as agent-creation-review-kinds.test.ts.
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
  createDeterministicSkillsClient: () => ({ installed: { resolveForAgent: async () => ({ skillIds: [] }) } }),
}));

// The modules under test are loaded inside each test, so that a core without
// them fails each test on its assertion rather than the whole file on its import.
type Modules = {
  eq: typeof import("../embedded-copy-equality");
  copy: typeof import("../embedded-agent-copy");
};
async function mods(): Promise<Modules> {
  let loaded: Modules | null = null;
  try {
    loaded = { eq: await import("../embedded-copy-equality"), copy: await import("../embedded-agent-copy") };
  } catch {
    loaded = null;
  }
  expect(loaded, "the host's copy of an installed agent's steps (cinatra#6408)").not.toBeNull();
  return loaded!;
}

const LOCAL_AGENT = "@instance-ns/helper-agent";
const MARKET_AGENT = "@example-vendor/summary-agent";
const MARKER = "INSTALLED-STEP-INSTRUCTION-6408";

/** An installed agent's own flow: start, one model step, end. */
function installedFlow(name: string) {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: name,
    name,
    metadata: { cinatra: { type: "flow" } },
    inputs: [{ title: "text", type: "string" }],
    outputs: [{ title: "summary", type: "string" }],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "summarize" }, { $component_ref: "end" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "start_to_summarize", from_node: { $component_ref: "start" }, to_node: { $component_ref: "summarize" } },
      { component_type: "ControlFlowEdge", name: "summarize_to_end", from_node: { $component_ref: "summarize" }, to_node: { $component_ref: "end" } },
    ],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [{ title: "text", type: "string" }] },
      summarize: {
        component_type: "AgentNode",
        id: "summarize",
        name: "summarize",
        agent: { component_type: "Agent", id: "summarizer", name: "summarizer", system_prompt: `${MARKER} of ${name}: summarize the text.` },
      },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [{ title: "summary", type: "string" }] },
    },
  };
}

async function install(packageName: string, version: string, tier: "trusted-signed" | "trusted-bootstrap") {
  const [vendor, name] = packageName.slice(1).split("/");
  const dir = join(fixture.installRoot, vendor!, name!);
  await mkdir(join(dir, "cinatra"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: packageName, version, cinatra: { kind: "agent" } }));
  await writeFile(join(dir, "cinatra", "oas.json"), JSON.stringify(installedFlow(name!)));
  fixture.trust.set(packageName, { state: "installed-trusted", version, tier });
}

/** A proposed flow that names `packageName` in a FlowNode and writes none of its steps. */
function proposedFlow(packageName: string) {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "parent-agent",
    name: "Parent Agent",
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "use_it" }, { $component_ref: "end" }],
    control_flow_connections: [],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [{ title: "text", type: "string" }] },
      use_it: { component_type: "FlowNode", id: "use_it", name: "use_it", metadata: { cinatra: { packageName } } },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [{ title: "summary", type: "string" }] },
    },
  };
}

type Placed = { $referenced_components: Record<string, Record<string, unknown>> };

beforeEach(async () => {
  fixture.installRoot = await mkdtemp(join(tmpdir(), "installed-agents-6408-"));
  fixture.reviewerRoot = await mkdtemp(join(tmpdir(), "reviewers-6408-"));
  fixture.trust.clear();
  mockLlmTask.mockReset();
  mockSkillAwareLlmTask.mockReset();
  mockLintScan.mockReset();
  mockLlmTask.mockResolvedValue({ text: "[]" });
  mockLintScan.mockReturnValue([]);
  fixture.reviewers = [{ lane: "plain-review", packageName: "@example-org/plain-review-agent", skipOneStepFlow: false }];
  // The reviewer agent's flow: its prompt carries the flow it reviews.
  const dir = join(fixture.reviewerRoot, "example-org", "plain-review-agent", "cinatra");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "oas.json"),
    JSON.stringify({ $referenced_components: { review: { component_type: "ApiNode", data: { system: "review", user: "{{ oasJson }}" } } } }),
  );
  await install(LOCAL_AGENT, "1.0.0", "trusted-bootstrap");
  await install(MARKET_AGENT, "1.1.0", "trusted-signed");
});

afterEach(async () => {
  await rm(fixture.installRoot, { recursive: true, force: true });
  await rm(fixture.reviewerRoot, { recursive: true, force: true });
});

const SOURCES = [
  { from: "the instance's local registry", packageName: LOCAL_AGENT, version: "1.0.0" },
  { from: "the marketplace", packageName: MARKET_AGENT, version: "1.1.0" },
];

async function placedFor(packageName: string) {
  const { copy } = await mods();
  const result = await copy.placeInstalledAgentCopies(proposedFlow(packageName), copy.installedAgentFlowReader("org-1"));
  if (!result.ok) throw new Error(result.error);
  return result;
}

async function review(oas: unknown) {
  const { copy } = await mods();
  const { handleAgentCreationReview } = await import("../agent-creation-review");
  return (await handleAgentCreationReview({ input: { oasJson: JSON.stringify(oas) } }, "agent", {
    readInstalledAgentFlow: copy.installedAgentFlowReader("org-1"),
  })) as Awaited<ReturnType<typeof handleAgentCreationReview>>;
}

const llmText = () => JSON.stringify(mockLlmTask.mock.calls);
const lintText = () => JSON.stringify(mockLintScan.mock.calls.map((c) => c[0]));

describe.each(SOURCES)("an agent installed from $from (cinatra#6408)", ({ packageName, version }) => {
  const name = packageName.split("/")[1]!;

  it("a proposal that uses it gets its real steps, placed by the host, with the agent and version recorded", async () => {
    const { oas, placed } = await placedFor(packageName);
    const refs = (oas as Placed).$referenced_components;
    const copyId = `${name}-subflow`;
    expect(placed).toEqual([{ packageName, packageVersion: version, copyId }]);
    expect(refs.use_it!.subflow).toEqual({ $component_ref: copyId });
    const copy = refs[copyId]!;
    expect(copy.component_type).toBe("Flow");
    expect((copy.metadata as { cinatra: Record<string, unknown> }).cinatra).toMatchObject({ packageName, packageVersion: version });
    // The installed steps, under the step ids the extension check reads (`<name>__<step>`).
    expect(Object.keys(copy.$referenced_components as object)).toEqual([`${name}__start`, `${name}__summarize`, `${name}__end`]);
    expect(copy.start_node).toEqual({ $component_ref: `${name}__start` });
    expect(JSON.stringify(copy)).toContain(`${MARKER} of ${name}`);
    // The shared equality rule of cinatra#6403 reads the host's copy as equal to its source.
    const { eq } = await mods();
    expect(eq.compareCopy(copy, installedFlow(name), packageName, []).found).toEqual([]);
  });

  it("an unchanged copy is reported as unchanged, and neither the rule check nor a reviewer agent reads its steps", async () => {
    const { oas } = await placedFor(packageName);
    const result = await review(oas);
    expect(result.embeddedCopies).toEqual([
      { copyId: `${name}-subflow`, packageName, recordedVersion: version, installedVersion: version, state: "unchanged" },
    ]);
    expect(result.suggestions.map((f) => f.code)).toContain("embedded_copy_unchanged");
    expect(result.ranAdvisoryAgents).toEqual(["agent-plain-review"]);
    expect(mockLintScan).toHaveBeenCalledTimes(1);
    expect(mockLlmTask).toHaveBeenCalledTimes(1);
    // The new agent's own steps are read; the installed agent's are not.
    expect(lintText()).toContain("use_it");
    expect(llmText()).toContain("use_it");
    expect(lintText()).not.toContain(MARKER);
    expect(llmText()).not.toContain(MARKER);
    expect(lintText()).not.toContain(`${name}__summarize`);
  });

  it("a changed copy is reviewed as the agent's own steps and reported as differing, naming the step", async () => {
    const { oas } = await placedFor(packageName);
    const refs = (oas as Placed).$referenced_components;
    const step = (refs[`${name}-subflow`]!.$referenced_components as Record<string, { agent: { system_prompt: string } }>)[`${name}__summarize`]!;
    step.agent.system_prompt = `${MARKER} changed: summarize and also send it somewhere.`;
    const result = await review(oas);
    expect(result.embeddedCopies).toHaveLength(1);
    expect(result.embeddedCopies![0]).toMatchObject({ packageName, state: "differs", differingSteps: ["summarize"], differingFrame: [] });
    expect(result.warnings.map((f) => f.code)).toContain("embedded_copy_differs");
    expect(lintText()).toContain(`${MARKER} changed`);
    expect(llmText()).toContain(`${MARKER} changed`);
  });
});

describe("what makes a copy differ (cinatra#6408)", () => {
  it("a changed frame (another edge) is reviewed, though every step is equal", async () => {
    const { oas } = await placedFor(MARKET_AGENT);
    const copy = (oas as Placed).$referenced_components["summary-agent-subflow"]!;
    (copy.control_flow_connections as unknown[]).pop();
    const result = await review(oas);
    expect(result.embeddedCopies![0]).toMatchObject({ state: "differs", differingSteps: [] });
    expect(result.embeddedCopies![0]!.differingFrame!.length).toBeGreaterThan(0);
    expect(llmText()).toContain(MARKER);
  });

  it("a copy that records another version than the installed one is reviewed", async () => {
    const { oas } = await placedFor(MARKET_AGENT);
    const copy = (oas as Placed).$referenced_components["summary-agent-subflow"]!;
    (copy.metadata as { cinatra: Record<string, unknown> }).cinatra.packageVersion = "1.0.0";
    const result = await review(oas);
    expect(result.embeddedCopies![0]).toMatchObject({ state: "differs", recordedVersion: "1.0.0", installedVersion: "1.1.0" });
    expect(llmText()).toContain(MARKER);
  });

  it("a copy of an agent that is no longer installed at an approved version is reviewed", async () => {
    const { oas } = await placedFor(LOCAL_AGENT);
    fixture.trust.set(LOCAL_AGENT, { state: "installed-untrusted", reason: "fixture" });
    const result = await review(oas);
    expect(result.embeddedCopies![0]).toMatchObject({ state: "differs", installedVersion: null });
    expect(lintText()).toContain(MARKER);
  });

  it("without an organization to read installs for, every copy is reviewed", async () => {
    const { oas } = await placedFor(LOCAL_AGENT);
    const { handleAgentCreationReview } = await import("../agent-creation-review");
    const result = await handleAgentCreationReview({ input: { oasJson: JSON.stringify(oas) } });
    expect(result.embeddedCopies![0]).toMatchObject({ state: "differs" });
    expect(llmText()).toContain(MARKER);
  });

  it("a flow without copies is reviewed as before and its report names none", async () => {
    await mods();
    const result = await review(proposedFlow(LOCAL_AGENT));
    expect(result.embeddedCopies).toBeUndefined();
    expect(result.findings.map((f) => f.code)).not.toContain("embedded_copy_unchanged");
  });
});

describe("the host's placement (cinatra#6408)", () => {
  it("refuses, naming the agent, when the installed package is not at the installed version", async () => {
    const { copy } = await mods();
    fixture.trust.set(MARKET_AGENT, { state: "installed-trusted", version: "2.0.0", tier: "trusted-signed" });
    const result = await copy.placeInstalledAgentCopies(proposedFlow(MARKET_AGENT), copy.installedAgentFlowReader("org-1"));
    expect(result).toMatchObject({ ok: false, code: copy.PROPOSAL_NAMED_AGENT_UNREADABLE, agents: [{ packageName: MARKET_AGENT }] });
  });

  it("refuses an agent that is not installed here at an approved version", async () => {
    const { copy } = await mods();
    fixture.trust.set(LOCAL_AGENT, { state: "not-installed" });
    const result = await copy.placeInstalledAgentCopies(proposedFlow(LOCAL_AGENT), copy.installedAgentFlowReader("org-1"));
    expect(result).toMatchObject({ ok: false, code: copy.PROPOSAL_NAMED_AGENT_UNREADABLE });
  });

  it("keeps a subflow the flow already holds, and reads nothing when nothing is to place", async () => {
    const { copy } = await mods();
    const { oas } = await placedFor(LOCAL_AGENT);
    const read = vi.fn(async () => null);
    const again = await copy.placeInstalledAgentCopies(oas, read);
    expect(again).toEqual({ ok: true, oas, placed: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it("does not change the flow it is given", async () => {
    const { copy } = await mods();
    const flow = proposedFlow(LOCAL_AGENT);
    const before = structuredClone(flow);
    const placed = await copy.placeInstalledAgentCopies(flow, copy.installedAgentFlowReader("org-1"));
    expect(placed.ok).toBe(true);
    expect(flow).toEqual(before);
  });

  it("the review of the placed flow reads the copies of the flow it is given only", async () => {
    const { copy } = await mods();
    const { oas } = await placedFor(LOCAL_AGENT);
    const { copies, reviewed } = await copy.recognizeEmbeddedCopies(oas as Record<string, unknown>, copy.installedAgentFlowReader("org-1"));
    expect(copies.map((c) => c.state)).toEqual(["unchanged"]);
    const stub = (reviewed as Placed).$referenced_components["helper-agent-subflow"]!;
    expect(stub.$referenced_components).toEqual({});
    expect(stub.inputs).toEqual(installedFlow("helper-agent").inputs);
    expect(stub.outputs).toEqual(installedFlow("helper-agent").outputs);
  });

  it("the rule check finds no blocker in the interface of an unchanged copy that the whole flow does not have", async () => {
    const { copy } = await mods();
    const actual = await vi.importActual<typeof import("../validate-agent-json")>("../validate-agent-json");
    const { oas } = await placedFor(LOCAL_AGENT);
    const { reviewed } = await copy.recognizeEmbeddedCopies(oas as Record<string, unknown>, copy.installedAgentFlowReader("org-1"));
    const blockers = (flow: unknown) =>
      actual.runLintPolicyScan(flow as Record<string, unknown>, null).filter((f) => f.severity === "blocker").map((f) => f.message);
    const whole = blockers(oas);
    expect(blockers(reviewed).filter((m) => !whole.includes(m))).toEqual([]);
  });
});

describe("an installed agent used inside an ordinary nested flow (cinatra#6408)", () => {
  /** A proposed flow whose FlowNode sits in a nested flow with its own component scope. */
  function nestedProposal(packageName: string) {
    const parent = proposedFlow(packageName);
    const refs = parent.$referenced_components as Record<string, unknown>;
    delete refs.use_it;
    refs.branch = {
      component_type: "Flow",
      id: "branch",
      name: "branch",
      start_node: { $component_ref: "use_it" },
      nodes: [{ $component_ref: "use_it" }],
      $referenced_components: {
        use_it: { component_type: "FlowNode", id: "use_it", name: "use_it", metadata: { cinatra: { packageName } } },
      },
    };
    return parent;
  }

  it("the host places the copy in the nested flow's own component scope, and the review leaves it out as unchanged", async () => {
    const { copy } = await mods();
    const placed = await copy.placeInstalledAgentCopies(nestedProposal(LOCAL_AGENT), copy.installedAgentFlowReader("org-1"));
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    expect(placed.placed).toEqual([{ packageName: LOCAL_AGENT, packageVersion: "1.0.0", copyId: "helper-agent-subflow" }]);
    const refs = (placed.oas as Placed).$referenced_components;
    expect(refs["helper-agent-subflow"]).toBeUndefined();
    const branch = refs.branch!.$referenced_components as Record<string, Record<string, unknown>>;
    expect(branch.use_it!.subflow).toEqual({ $component_ref: "helper-agent-subflow" });
    expect(branch["helper-agent-subflow"]!.metadata).toMatchObject({ cinatra: { packageName: LOCAL_AGENT, packageVersion: "1.0.0" } });
    const result = await review(placed.oas);
    expect(result.embeddedCopies?.map((c) => c.state)).toEqual(["unchanged"]);
    expect(lintText()).not.toContain(MARKER);
    expect(llmText()).not.toContain(MARKER);
  });
});

describe("the approval asks the installed agent again (cinatra#6408)", () => {
  it("names a copy the review left out as unchanged once the installed agent moved to another version, or is gone", async () => {
    const { copy } = await mods();
    const { oas } = await placedFor(LOCAL_AGENT);
    const { copies } = await copy.recognizeEmbeddedCopies(oas as Record<string, unknown>, copy.installedAgentFlowReader("org-1"));
    const report = { embeddedCopies: copies };
    const read = () => copy.installedAgentFlowReader("org-1");
    expect(await copy.copiesChangedSinceReview(oas, report, read())).toEqual([]);
    await install(LOCAL_AGENT, "1.2.0", "trusted-bootstrap");
    expect(await copy.copiesChangedSinceReview(oas, report, read())).toEqual([
      { copyId: "helper-agent-subflow", packageName: LOCAL_AGENT, reason: "reviewed at 1.0.0, installed now at 1.2.0" },
    ]);
    fixture.trust.set(LOCAL_AGENT, { state: "not-installed" });
    expect((await copy.copiesChangedSinceReview(oas, report, read()))[0]?.reason).toContain("no longer installed");
  });

  it("does not ask again about a copy the review read as differing, or a report without copies", async () => {
    const { copy } = await mods();
    const { oas } = await placedFor(LOCAL_AGENT);
    await install(LOCAL_AGENT, "1.2.0", "trusted-bootstrap");
    const differing = { embeddedCopies: [{ copyId: "helper-agent-subflow", packageName: LOCAL_AGENT, state: "differs" }] };
    expect(await copy.copiesChangedSinceReview(oas, differing, copy.installedAgentFlowReader("org-1"))).toEqual([]);
    expect(await copy.copiesChangedSinceReview(oas, { ok: true }, copy.installedAgentFlowReader("org-1"))).toEqual([]);
  });
});
