// The skills the model bridge hands over for a model step (cinatra#6457).
//
// THE RULE. The skills a person assigns to an agent, or chooses at run start,
// are the skills the bridge hands the model call of each step that names this
// agent, whatever the agent declares.
//
// WHAT IT READS. Every pinned agent pack with a flow, at its pinned commit. Each
// model step of the flow goes through the bridge's real route
// (src/app/api/llm-bridge/route.ts, POST) with the step's signature, for a run
// bound to the flow. The route must hand over one call, and the set of skills in
// it (`injectedSkills`) must be the expected one, member for member, in order.
//
// ONLY THE SET IS JUDGED. No other field of the call is, nor what the model call
// makes of it. Not read: a step that sends media; the provider and the model a
// step names (left out of what is sent); the tool list; the content of a skill.
//
// THE DOUBLES. What a double answers can change the set where it gives the run,
// the person, the choice, an assignment or the state of a skill. Each of these
// says which question it answers; any other is recorded and fails the step, also
// where the route goes on. The others give a whole list, or a fixed answer that
// the set does not depend on, whatever they are asked.
//
// NOTHING IS LEFT OUT UNSEEN. A pinned pack whose checkout is missing or does not
// contain the pinned commit, an agent pack that cannot be read, a flow in a pack
// of another kind and a step that names no pinned agent fail. Only the
// suite with the required extensions alone skips the pinned agents, by its own
// signal; the made-up agents are tried there too.
//
// Run `node scripts/ci/sync-dev-extensions.mjs --pinned` first.
import { createHash, createHmac } from "node:crypto";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

type Row = { skillId: string; scopeKind: string; scopeId: string };
type Chosen = { skillId: string; skillRevisionId: string };
const { bridge, double, never } = vi.hoisted(() => {
  const state = {
    /** The flow the run is bound to, the step that is sent, and the agent id it names. */
    source: "",
    stepId: "",
    agentId: "" as unknown,
    /** The package that agent id names. */
    named: null as string | null,
    /** The installed agent packages, and the skills a person assigned to each. */
    installed: [] as string[],
    assigned: new Map<string, Array<{ skillId: string; scopeKind: string; scopeId: string }>>(),
    /** The assignments of the older table, by the agent id a step names. */
    custom: new Map<string, Array<{ skillId: string; scopeKind: string; scopeId: string }>>(),
    /** What the person chose at run start. */
    chosen: [] as Array<{ skillId: string; skillRevisionId: string }>,
    /** What the route handed the model call. */
    handed: [] as Array<{ injectedSkills: unknown }>,
    /** The packages whose assignments were read. */
    readFor: [] as string[],
    /** The questions a double was not to be asked. */
    wrong: [] as string[],
  };
  /** A double that answers the question `right` allows, and records any other. */
  const asked = <A extends unknown[], R>(name: string, right: (...question: A) => boolean, answer: (...question: A) => R) => (...question: A): R => {
    if (!right(...question)) state.wrong.push(`${name} (${question.map((part) => JSON.stringify(part)?.slice(0, 200)).join(", ")})`);
    return answer(...question);
  };
  /** A read that no step here may cause. */
  const refused = (name: string) => asked(name, () => false, () => { throw new Error(`${name} is not read here`); });
  return { bridge: state, double: asked, never: refused };
});

vi.mock("server-only", () => ({}));

// --- the run ----------------------------------------------------------------
const { RUN, CONTEXT, RUN_TOKEN } = vi.hoisted(() => ({
  RUN: {
    id: "run-1", orgId: "org-1", runBy: "user-1", sourceType: null, templateId: null, projectId: "project-1", dependentInstallId: null,
    assignmentScopeSnapshot: { v: 1, orgId: "org-1", projectId: "project-1", teamIds: ["team-1"], originatingHumanUserId: "user-1" },
  },
  CONTEXT: "made-up-context",
  RUN_TOKEN: "made-up-run-token",
}));
vi.mock("@cinatra-ai/agents", async () => ({
  ...(await import("@cinatra-ai/agents/llm-provider-policy")),
  publishCallAllowed: async () => true,
  readAgentRunByContextId: double("the run of a context", (id: string) => id === CONTEXT, async () => RUN),
  readAgentRunById: double("the run", (id: string) => id === RUN.id, async () => RUN),
  readAgentRunByTokenHash: double("the run of a token", (hash: string) => hash === createHash("sha256").update(RUN_TOKEN).digest("hex"), async () => RUN),
  readAgentRunTokenHashById: double("the token of the run", (id: string) => id === RUN.id, async () => null),
  readAgentTemplateById: never("an agent template"),
}));
vi.mock("@cinatra-ai/agents/store", async () => ({
  verifyRunExecutedSource: double("the source of the run",
    (run: string, org: string, proof: { stepId: string }) => run === RUN.id && org === RUN.orgId && proof.stepId === bridge.stepId,
    async (_run, _org, proof) => proof),
  readCurrentRunStepToolPolicy: double("the flow of the run", (run: string) => run === RUN.id, async () => ({ source: bridge.source })),
  readTrustedOptionalStepToolLimit: (await vi.importActual<typeof import("../../../packages/agents/src/agent-run-serde")>("../../../packages/agents/src/agent-run-serde")).readTrustedOptionalStepToolLimit,
  readInstalledAgentTemplates: async () => bridge.installed.map((packageName) => ({ packageName, name: packageName, description: "" })),
  filedAnswerOutputs: () => [],
  rememberFiledAnswer: async () => undefined,
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/nonexistent-install-dir",
  resolveDevExtensionSourceRoot: () => "/nonexistent-install-dir",
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: async () => ({ ok: false, response: new Response("forbidden", { status: 403 }) }) }));
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), openModelStepAnswer: async () => "made-up-invocation" }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillsActorForRun: double("the person of the run", (run: typeof RUN) => run?.id === RUN.id, async () => ({
    principalType: "HumanUser", principalId: RUN.runBy, organizationId: RUN.orgId, authSource: "ui", policyVersion: "v2",
    // Today the person is in other scopes than those the run was started in; the run's count.
    teamIds: ["team-2"], projectIds: ["project-2"], platformRole: "member",
  })),
  resolveAgentRunMcpActor: async () => null,
}));

// --- what the person set ----------------------------------------------------
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSelectedSkillRevisions: double("the choice at run start", (run: string) => run === RUN.id, () => bridge.chosen),
}));
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  // Every agent has skills of its own, so a read for another agent gives another set.
  readAssignedSkillsForAgentPackage: double("the assigned skills", (pkg: string) => pkg === bridge.named, async (pkg) => {
    bridge.readFor.push(pkg);
    // The store gives every row of the package, of every scope, in this order.
    const rows = (bridge.assigned.get(pkg) ?? []).toSorted((a, b) => (`${a.scopeKind} ${a.scopeId}` < `${b.scopeKind} ${b.scopeId}` ? -1 : 1));
    return rows.map((row, i) => ({ ...row, agentPackageName: pkg, position: i + 1, createdBy: "admin-1", createdAt: "" }));
  }),
}));
/** The skills assigned to the agent the step names, at the scopes of the run. */
const ofNamed = () => [...(bridge.assigned.get(bridge.named ?? "") ?? []), ...(bridge.custom.get(String(bridge.agentId)) ?? [])]
  .filter((row) => ["project-1", "user-1", "team-1", "org-1", ""].includes(row.scopeId));
const packOf = (skillId: string) => skillId.split(":")[0]!;
const known = () => [...new Set([...bridge.assigned.values(), ...bridge.custom.values()].flat().map((row) => row.skillId))];
const catalog = () => known().map((id) => ({ id, name: id, slug: id.split(":")[1], level: "workspace", packageName: id.split(":")[0] }));
vi.mock("@cinatra-ai/skills", async () => {
  // Loaded at its first use: it imports this module itself.
  const resolver = () => vi.importActual<typeof import("../../../packages/skills/src/extension-skill-resolver")>("../../../packages/skills/src/extension-skill-resolver");
  const { filterMatchRowsByVisibility } = await vi.importActual<typeof import("../../../packages/skills/src/llm-matching/visibility")>("../../../packages/skills/src/llm-matching/visibility");
  const { isRuntimeDeliverableLifecycleState } = await vi.importActual<typeof import("../../../packages/skills/src/skill-source")>("../../../packages/skills/src/skill-source");
  return {
    resolveDeclaredSkillEdgeForExtensionDir: async (dir: string) => (await resolver()).resolveDeclaredSkillEdgeForExtensionDir(dir),
    resolveDeclaredSkillEdgeForExtensionPackage: async (name: string) => (await resolver()).resolveDeclaredSkillEdgeForExtensionPackage(name),
    filterMatchRowsByVisibility,
    isRuntimeDeliverableLifecycleState,
    // The person's personal skill for the agent the step names.
    getCustomSkillForCurrentUserAndAgent: double("the personal skill", (agent: string, user: string) => agent === bridge.agentId && user === RUN.runBy,
      async (agent) => ({ id: `personal-skill-for-${agent}`, content: "PERSONAL", revisionId: "personal-rev-1" })),
    registerExtensionSkill: double("a skill the agent brings",
      (input: { skillId: string; packageName: string; skillMdPath: string }) => input.skillId.startsWith(`${input.packageName}:`) && input.skillMdPath.includes(`/extensions/${input.packageName.slice(1)}/`),
       async (input) => ({ id: input.skillId, sourcePath: input.skillMdPath })),
    resolveEffectiveSkillAccessPolicy: () => null,
    readSkillsCatalog: async () => ({ skills: catalog(), skillPackages: [] }),
    skillMatchesStore: { readSkillMatchesByAgent: double("the matched skills", (pkg: string) => pkg === bridge.named, async () => []) },
  };
});
vi.mock("../../../packages/skills/src/agent-skill-assignment-sources", () => ({
  readCatalogSource: never("the rebuilt catalogue"),
  readCatalogSnapshotSource: async () => ({ skills: catalog() }),
  scanExtensionsSource: async () => [...new Set(known().map((id) => id.split(":")[0]!))].map((pkgName) => ({
    pkgDir: `/made-up/${pkgName}`, pkgName, pkgDirName: pkgName.split("/")[1], kind: "skill", dependencies: [], capabilities: {},
    slugs: known().filter((id) => id.startsWith(`${pkgName}:`)).map((id) => id.split(":")[1]),
  })),
  readInstallStatusSource: double("the install state of packs",
    // Asked by its name and by the name of its folder.
    (names: string[]) => names.every((name) => ofNamed().some((row) => [packOf(row.skillId), packOf(row.skillId).slice(1).replace("/", "-")].includes(name))),
     async (names) => new Map(names.map((name) => [name, "active"]))),
  readAgentPopulationSource: async () => bridge.installed.map((packageId) => ({ packageId })),
  readPackageKindSource: never("the kind of a pack"),
  isAssistantPackageSource: never("whether a pack is an assistant"),
}));
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@/lib/database")),
  readCustomSkillAssignmentsForAgent: double("the custom assignments",
    (agent: string, scopes: Record<string, unknown>) => agent === bridge.agentId
      && JSON.stringify([scopes.principalId, scopes.teamIds, scopes.projectIds, scopes.organizationId, scopes.includeWorkspace]) === JSON.stringify([RUN.runBy, ["team-1"], ["project-1"], RUN.orgId, true]),
    (agent) => (bridge.custom.get(agent) ?? []).map((row) => ({ skillId: row.skillId, agentId: agent, ownerType: row.scopeKind, ownerId: row.scopeId, createdBy: null }))),
  readSystemGlobalSkillIdsForAgent: double("the system skills", (agent: string) => agent === bridge.agentId, () => []),
  readSkillLifecycleStates: double("the state of skills", (ids: string[]) => ids.every((id) => id === `personal-skill-for-${String(bridge.agentId)}` || ofNamed().some((row) => row.skillId === id)), (ids) => ({ ok: true, states: new Map(ids.map((id) => [id, "active"])) })),
  readDefaultLlmProviderFromDatabase: () => "gemini",
  readDefaultImageProviderFromDatabase: () => null,
}));
// The real assignment resolver: the root alias points `@/lib/agents-store` at a stub.
vi.mock("@/lib/agents-store", async () => ({ ...(await vi.importActual<Record<string, unknown>>("../agents-store")) }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/agent-run-skills-used", () => ({ recordSkillExposure: () => undefined, recordSkillInjectionDrops: () => undefined, incrementSkillInvocation: () => undefined }));
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: () => undefined }));

// --- the model call ---------------------------------------------------------
vi.mock("@cinatra-ai/llm", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...(await vi.importActual<typeof import("../../../packages/llm/src/tools/skills")>("../../../packages/llm/src/tools/skills")),
  runResolvedSkillAwareDeterministicLlmTask: async (input: { injectedSkills: unknown }) => {
    bridge.handed.push(input);
    return { text: "ok", artifacts: [] };
  },
  resolveConfiguredLlmRuntime: async () => ({ provider: "openai" }),
  resolveProviderAdapter: never("a provider adapter"),
  PreferredProviderUnavailableError: class PreferredProviderUnavailableError extends Error {},
}));

import { injectedSkillMembers, type ResolvedInjectedSkillSet } from "@cinatra-ai/skills/injection";
import { resolveCanonicalAgentPackageFrom } from "@cinatra-ai/skills/agent-package-resolver";
import { forEachRunStep, isModelBridgeApiNode } from "../../../packages/agents/src/validate-oas-runtime-invariants";
import { POST } from "@/app/api/llm-bridge/route";
import {
  RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER, RUN_RAW_SOURCE_HEADER,
  RUN_STEP_ATTESTATION_HEADER, RUN_STEP_NODE_HEADER,
} from "@/lib/agent-run-token";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";

const ROOT = path.resolve(__dirname, "../../..");
const FLOW = "cinatra/oas.json";
const BRIDGE_TOKEN = "made-up-bridge-token-0123456789";
const STEP_KEY = "made-up-step-key-0123456789";

type StepData = Record<string, unknown>;
type Step = { id: string | null; data: StepData };
/** One member of the set: the skill, what gave it its place, and the revision it is bound to. */
type Member = [skillId: string, rank: string, revisionId: string | null];

const slugOf = (pkg: string) => pkg.split("/").at(-1)!;
/** The skills a person assigned to an agent, one at each scope. They bear the agent's name. */
const SCOPES: Array<[string, string]> = [["project", "project-1"], ["user", "user-1"], ["team", "team-1"], ["organization", "org-1"], ["workspace", ""]];
const rowsOf = (pkg: string): Row[] => SCOPES.map(([scopeKind, scopeId]) => ({ skillId: `@example/skills-of-${slugOf(pkg)}:at-${scopeKind}`, scopeKind, scopeId }));
const CHOSEN: Chosen[] = ["first", "second", "third"].map((name) => ({ skillId: `@example/chosen-skills:${name}`, skillRevisionId: `${name}-rev-1` }));

const personal = (agentId: unknown): Member => [`personal-skill-for-${String(agentId)}`, "personal_delta", "personal-rev-1"];
const assignedTo = (pkg: string): Member[] => rowsOf(pkg).map((row) => [row.skillId, "recommendation", null]);
/** Rows for other scopes than the run's: another project, team, organization and person. No step may get them. */
const foreignTo = (pkg: string): Row[] => [["project", "project-2"], ["user", "user-2"], ["team", "team-2"], ["organization", "org-2"]]
  .map(([scopeKind, scopeId]) => ({ skillId: `@example/skills-of-${slugOf(pkg)}:at-${scopeId}`, scopeKind: scopeKind!, scopeId: scopeId! }));
const chosen = (): Member[] => CHOSEN.map((row) => [row.skillId, "recommendation", row.skillRevisionId]);

function install(names: string[]) {
  bridge.installed = names;
  bridge.assigned = new Map(names.map((name) => [name, [...rowsOf(name), ...foreignTo(name)]]));
  bridge.custom = new Map();
}
/** The installed package an agent id names, by core's own rule. */
function packageNamed(agentId: unknown): string | null {
  const installed = bridge.installed.map((packageId) => ({ packageId, id: slugOf(packageId), identifier: slugOf(packageId), packageSlug: slugOf(packageId) }));
  const found = resolveCanonicalAgentPackageFrom(typeof agentId === "string" ? agentId.trim() : "", installed);
  return found.ok ? found.packageName : null;
}

/** The model steps of a flow, those of its inline child flows included. */
function modelSteps(flow: unknown): Step[] {
  const steps: Step[] = [];
  forEachRunStep(flow, ({ node, id }) => {
    if (isModelBridgeApiNode(node)) steps.push({ id, data: (node as { data?: StepData }).data ?? {} });
  });
  return steps;
}
/** The two things the route asks of the step itself; whether the provider takes media is not judged here. */
const sendsMedia = ({ data }: Step) => data.media !== undefined &&
  (data.cinatra_llm as { capabilityRequired?: string } | undefined)?.capabilityRequired === "media_input";

/** What the check sends of a step: its data without what only the run can fill, and without the provider and the model. */
function asSent(data: StepData): StepData {
  const sent = { ...data };
  for (const field of ["agent_run_id", "attachments", "user_envelope", "cinatra_llm", "model_id"]) delete sent[field];
  return sent;
}
/** The headers the flow runtime signs a step's call with. */
function signed(stepId: string): Record<string, string> {
  const [attempt, hash, expiry] = ["made-up-attempt", "0".repeat(64), Math.floor(Date.now() / 1000) + 60] as const;
  const signature = createHmac("sha256", STEP_KEY).update(["s2", CONTEXT, stepId, attempt, hash, hash, hash, expiry].join("\n")).digest("hex");
  return {
    "x-cinatra-a2a-context-id": CONTEXT, [RUN_STEP_NODE_HEADER]: stepId, [RUN_STEP_ATTESTATION_HEADER]: `s2:${expiry}:${signature}`,
    [RUN_EXECUTION_ATTEMPT_HEADER]: attempt, [RUN_RAW_SOURCE_HEADER]: hash, [RUN_EXECUTED_SOURCE_HEADER]: hash, [RUN_DECLARATION_SOURCE_HEADER]: hash,
  };
}

/** Send one step through the route: the set of skills in the one call it hands over. */
async function setOf(flow: unknown, step: Step, choice: Chosen[] = []): Promise<Member[]> {
  if (step.id === null) throw new Error("the step has no id, so its call cannot be signed");
  Object.assign(bridge, { source: JSON.stringify(flow), stepId: step.id, agentId: step.data.agent_id, named: packageNamed(step.data.agent_id), chosen: choice, handed: [], readFor: [], wrong: [] });
  const quiet = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const response = await POST(new Request("http://localhost:3000/api/llm-bridge", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-bridge-token": BRIDGE_TOKEN, "x-cinatra-run-token": RUN_TOKEN, ...signed(step.id) },
    body: JSON.stringify(asSent(step.data)),
  })).finally(() => quiet.mockRestore());
  if (bridge.wrong.length > 0) throw new Error(`the route asks for something else: ${bridge.wrong.join("; ")}`);
  if (bridge.handed.length !== 1) throw new Error(`the route hands over ${bridge.handed.length} calls and answers ${response.status}: ${await response.text()}`);
  return injectedSkillMembers(bridge.handed[0]!.injectedSkills as ResolvedInjectedSkillSet).map((m) => [m.skillId, m.rank, m.revisionId]);
}

beforeEach(() => {
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = STEP_KEY;
  process.env.BETTER_AUTH_SECRET = "made-up-auth-secret-0123456789-0123456789";
});

const MADE_UP = "@example/made-up-agent";
const CHILD = "@example/made-up-child-agent";
const modelNode = (id: string, agent_id: string) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: { agent_id, user: "{{ question }}" } });
function flowOf(nodes: Array<{ id: string } & Record<string, unknown>>) {
  const all = [{ component_type: "StartNode", id: "start", name: "start" }, ...nodes, { component_type: "EndNode", id: "end", name: "end" }];
  return {
    component_type: "Flow", id: "flow", name: "flow", start_node: { $component_ref: "start" },
    nodes: all.map(({ id }) => ({ $component_ref: id })),
    control_flow_connections: all.slice(1).map((node, i) => ({ component_type: "ControlFlowEdge", name: `edge-${i}`, from_node: { $component_ref: all[i]!.id }, to_node: { $component_ref: node.id } })),
    $referenced_components: Object.fromEntries(all.map((node) => [node.id, node])),
  };
}

describe("a made-up agent", () => {
  beforeEach(() => install([MADE_UP, CHILD]));

  it("gets the skills assigned to it at every scope of the run, and the personal skill before them", async () => {
    const flow = flowOf([modelNode("write", "made-up-agent")]);
    expect(await setOf(flow, modelSteps(flow)[0]!)).toEqual([personal("made-up-agent"), ...assignedTo(MADE_UP)]);
    expect(bridge.readFor).toEqual([MADE_UP]);
  });

  it("gets a skill that the older table of assignments names", async () => {
    const flow = flowOf([modelNode("write", "made-up-agent")]);
    bridge.assigned.set(MADE_UP, [...rowsOf(MADE_UP).slice(0, 4), ...foreignTo(MADE_UP)]);
    bridge.custom.set("made-up-agent", [{ skillId: "@example/older-table:one", scopeKind: "workspace", scopeId: "" }]);
    expect(await setOf(flow, modelSteps(flow)[0]!)).toEqual([personal("made-up-agent"), ...assignedTo(MADE_UP).slice(0, 4), ["@example/older-table:one", "recommendation", null]]);
  });

  it("gets the skills chosen at run start at the revision of the choice, in place of the assigned ones", async () => {
    const flow = flowOf([modelNode("write", "made-up-agent")]);
    expect(await setOf(flow, modelSteps(flow)[0]!, CHOSEN)).toEqual([personal("made-up-agent"), ...chosen()]);
    expect(bridge.readFor).toEqual([]);
  });

  it("gets eight skills at most: the last chosen ones lose their place", async () => {
    const flow = flowOf([modelNode("write", "made-up-agent")]);
    const many = Array.from({ length: 10 }, (_, i): Chosen => ({ skillId: `@example/chosen-skills:n${i}`, skillRevisionId: `n${i}-rev-1` }));
    for (const [picked, kept] of [[6, 6], [7, 7], [8, 7], [10, 7]] as const) {
      const expected = [personal("made-up-agent"), ...many.slice(0, kept).map((row): Member => [row.skillId, "recommendation", row.skillRevisionId])];
      expect(await setOf(flow, modelSteps(flow)[0]!, many.slice(0, picked)), `${picked} chosen`).toEqual(expected);
    }
  });

  it("has in a step of an inline child flow the skills of the agent the step names", async () => {
    const child = { component_type: "FlowNode", id: "child", name: "child", subflow: { ...flowOf([modelNode("child__write", "made-up-child-agent")]), id: "child-flow" } };
    const flow = flowOf([modelNode("own", "made-up-agent"), child]);
    const sets: Record<string, Member[]> = {};
    for (const step of modelSteps(flow)) sets[String(step.id)] = await setOf(flow, step);
    expect(sets).toEqual({
      own: [personal("made-up-agent"), ...assignedTo(MADE_UP)],
      child__write: [personal("made-up-child-agent"), ...assignedTo(CHILD)],
    });
  });
});

/** Every pinned agent with a flow, the names of the pinned agents, which count as installed, and flows in other packs. */
function readPinned() {
  const agents: Array<{ name: string; flow: unknown }> = [];
  const installed: string[] = [];
  const misplaced: string[] = [];
  for (const { name, sha } of pinnedPacks(ROOT) as Array<{ name: string; sha: string }>) {
    // Throws when the checkout is missing or does not contain the pinned commit.
    const { dir, rel } = packCheckout(ROOT, name, sha);
    const files = new Map((packFiles(dir, sha, rel) as Array<{ rel: string; mode: string }>).map((file) => [file.rel, file]));
    const pkg = readPinnedJson(dir, sha, files.get("package.json"), `${rel}/package.json`) as { cinatra?: { kind?: string } };
    if (pkg.cinatra?.kind !== "agent") {
      if (files.has(FLOW)) misplaced.push(`${name}: ${FLOW} in a pack of the kind ${JSON.stringify(pkg.cinatra?.kind ?? null)}`);
      continue;
    }
    installed.push(name);
    if (files.has(FLOW)) agents.push({ name, flow: readPinnedJson(dir, sha, files.get(FLOW), `${rel}/${FLOW}`) });
  }
  return { agents, installed, misplaced };
}

describe.skipIf(requiredOnlyTree())("every model step of every pinned agent", () => {
  it.each([
    ["assigned to the agent it names", [] as Chosen[]],
    ["chosen at run start", CHOSEN],
  ])("is handed exactly the skills %s", async (_, choice) => {
    const { agents, installed, misplaced } = readPinned();
    install(installed);
    const findings: string[] = [...misplaced];
    let media = 0;
    let steps = 0;
    for (const { name, flow } of agents) {
      for (const step of modelSteps(flow)) {
        const where = `${name}: ${FLOW} ${step.id}`;
        const pkg = packageNamed(step.data.agent_id);
        if (step.id === null || pkg === null) {
          findings.push(`${where}: ${step.id === null ? "has no id" : `names no pinned agent (${JSON.stringify(step.data.agent_id ?? null)})`}`);
          continue;
        }
        if (sendsMedia(step)) {
          media += 1;
          continue;
        }
        steps += 1;
        const expected = [personal(step.data.agent_id), ...(choice.length > 0 ? chosen() : assignedTo(pkg))];
        const got = await setOf(flow, step, choice).catch((error: Error) => error.message);
        if (JSON.stringify(got) !== JSON.stringify(expected)) findings.push(`${where}: the set is ${JSON.stringify(got)}, not ${JSON.stringify(expected)}`);
      }
    }
    const flowless = installed.filter((name) => !agents.some((agent) => agent.name === name));
    console.info(`[bridge-skill-set] ${agents.length} pinned agents with a flow, ${steps} steps read, ${media} that send media left out; without a flow: ${flowless.join(", ") || "none"}`);
    expect(steps).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 300_000);
});
