/**
 * WHAT A PERSON SETS ON AN AGENT LIFECYCLE SCREEN TAKES EFFECT, WHATEVER THE
 * AGENT DECLARES (cinatra#6457, stage 1).
 *
 * THE RULE. A setting a person makes on core's lifecycle screens reaches the
 * agent's runs for every agent; a declaration of the agent's own that cancels
 * it is a defect. This stage holds the rule for two settings of the scope
 * assignment screen, over EVERY pinned agent, through core's real delivery
 * code and each agent's own flow as declared:
 *   (a) A SKILL assigned to the agent, at any scope (project, user, team,
 *       organization, workspace), reaches every model step of its runs, on
 *       each skill delivery way (instruction text, the hosted skill reader,
 *       the provider container).
 *   (b) A CONTEXT artifact assigned to the agent for a slot, at any scope,
 *       reaches that slot of its runs in that scope.
 * An agent whose declaration would cancel either setting is a finding, and a
 * finding fails.
 *
 * WHAT IT READS (the stated scope of this stage).
 *   - The pinned packs: both extension locks and `cinatra.devExtensions`, each
 *     pack at its lock's commit, through the shared reading of the pinned packs
 *     (scripts/audit/lib/assert-extensions-cloned.mjs). Only git objects at the
 *     pinned commit are read. An AGENT is a pack whose pinned `package.json`
 *     says `cinatra.kind` "agent"; its flow is `cinatra/oas.json`.
 *   - (a) The model steps of the flow: every ApiNode with a string id among the
 *     steps the run reads (`forEachRunStep`) that the run's own test
 *     `isModelBridgeApiNode` takes for a model step. For each, the tool policy
 *     the model bridge applies to that step, read by the run's own reader
 *     `readTrustedStepToolDeclaration` (packages/agents/src/agent-run-serde.ts)
 *     from the flow: an undeclared step, a declared list (an empty list, a list
 *     of data tools, a list that names a built-in kind or a skill reader's
 *     name), or a list the run refuses (then the bridge answers 403 and no skill
 *     arrives: a finding). The step is offered what the bridge offers it: the
 *     run's MCP server with every listed name it serves (a tool core registers,
 *     or a tool under a declared prefix of a connector the agent declares, read
 *     as the step tools check reads it), whatever the name, and one served
 *     action the list does not name; and the agent's own mounted skill reader.
 *     The assigned skills come from rows at all five scopes, selected by the
 *     run's chain (`resolveEffectiveAssignedSkills`), ranked into the injected
 *     set by the real resolver (`resolveInjectedSkillSet`) beside a declared
 *     skill dependency, and handed with the step's policy to the real model
 *     orchestration (`runSkillAwareDeterministicLlmTask`, packages/llm). A
 *     skill reaches the step when the provider call carries it as instruction
 *     text, in a skill reader tool, or in the container skills tool.
 *   - (b) The slots the screen offers for the agent (`readTrustedContextSlots`,
 *     the screen's and the store's own reading of the manifest) and, for each
 *     scope, the run's allocation planned by the real context gate
 *     (`planAllocationForGate`, src/lib/artifacts/context-allocation-gate.ts)
 *     over the same manifest: one artifact assigned to each offered slot at
 *     that scope, bound to no project or (at the project scope only, as the
 *     screen allows) to the run's project, its tier derived as the production
 *     resolver derives it, beside an artifact of the same kind the resolver
 *     discovers in the run's own project.
 *
 * STATED LIMITS (this stage).
 *   - The flow is read as pinned, not as the WayFlow loader rewrites it at
 *     mount time (the injected context subflows); the step's tool list is
 *     carried over unchanged by that rewrite. Whether a context gate runs for a
 *     slot (the loader's subflow injection, `parentSatisfiedContextSlots`) is
 *     not read here.
 *   - The leaf reads are doubles: the provider adapter (it records the call),
 *     the skill catalogue, the assignment stores and the context resolver (it
 *     applies the production resolver's project rule and override cut).
 *     Reading the assignment rows from the database is held by the bridge's
 *     own tests (src/app/api/llm-bridge/__tests__/).
 *   - A connector's MCP tools are offered as action tools named as the list
 *     names them, not through the run's MCP server.
 *
 * NEXT STAGES (not read here): the schedule a person sets, the review waiver,
 * the confirmation card's consent ("do not ask me again"), the skills chosen
 * at run start, the context selected for a run, and the skill delivery of a
 * config-only assistant (an agent pack without a flow).
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite or
 * its fleet cases fail by design.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { installedGetMock, generateMock } = vi.hoisted(() => ({
  installedGetMock: vi.fn(),
  generateMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));

// --- the provider side: three made-up adapters, one per delivery way -------
const WAYS = [
  { provider: "gemini", transport: "system_prompt_inline", way: "instruction text" },
  { provider: "openai", transport: "hosted_shell", way: "hosted skill reader" },
  { provider: "anthropic", transport: "provider_container", way: "provider container" },
] as const;

vi.mock("../../../packages/llm/src/mcp-access", () => ({
  withoutReservedFirstPartyLabelTools: vi.fn((tools: unknown[]) => tools),
  buildLlmMcpServerTool: vi.fn(async () => null),
  buildExternalMcpServerTools: vi.fn(async () => []),
}));
vi.mock("@/lib/external-mcp-registry", () => ({
  buildRegisteredExternalMcpServerTools: vi.fn(async () => []),
  buildSingleExternalMcpTool: vi.fn(async () => null),
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: vi.fn((providerId: string) =>
    ["gemini", "openai", "anthropic"].includes(providerId)
      ? {
          abiVersion: 1 as const,
          providerId,
          createAdapter: async () => ({ provider: providerId, defaultModel: "m", generate: generateMock, stream: vi.fn() }),
        }
      : null,
  ),
  getLlmSkillDeliveryAdapterSurface: vi.fn(() => null),
  getLlmProviderSurface: vi.fn(() => null),
  requireLlmProviderSurface: vi.fn(() => {
    throw new Error("no provider surface in this test");
  }),
  listLlmProviderSurfaces: vi.fn(() => []),
  declaredSkillDeliveryTransport: vi.fn((providerId: string) => ({
    kind: "declared",
    transport: { gemini: "system_prompt_inline", openai: "hosted_shell", anthropic: "provider_container" }[providerId],
  })),
}));
vi.mock("@/lib/database", () => ({
  readDefaultLlmProviderFromDatabase: vi.fn(() => "gemini"),
  readDefaultImageProviderFromDatabase: vi.fn(() => null),
}));
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ readSkillFileContent: (p: string) => fsp.readFile(p, "utf8") }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: installedGetMock } }),
}));

// --- the context side: the installed manifest, the resolver, the store -----
type World = Array<{ id: string; extension: string; sourceScope: Scope; projectId: string | null }>;
type StoredContextRow = { agentPackageName: string; slotId: string; artifactId: string; scopeKind: string; scopeId: string; position: number };
const contextState: { manifests: Map<string, unknown>; world: World; stored: StoredContextRow[] } = {
  manifests: new Map(),
  world: [],
  stored: [],
};
type Scope = "project" | "user" | "team" | "organization" | "workspace";
const SCOPE_WEIGHT: Record<Scope, number> = { project: 0, user: 1, team: 2, organization: 3, workspace: 4 };

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: async (packageName: string) => contextState.manifests.get(packageName) ?? null,
  // The production resolver's project rule (with a project, that project's
  // artifacts; without, the artifacts bound to no project), its kind filter
  // and its override cut (the narrowest scope only).
  resolveCandidates: async (input: {
    slot: { acceptedArtifactExtensions: string[]; resolutionMode: string };
    projectId: string | undefined;
  }) => {
    const visible = contextState.world
      .filter((a) => input.slot.acceptedArtifactExtensions.includes(a.extension))
      .filter((a) => (input.projectId !== undefined ? a.projectId === input.projectId : a.projectId === null))
      .sort((a, b) => SCOPE_WEIGHT[a.sourceScope] - SCOPE_WEIGHT[b.sourceScope] || a.id.localeCompare(b.id));
    const cut =
      input.slot.resolutionMode === "override" && visible.length > 0
        ? visible.filter((a) => a.sourceScope === visible[0]!.sourceScope)
        : visible;
    return cut.map((a) => ({
      artifactId: a.id,
      representationRevisionId: `${a.id}-rev`,
      semanticAssertionId: `${a.id}-sem`,
      extension: a.extension,
      sourceScope: a.sourceScope,
      ownerId: "owner-1",
    }));
  },
}));
// The context store, read at ONE exact scope and ordered by position, like the real one.
vi.mock("@/lib/agent-assigned-context-store", () => ({
  readAssignedContextForAgentScope: async (agentPackageName: string, scope: { scopeKind: string; scopeId: string }) =>
    contextState.stored
      .filter((r) => r.agentPackageName === agentPackageName && r.scopeKind === scope.scopeKind && r.scopeId === scope.scopeId)
      .sort((a, b) => a.position - b.position || a.artifactId.localeCompare(b.artifactId))
      .map((r) => ({ ...r, createdBy: "admin-1", createdAt: "" })),
}));

import { runSkillAwareDeterministicLlmTask } from "../../../packages/llm/src/index";
import { createLocalSkillShellTool } from "../../../packages/llm/src/tools/skills";
import { resetAnthropicSkillSyncMap, setAnthropicSkillSyncMap } from "../../../packages/llm/src/tools/anthropic-skill-sync-map";
import { withActorContext } from "../../../packages/llm/src/actor-context";
import type { GenerateInput, LlmResponse, LlmTool } from "../../../packages/llm/src/types";
import { forEachRunStep, isModelBridgeApiNode } from "../../../packages/agents/src/validate-oas-runtime-invariants";
import { readTrustedStepToolDeclaration } from "../../../packages/agents/src/agent-run-serde";
import { resolveEffectiveAssignedSkills } from "../../../packages/agents/src/effective-assigned-skills";
import { resolveInjectedSkillSet } from "@cinatra-ai/skills/injection";
import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { readTrustedContextSlots } from "@/lib/scope-assignment/context-slot-manifest.server";
import { __clearContextAllocationGateCache, planAllocationForGate } from "@/lib/artifacts/context-allocation-gate";
import type { ActorContext } from "@/lib/authz/actor-context";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { declaredDependencies, declaredPrefixes, judgeTool, readCoreMcpTools } from "../../../scripts/audit/step-tools-provided-gate.mjs";
import { artifactFitsScopeProject } from "@/lib/scope-assignment/scope-assignment-reads.server";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const FLOW_REL = "cinatra/oas.json";

// --- the run's scopes -------------------------------------------------------
const ORG = "org-1";
const PROJECT = "project-1";
const TEAM = "team-1";
const USER = "user-1";
const SCOPES: Scope[] = ["project", "user", "team", "organization", "workspace"];
const SCOPE_ID: Record<Scope, string> = { project: PROJECT, user: USER, team: TEAM, organization: ORG, workspace: WORKSPACE_SCOPE_SENTINEL };
const SNAPSHOT = { v: 1 as const, orgId: ORG, projectId: PROJECT, teamIds: [TEAM], originatingHumanUserId: USER };
const actor: ActorContext = { principalType: "HumanUser", principalId: USER, organizationId: ORG, authSource: "ui", policyVersion: "v2" };

// --- the made-up skills -----------------------------------------------------
const ASSIGNED: Record<Scope, string> = Object.fromEntries(
  SCOPES.map((s) => [s, `@example/made-up-skill-pack:assigned-at-${s}`]),
) as Record<Scope, string>;
const DEPENDENCY = "@example/made-up-skill-pack:declared-dependency";
const CATALOG = [...Object.values(ASSIGNED), DEPENDENCY];
const OWN = "@example/made-up-agent-pack:own-skill";
const slugOf = (id: string) => id.split(":")[1]!;
const bodyOf = (id: string) => `BODY-OF-${slugOf(id)}`;
let skillRoot: string;
const dirOf = (id: string) => path.join(skillRoot, slugOf(id));

beforeAll(() => {
  skillRoot = mkdtempSync(path.join(tmpdir(), "lifecycle-settings-6457-"));
  for (const id of [...CATALOG, OWN]) {
    mkdirSync(dirOf(id), { recursive: true });
    writeFileSync(path.join(dirOf(id), "SKILL.md"), `# ${slugOf(id)}\n${bodyOf(id)}\n`, "utf8");
  }
});
afterAll(() => rmSync(skillRoot, { recursive: true, force: true }));

let captured: GenerateInput | undefined;
beforeEach(() => {
  captured = undefined;
  generateMock.mockImplementation(async (input: GenerateInput): Promise<LlmResponse> => {
    captured = input;
    return { text: "ok", status: null, incompleteReason: null, rawBody: "", usage: undefined, model: "m" } as LlmResponse;
  });
  installedGetMock.mockImplementation(async (id: string) =>
    CATALOG.includes(id)
      ? {
          id,
          name: id,
          slug: slugOf(id),
          description: "d",
          body: `# ${slugOf(id)}\n${bodyOf(id)}\n`,
          content: `# ${slugOf(id)}\n${bodyOf(id)}\n`,
          sourcePath: path.join(dirOf(id), "SKILL.md"),
        }
      : null,
  );
  setAnthropicSkillSyncMap({
    resolve: async (id: string) => (CATALOG.includes(id) ? { skillId: `skill_${slugOf(id)}`, version: "1", catalogSkillId: id } : null),
  } as never);
  return () => resetAnthropicSkillSyncMap();
});

// --- (a) the assigned skill reaches every model step -----------------------
const ownMount = () =>
  createLocalSkillShellTool({
    mountedSkills: [{ id: OWN, name: slugOf(OWN), slug: slugOf(OWN), description: "d", sourcePath: path.join(dirOf(OWN), "SKILL.md"), directoryPath: dirOf(OWN) }],
  });
const UNLISTED_ACTION = "made_up_action_the_list_does_not_name";
/** Whether the run's MCP server serves a tool of this name to the agent (core's registration or a declared connector's). */
type Served = (tool: string) => boolean;
/** The run's MCP server, as the bridge offers it: every tool it serves, the step's list then cuts it. */
const mcpServer = (names: string[]) => ({
  type: "mcp" as const,
  serverLabel: "cinatra",
  serverUrl: "https://made-up.example.invalid/api/mcp",
  allowedTools: names,
});

/** The skills a recorded provider call carries: as text, in a skill reader, in the container skills tool. */
function skillReached(call: GenerateInput, id: string): boolean {
  if ((call.system ?? "").includes(bodyOf(id))) return true;
  for (const t of (call.tools ?? []) as LlmTool[]) {
    const skills = (t as { skills?: Array<{ id?: string; name?: string; slug?: string; catalogSkillId?: string }> }).skills;
    if (!Array.isArray(skills)) continue;
    if (t.type === "shell" && skills.some((s) => s.id === id || s.name === slugOf(id) || s.slug === slugOf(id))) return true;
    if (t.type === "container_skills" && skills.some((s) => s.catalogSkillId === id)) return true;
  }
  return false;
}

/** The assigned skills of a run in every scope: one row per scope, through the run's own chain. */
function assignedSkillIds(): string[] {
  const rows = SCOPES.map((s) => ({ skillId: ASSIGNED[s], scopeKind: s, scopeId: s === "workspace" ? "" : SCOPE_ID[s] }));
  return resolveEffectiveAssignedSkills(rows, { snapshot: SNAPSHOT, durableOrgId: ORG }).skillIds;
}

async function injectedSet() {
  const assigned = assignedSkillIds();
  return resolveInjectedSkillSet(
    { kind: "agent-run", agentId: "made-up-agent", runId: "run-1", userId: USER },
    {
      authorizeAgentRun: async () => ({ ok: true, runOwnerUserId: USER }),
      resolveDeclaredDependencySkills: async () => [{ skillId: DEPENDENCY }],
      resolveRunRecommendedSkills: async () => assigned.map((skillId) => ({ skillId })),
      resolvePersonalDelta: async () => null,
    } as never,
  );
}

let injectedSetCache: ReturnType<typeof injectedSet> | undefined;
const injectedSetPromise = () => (injectedSetCache ??= injectedSet());

/** The ids of the model steps of a flow, as the run reads them. */
function modelStepIds(flow: unknown): string[] {
  const ids = new Set<string>();
  forEachRunStep(flow, ({ node, id }) => {
    if (id !== null && isModelBridgeApiNode(node)) ids.add(id);
  });
  return [...ids].sort();
}

/** Findings of (a) for one agent: each model step and delivery way on which an assigned skill does not arrive. */
async function skillFindings(name: string, flow: unknown, served: Served): Promise<{ findings: string[]; steps: number }> {
  const findings: string[] = [];
  const steps = modelStepIds(flow);
  const source = JSON.stringify(flow);
  for (const stepId of steps) {
    let policy: ReturnType<typeof readTrustedStepToolDeclaration>;
    try {
      policy = readTrustedStepToolDeclaration(source, stepId);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      findings.push(`${name}: ${FLOW_REL} ${stepId}: the run refuses the step's tool list (${reason}), so no assigned skill reaches it`);
      continue;
    }
    // Every name of the list that the run's server serves stays on the server, whatever the name (a
    // built-in kind's name too); a built-in kind itself comes from the delivery, as in production.
    const listed = policy.kind === "declared" ? policy.tools.filter(served) : [];
    for (const { provider, way } of WAYS) {
      captured = undefined;
      const injectedSkills = await injectedSetPromise();
      await withActorContext(actor, () =>
        runSkillAwareDeterministicLlmTask({
          provider,
          system: "BASE",
          user: "u",
          injectedSkills,
          extraTools: [ownMount(), mcpServer([...listed, UNLISTED_ACTION])],
          stepToolPolicy: policy as never,
        } as never),
      );
      const call = captured as GenerateInput | undefined;
      const lost = Object.values(ASSIGNED).filter((id) => !call || !skillReached(call, id));
      if (lost.length > 0) {
        findings.push(`${name}: ${FLOW_REL} ${stepId}: on the ${way} way the assigned skill(s) ${lost.map(slugOf).join(", ")} do not reach the step`);
      }
    }
  }
  return { findings, steps: steps.length };
}

// --- (b) the assigned context reaches its slot -----------------------------
const PLACEMENTS = ["bound to no project", "bound to the run's project"] as const;
/** The project of the scope a person assigns at: a project page's own project, else none. */
const scopeProject = (scope: Scope) => (scope === "project" ? PROJECT : null);
/** The production resolver's tier (deriveSourceScope, src/lib/artifacts/context-resolver.ts): a
 *  project-bound artifact is a project artifact; an unbound one is its owner's, here the workspace's. */
const sourceScopeOf = (projectId: string | null): Scope => (projectId ? "project" : "workspace");
/** Findings of (b) for one agent: each offered slot and scope whose run allocation lacks the assigned artifact. */
async function contextFindings(name: string, flow: unknown): Promise<{ findings: string[]; slots: number }> {
  const findings: string[] = [];
  contextState.manifests.set(name, flow);
  const offered = await readTrustedContextSlots(name, { readInstalledOas: async () => flow as Record<string, unknown> });
  if (!offered.ok) return { findings: [`${name}: the screen cannot read the agent's slots (${offered.reason})`], slots: 0 };
  for (const scope of SCOPES) for (const placement of PLACEMENTS) {
    const artifactProject = placement === "bound to the run's project" ? PROJECT : null;
    // The screen and the write path refuse a project's artifact at a broader scope.
    if (!artifactFitsScopeProject(artifactProject, scopeProject(scope))) continue;
    const assignedId = (slotId: string) => `assigned-${slotId}-at-${scope}`;
    contextState.stored = offered.slots.map((slot) => ({
      agentPackageName: name,
      slotId: slot.slotId,
      artifactId: assignedId(slot.slotId),
      scopeKind: scope,
      scopeId: SCOPE_ID[scope],
      position: 0,
    }));
    // The assigned artifact is bound to no project (owned at the workspace)
    // or to the run's own project; the resolver also discovers an artifact of
    // the same kind in the run's project, so only the assigned layer puts the
    // assignment first.
    contextState.world = offered.slots.flatMap((slot) => [
      {
        id: assignedId(slot.slotId),
        extension: slot.acceptedArtifactExtensions[0]!,
        sourceScope: sourceScopeOf(artifactProject),
        projectId: artifactProject,
      },
      { id: `discovered-${slot.slotId}`, extension: slot.acceptedArtifactExtensions[0]!, sourceScope: "project" as const, projectId: PROJECT },
    ]);
    __clearContextAllocationGateCache();
    const { allocation } = await planAllocationForGate(
      {
        actor,
        runId: `run-${scope}`,
        trustedSlotPackageName: name,
        projectId: PROJECT,
        assignmentScope: { snapshot: SNAPSHOT, durableOrgId: ORG },
      },
      { fresh: true },
    );
    for (const slot of offered.slots) {
      const refs = allocation.slots.find((s) => s.slotId === slot.slotId)?.refs ?? [];
      if (!refs.some((r) => r.artifactId === assignedId(slot.slotId))) {
        findings.push(`${name}: slot ${slot.slotId}: a context (${placement}) assigned at the ${scope} scope does not reach the run's slot`);
      }
    }
  }
  contextState.manifests.delete(name);
  return { findings, slots: offered.slots.length };
}

// --- made-up agents ---------------------------------------------------------
const MODEL_BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const modelStep = (id: string, tools?: unknown) => ({
  component_type: "ApiNode",
  id,
  name: id,
  url: MODEL_BRIDGE,
  http_method: "POST",
  data: {},
  ...(tools === undefined ? {} : { metadata: { cinatra: { tools } } }),
});
function flowOf(steps: Array<Record<string, unknown>>, contextSlots?: unknown[]) {
  const chain = ["start", ...steps.map((s) => String(s.id)), "end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "f",
    name: "f",
    metadata: { cinatra: { type: "flow", ...(contextSlots ? { contextSlots } : {}) } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => ({
      component_type: "ControlFlowEdge",
      name: `e${i}`,
      from_node: { $component_ref: chain[i] },
      to_node: { $component_ref: to },
    })),
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Start" },
      end: { component_type: "EndNode", id: "end", name: "End" },
      ...Object.fromEntries(steps.map((s) => [String(s.id), s])),
    },
  };
}
const slotOf = (slotId: string, extension: string, resolutionMode: "override" | "accumulate", maxItems?: number) => ({
  slotId,
  acceptedArtifactExtensions: [extension],
  selectionMode: "autonomous",
  resolutionMode,
  ...(maxItems ? { maxItems } : {}),
});
const MADE_UP = "@example/made-up-agent";
/** The tools a made-up connector serves to the made-up agent. */
const MADE_UP_SERVED = new Set(["made_up_records_list", "bash", "skill_file_read"]);

describe("made-up agents: a declaration that keeps the setting passes, one that cancels it fails", () => {
  it("an assigned skill reaches a step with no list, an empty list, a list of data tools and a list naming a skill reader's name", async () => {
    const flow = flowOf([
      modelStep("no-list"),
      modelStep("empty-list", []),
      modelStep("data-tools", ["made_up_records_list"]),
      modelStep("builtin-kinds", ["shell", "container_skills", "web_search"]),
      modelStep("reader-name", ["bash", "skill_file_read"]),
    ]);
    const r = await skillFindings(MADE_UP, flow, (t) => MADE_UP_SERVED.has(t));
    expect(r.steps).toBe(5);
    expect(r.findings).toEqual([]);
  }, 120_000);

  it("a step whose tool list the run refuses cancels the assigned skill and is a finding", async () => {
    const r = await skillFindings(MADE_UP, flowOf([modelStep("refused-list", ["Made Up Tool"])]), () => true);
    expect(r.findings).toEqual([
      `${MADE_UP}: ${FLOW_REL} refused-list: the run refuses the step's tool list (step_tool_declaration_invalid), so no assigned skill reaches it`,
    ]);
  }, 60_000);

  it("a served action named like a built-in kind the step lists cancels the skill on that kind's way and is a finding", async () => {
    // A connector the agent declares serves a tool named `container_skills`, and the step lists it: the
    // container delivery is chosen, the name then selects two tools and the offer filter removes both.
    const r = await skillFindings(MADE_UP, flowOf([modelStep("collision", ["container_skills"])]), (t) => t === "container_skills");
    expect(r.findings).toEqual([
      `${MADE_UP}: ${FLOW_REL} collision: on the provider container way the assigned skill(s) ${SCOPES.map((s) => `assigned-at-${s}`).join(", ")} do not reach the step`,
    ]);
  }, 60_000);

  it("an assigned context reaches an override slot of one item and an accumulating slot at every scope", async () => {
    const flow = flowOf([], [
      slotOf("voice", "@example/made-up-voice-artifact", "override", 1),
      slotOf("background", "@example/made-up-notes-artifact", "accumulate", 5),
    ]);
    const r = await contextFindings(MADE_UP, flow);
    expect(r.slots).toBe(2);
    expect(r.findings).toEqual([]);
  });

  it("two slots of one kind, the first accumulating, cancel the project-bound assignment of the second and are a finding", async () => {
    // Each slot has a project-bound assignment at the project scope: the first slot discovers the
    // second slot's assignment as a project artifact, keeps it within its two items, and the
    // second slot loses it to the cross-slot dedupe.
    const flow = flowOf([], [
      slotOf("first", "@example/made-up-notes-artifact", "accumulate", 2),
      slotOf("second", "@example/made-up-notes-artifact", "override"),
    ]);
    const r = await contextFindings(MADE_UP, flow);
    expect(r.findings).toEqual([
      `${MADE_UP}: slot second: a context (bound to the run's project) assigned at the project scope does not reach the run's slot`,
    ]);
  });
});

// --- the pinned fleet -------------------------------------------------------
type PinnedAgent = { name: string; flow: unknown; served: Served };
function readPinnedAgents(): { agents: PinnedAgent[]; notRead: string[]; withoutFlow: string[] } {
  expect(existsSync(path.join(REPO_ROOT, "extensions")), "run `node scripts/ci/sync-dev-extensions.mjs --pinned` first").toBe(true);
  const required = new Set<string>(
    (JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")).packages ?? []).map(
      (p: { packageName: string }) => p.packageName,
    ),
  );
  const agents: PinnedAgent[] = [];
  const notRead: string[] = [];
  const withoutFlow: string[] = [];
  const read: Array<{ name: string; pkg: { cinatra?: { kind?: string } }; flow: unknown }> = [];
  for (const { name, sha } of pinnedPacks(REPO_ROOT) as Array<{ name: string; sha: string }>) {
    if (!existsSync(path.join(REPO_ROOT, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new Error(`the pack ${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(REPO_ROOT, name, sha);
    const entries = new Map((packFiles(dir, sha, rel) as Array<{ rel: string; mode: string }>).map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`) as { cinatra?: { kind?: string } };
    if (pkg?.cinatra?.kind !== "agent") {
      read.push({ name, pkg, flow: null });
      continue;
    }
    const flowEntry = entries.get(FLOW_REL);
    if (!flowEntry) {
      withoutFlow.push(name);
      continue;
    }
    read.push({ name, pkg, flow: readPinnedJson(dir, sha, flowEntry, `${rel}/${FLOW_REL}`) });
  }
  // What the run's MCP server serves an agent, read as the step tools check reads it
  // (scripts/audit/step-tools-provided-gate.mjs): a tool core registers, or a tool under a
  // declared prefix of a connector the agent declares.
  const coreMcp = readCoreMcpTools(REPO_ROOT);
  const connectors = new Map<string, string[] | null>();
  for (const p of read) if (p.pkg?.cinatra?.kind === "connector") connectors.set(p.name, declaredPrefixes(p.name, p.pkg));
  for (const p of read) {
    if (p.pkg?.cinatra?.kind !== "agent") continue;
    const declared = declaredDependencies(p.name, p.pkg);
    const served: Served = (tool) =>
      judgeTool({ kind: "model", tool, reason: undefined }, { passthrough: new Set(), coreMcp, declared, connectors, builtinKinds: new Set() }) === null;
    agents.push({ name: p.name, flow: p.flow, served });
  }
  return { agents, notRead, withoutFlow };
}

describe("every pinned agent: what a person sets on the scope assignment screen reaches its runs", () => {
  let fleet: ReturnType<typeof readPinnedAgents>;
  beforeAll(() => {
    fleet = readPinnedAgents();
    if (fleet.notRead.length) console.info(`[lifecycle-settings] packs pinned for development only, not checked out, not read: ${fleet.notRead.join(", ")}`);
  });

  it("reads the pinned agents and their flows", () => {
    expect(fleet.agents.length).toBeGreaterThan(0);
  });

  it("(a) a skill assigned at any scope reaches every model step of every pinned agent, on every delivery way", async () => {
    const findings: string[] = [];
    let steps = 0;
    for (const { name, flow, served } of fleet.agents) {
      const r = await skillFindings(name, flow, served);
      findings.push(...r.findings);
      steps += r.steps;
    }
    console.info(`[lifecycle-settings] (a) ${fleet.agents.length} pinned agents, ${steps} model steps, ${WAYS.length} delivery ways each`);
    // Refuse to pass vacuously: with every pinned pack read, the fleet has model steps.
    if (fleet.notRead.length === 0) expect(steps).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);

  it("(b) a context assigned for a slot at any scope reaches that slot of every pinned agent's runs", async () => {
    const findings: string[] = [];
    let slots = 0;
    for (const { name, flow } of fleet.agents) {
      const r = await contextFindings(name, flow);
      findings.push(...r.findings);
      slots += r.slots;
    }
    console.info(`[lifecycle-settings] (b) ${slots} offered slots, ${SCOPES.length} scopes, ${PLACEMENTS.length} placements each`);
    // Refuse to pass vacuously: with every pinned pack read, the fleet declares slots.
    if (fleet.notRead.length === 0) expect(slots).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);
});
