/**
 * WHAT A PERSON SETS ON AN AGENT LIFECYCLE SCREEN TAKES EFFECT, WHATEVER THE
 * AGENT DECLARES (cinatra#6457, stages 1 to 5).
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
 *     `isModelBridgeApiNode` takes for a model step. Each step's `data.agent_id`
 *     must resolve to one pinned agent package (`resolveCanonicalAgentPackageFrom`,
 *     cinatra#6799). With no such key the assigned tier supplies no skills
 *     (src/lib/agent-assigned-skills-injection.ts).
 *     For each, the tool policy
 *     the model bridge applies to that step today, read by its own reader
 *     `readTrustedOptionalStepToolLimit` (packages/agents/src/agent-run-serde.ts,
 *     cinatra#6459) from the flow: a model step inside an optional step
 *     (`metadata.cinatra.optional`) keeps its own tool list (a missing or empty
 *     list: no tool); every other model step gets the default offer, whatever it
 *     lists. A limit the run cannot read is a finding (then the bridge answers
 *     403 and no skill arrives). The step is offered the run's MCP server with
 *     every name of a kept list that it serves (a tool core registers, or a tool
 *     under a declared prefix of a connector the agent declares, read as the step
 *     tools check reads it), whatever the name, and one served action the list
 *     does not name; and the agent's own mounted skill reader. A kept list then
 *     cuts that offer.
 *     The assigned skills come from rows at all five scopes, selected by the
 *     run's chain, ranked into the injected set by the model bridge's real route
 *     (stage 5), and handed with the step's policy to the real model
 *     orchestration (`runSkillAwareDeterministicLlmTask`, packages/llm). We check the place each call uses.
 *
 * | call | way | assigned skill | skill chosen at run start |
 * | --- | --- | --- | --- |
 * | model orchestration | instruction text | installed body in `system` | body of the chosen revision in `system` |
 * | model orchestration | hosted skill reader | reading its SKILL.md through the shell tool returns the installed body | the same read returns the body of the chosen revision |
 * | model orchestration | provider container | the skill's upload | the upload made from the chosen revision |
 * | media, address the provider reads (`adapter.generate`) | instruction text | installed body in `system` | body of the chosen revision in `system` |
 * | media, uploaded file (`adapter.generateFromMediaFile`) | instruction text | installed body in `system` | body of the chosen revision in `system` |
 *
 *     An upload is told by what the provider gets: its own skill id and the version.
 *     A kept list that excludes the container or gives a reader name to an
 *     action puts those skills in `system` instead.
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
 *   - (a) The pinned agent packs stand in for the installed agents, including
 *     packs without a flow. If an unknown id matches one or more unread
 *     development packs, the check lists them for the step and defers the
 *     decision until their kinds are known. A step may name another agent.
 *     For delivery only, the first unread match stands in for that step.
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
 *   - The run's MCP server is a double: it carries the names of a kept list that
 *     the run serves, and one action no list names. A connector's MCP tools are
 *     offered through it, not as tools of their own.
 *
 * STAGE 2 adds, in the same form, over every pinned agent:
 *   (c) The SKILLS a person chooses at run start reach every model step on
 *       each delivery way, whatever the step's tool list. The person's choice
 *       on the offered chips becomes the run's selection rows through the real
 *       confirm derivation (`deriveSelectionFromOfferedSet`); the run's selected
 *       set replaces the computed assignment as the bridge's port reads it
 *       (src/app/api/llm-bridge/route.ts, `runSelectedSkills`); the real
 *       resolver and the real model orchestration then deliver it, as in (a).
 *       Each chosen skill is revised after the choice, and each way must
 *       deliver the body of the revision the choice pinned, not the later one;
 *       a pinned revision that cannot be read fails the step (cinatra#6534).
 *   (d) The CONTEXT a person selects for a run reaches the run, whatever the
 *       slot declares. For each slot the run asks a person for (`selectionMode`
 *       "interactive"), the real resolve route (src/app/api/context-resolve)
 *       shows the person the planned refs; the choices a person can make there
 *       go through the real finalize route (src/app/api/context-finalize), and
 *       the answer the route hands the run's flow must carry exactly that
 *       choice, in that order. The choices are every count the slot allows,
 *       from its minimum (an empty choice, clearing, when the minimum is zero)
 *       up to its maximum: at count one, each planned ref alone; at each larger
 *       count, one representative subset (the first refs in the screen's order)
 *       and the last refs of the screen in reverse order, which at the maximum
 *       are the full set in both orders. The check runs once for each type the
 *       slot accepts (the artifacts in reach are of that type alone) and, for a
 *       slot that accepts several types, once with all of its types in reach.
 *       (b) too runs once for each type each slot accepts.
 *   (e) The REVIEW WAIVER a person sets on the review policy screen (a
 *       `forbidden` bound on the review checkpoint for every artifact type,
 *       parsed by the screen's own `parsePolicyBoundInput`) keeps a run's
 *       produced output from opening a review: the real plan
 *       (`planReviewForEvent`, src/lib/lifecycle/lifecycle-orchestration.ts)
 *       answers no gate, so the run neither parks nor holds an effect, for every
 *       type the agent declares it produces, every destination class, origin
 *       kind and continuation mode, under the agent's own compiled lifecycle
 *       declaration and a run elevation that asks for the review. That
 *       produced-output reading runs for every pinned agent, a config-only
 *       assistant (an agent pack without a flow) included: its produced types
 *       come from its package.json.
 *       The same waiver also reads the review a flow ITSELF declares (an
 *       InputMessageNode with the `artifactReview.targetsInput` marker, found
 *       with the run's own step walk and marker reader), for every pinned agent
 *       whose flow declares one and for a made-up agent: the production
 *       declared-review decision (`proveReviewBinding`, `decideReviewPolicy`,
 *       `decideDeclaredReview`, src/lib/lifecycle/lifecycle-review-core.ts)
 *       over the same rule store passes the step with no human gate when the
 *       review is waived (the answer `review: false, waived: true`, the one
 *       answer on which the run executor passes a step, `passWaivedReview` in
 *       packages/agents/src/execution.ts), and stops it for the review when it
 *       is not waived (`review: true`, with the targets pinned).
 *
 * STAGE 2 LIMITS.
 *   - (c) The revision store is a double: the lifecycle store's two reads
 *       (`readSkillActiveRevisionFromDatabase` and
 *       `readSkillRevisionContentForRollback`) over a table whose active head
 *       moved past the revision the choice pinned. The pinned body is read on
 *       each way: the instruction text carries it, the hosted skill reader's
 *       SKILL.md read returns it, and the provider container references the
 *       upload made from the pinned revision. The container's upload mirror is
 *       a double that binds each upload to the revision it was made from, as
 *       the byte-bound sync records it; the uploaded bytes themselves are not
 *       read. A chosen skill's reference file is read of the pinned revision on
 *       the instruction text and the hosted reader (cinatra#6966), through a
 *       double of core's read of a revision's stored files.
 *   - (c) The selection store is a double; the route's own port reads it.
 *   - (d) The run binding, the slot loading (it reads the slots with the real
 *     `readAgentContextSlotsFromOas`), the finalize write and the artifact type
 *     registry are doubles. The answer is read as the finalize route returns it
 *     to the context subflow; the loader's subflow and how a step uses the
 *     bound context are not read here. A slot the agent declares "autonomous"
 *     asks no person and is not read.
 *   - (e) The rule store is a double that applies the production lookup (an
 *     exact type beats the wildcard). The declared review's decision is read
 *     over that store; the facts the production store resolves from the
 *     database are doubles: the artifact's type (each type the agent produces,
 *     and one more) and the agent's compiled declaration. The executor's own
 *     pass of the step (the resume with the waiver's approval marker, and the
 *     fences for a stopped or restarted run) is driven in
 *     src/lib/__tests__/declared-review-waiver-passes-the-step.test.ts, not here.
 *
 * STAGE 3 adds, in the same form, over every pinned agent:
 *   (f) The CONTEXT bound to a slot (assigned for a scope, (b), or chosen for a
 *       run, (d)) reaches every MODEL STEP that consumes the slot, whatever the
 *       step lists. A step consumes a slot as the loader wires it
 *       (docker/wayflow/context_subflow_injection.py, `_find_declaration_carriers`,
 *       `_consumer_edges_for_slot`): the step is a node of a Flow definition that
 *       declares the slot and declares the input `<slotId>ContextSlotBindings`,
 *       or the bare `contextSlotBindings` when that definition declares one slot.
 *       An input of that form that the definition's own data edge feeds (the
 *       author's wiring, which the loader leaves alone) is read too; one with
 *       neither behind it is fed by nothing and is not read. That answer carries refs
 *       only (`contextSlotBindings: [{ slotId, refs }]`, the finalize route), and
 *       no part of the model bridge reads them into the call; the step reads the
 *       content through core's MCP tool `artifact_representation_get`
 *       (src/lib/artifacts/mcp.ts). So the context reaches the step when the
 *       provider call is offered the run's MCP server with that tool, after the
 *       tool policy the model bridge applies to the step is applied by the real
 *       model orchestration (`runSkillAwareDeterministicLlmTask`, its last offer
 *       filter `restrictStepToolOffers`), on each provider way. That policy is
 *       read by the bridge's own reader `readTrustedOptionalStepToolLimit`
 *       (packages/agents/src/agent-run-serde.ts, cinatra#6459): a model step
 *       inside an optional step (`metadata.cinatra.optional`) keeps its own
 *       tool list (a missing or empty list: no tool); every other model step
 *       gets the default offer, whatever it lists.
 *
 * STAGE 3 LIMITS.
 *   - Only model steps are read; a consumer that is not a model step (a
 *     sub-agent handing the answer down) is not read here.
 *   - A model step whose executed source the bridge cannot verify is offered no
 *     tool at all (src/app/api/llm-bridge/route.ts, `{ kind: "declared", tools:
 *     [] }`); that road is not read here.
 *   - The run's MCP server is the double of (a): it serves every name the step
 *     lists that the run serves, the read tool when the run serves it, and one
 *     action the list does not name.
 *
 * STAGE 4 reads (a) and (c) under the policy the model bridge applies today,
 * the one (f) reads; before it they read the step's list for every model step.
 *
 * STAGE 4 LIMITS.
 *   - The bridge's reader is read, not the route that calls it
 *     (src/app/api/llm-bridge/route.ts, `readRunPolicyBeforeProvider`); the
 *     empty offer the route gives a run-bound call whose executed source it
 *     cannot verify is not read as a road of its own.
 *   - Which pinned model steps keep a list depends on the pins; the fleet cases
 *     print how many, and the made-up agents prove both roads whatever the pins.
 *
 * STAGE 5 sends each model step of (a) and (c) through the real route of the model
 * bridge (src/app/api/llm-bridge/route.ts, `POST`), which builds its ports with
 * `buildAgentRunInjectionPorts`, for a verified run:
 *   (g) The route picks the agent whose assignments apply from the step's own
 *       `agent_id`, a step of an inline child flow included, and the real
 *       assignment resolver (src/lib/agents-store.ts) looks that agent up among
 *       the installed ones. A step with no known or unread match is a finding.
 *       We check each media step on both calls above.
 *       A declared skill dependency is found by the real resolver over the pinned
 *       manifests; the person's personal skill for the agent takes a place too.
 *       Declared dependencies that leave fewer places of the cap than the
 *       assigned skills need push one out, and that is a finding.
 *
 *       What the route hands the model orchestration and what reaches a provider
 *       adapter go into one list, and every entry is judged: the route makes one
 *       call for a step, and each call of the orchestration carries the skills and
 *       is read for what must stay out: a skill assigned to another agent, an
 *       assigned skill beside a choice, a chosen skill without a choice or at
 *       another revision.
 *
 * STAGE 5 LIMITS.
 *   - All installed agents in the fleet have the same assignments; one more agent,
 *     which no step names, has one of its own.
 *   - The catalogue holds only the made-up skills.
 *   - A person who sets more skills than the cap has places loses the rest.
 *     We do not judge that here.
 *   - A step's data goes to the route as pinned, a media step with an address of the
 *     check's own. What only the run can fill is left out: its id, its attachments and
 *     the form of a user envelope. Whether the route accepts an envelope is not judged.
 *   - Only the model's answer is a double's. What the route makes of it is not judged.
 *   - No provider connector is active: a step's preferred model counts as one its provider lists.
 *   - The route reads an agent's own skill and its skill dependencies where the packs are installed (`extensions/`),
 *     as an instance does; CI installs them at their pins. A local change there is read too.
 *
 * NEXT STAGES (not read here):
 *   - Whether a skill assigned to an outer agent reaches the steps of its
 *     inline child flows.
 *   - System, matched and an agent's own catalogue skills competing for the cap.
 *   - The confirmation card's consent ("do not ask me again"), the optional step
 *     and limits.
 *   - Skill and context delivery to a config-only assistant (an agent pack
 *     without a flow). (a) reads its identity and (e) its produced types.
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite or
 * its fleet cases fail by design.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, promises as fsp } from "node:fs";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { bridge, installedGetMock, generateMock, revisionStore } = vi.hoisted(() => ({
  /** (g) What the model bridge's route reads beside its own code, and what it hands the model orchestration. */
  bridge: {
    /** The flow the run is bound to. */
    source: "",
    /** The installed agent packages. */
    installed: [] as string[],
    /** The skills a person assigned to an agent package (one row per scope). */
    assigned: new Map<string, Array<{ skillId: string; scopeKind: string; scopeId: string }>>(),
    /** The agent packages whose assignments the route read. */
    readFor: [] as string[],
    /** The run's stored selection of a run start, as rows. */
    selected: [] as Array<{ skillId: string; skillRevisionId: string }>,
    /** The made-up skills the catalogue holds. */
    skills: [] as string[],
    /** The models each provider lists. */
    models: [] as string[],
    /** Every call, in order: what the route handed the model orchestration, and what reached a provider adapter. */
    calls: [] as Array<{ at: "orchestration"; input: HandedCall } | { at: "adapter"; member: "text" | MediaCall["member"]; input: RecordedCall }>,
  },
  installedGetMock: vi.fn(),
  generateMock: vi.fn(),
  /** (c) The revision table: the active head per skill and the content per skill revision. */
  revisionStore: { active: new Map<string, string>(), content: new Map<string, string | null>(), mirror: new Map<string, string>() },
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
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@/lib/database")),
  // (g) The assignment resolver's other reads: nothing beside the person's assignment.
  readCustomSkillAssignmentsForAgent: () => [],
  readSystemGlobalSkillIdsForAgent: () => [],
  readSkillLifecycleStates: (ids: string[]) => ({ ok: true, states: new Map(ids.map((id) => [id, "active"])) }),
  readDefaultLlmProviderFromDatabase: vi.fn(() => "gemini"),
  readDefaultImageProviderFromDatabase: vi.fn(() => null),
  // (c) The lifecycle store's revision reads, over the revision table.
  readSkillActiveRevisionFromDatabase: (skillId: string) => {
    const head = revisionStore.active.get(skillId);
    if (!head) return null;
    return { activeRevisionId: head, contentDigest: `digest-${head}`, content: revisionStore.content.get(`${skillId}@${head}`) ?? null };
  },
  readSkillRevisionContentForRollback: (skillId: string, revisionId: string) =>
    revisionStore.content.has(`${skillId}@${revisionId}`)
      ? { revisionId, contentDigest: `digest-${revisionId}`, content: revisionStore.content.get(`${skillId}@${revisionId}`) ?? null }
      : null,
}));
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: vi.fn() }));
vi.mock("@/lib/agent-run-skills-used", () => ({
  recordSkillExposure: () => undefined,
  recordSkillInjectionDrops: () => undefined,
  incrementSkillInvocation: () => undefined,
}));
// (g) The route finds an agent's declared skill dependency with the real resolver, over the extensions on disk
// (`tree`), and the assignment resolver uses the real visibility and lifecycle rules.
vi.mock("@cinatra-ai/skills", async () => {
  const resolver = () =>
    vi.importActual<typeof import("../../../packages/skills/src/extension-skill-resolver")>("../../../packages/skills/src/extension-skill-resolver");
  const { filterMatchRowsByVisibility } = await vi.importActual<typeof import("../../../packages/skills/src/llm-matching/visibility")>(
    "../../../packages/skills/src/llm-matching/visibility",
  );
  const { isRuntimeDeliverableLifecycleState } = await vi.importActual<typeof import("../../../packages/skills/src/skill-source")>(
    "../../../packages/skills/src/skill-source",
  );
  return {
    readSkillFileContent: (p: string) => fsp.readFile(p, "utf8"),
    resolveDeclaredSkillEdgeForExtensionDir: async (dir: string) => (await resolver()).resolveDeclaredSkillEdgeForExtensionDir(dir),
    resolveDeclaredSkillEdgeForExtensionPackage: async (name: string) => (await resolver()).resolveDeclaredSkillEdgeForExtensionPackage(name),
    // The person's own personal skill for the agent: it takes a place too, ahead of an assignment.
    getCustomSkillForCurrentUserAndAgent: async () => ({ id: "made-up-personal-skill", content: PERSONAL_BODY, revisionId: "personal-rev-1" }),
    registerExtensionSkill: async (input: { skillId: string; skillMdPath: string }) => ({ id: input.skillId, sourcePath: input.skillMdPath }),
    filterMatchRowsByVisibility,
    isRuntimeDeliverableLifecycleState,
    resolveEffectiveSkillAccessPolicy: () => null,
    readSkillsCatalog: async () => ({ skills: catalogRows(), skillPackages: [] }),
    skillMatchesStore: { readSkillMatchesByAgent: async () => [] },
  };
});
const catalogRows = () => bridge.skills.map((id) => ({ id, name: id, slug: id.split(":")[1], level: "workspace", packageName: id.split(":")[0] }));
vi.mock("../../../packages/skills/src/agent-skill-assignment-sources", () => ({
  readCatalogSource: async () => {
    throw new Error("a run never rebuilds the catalogue");
  },
  readCatalogSnapshotSource: async () => ({ skills: catalogRows() }),
  scanExtensionsSource: async () =>
    [...new Set(bridge.skills.map((id) => id.split(":")[0]!))].map((pkgName) => ({
      pkgDir: `/made-up/${pkgName}`,
      pkgName,
      pkgDirName: pkgName.split("/")[1],
      kind: "skill",
      dependencies: [],
      capabilities: {},
      slugs: bridge.skills.filter((id) => id.startsWith(`${pkgName}:`)).map((id) => id.split(":")[1]),
    })),
  readInstallStatusSource: async (names: string[]) => new Map(names.map((n) => [n, "active"])),
  readAgentPopulationSource: async () => bridge.installed.map((packageId) => ({ packageId })),
  readPackageKindSource: async () => "agent",
  isAssistantPackageSource: async () => false,
}));
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  readAssignedSkillsForAgentPackage: async (pkg: string) => {
    bridge.readFor.push(pkg);
    return (bridge.assigned.get(pkg) ?? []).map((r, i) => ({ ...r, agentPackageName: pkg, position: i + 1, createdBy: "admin-1", createdAt: "" }));
  },
}));
// The real assignment resolver: the root alias points `@/lib/agents-store` at a stub.
vi.mock("@/lib/agents-store", async () => ({ ...(await vi.importActual<Record<string, unknown>>("../agents-store")) }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
// The files stored with a revision: the route reads them for a media step and hands the read on for the others.
vi.mock("@/lib/skill-bundle-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readRevisionBundleFromDatabase: (id: string, rev: string) => readRevisionFiles(id, rev),
}));
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSelectedSkillRevisions: () => bridge.selected }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillsActorForRun: async () => ({ ...actor, teamIds: [TEAM], projectIds: [PROJECT], platformRole: "member" }),
  resolveAgentRunMcpActor: async () => null,
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: async () => ({ ok: false, response: new Response("forbidden", { status: 403 }) }) }));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/nonexistent-install-dir",
  resolveDevExtensionSourceRoot: () => "/nonexistent-install-dir",
}));
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), openModelStepAnswer: async () => "made-up-invocation" }));
// The run is bound to the flow the step stands in (`bridge.source`); the route reads the step's tool list from it itself.
vi.mock("@cinatra-ai/agents/store", async () => ({
  verifyRunExecutedSource: async (_runId: string, _orgId: string, proof: { stepId: string }) => proof,
  readCurrentRunStepToolPolicy: async () => ({ source: bridge.source }),
  readTrustedOptionalStepToolLimit: (await vi.importActual<typeof import("../../../packages/agents/src/agent-run-serde")>("../../../packages/agents/src/agent-run-serde")).readTrustedOptionalStepToolLimit,
  filedAnswerOutputs: () => [],
  rememberFiledAnswer: async () => undefined,
  readInstalledAgentTemplates: async () => bridge.installed.map((packageName) => ({ packageName, name: packageName, description: "" })),
}));
// No provider connector is active here, so what each provider can do is stated: gemini alone takes media, and
// each lists the model the step prefers.
vi.mock("@cinatra-ai/agents/llm-provider-policy", async (importOriginal) => {
  const policy = await importOriginal<typeof import("@cinatra-ai/agents/llm-provider-policy")>();
  return {
    ...policy,
    canProviderSatisfyCapability: (provider: string, capability: string) => capability !== "media_input" || provider === "gemini",
    ALLOWED_MODEL_IDS: Object.fromEntries(Object.keys(policy.ALLOWED_MODEL_IDS).map((provider) => [provider, bridge.models])),
  };
});

vi.mock("@cinatra-ai/agents", async () => {
  const run = () => ({
    id: "run-1",
    orgId: "org-1",
    runBy: "user-1",
    sourceType: null,
    templateId: null,
    projectId: "project-1",
    dependentInstallId: null,
    assignmentScopeSnapshot: { v: 1, orgId: "org-1", projectId: "project-1", teamIds: ["team-1"], originatingHumanUserId: "user-1" },
  });
  return {
    publishCallAllowed: async () => true,
    readAgentRunByContextId: async () => run(),
    readAgentRunById: async () => run(),
    readAgentRunByTokenHash: async () => ({ id: "run-1", orgId: "org-1", runBy: "user-1" }),
    readAgentRunTokenHashById: async () => null,
    readAgentTemplateById: async () => null,
    ...(await import("@cinatra-ai/agents/llm-provider-policy")),
  };
});
function recordMedia(member: MediaCall["member"]) {
  return async (input: RecordedCall) => {
    bridge.calls.push({ at: "adapter", member, input });
    return { text: "ok" };
  };
}

// The model orchestration the route calls: it records what the route handed it. The check then runs the real
// orchestration with that, once per delivery way.
vi.mock("@cinatra-ai/llm", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...(await vi.importActual<typeof import("../../../packages/llm/src/tools/skills")>("../../../packages/llm/src/tools/skills")),
  runResolvedSkillAwareDeterministicLlmTask: async (input: HandedCall) => {
    bridge.calls.push({ at: "orchestration", input });
    return { text: "ok", artifacts: [] };
  },
  resolveConfiguredLlmRuntime: async () => ({ provider: "openai" }),
  // A media step's call: the route calls this adapter itself, never the orchestration.
  resolveProviderAdapter: async () => ({
    defaultModel: "m",
    mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["media.example.invalid"] },
    generate: recordMedia("generate"),
    uploadFile: async () => ({ id: "files/made-up" }),
    generateFromMediaFile: recordMedia("generateFromMediaFile"),
    deleteFile: async () => undefined,
  }),
  PreferredProviderUnavailableError: class PreferredProviderUnavailableError extends Error {},
}));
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
  // (d) The slot, read from the same manifest with the real slot reader, as the
  // real `loadTrustedSlot` reads it.
  loadTrustedSlot: async (packageName: string, slotId: string) => {
    const { readAgentContextSlotsFromOas } = await import("@cinatra-ai/extensions/agent-context-slots-reader");
    const oas = contextState.manifests.get(packageName);
    if (!oas) throw new Error(`no manifest for ${packageName}`);
    const matches = readAgentContextSlotsFromOas(oas as Record<string, unknown>).filter((s) => s.slotId === slotId);
    if (matches.length !== 1) throw new Error(`slot ${slotId} is not one slot of ${packageName}`);
    return matches[0];
  },
  // (d) The run binding: an ordinary run (not a repair) of the package the body names.
  deriveContextRouteContext: async (_req: Request, body: { parentRunId: string; parentPackageName: string }) => ({
    actor: { principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", authSource: "ui", policyVersion: "v2" },
    run: {
      id: body.parentRunId,
      orgId: "org-1",
      runBy: "user-1",
      sourceType: null,
      parentRunId: null,
      inputParams: {},
      assignmentScopeSnapshot: { v: 1, orgId: "org-1", projectId: "project-1", teamIds: ["team-1"], originatingHumanUserId: "user-1" },
    },
    projectId: "project-1",
    servedBy: "run-token",
    trustedPackageName: body.parentPackageName,
    trustedSlotPackageName: body.parentPackageName,
  }),
}));
// (d) The finalize write: it records nothing and answers that each row was written.
vi.mock("@/lib/artifacts/context-selection-finalize", () => ({
  SelectionCoherenceError: class SelectionCoherenceError extends Error {},
  MissingRepresentationError: class MissingRepresentationError extends Error {},
  finalizeContextSelectionPinsAtomic: (rows: unknown[]) => rows.map(() => ({ selectionWritten: true })),
}));
vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({ ensureArtifactTypesRegistered: () => undefined }));
// An ordinary run is no repair, so the repair reads are never reached.
vi.mock("@/lib/artifacts/run-context-selections-store", () => ({
  readLatestRunContextAnswer: () => {
    throw new Error("an ordinary run reads no producing run's answer");
  },
  readRunContextSelectionsForRun: () => {
    throw new Error("an ordinary run reads no producing run's selections");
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

import { BUILTIN_TOOL_MODEL_FACING_NAMES, runSkillAwareDeterministicLlmTask } from "../../../packages/llm/src/index";
/** Core's own step between the route and the call above; the double of the route's call stands in its place there. */
const { runResolvedSkillAwareDeterministicLlmTask: forwardAsPicked } = await vi.importActual<typeof import("../../../packages/llm/src/index")>("../../../packages/llm/src/index");
import { resetAnthropicSkillSyncMap, setAnthropicSkillSyncMap } from "../../../packages/llm/src/tools/anthropic-skill-sync-map";
import { withActorContext } from "../../../packages/llm/src/actor-context";
import type { GenerateInput, LlmResponse, LlmTool } from "../../../packages/llm/src/types";
import { forEachRunStep, isModelBridgeApiNode } from "../../../packages/agents/src/validate-oas-runtime-invariants";
import { readArtifactReviewTargetsInput } from "../../../packages/agents/src/artifact-binding";
import { readTrustedOptionalStepToolLimit } from "../../../packages/agents/src/agent-run-serde";
import { resolveEffectiveAssignedSkills } from "../../../packages/agents/src/effective-assigned-skills";
import { injectedSkillMembers, resolveInjectedSkillSet, resolveInlineSkillBudgetBytes } from "@cinatra-ai/skills/injection";
import { deriveSkillRegistration } from "../../../packages/skills/src/extension-skill-resolver";
import { resolveCanonicalAgentPackageFrom, type AgentIdentityCandidate } from "@cinatra-ai/skills/agent-package-resolver";
import { POST as modelBridgePost, buildAgentRunInjectionPorts } from "@/app/api/llm-bridge/route";
import {
  RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER, RUN_RAW_SOURCE_HEADER,
  RUN_STEP_ATTESTATION_HEADER, RUN_STEP_NODE_HEADER,
} from "@/lib/agent-run-token";
import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { readTrustedContextSlots } from "@/lib/scope-assignment/context-slot-manifest.server";
import { __clearContextAllocationGateCache, planAllocationForGate } from "@/lib/artifacts/context-allocation-gate";
import type { ActorContext } from "@/lib/authz/actor-context";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { declaredDependencies, declaredPrefixes, judgeTool, readCoreMcpTools } from "../../../scripts/audit/step-tools-provided-gate.mjs";
import { artifactFitsScopeProject } from "@/lib/scope-assignment/scope-assignment-reads.server";
import { deriveSelectionFromOfferedSet, type OfferedSkill } from "@cinatra-ai/skills/recommendation";
import { POST as contextResolvePost } from "@/app/api/context-resolve/route";
import { POST as contextFinalizePost } from "@/app/api/context-finalize/route";
import { planReviewForEvent } from "@/lib/lifecycle/lifecycle-orchestration";
import {
  decideDeclaredReview,
  decideReviewPolicy,
  proveReviewBinding,
  DECLARED_REVIEW_DESTINATION_CLASS,
  DECLARED_REVIEW_ORIGIN_KIND,
  type DeclaredReviewDecision,
} from "@/lib/lifecycle/lifecycle-review-core";
import { CONTINUATION_MODES } from "@/lib/lifecycle/lifecycle-produced-event";
import {
  DESTINATION_CLASSES,
  LIFECYCLE_ORIGIN_KINDS,
  parseLifecycleConfigText,
  parsePolicyBoundInput,
  readManifestLifecycle,
  serializeLifecycleConfig,
  type CompiledManifestLifecycle,
  type DestinationClass,
  type LifecycleOriginKind,
  type OrgPolicyRule,
  type ParsedPolicyBoundInput,
  type RunElevation,
} from "@/lib/lifecycle/lifecycle-policy";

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
const PERSONAL_BODY = "PERSONAL-SKILL-TEXT";
const ASSIGNED: Record<Scope, string> = Object.fromEntries(
  SCOPES.map((s) => [s, `@example/made-up-skill-pack:assigned-at-${s}`]),
) as Record<Scope, string>;
const DEPENDENCY = "@example/made-up-skill-pack:declared-dependency";
/** (c) The skills a person chooses at run start: a recommended chip, a chip below the threshold, one settled through ADJUST. */
const CHOSEN = ["chosen-recommended", "chosen-below-threshold", "chosen-adjusted"].map((s) => `@example/made-up-skill-pack:${s}`);
/** (g) Declared skill dependencies that reach the run as members of its set, each taking a place of the cap. */
const DECLARED = [1, 2, 3].map((n) => `${DEPENDENCY}-${n}`);
/** (g) A skill a person assigned to another installed agent, one that no step names. */
const OTHER_AGENT = "@example/made-up-other-agent";
const OTHER_AGENTS_SKILL = "@example/made-up-skill-pack:assigned-to-another-agent";
const CATALOG = [...Object.values(ASSIGNED), ...DECLARED, ...CHOSEN, OTHER_AGENTS_SKILL];
const slugOf = (id: string) => id.split(":")[1]!;
const bodyOf = (id: string) => `BODY-OF-${slugOf(id)}`;
/** (c) The revision the choice pinned, and the later revision the skill was revised to after the choice. */
const pinnedRevOf = (id: string) => `${slugOf(id)}-rev-1`;
const laterRevOf = (id: string) => `${slugOf(id)}-rev-2`;
/** (c) The pinned revision's body; the installed (later) revision's body is `bodyOf`. */
const pinnedBodyOf = (id: string) => `CHOSEN-REVISION-TEXT-${slugOf(id)}`;
/** The reference file every made-up skill names, and its text at a revision. */
const GUIDE = "references/guide.md";
const guideMark = (id: string) => `GUIDE-TEXT-${slugOf(id)}-AT-`;
const guideOf = (id: string, rev: string) => `${guideMark(id)}${rev}`;
/** The reference file of a skill as it is installed: a chosen skill's is the later revision's. */
const installedGuideOf = (id: string) => guideOf(id, CHOSEN.includes(id) ? laterRevOf(id) : "installed");
/** A skill file with this body; it names the reference file. */
const skillFileOf = (id: string, body: string) => `# ${slugOf(id)}\n${body}\nRead \`${GUIDE}\`.\n`;
/** (c) Core's read of the files stored with a revision, over the revision table. */
const readRevisionFiles = (id: string, rev: string) =>
  revisionStore.content.has(`${id}@${rev}`) ? { files: [{ path: GUIDE, bytes: Buffer.from(guideOf(id, rev)) }] } : null;
/** The provider's own id of a skill's upload. */
const uploadIdOf = (id: string) => `skill_${slugOf(id)}`;
/** The version of the upload of a skill that has no revision, and of the upload made from a revision. */
const FIRST_UPLOAD = "1";
const uploadOf = (rev: string) => `upload-of-${rev}`;
const BRIDGE_TOKEN = "made-up-bridge-token-0123456789";
const STEP_KEY = "made-up-step-key-0123456789";
const MEDIA_URL = "https://media.example.invalid/a.mp3";
const MEDIA_CALLS = [
  { member: "generate", label: "an address the provider reads", url: MEDIA_URL },
  { member: "generateFromMediaFile", label: "an uploaded file", url: "https://files.example.invalid/a.mp3" },
] as const;
type MediaCall = (typeof MEDIA_CALLS)[number];
let skillRoot: string;
let madeUpTree: ExtensionTree;
/** (g) The folders of the written extensions' skills, by catalogue id: the catalogue holds them too. */
const treeSkills = new Map<string, string>();
const dirOf = (id: string) => treeSkills.get(id) ?? path.join(skillRoot, slugOf(id));
const inCatalog = (id: string) => CATALOG.includes(id) || treeSkills.has(id);
const installedText = (id: string) => readFileSync(path.join(dirOf(id), "SKILL.md"), "utf8");

beforeAll(() => {
  // The route compares real paths; the temporary folder may stand behind a link.
  skillRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "lifecycle-settings-6457-")));
  for (const id of CATALOG) {
    mkdirSync(path.join(dirOf(id), "references"), { recursive: true });
    writeFileSync(path.join(dirOf(id), "SKILL.md"), skillFileOf(id, bodyOf(id)), "utf8");
    writeFileSync(path.join(dirOf(id), GUIDE), installedGuideOf(id), "utf8");
  }
});
afterAll(() => rmSync(skillRoot, { recursive: true, force: true }));
/** An agent pack whose manifest declares runtime skill dependencies, and one skill pack of one skill for each. */
const declaring = (name: string, skillPacks: string[], files: TreePack["files"] = {}): TreePack[] => [
  {
    name,
    pkg: { name, cinatra: { kind: "agent", dependencies: skillPacks.map((packageName) => ({ packageName, kind: "skill", edgeType: "runtime", requirement: "required" })) } },
    files,
  },
  ...skillPacks.map((packageName) => {
    const slug = packageName.split("/")[1]!.replace(/-skill$/, "");
    return { name: packageName, pkg: { name: packageName, cinatra: { kind: "skill" } }, files: { [`skills/${slug}/SKILL.md`]: `# ${slug}\nBODY-OF-${slug}\n` } };
  }),
];
beforeAll(() => {
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(8), { headers: { "content-type": "audio/mpeg" } }));
  madeUpTree = writeTree(path.join(skillRoot, "instance"), [
    // This agent has a skill of its own, so the route itself hands its steps a skill reader, as for a pinned agent.
    ...declaring("@example/made-up-agent", ["@example/made-up-dependency-skill"], { "skills/made-up-agent/SKILL.md": "# made-up-agent\nBODY-OF-made-up-agent\n" }),
    ...declaring("@example/made-up-child-agent", []),
    ...declaring("@example/made-up-many-agent", ["one", "two", "three", "four"].map((n) => `@example/made-up-${n}-skill`)),
  ]);
});

afterAll(() => { vi.unstubAllGlobals(); });

const handedCalls = () => bridge.calls.flatMap((c) => (c.at === "orchestration" ? [c.input] : []));
const adapterCalls = () => bridge.calls.flatMap((c) => (c.at === "adapter" ? [c.input as GenerateInput] : []));
beforeEach(() => {
  bridge.calls.length = 0;
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = STEP_KEY;
  process.env.BETTER_AUTH_SECRET = "made-up-auth-secret-0123456789-0123456789";
  bridge.skills = CATALOG;
  // (g) Every installed agent has the person's assignment at each scope.
  installAgents(["@example/made-up-agent", "@example/made-up-child-agent", "@example/made-up-many-agent"]);
  // (c) Each chosen skill was offered at its pinned revision and revised after the choice.
  revisionStore.active.clear();
  revisionStore.content.clear();
  revisionStore.mirror.clear();
  for (const id of CHOSEN) {
    revisionStore.content.set(`${id}@${pinnedRevOf(id)}`, skillFileOf(id, pinnedBodyOf(id)));
    revisionStore.content.set(`${id}@${laterRevOf(id)}`, skillFileOf(id, bodyOf(id)));
    revisionStore.active.set(id, laterRevOf(id));
    revisionStore.mirror.set(id, pinnedRevOf(id));
  }
  generateMock.mockImplementation(async (input: GenerateInput): Promise<LlmResponse> => {
    bridge.calls.push({ at: "adapter", member: "text", input });
    return { text: "ok", status: null, incompleteReason: null, rawBody: "", usage: undefined, model: "m" } as LlmResponse;
  });
  installedGetMock.mockImplementation(async (id: string) =>
    inCatalog(id)
      ? {
          id,
          name: id,
          slug: slugOf(id),
          description: "d",
          body: installedText(id),
          content: installedText(id),
          sourcePath: path.join(dirOf(id), "SKILL.md"),
        }
      : null,
  );
  setAnthropicSkillSyncMap({
    // The upload mirror: one upload per skill, bound to the revision it was made from.
    resolve: async (id: string) => {
      if (!inCatalog(id)) return null;
      const rev = revisionStore.mirror.get(id) ?? null;
      return { skillId: uploadIdOf(id), version: rev ? uploadOf(rev) : FIRST_UPLOAD, catalogSkillId: id, revisionId: rev };
    },
  } as never);
  return () => resetAnthropicSkillSyncMap();
});

// --- (a) the assigned skill reaches every model step -----------------------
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

type SkillReader = { execute: (action: { commands: string[] }) => Promise<Array<{ stdout: string }>> };
type Transport = (typeof WAYS)[number]["transport"];
type RecordedCall = Pick<GenerateInput, "system" | "tools" | "model">;
/** The texts of a skill, its file's body and its reference file: as installed, and at the revision a choice pinned. */
type SkillTexts = { body: string; guide: string };
const installedTextsOf = (id: string): SkillTexts => ({ body: bodyOf(id), guide: installedGuideOf(id) });
const pinnedTextsOf = (id: string): SkillTexts => ({ body: pinnedBodyOf(id), guide: guideOf(id, pinnedRevOf(id)) });
async function skillReached(call: RecordedCall, transport: Transport, id: string, { body, guide } = installedTextsOf(id), upload = FIRST_UPLOAD): Promise<boolean> {
  if (transport === "system_prompt_inline") return [body, guide].every((text) => (call.system ?? "").includes(text));
  for (const t of call.tools ?? []) {
    if (transport === "provider_container") {
      if (t.type === "container_skills" && t.skills.some((s) => s.skillId === uploadIdOf(id) && s.version === upload)) return true;
      continue;
    }
    if (t.type !== "shell") continue;
    // Read at the path the call gives the model, which is the only one the model knows.
    for (const { path: at } of (t.skills ?? []).filter((s) => s.name === slugOf(id))) {
      const [file, reference] = await t.execute({ commands: [`cat ${at}/SKILL.md`, `cat ${at}/${GUIDE}`] });
      if (file?.stdout.includes(body) && reference?.stdout.includes(guide)) return true;
    }
  }
  return false;
}

/** All a call carries: each text of it, those its skill readers and its sandbox hold included, the skills' names there, and the uploads. */
async function carriedBy(call: RecordedCall) {
  const texts = [JSON.stringify(call)];
  const readable = new Set<string>();
  const uploads: Array<{ skillId: string; version: string; catalogSkillId?: string }> = [];
  for (const t of call.tools ?? []) {
    if (t.type === "container_skills") uploads.push(...t.skills);
    if (t.type !== "shell" && t.type !== "sandbox_execution") continue;
    for (const staged of t.stagedSkills ?? []) {
      readable.add(staged.skillId);
      texts.push(...(await staged.resolveFiles()).map((f) => f.content));
    }
    if (t.type !== "shell") continue;
    for (const { path: at } of t.skills) {
      readable.add(path.basename(at));
      texts.push(...(await t.execute({ commands: [`cat ${at}/SKILL.md`, `cat ${at}/${GUIDE}`] })).map((read) => read.stdout));
    }
  }
  return { text: texts.join("\n"), readable, uploads };
}
type Carried = Awaited<ReturnType<typeof carriedBy>>;

/**
 * Whether a call carries a skill on any way at all: a text of it anywhere, its upload, or its name in a reader. An
 * upload is told by the provider's id, as in `skillReached`: the provider gets no catalogue id.
 */
const deliveredAnyWay = ({ text, readable, uploads }: Carried, id: string): boolean =>
  [bodyOf(id), pinnedBodyOf(id), guideMark(id)].some((mark) => text.includes(mark)) || readable.has(id) || readable.has(slugOf(id)) ||
  uploads.some((u) => u.skillId === uploadIdOf(id));

/** Whether a call carries a skill's upload at another version than this one. */
const otherUpload = ({ uploads }: Carried, id: string, version: string): boolean =>
  uploads.some((u) => u.skillId === uploadIdOf(id) && u.version !== version);

/** Whether a call carries a chosen skill at another revision than the pinned one. */
const otherRevisionReached = (carried: Carried, id: string): boolean =>
  [bodyOf(id), guideOf(id, laterRevOf(id))].some((later) => carried.text.includes(later)) || otherUpload(carried, id, uploadOf(pinnedRevOf(id)));

/** The assigned skills of a run in every scope: one row per scope, through the run's own chain. */
function assignedSkillIds(): string[] {
  const rows = SCOPES.map((s) => ({ skillId: ASSIGNED[s], scopeKind: s, scopeId: s === "workspace" ? "" : SCOPE_ID[s] }));
  return resolveEffectiveAssignedSkills(rows, { snapshot: SNAPSHOT, durableOrgId: ORG }).skillIds;
}

/** (g) The person's assignment as rows: one skill at each scope. */
const assignmentRows = () => SCOPES.map((s) => ({ skillId: ASSIGNED[s], scopeKind: s, scopeId: SCOPE_ID[s] }));
const CHILD = "@example/made-up-child-agent";
function assignParentAndChild() {
  bridge.assigned = new Map([
    [MADE_UP, [{ skillId: ASSIGNED.user, scopeKind: "user", scopeId: USER }]],
    [CHILD, [{ skillId: ASSIGNED.team, scopeKind: "team", scopeId: TEAM }]],
  ]);
}
/** (g) The extensions the route finds on disk: the installed packs, or made-up ones in a folder of their own. */
type ExtensionTree = { root: string };
type TreePack = { name: string; pkg: unknown; files: Record<string, string> };
/** Write packs (their package.json, and the files of their skills) as the extensions of an instance. */
function writeTree(root: string, packs: TreePack[]): ExtensionTree {
  for (const { name, pkg, files } of packs) {
    const dir = path.join(root, "extensions", name.slice(1));
    for (const [file, content] of Object.entries({ ...files, "package.json": JSON.stringify(pkg) })) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content, "utf8");
    }
    catalogueSkills(name, dir);
  }
  return { root };
}
/** The catalogue holds the skills of a written pack. */
function catalogueSkills(name: string, dir: string): void {
  const skills = path.join(dir, "skills");
  for (const slug of existsSync(skills) ? readdirSync(skills) : []) {
    if (existsSync(path.join(skills, slug, "SKILL.md"))) treeSkills.set(deriveSkillRegistration(name, path.basename(name), slug).skillId, path.join(skills, slug));
  }
}
/** These agents, each with the person's assignment, and beside them another agent with an assignment of its own. */
function installAgents(names: string[]): void {
  const own = names.filter((n) => n !== OTHER_AGENT);
  bridge.installed = [...own, OTHER_AGENT];
  bridge.assigned = new Map(own.map((n) => [n, assignmentRows()]));
  bridge.assigned.set(OTHER_AGENT, [{ skillId: OTHER_AGENTS_SKILL, scopeKind: "workspace", scopeId: "" }]);
}
type StepData = Record<string, unknown>;
const MADE_UP_STEP: StepData = { agent_id: "made-up-agent", user: "{{ question }}" };
type HandedCall = { injectedSkills: unknown; extraTools?: unknown[] } & Record<string, unknown>;
type Handed = {
  injectedSkills: Awaited<ReturnType<typeof resolveInjectedSkillSet>>;
  tools: LlmTool[];
  call: Record<string, unknown>;
  /** The provider the route picked for the step. */
  provider: unknown;
  /** How the route names the provider and the model, as it handed them. */
  picked: Record<string, unknown>;
};
/** The provider and the model a step names itself. */
function namedBy(data: StepData) {
  const { preferredProvider, preferredModel } = (data.cinatra_llm ?? {}) as { preferredProvider?: string; preferredModel?: string };
  return { provider: preferredProvider, model: preferredModel ?? (data.model_id as string | undefined) };
}
/** Whether a call runs on the model the step names, when it names one. */
const modelFinding = (data: StepData, call: RecordedCall): string | undefined => {
  const { model } = namedBy(data);
  return model === undefined || call.model === model ? undefined : `the call runs on the model ${JSON.stringify(call.model ?? null)}; the step names ${JSON.stringify(model)}`;
};
/**
 * A step's data as the check sends it to the route: the pinned data, a media step with the address of the media call.
 * Left out is what only the run can fill: its id (the run token names the run), its attachments, and the mark of a
 * user envelope, so the text of such a step goes as plain text.
 */
function asSent(data: StepData, media?: MediaCall): StepData {
  const sent: StepData = { ...data };
  for (const field of ["agent_run_id", "attachments", "user_envelope"]) delete sent[field];
  if (media) sent.media = { ...(data.media as StepData | undefined), url: media.url };
  return sent;
}
/** Where a step stands: the flow its run is bound to, and its id there. */
type StepPlace = { source: string; stepId: string };
/** The headers the flow runtime signs a step's call with, over its context, its attempt and its source. */
function signedStep(stepId: string): Record<string, string> {
  const [context, attempt, hash, expiry] = ["made-up-context", "made-up-attempt", "0".repeat(64), Math.floor(Date.now() / 1000) + 60];
  const signature = createHmac("sha256", STEP_KEY).update(["s2", context, stepId, attempt, hash, hash, hash, expiry].join("\n")).digest("hex");
  return {
    "x-cinatra-a2a-context-id": context,
    [RUN_STEP_NODE_HEADER]: stepId,
    [RUN_STEP_ATTESTATION_HEADER]: `s2:${expiry}:${signature}`,
    [RUN_EXECUTION_ATTEMPT_HEADER]: attempt,
    [RUN_RAW_SOURCE_HEADER]: hash,
    [RUN_EXECUTED_SOURCE_HEADER]: hash,
    [RUN_DECLARATION_SOURCE_HEADER]: hash,
  };
}
/**
 * One step's model call through the real route of the model bridge, for a verified run: what the route hands the
 * model orchestration, or null when the route makes any other call, or more than this one.
 */
async function throughRoute(
  data: StepData,
  tree: ExtensionTree,
  selected: typeof bridge.selected = [],
  mediaCall?: MediaCall,
  at: StepPlace = { source: JSON.stringify(flowOf([modelStep("write", undefined, data)])), stepId: "write" },
): Promise<Handed | null> {
  bridge.source = at.source;
  bridge.calls.length = 0;
  bridge.readFor = [];
  bridge.selected = selected;
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(tree.root);
  const quiet = vi.spyOn(console, "info").mockImplementation(() => undefined);
  try {
    const { model } = namedBy(data);
    bridge.models.splice(0, Infinity, ...(model === undefined ? [] : [model]));
    const res = await modelBridgePost(
      new Request("http://localhost:3000/api/llm-bridge", {
        method: "POST",
        headers: { "content-type": "application/json", "x-cinatra-bridge-token": BRIDGE_TOKEN, "x-cinatra-run-token": "made-up-run-token", ...signedStep(at.stepId) },
        body: JSON.stringify(asSent(data, mediaCall)),
      }),
    );
    // Once the model was called, the status is about the double's answer.
    if (bridge.calls.length === 0 && res.status !== 200) throw new Error(`the model bridge answers ${res.status}: ${await res.text()}`);
  } finally {
    cwd.mockRestore();
    quiet.mockRestore();
  }
  const [first] = handedCalls();
  if (!first || bridge.calls.length !== 1) return null;
  // The provider and the model stand apart: each delivery way is tried, and core's own forwarding takes them on the
  // way of the provider the route picked. Left out: the run's MCP server (a double of the check's own), and the attachments with their reads.
  const { injectedSkills, extraTools, runtime, preferredProvider, preferredModel, model, runModel, cinatraMcpToolOverride, attachments, attachmentResolverPorts, ...call } =
    first;
  void [cinatraMcpToolOverride, attachments, attachmentResolverPorts];
  return {
    injectedSkills: injectedSkills as Handed["injectedSkills"],
    tools: (extraTools ?? []) as LlmTool[],
    call,
    provider: preferredProvider ?? (runtime as { provider?: string } | undefined)?.provider,
    picked: { runtime, preferredProvider, preferredModel, model, runModel },
  };
}

/** (g) The set the route's own ports give a run of an agent with these declared skill dependencies, none of them mounted. */
function withPorts(declared: string[], selected: typeof bridge.selected = []) {
  bridge.selected = selected;
  return resolveInjectedSkillSet(
    { kind: "agent-run", agentId: "made-up-agent", runId: "run-1", userId: USER },
    buildAgentRunInjectionPorts({
      run: { id: "run-1", runBy: USER, orgId: ORG, assignmentScopeSnapshot: SNAPSHOT },
      agentId: "made-up-agent",
      declaredDependencySkillIds: declared,
      resolveAssignedSkillIds: async () => assignedSkillIds(),
    }),
  );
}

/** (g) The bodies the model steps of a flow send the bridge: each step id with the data of each step of that id. */
function modelStepData(flow: unknown): Map<string, StepData[]> {
  const data = new Map<string, StepData[]>();
  forEachRunStep(flow, ({ node, id }) => {
    if (id !== null && isModelBridgeApiNode(node)) data.set(id, [...(data.get(id) ?? []), ((node as { data?: StepData }).data ?? {})]);
  });
  return data;
}

/** Keep each occurrence for the identity check, even when child flows reuse an id. */
function modelSteps(flow: unknown) {
  const steps: Array<{ id: string; node: Record<string, unknown> }> = [];
  forEachRunStep(flow, ({ node, id }) => {
    if (id !== null && isModelBridgeApiNode(node)) steps.push({ id, node });
  });
  return steps;
}

function modelStepIds(flow: unknown): string[] {
  return [...new Set(modelSteps(flow).map(({ id }) => id))].sort();
}

/** The identity fields readAgentPopulationSource takes from readAgentsForSkillMatching (src/lib/agents-store.ts). */
function agentIdentity(packageId: string): AgentIdentityCandidate {
  const packageSlug = (packageId.replace(/^@[^/]+\//, "") || packageId)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return { packageId, id: packageSlug, identifier: packageSlug, packageSlug };
}

function lookupStepAgent(raw: unknown, installed: AgentIdentityCandidate[], unread: AgentIdentityCandidate[]) {
  const agentId = typeof raw === "string" ? raw.trim() : "";
  const result = resolveCanonicalAgentPackageFrom(agentId, installed);
  if (result.ok || result.reason !== "unknown") return { agentId, result, packs: [] };
  const deferred = resolveCanonicalAgentPackageFrom(agentId, unread);
  return { agentId, result, packs: deferred.ok ? [deferred.packageName] : deferred.matches ?? [] };
}

function agentIdFindings(
  name: string,
  flow: unknown,
  installed: AgentIdentityCandidate[],
  unread: AgentIdentityCandidate[] = [],
) {
  const findings: string[] = [];
  const notRead: string[] = [];
  const steps = modelSteps(flow);
  for (const { id, node } of steps) {
    const raw = (node.data as { agent_id?: unknown } | null)?.agent_id;
    const { agentId, result, packs } = lookupStepAgent(raw, installed, unread);
    if (result.ok) continue;
    if (packs.length) {
      notRead.push(`${name}: ${FLOW_REL} ${id}: agent_id ${agentId}, packs not read: ${packs.join(", ")}`);
      continue;
    }
    const problem = result.reason === "empty" ? "missing agent_id" : `${result.reason} agent_id ${agentId}`;
    findings.push(`${name}: ${FLOW_REL} ${id}: ${problem}, so no assigned skill reaches the step`);
  }
  return { findings, notRead, steps: steps.length };
}

// --- (c) the skills a person chooses at run start --------------------------
/** The run's selection rows for the person's choice on the offered chips, by the real confirm derivation. */
function chosenSelectionRows() {
  const offered: OfferedSkill[] = CHOSEN.map((skillId, i) => ({
    skillId,
    skillRevisionId: pinnedRevOf(skillId),
    recommended: i === 0,
    rank: i + 1,
  }));
  const derived = deriveSelectionFromOfferedSet({
    offered,
    confirmedSkillIds: [...CHOSEN],
    adjustedSkillIds: [CHOSEN[2]!],
    honourableSkillIds: [...CHOSEN],
  });
  if (!derived.ok) throw new Error(`the made-up choice is refused: ${derived.staleSkillIds.join(", ")}`);
  return derived.selection;
}

/** The run's stored selection: the route reads it in place of the assignments, each skill at its pinned revision. */
const chosenInjectedSet = async () => {
  const handed = await throughRoute(MADE_UP_STEP, madeUpTree, chosenSelectionRows());
  expect(assignmentFinding(MADE_UP_STEP, CHOSEN_SETTING)).toBeUndefined();
  return handed!.injectedSkills;
};

let chosenSetCache: ReturnType<typeof chosenInjectedSet> | undefined;
const chosenSetPromise = () => (chosenSetCache ??= chosenInjectedSet());

/**
 * What a skill check delivers and expects: (a) the assigned skills with their installed body, (c) the skills
 * chosen at run start with the body (and container upload) of the revision the choice pinned.
 */
type SkillSetting = {
  label: string;
  expected: readonly string[];
  /** The run's stored selection (none for the assigned skills). */
  selected: () => Array<{ skillId: string; skillRevisionId: string }>;
  texts: (id: string) => SkillTexts;
  upload: (id: string) => string;
  /** The skills the person did not set for this run: no call may carry one of them. */
  notSet: readonly string[];
};
const ASSIGNED_SETTING: SkillSetting = {
  label: "assigned",
  expected: Object.values(ASSIGNED),
  selected: () => [],
  texts: installedTextsOf,
  upload: () => FIRST_UPLOAD,
  notSet: [...CHOSEN, OTHER_AGENTS_SKILL],
};
const CHOSEN_SETTING: SkillSetting = {
  label: "chosen at run start",
  expected: CHOSEN,
  selected: chosenSelectionRows,
  texts: pinnedTextsOf,
  upload: (id) => uploadOf(pinnedRevOf(id)),
  notSet: [...Object.values(ASSIGNED), OTHER_AGENTS_SKILL],
};
/** What one model call carries and must not: a skill the person did not set, or a skill at another revision than the set one. */
async function unwantedIn(call: RecordedCall, setting: SkillSetting): Promise<string[]> {
  const problems: string[] = [];
  const carried = await carriedBy(call);
  const notSet = setting.notSet.filter((id) => deliveredAnyWay(carried, id));
  if (notSet.length > 0) problems.push(`the skill(s) ${notSet.map(slugOf).join(", ")} reach the step though the person did not set them for this run`);
  const other = setting.expected.filter((id) =>
    setting.label === CHOSEN_SETTING.label ? otherRevisionReached(carried, id) : otherUpload(carried, id, setting.upload(id)));
  if (other.length > 0) problems.push(`the ${setting.label} skill(s) ${other.map(slugOf).join(", ")} reach the step at another revision than the person set`);
  return problems;
}

/** (c) The one model call of the chosen set (or the given set) on a provider, with no step tool list. */
async function runChosen(
  provider: (typeof WAYS)[number]["provider"],
  set: () => ReturnType<typeof chosenInjectedSet> = chosenSetPromise,
): Promise<GenerateInput | undefined> {
  const injectedSkills = await set();
  bridge.calls.length = 0;
  await withActorContext(actor, () =>
    runSkillAwareDeterministicLlmTask({
      provider,
      system: "BASE",
      user: "u",
      injectedSkills,
      readSkillRevisionFiles: readRevisionFiles,
    } as never),
  );
  const calls = adapterCalls();
  if (calls.length > 1) throw new Error(`${calls.length} calls reached the provider adapter`);
  return calls[0];
}

function assignmentFinding(data: StepData, setting: SkillSetting): string | undefined {
  if (setting.label === CHOSEN_SETTING.label) {
    if (bridge.readFor.length) return `the route read assignments for ${bridge.readFor.join(", ")} instead of no agent`;
    return;
  }
  const { result } = lookupStepAgent(data.agent_id, bridge.installed.map(agentIdentity), []);
  if (!result.ok) {
    return `the step names the agent ${JSON.stringify(data.agent_id ?? null)}, which is no installed agent, so no ${setting.label} skill reaches it`;
  }
  if (bridge.readFor.length !== 1 || bridge.readFor[0] !== result.packageName) {
    return `the route read assignments for ${bridge.readFor.join(", ") || "no agent"} instead of ${result.packageName}`;
  }
}

async function mediaFinding(data: StepData, tree: ExtensionTree, setting: SkillSetting, media: MediaCall, at?: StepPlace) {
  const handed = await throughRoute(data, tree, setting.selected(), media, at);
  const [call] = bridge.calls;
  if (handed || bridge.calls.length !== 1 || call?.at !== "adapter" || call.member !== media.member) {
    return `the route must call only adapter.${media.member} exactly once`;
  }
  const problem = assignmentFinding(data, setting);
  if (problem) return problem;
  const lost = setting.expected.filter((id) => !Object.values(setting.texts(id)).every((text) => call.input.system?.includes(text)));
  if (lost.length) return `the ${setting.label} skill(s) ${lost.map(slugOf).join(", ")} do not reach the step`;
  const otherModel = modelFinding(data, call.input);
  if (otherModel) return otherModel;
  return (await unwantedIn(call.input, setting))[0];
}

/** Findings of (a) or (c) for one agent: each model step and delivery way on which a skill of the setting does not arrive. */
async function skillFindings(
  name: string,
  flow: unknown,
  served: Served,
  setting: SkillSetting = ASSIGNED_SETTING,
  tree: ExtensionTree = madeUpTree,
  unread: string[] = [],
): Promise<{ findings: string[]; steps: number; keptLists: string[] }> {
  const known = bridge.installed;
  const installed = known.map(agentIdentity);
  const unreadPacks = unread.map(agentIdentity);
  const findings: string[] = [];
  const stepData = modelStepData(flow);
  const keptLists: string[] = [];
  const steps = modelStepIds(flow);
  const source = JSON.stringify(flow);
  for (const stepId of steps) {
    // The list the flow gives the step: only a model step inside an optional step keeps its list (cinatra#6459).
    // It says what to expect. The route reads the list itself, and the call below runs with what the route hands on.
    let policy: ReturnType<typeof readTrustedOptionalStepToolLimit>;
    try {
      policy = readTrustedOptionalStepToolLimit(source, stepId);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      findings.push(`${name}: ${FLOW_REL} ${stepId}: the run cannot read the step's tool limit (${reason}), so no ${setting.label} skill reaches it`);
      continue;
    }
    if (policy.kind === "declared") keptLists.push(stepId);
    // Every name of a kept list that the run's server serves is on the server, whatever the name (a
    // built-in kind's name too); a built-in kind itself comes from the delivery, as in production.
    // The names come from the policy the bridge applies, never from a second reading of the flow:
    // steps that share an id would read other names there. With no kept list nothing is cut.
    const listed = policy.kind === "declared" ? policy.tools.filter(served) : [];
    for (const data of stepData.get(stepId)!) {
      // (g) The set of skills the route hands this step: it reads the assignments of the agent the step names.
      const [pack] = lookupStepAgent(data.agent_id, installed, unreadPacks).packs;
      let handed: Handed | null;
      try {
        if (pack) installAgents([...known, pack]);
        if (data.media !== undefined) {
          for (const media of MEDIA_CALLS) {
            const problem = await mediaFinding(data, tree, setting, media, { source, stepId });
            if (problem) findings.push(`${name}: ${FLOW_REL} ${stepId}: on the media call for ${media.label} ${problem}`);
          }
          continue;
        }
        handed = await throughRoute(data, tree, setting.selected(), undefined, { source, stepId });
        if (!handed) {
          findings.push(`${name}: ${FLOW_REL} ${stepId}: the route must hand the model orchestration exactly one call and make no other`);
          continue;
        }
        const problem = assignmentFinding(data, setting);
        if (problem) {
          findings.push(`${name}: ${FLOW_REL} ${stepId}: ${problem}`);
          continue;
        }
      } finally {
        if (pack) installAgents(known);
      }
      const { injectedSkills, tools, call: handedCall } = handed;
      const named = namedBy(data);
      if (named.provider !== undefined && handed.provider !== named.provider) {
        findings.push(`${name}: ${FLOW_REL} ${stepId}: the route picks the provider ${JSON.stringify(handed.provider ?? null)}; the step names ${JSON.stringify(named.provider)}`);
        continue;
      }
      if (JSON.stringify(handedCall.stepToolPolicy) !== JSON.stringify(policy)) {
        findings.push(`${name}: ${FLOW_REL} ${stepId}: the route hands the model call ${JSON.stringify(handedCall.stepToolPolicy)} as the step's tool list; the flow gives it ${JSON.stringify(policy)}`);
        continue;
      }
      if (named.model !== undefined && handed.picked.runModel !== undefined) {
        findings.push(`${name}: ${FLOW_REL} ${stepId}: the route hands on the model of the run too, which takes the place of the model the step names`);
        continue;
      }
      for (const { provider, way, transport } of WAYS) {
        // A kept list can exclude the container or give a reader name to an action.
        const inline = (transport === "provider_container" && policy.kind === "declared" && !policy.tools.includes("container_skills")) ||
          (transport === "hosted_shell" && listed.some((name) => BUILTIN_TOOL_MODEL_FACING_NAMES.shell.includes(name)));
        const expected = inline ? "system_prompt_inline" : transport;
        bridge.calls.length = 0;
        const input = { ...handedCall, injectedSkills, extraTools: [...tools, mcpServer([...listed, UNLISTED_ACTION])] };
        // The picked provider's call goes through core's own forwarding of the provider and the model. The model a run
        // keeps is left out: it is read from the database, and it is there only for a step that names none.
        await withActorContext(actor, () =>
          provider === handed.provider
            ? forwardAsPicked({ ...input, ...handed.picked, runModel: undefined } as never)
            : runSkillAwareDeterministicLlmTask({ ...input, provider } as never),
        );
        const where = `${name}: ${FLOW_REL} ${stepId}: on the ${way} way${inline ? " (instruction text)" : ""}`;
        const calls = adapterCalls();
        if (calls.length === 0) findings.push(`${where} no call reaches the provider`);
        for (const call of calls) {
          // "Do not reach the step" is said only of a skill the call carries on no way at all.
          const lost: string[] = [];
          const elsewhere: string[] = [];
          const carried = await carriedBy(call);
          for (const id of setting.expected) {
            if (await skillReached(call, expected, id, setting.texts(id), setting.upload(id))) continue;
            (deliveredAnyWay(carried, id) ? elsewhere : lost).push(id);
          }
          if (lost.length > 0) findings.push(`${where} the ${setting.label} skill(s) ${lost.map(slugOf).join(", ")} do not reach the step`);
          if (elsewhere.length > 0) findings.push(`${where} the ${setting.label} skill(s) ${elsewhere.map(slugOf).join(", ")} arrive in another form than this way delivers`);
          for (const problem of await unwantedIn(call, setting)) findings.push(`${where} ${problem}`);
          const otherModel = provider === handed.provider ? modelFinding(data, call) : undefined;
          if (otherModel) findings.push(`${where} ${otherModel}`);
        }
      }
    }
  }
  return { findings: [...new Set(findings)], steps: steps.length, keptLists };
}

// --- (b) the assigned context reaches its slot -----------------------------
const PLACEMENTS = ["bound to no project", "bound to the run's project"] as const;
/** The project of the scope a person assigns at: a project page's own project, else none. */
const scopeProject = (scope: Scope) => (scope === "project" ? PROJECT : null);
/** The production resolver's tier (deriveSourceScope, src/lib/artifacts/context-resolver.ts): a
 *  project-bound artifact is a project artifact; an unbound one is its owner's, here the workspace's. */
const sourceScopeOf = (projectId: string | null): Scope => (projectId ? "project" : "workspace");
/** The type a slot is read with in run `t` (a slot with fewer types repeats its types, its findings are read once). */
const typeOfRun = (slot: { acceptedArtifactExtensions: string[] }, t: number) =>
  slot.acceptedArtifactExtensions[t % slot.acceptedArtifactExtensions.length]!;
/** How many runs cover every type of every slot: the most types any one slot accepts. */
const typeRunsOf = (slots: Array<{ acceptedArtifactExtensions: string[] }>) =>
  Math.max(1, ...slots.map((s) => s.acceptedArtifactExtensions.length));
/** Findings of (b) for one agent: each offered slot, accepted type and scope whose run allocation lacks the assigned artifact. */
async function contextFindings(name: string, flow: unknown): Promise<{ findings: string[]; slots: number; cases: number }> {
  const findings: string[] = [];
  let cases = 0;
  contextState.manifests.set(name, flow);
  const offered = await readTrustedContextSlots(name, { readInstalledOas: async () => flow as Record<string, unknown> });
  if (!offered.ok) return { findings: [`${name}: the screen cannot read the agent's slots (${offered.reason})`], slots: 0, cases: 0 };
  for (let t = 0; t < typeRunsOf(offered.slots); t++) for (const scope of SCOPES) for (const placement of PLACEMENTS) {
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
    // assignment first. Run `t` uses the `t`-th accepted type of each slot.
    contextState.world = offered.slots.flatMap((slot) => [
      {
        id: assignedId(slot.slotId),
        extension: typeOfRun(slot, t),
        sourceScope: sourceScopeOf(artifactProject),
        projectId: artifactProject,
      },
      { id: `discovered-${slot.slotId}`, extension: typeOfRun(slot, t), sourceScope: "project" as const, projectId: PROJECT },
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
      if (t >= slot.acceptedArtifactExtensions.length) continue;
      cases += 1;
      const refs = allocation.slots.find((s) => s.slotId === slot.slotId)?.refs ?? [];
      if (!refs.some((r) => r.artifactId === assignedId(slot.slotId))) {
        findings.push(`${name}: slot ${slot.slotId}: a ${typeOfRun(slot, t)} context (${placement}) assigned at the ${scope} scope does not reach the run's slot`);
      }
    }
  }
  contextState.manifests.delete(name);
  return { findings, slots: offered.slots.length, cases };
}

// --- (d) the context a person selects for a run reaches the run ------------
type Ref = { artifactId: string; representationRevisionId: string; semanticAssertionId: string };
const refKey = (r: Ref) => `${r.artifactId}|${r.representationRevisionId}|${r.semanticAssertionId}`;
const RUN_ID = "run-selects";
const post = (body: unknown) =>
  new Request("https://made-up.example.invalid/api/context", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** The artifacts in a person's reach for a slot: enough of each type in play to fill the slot's maximum and one over. */
const reachFor = (slot: { maxItems?: unknown; resolutionMode: string }) =>
  slot.resolutionMode === "override" ? 2 : typeof slot.maxItems === "number" ? slot.maxItems + 1 : 4;

/**
 * Findings of (d) for one agent: each choice a person can make on a slot's screen that does not reach the run as made.
 * The check runs for each type each slot accepts (that type alone in reach) and, for a slot that accepts several
 * types, once with all its types in reach.
 */
async function selectionFindings(
  name: string,
  flow: unknown,
  /** A change of the world after the screen is drawn (only the made-up check that the check can fail uses it). */
  afterScreen?: () => void,
): Promise<{ findings: string[]; slots: number; choices: number }> {
  const findings: string[] = [];
  const askedSlots = new Set<string>();
  let choices = 0;
  contextState.manifests.set(name, flow);
  const offered = await readTrustedContextSlots(name, { readInstalledOas: async () => flow as Record<string, unknown> });
  if (!offered.ok) {
    contextState.manifests.delete(name);
    return { findings: [`${name}: the screen cannot read the agent's slots (${offered.reason})`], slots: 0, choices: 0 };
  }
  const typeRuns = typeRunsOf(offered.slots);
  // Run `t` < typeRuns: the t-th accepted type of each slot alone; the last run (only when a slot accepts several types): all types.
  const runs = typeRuns + (typeRuns > 1 ? 1 : 0);
  for (let t = 0; t < runs; t++) {
    const all = t === typeRuns;
    const inReach = (slot: { acceptedArtifactExtensions: string[] }) => (all ? slot.acceptedArtifactExtensions : [typeOfRun(slot, t)]);
    // Nothing assigned; in the run's project, for each slot, artifacts of the types in play for the person to choose from.
    contextState.stored = [];
    const reach = Math.max(1, ...offered.slots.map(reachFor));
    contextState.world = [...new Set(offered.slots.flatMap((slot) => inReach(slot)))].flatMap((extension) =>
      Array.from({ length: reach }, (_, i) => ({ id: `in-project-${extension}-${i + 1}`, extension, sourceScope: "project" as const, projectId: PROJECT })),
    );
    for (const slot of offered.slots) {
      if (slot.selectionMode !== "interactive") continue;
      // The all-types run is for a slot with several types; a slot with fewer types than run `t` was read in its own runs.
      if (all ? slot.acceptedArtifactExtensions.length < 2 : t >= slot.acceptedArtifactExtensions.length) continue;
      askedSlots.add(slot.slotId);
      const kind = inReach(slot).join(" + ");
      __clearContextAllocationGateCache();
      const resolved = await contextResolvePost(post({ parentRunId: RUN_ID, parentPackageName: name, slotId: slot.slotId, projectId: PROJECT }));
      const shown = (await resolved.json()) as {
        candidates?: Ref[];
        plannedRefs?: Ref[];
        allocationToken?: string;
        error?: string;
        selectionMode?: string;
      };
      if (resolved.status !== 200 || !Array.isArray(shown.plannedRefs) || shown.selectionMode !== "interactive") {
        findings.push(`${name}: slot ${slot.slotId} (${kind}): the run does not ask the person (${resolved.status} ${shown.error ?? shown.selectionMode ?? ""})`);
        continue;
      }
      const planned = shown.plannedRefs;
      if (planned.length === 0 && (shown.candidates?.length ?? 0) > 0) {
        findings.push(`${name}: slot ${slot.slotId} (${kind}): the screen offers the person nothing to choose though ${shown.candidates!.length} artifact(s) of its kind are in reach`);
        continue;
      }
      const min = typeof slot.minItems === "number" ? slot.minItems : 0;
      const max = slot.resolutionMode === "override" ? 1 : typeof slot.maxItems === "number" ? slot.maxItems : Infinity;
      // Every count the slot allows, from its minimum up to the most the screen shows: the empty choice (clearing),
      // each ref alone, and at each larger count the first refs of the screen in its order and, for an
      // accumulating slot, the last refs in reverse order (at the full set, both orders).
      const possible: Ref[][] = [];
      for (let k = min; k <= Math.min(max, planned.length); k++) {
        if (k === 0) possible.push([]);
        else if (k === 1) possible.push(...planned.map((r) => [r]));
        else {
          possible.push(planned.slice(0, k));
          if (slot.resolutionMode === "accumulate") possible.push(planned.slice(-k).reverse());
        }
      }
      afterScreen?.();
      for (const choice of possible) {
        choices += 1;
        const finalized = await contextFinalizePost(
          post({
            parentRunId: RUN_ID,
            parentPackageName: name,
            slotId: slot.slotId,
            projectId: PROJECT,
            selectionMode: "interactive",
            userResponse: JSON.stringify({
              slotId: slot.slotId,
              resolutionMode: slot.resolutionMode,
              selectedRefs: choice.map(({ artifactId, representationRevisionId, semanticAssertionId }) => ({ artifactId, representationRevisionId, semanticAssertionId })),
            }),
            allocationToken: shown.allocationToken,
          }),
        );
        const answer = (await finalized.json()) as { contextSlotBindings?: Array<{ slotId: string; refs: Ref[] }>; error?: string };
        const bound = answer.contextSlotBindings?.find((b) => b.slotId === slot.slotId)?.refs ?? [];
        if (finalized.status !== 200 || bound.map(refKey).join(",") !== choice.map(refKey).join(",")) {
          findings.push(
            `${name}: slot ${slot.slotId} (${kind}): a person's choice of ${choice.length === 0 ? "nothing" : choice.map((r) => r.artifactId).join(", ")} does not reach the run (${finalized.status} ${answer.error ?? bound.map((r) => r.artifactId).join(", ")})`,
          );
        }
      }
    }
  }
  contextState.manifests.delete(name);
  return { findings, slots: askedSlots.size, choices };
}

// --- (e) the review waiver keeps a run's produced output from a review ------
/** The rules a person saved on the review policy screen, as the screen's own parse admits them. */
let savedRules: ParsedPolicyBoundInput[] = [];
/** A person waives the review for every artifact type, for each destination class and origin kind. */
function waiveReview(): void {
  savedRules = [];
  for (const destinationClass of DESTINATION_CLASSES) for (const originKind of LIFECYCLE_ORIGIN_KINDS) {
    const parsed = parsePolicyBoundInput({ checkpoint: "review", artifactType: "*", destinationClass, originKind, bound: "forbidden" });
    if (!parsed.ok) throw new Error(`the screen refuses the waiver: ${parsed.error}`);
    savedRules.push(parsed.value);
  }
}
/** The rule store's lookup (packages/agents/src/lifecycle-policy-store.ts, `resolveOrgPolicyRule`): an exact type beats the wildcard. */
function orgRuleFor(key: { artifactType: string; destinationClass: DestinationClass; originKind: LifecycleOriginKind }): OrgPolicyRule {
  const rows = savedRules.filter(
    (r) => r.checkpoint === "review" && r.destinationClass === key.destinationClass && r.originKind === key.originKind,
  );
  const chosen = rows.find((r) => r.artifactType === key.artifactType) ?? rows.find((r) => r.artifactType === "*");
  return chosen ? { bound: chosen.bound } : { bound: "silent" };
}
/** The agent's lifecycle declaration as the install compiles and the review store reads it back. */
const compiledLifecycle = (pkg: unknown): CompiledManifestLifecycle | undefined =>
  parseLifecycleConfigText(serializeLifecycleConfig(readManifestLifecycle(pkg))) ?? undefined;
/** The artifact types an agent declares it produces (`cinatra.produces`, `cinatra.lifecycle.producedTypes`). */
function producedTypes(pkg: unknown, lifecycle: CompiledManifestLifecycle | undefined): string[] {
  const produces = (pkg as { cinatra?: { produces?: unknown } })?.cinatra?.produces;
  const fromProduces = Array.isArray(produces)
    ? produces.map((p) => (typeof p === "string" ? p : (p as { objectTypeId?: unknown })?.objectTypeId)).filter((t): t is string => typeof t === "string" && t.length > 0)
    : [];
  return [...new Set([...fromProduces, ...(lifecycle?.producedTypes ?? [])])].sort();
}
const ELEVATIONS: Array<{ label: string; elevation: RunElevation | undefined }> = [
  { label: "no run elevation", elevation: undefined },
  { label: "a run elevation that asks for the review", elevation: { forceOn: ["review"] } },
];

/** Findings of (e) for one agent: each produced output the run would still be stopped or held for. */
function reviewWaiverFindings(name: string, pkg: unknown): { findings: string[]; types: number; events: number } {
  const findings: string[] = [];
  const manifest = compiledLifecycle(pkg);
  const types = producedTypes(pkg, manifest);
  let events = 0;
  for (const artifactType of types)
    for (const destinationClass of DESTINATION_CLASSES)
      for (const originKind of LIFECYCLE_ORIGIN_KINDS)
        for (const continuationMode of CONTINUATION_MODES)
          for (const { label, elevation } of ELEVATIONS) {
            events += 1;
            const plan = planReviewForEvent(
              { eventId: `event-${events}`, artifactId: "artifact-1", representationRevisionId: "revision-1", originKind, destinationClass, continuationMode },
              { artifactType, humanPresent: false, orgRule: orgRuleFor({ artifactType, destinationClass, originKind }), manifest, elevation },
            );
            if (plan.action !== "no-gate") {
              findings.push(
                `${name}: a ${artifactType} output (${destinationClass}, ${originKind}, ${continuationMode}, ${label}) opens a review the person waived (${plan.reason})`,
              );
            }
          }
  return { findings, types: types.length, events };
}

// --- (e) the review a flow itself declares ------------------------------------
/** The review steps a flow declares: an InputMessageNode with the `artifactReview.targetsInput` marker, as the run reads it. */
function declaredReviewSteps(flow: unknown): Array<{ id: string; targetsInput: string }> {
  const steps: Array<{ id: string; targetsInput: string }> = [];
  forEachRunStep(flow, ({ node, id }) => {
    const targetsInput = readArtifactReviewTargetsInput(node);
    if (node.component_type === "InputMessageNode" && targetsInput !== undefined) steps.push({ id: id ?? "(no id)", targetsInput });
  });
  return steps;
}
/** The artifacts the declared step's flow input names, as the run pins them. */
const DECLARED_TARGETS = [{ artifactId: "artifact-1", representationRevisionId: "revision-1" }];
/**
 * The declared review's decision as the review store answers it
 * (packages/agents/src/lifecycle-declared-review-store.ts, `decideDeclaredReviewForGate`): the real
 * core over the rule store's lookup. The artifact's type and the compiled declaration are the caller's.
 */
function declaredReviewDecision(artifactType: string, manifest: CompiledManifestLifecycle | undefined): DeclaredReviewDecision {
  const binding = proveReviewBinding({ kind: "declared-targets", targets: DECLARED_TARGETS });
  if (!binding.bound || binding.kind !== "declared-targets") throw new Error("the made-up targets are not a usable binding");
  const key = { artifactType, destinationClass: DECLARED_REVIEW_DESTINATION_CLASS, originKind: DECLARED_REVIEW_ORIGIN_KIND };
  return decideDeclaredReview({
    binding,
    perTarget: binding.targets.map(() =>
      decideReviewPolicy({ ...key, humanPresent: false, orgRule: orgRuleFor(key), manifest }),
    ),
  });
}
/** The run executor passes a declared review step with no human gate on exactly this answer (`passWaivedReview`). */
const passesWithNoHumanGate = (decision: DeclaredReviewDecision): boolean => !decision.review && decision.waived === true;
/** A type the made-up agent does not produce: the artifact a declared review names is not tied to what the agent produces. */
const OTHER_DECLARED_TYPE = "@example/made-up-other-artifact:other";

/** Findings of (e) for one agent's flow: each declared review step that does not pass for a type of artifact once the review is waived. */
function declaredReviewFindings(name: string, pkg: unknown, flow: unknown): { findings: string[]; steps: number; decisions: number } {
  const findings: string[] = [];
  const manifest = compiledLifecycle(pkg);
  const types = [...new Set([...producedTypes(pkg, manifest), OTHER_DECLARED_TYPE])].sort();
  const steps = declaredReviewSteps(flow);
  let decisions = 0;
  for (const step of steps)
    for (const artifactType of types) {
      decisions += 1;
      const decision = declaredReviewDecision(artifactType, manifest);
      if (!passesWithNoHumanGate(decision)) {
        findings.push(
          `${name}: ${FLOW_REL} ${step.id}: a ${artifactType} the step names (${step.targetsInput}) stops for a review the person waived (${
            decision.review ? decision.reason : decision.why
          })`,
        );
      }
    }
  return { findings, steps: steps.length, decisions };
}

// --- (f) the bound context reaches the model step that consumes it -----------
/** Core's MCP tool through which a model step reads the content of a bound context ref. */
const CONTEXT_READ_TOOL = "artifact_representation_get";
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** The loader's `_is_flow_definition`: an id, and a component map, a start node or a node list. */
const isFlowDefinition = (n: Json): boolean =>
  typeof n.id === "string" && (isObject(n.$referenced_components) || typeof n.start_node === "string" || isObject(n.start_node) || Array.isArray(n.nodes));
const componentRef = (v: unknown): string | null =>
  isObject(v) ? (typeof v.$component_ref === "string" ? v.$component_ref : null) : typeof v === "string" ? v : null;
/** The slot ids a definition declares in its OWN `metadata.cinatra.contextSlots` (the loader's carriers). */
function declaredSlotIds(definition: Json): string[] {
  const cin = isObject(definition.metadata) && isObject(definition.metadata.cinatra) ? definition.metadata.cinatra : null;
  const raw = cin?.contextSlots;
  return Array.isArray(raw) ? raw.map((s) => (isObject(s) ? s.slotId : undefined)).filter((id): id is string => typeof id === "string" && id !== "") : [];
}
/**
 * The model steps of a flow that consume a slot's answer, with the slots each consumes, by the loader's rule
 * (docker/wayflow/context_subflow_injection.py: `_find_declaration_carriers`, `_consumer_edges_for_slot`): for
 * each Flow definition that declares slots, the executable components its `nodes` list references (never a
 * nested Flow definition) that declare the input `<slotId>ContextSlotBindings`, or the bare
 * `contextSlotBindings` when the definition declares exactly one slot. An input of that form that the
 * definition's own data edge feeds is the author's wiring (an embedded agent fed by its parent, a hand-copied
 * subflow) and is read too; the loader leaves it alone. An input of that form with neither behind it is fed by
 * nothing and is not read.
 */
function contextConsumerSteps(flow: unknown): Array<{ id: string; slots: string[] }> {
  const steps = new Map<string, Set<string>>();
  const visit = (definition: Json) => {
    const slots = declaredSlotIds(definition);
    const refs = definition.$referenced_components;
    const nodes = definition.nodes;
    if (!isObject(refs) || !Array.isArray(nodes)) return;
    const nodeIds = new Set(nodes.map(componentRef).filter((r): r is string => r !== null));
    // The inputs the definition's own data edges feed: the loader leaves these to the author (it refuses to double-wire).
    const authored = new Set<string>();
    for (const e of Array.isArray(definition.data_flow_connections) ? definition.data_flow_connections : []) {
      const dst = isObject(e) ? componentRef(e.destination_node) : null;
      if (dst !== null && typeof (e as Json).destination_input === "string") authored.add(`${dst}\u0000${(e as Json).destination_input as string}`);
    }
    for (const [compId, comp] of Object.entries(refs)) {
      if (!nodeIds.has(compId) || !isObject(comp) || (isFlowDefinition(comp) && comp.component_type === "Flow")) continue;
      if (typeof comp.id !== "string" || !isModelBridgeApiNode(comp as never)) continue;
      const add = (slot: string) => steps.set(comp.id as string, (steps.get(comp.id as string) ?? new Set()).add(slot));
      for (const input of Array.isArray(comp.inputs) ? comp.inputs : []) {
        const title = isObject(input) ? input.title : undefined;
        if (typeof title !== "string") continue;
        const qualified = title.endsWith("ContextSlotBindings") && title.length > "ContextSlotBindings".length ? title.slice(0, -"ContextSlotBindings".length) : null;
        // The loader's wiring: a slot this definition declares.
        if (qualified !== null && slots.includes(qualified)) add(qualified);
        else if (title === "contextSlotBindings" && slots.length === 1) add(slots[0]!);
        // The author's wiring: an answer the definition's own edge feeds into the input.
        else if ((qualified !== null || title === "contextSlotBindings") && authored.has(`${compId}\u0000${title}`)) add(qualified ?? title);
      }
    }
  };
  const walk = (n: unknown, root: boolean) => {
    if (Array.isArray(n)) return n.forEach((v) => walk(v, false));
    if (!isObject(n)) return;
    if (root || isFlowDefinition(n)) visit(n);
    for (const v of Object.values(n)) walk(v, false);
  };
  walk(flow, true);
  return [...steps].map(([id, slots]) => ({ id, slots: [...slots].sort() })).sort((a, b) => a.id.localeCompare(b.id));
}
/** Whether a recorded provider call is offered the run's MCP server with the context read tool. */
const contextReadOffered = (call: GenerateInput): boolean =>
  ((call.tools ?? []) as LlmTool[]).some(
    (t) => t.type === "mcp" && Array.isArray((t as { allowedTools?: unknown }).allowedTools) && (t as { allowedTools: string[] }).allowedTools.includes(CONTEXT_READ_TOOL),
  );

/** Findings of (f) for one agent: each consuming model step and provider way on which the bound context cannot be read. */
async function contextStepFindings(name: string, flow: unknown, served: Served): Promise<{ findings: string[]; steps: number }> {
  const findings: string[] = [];
  const steps = contextConsumerSteps(flow);
  const source = JSON.stringify(flow);
  for (const { id: stepId, slots } of steps) {
    const what = `the context bound to ${slots.join(", ")}`;
    if (!served(CONTEXT_READ_TOOL)) {
      findings.push(`${name}: ${FLOW_REL} ${stepId}: the run's server does not serve ${CONTEXT_READ_TOOL}, so ${what} does not reach the step`);
      continue;
    }
    let policy: ReturnType<typeof readTrustedOptionalStepToolLimit>;
    try {
      policy = readTrustedOptionalStepToolLimit(source, stepId);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      findings.push(`${name}: ${FLOW_REL} ${stepId}: the run cannot read the step's tool limit (${reason}), so ${what} does not reach it`);
      continue;
    }
    const listed = policy.kind === "declared" ? policy.tools.filter(served) : [];
    for (const { provider, way } of WAYS) {
      const injectedSkills = await withPorts([DECLARED[0]!]);
      bridge.calls.length = 0;
      await withActorContext(actor, () =>
        runSkillAwareDeterministicLlmTask({
          provider,
          system: "BASE",
          user: "u",
          injectedSkills,
          extraTools: [mcpServer([...new Set([...listed, CONTEXT_READ_TOOL, UNLISTED_ACTION])])],
          stepToolPolicy: policy as never,
        } as never),
      );
      const calls = adapterCalls();
      if (calls.length === 0 || !calls.every(contextReadOffered)) {
        findings.push(`${name}: ${FLOW_REL} ${stepId}: on the ${way} way the step's tool limit leaves out ${CONTEXT_READ_TOOL}, so ${what} does not reach the step`);
      }
    }
  }
  return { findings, steps: steps.length };
}

// --- made-up agents ---------------------------------------------------------
const MODEL_BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const modelStep = (id: string, tools?: unknown, data: StepData = MADE_UP_STEP) => ({
  component_type: "ApiNode",
  id,
  name: id,
  url: MODEL_BRIDGE,
  http_method: "POST",
  data: { ...MADE_UP_STEP, ...data },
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
const slotOf = (slotId: string, extension: string | string[], resolutionMode: "override" | "accumulate", maxItems?: number) => ({
  slotId,
  acceptedArtifactExtensions: Array.isArray(extension) ? extension : [extension],
  selectionMode: "autonomous",
  resolutionMode,
  ...(maxItems ? { maxItems } : {}),
});
/** A review step the flow itself declares over the flow input `notes`, as the compiler reads it. */
const declaredReviewStep = (id: string, targetsInput: string) => ({
  component_type: "InputMessageNode",
  id,
  name: id,
  inputs: [{ title: targetsInput }],
  metadata: { cinatra: { artifactReview: { targetsInput }, surfaceGateInputs: true } },
});
const MADE_UP = "@example/made-up-agent";
/** The tools a made-up connector serves to the made-up agent. */
const MADE_UP_SERVED = new Set(["made_up_records_list", "bash", "skill_file_read"]);
/** The same step, declared optional (`metadata.cinatra.optional`) beside what it declares already. */
const asOptionalStep = <T extends Record<string, unknown>>(step: T) => {
  const own = (step as { metadata?: { cinatra?: Record<string, unknown> } }).metadata?.cinatra ?? {};
  const cinatra = { ...own, riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: {}, reason: "The step may be missing." } };
  return { ...step, metadata: { cinatra } };
};
/** The tool lists a made-up model step declares for (a) and (c); `undefined`: the step declares none. */
const SKILL_STEP_LISTS: Array<[string, string[] | undefined]> = [
  ["no-list", undefined],
  ["empty-list", []],
  ["data-tools", ["made_up_records_list"]],
  ["builtin-kinds", ["shell", "container_skills", "web_search"]],
  ["reader-name", ["bash", "skill_file_read"]],
];
/**
 * Model steps outside an optional step: every list above and a list of a form the run does not admit, with a
 * connector that serves a tool of a built-in kind's name too. The bridge reads none of these lists.
 */
const outsideOptionalSteps = () => flowOf([...SKILL_STEP_LISTS.map(([id, tools]) => modelStep(id, tools)), modelStep("refused-form", ["Made Up Tool"])]);
const SERVED_WITH_A_KIND_NAME = (t: string) => MADE_UP_SERVED.has(t) || t === "container_skills";
/** Model steps inside an optional step: each keeps its list, which cuts the actions and not the skills. */
const insideOptionalSteps = () => flowOf(SKILL_STEP_LISTS.map(([id, tools]) => asOptionalStep(modelStep(id, tools))));
/**
 * A skill a kept list cancels: the step inside an optional step lists `container_skills` while a connector the
 * agent declares serves a tool of that name, so the name selects two tools and the offer filter removes both.
 */
const collisionStep = () => flowOf([asOptionalStep(modelStep("collision", ["container_skills"]))]);
/** A nested flow that holds one model step, as a FlowNode of the parent flow. */
const partOf = (id: string, step: Record<string, unknown>) => ({ component_type: "FlowNode", id, name: id, subflow: { ...flowOf([step]), id: `${id}-flow` } });
/**
 * The same cancelled skill where two model steps of separate nested flows share one id: the optional one keeps
 * `container_skills`; the other lists `web_search`, which the bridge does not read.
 */
const sharedIdCollision = () =>
  flowOf([
    partOf("optional-part", asOptionalStep(modelStep("collision", ["container_skills"]))),
    partOf("plain-part", modelStep("collision", ["web_search"])),
  ]);

describe("made-up agents: a declaration that keeps the setting passes, one that cancels it fails", () => {
  for (const setting of [ASSIGNED_SETTING, CHOSEN_SETTING]) {
    for (const { provider, transport, way } of WAYS) {
      // red-first-pin: delivers skills (assigned) through instruction text
      // red-first-pin: delivers skills (chosen at run start) through instruction text
      // red-first-pin: delivers skills (assigned) through hosted skill reader
      // red-first-pin: delivers skills (chosen at run start) through hosted skill reader
      // red-first-pin: delivers skills (assigned) through provider container
      // red-first-pin: delivers skills (chosen at run start) through provider container
      it(`delivers skills (${setting.label}) through ${way}`, async () => {
        const handed = await throughRoute(MADE_UP_STEP, madeUpTree, setting.selected());
        expect(assignmentFinding(MADE_UP_STEP, setting)).toBeUndefined();
        const call = await runChosen(provider, async () => handed!.injectedSkills);
        expect(call).toBeDefined();
        for (const id of setting.expected) {
          expect(await skillReached(call!, transport, id, setting.texts(id), setting.upload(id)), id).toBe(true);
        }
      });
    }
    for (const media of MEDIA_CALLS) {
      // red-first-pin: adapter.generateFromMediaFile receives skills (assigned) in system for an uploaded file
      // red-first-pin: adapter.generateFromMediaFile receives skills (chosen at run start) in system for an uploaded file
      it(`adapter.${media.member} receives skills (${setting.label}) in system for ${media.label}`, async () => {
        const data = { ...MADE_UP_STEP, media: { url: media.url, kind: "audio" }, cinatra_llm: { capabilityRequired: "media_input" } };
        expect(await mediaFinding(data, madeUpTree, setting, media)).toBeUndefined();
      });
    }
  }

  // red-first-pin: instruction text cannot replace a hosted reader
  it("instruction text cannot replace a hosted reader", async () => {
    const id = CHOSEN[0]!;
    expect(await skillReached({ system: Object.values(pinnedTextsOf(id)).join("\n") }, "hosted_shell", id, pinnedTextsOf(id))).toBe(false);
  });

  // red-first-pin: an upload is told by the provider's id and version, not by the catalogue id beside it
  it("an upload is told by the provider's id and version, not by the catalogue id beside it", async () => {
    const holding = (...skills: Array<{ skillId: string; version: string; catalogSkillId?: string }>): RecordedCall => ({ system: "", tools: [{ type: "container_skills", skills }] });
    const id = CHOSEN[0]!;
    const right = { skillId: uploadIdOf(id), version: uploadOf(pinnedRevOf(id)) };
    const reached = (call: RecordedCall) => skillReached(call, "provider_container", id, pinnedTextsOf(id), right.version);
    expect(await reached(holding(right))).toBe(true);
    expect(await reached(holding({ ...right, skillId: "skill_of-another", catalogSkillId: id }))).toBe(false);
    expect(await unwantedIn(holding(right), CHOSEN_SETTING)).toEqual([]);
    // The right upload stays right beside another agent's catalogue id.
    expect(await reached(holding({ ...right, catalogSkillId: OTHER_AGENTS_SKILL }))).toBe(true);
    expect(await unwantedIn(holding({ ...right, catalogSkillId: OTHER_AGENTS_SKILL }), CHOSEN_SETTING)).toEqual([]);
    // A skill that must stay out, and the chosen one at another version, neither with a catalogue id.
    expect(await unwantedIn(holding(right, { skillId: uploadIdOf(OTHER_AGENTS_SKILL), version: FIRST_UPLOAD }), CHOSEN_SETTING)).toEqual([
      `the skill(s) ${slugOf(OTHER_AGENTS_SKILL)} reach the step though the person did not set them for this run`,
    ]);
    expect(await unwantedIn(holding(right, { ...right, version: "latest" }), CHOSEN_SETTING)).toEqual([
      `the ${CHOSEN_SETTING.label} skill(s) ${slugOf(id)} reach the step at another revision than the person set`,
    ]);
  });

  it("the right skill file beside the later revision's reference file is a finding", async () => {
    const id = CHOSEN[0]!;
    const answering = (guide: string): RecordedCall => ({
      system: "",
      tools: [{
        type: "shell",
        skills: [{ name: slugOf(id), description: "d", path: `/skills/${slugOf(id)}` }],
        execute: async ({ commands }: { commands: string[] }) =>
          commands.map((c) => ({ stdout: c.endsWith(GUIDE) ? guide : pinnedBodyOf(id), stderr: "", outcome: { type: "exit", exitCode: 0 } })),
      }] as unknown as LlmTool[],
    });
    const pinned = answering(guideOf(id, pinnedRevOf(id)));
    expect(await skillReached(pinned, "hosted_shell", id, pinnedTextsOf(id))).toBe(true);
    expect(await unwantedIn(pinned, CHOSEN_SETTING)).toEqual([]);
    const later = answering(guideOf(id, laterRevOf(id)));
    expect(await skillReached(later, "hosted_shell", id, pinnedTextsOf(id))).toBe(false);
    expect(await unwantedIn(later, CHOSEN_SETTING)).toEqual([
      `the ${CHOSEN_SETTING.label} skill(s) ${slugOf(id)} reach the step at another revision than the person set`,
    ]);
  });

  // red-first-pin: a skill that only the sandbox has is a finding when it must stay out
  it("a skill that only the sandbox has is a finding when it must stay out", async () => {
    const id = CHOSEN[0]!;
    const upload = { type: "container_skills", skills: [{ skillId: uploadIdOf(id), version: uploadOf(pinnedRevOf(id)) }] };
    const staging = (skillId: string, content: string): RecordedCall => ({
      system: "",
      tools: [upload, { type: "sandbox_execution", toolName: "t", description: "d", execute: async () => [], stagedSkills: [{ skillId, slug: "s", resolveFiles: async () => [{ path: "SKILL.md", content }] }] }] as unknown as LlmTool[],
    });
    expect(await unwantedIn(staging(id, pinnedBodyOf(id)), CHOSEN_SETTING)).toEqual([]);
    const notSet = `the skill(s) ${slugOf(ASSIGNED.user)} reach the step though the person did not set them for this run`;
    expect(await unwantedIn(staging(ASSIGNED.user, "another text"), CHOSEN_SETTING)).toEqual([notSet]);
    expect(await unwantedIn(staging("@example/another:name", bodyOf(ASSIGNED.user)), CHOSEN_SETTING)).toEqual([notSet]);
    expect(await unwantedIn(staging(id, bodyOf(id)), CHOSEN_SETTING)).toEqual([
      `the ${CHOSEN_SETTING.label} skill(s) ${slugOf(id)} reach the step at another revision than the person set`,
    ]);
  });

  // red-first-pin: a call on another model than the step names is a finding
  it("a call on another model than the step names is a finding", async () => {
    const answer = generateMock.getMockImplementation()!;
    const flow = flowOf([modelStep("write", undefined, { cinatra_llm: { preferredProvider: "openai", preferredModel: "made-up-model" } })]);
    for (const model of [undefined, "another-model"]) {
      generateMock.mockImplementation((input: GenerateInput) => answer({ ...input, model } as GenerateInput));
      const r = await skillFindings(MADE_UP, flow, () => false);
      expect(r.findings).toEqual([
        `${MADE_UP}: ${FLOW_REL} write: on the hosted skill reader way the call runs on the model ${JSON.stringify(model ?? null)}; the step names "made-up-model"`,
      ]);
    }
  }, 60_000);

  // red-first-pin: a wrong call before the right one is a finding
  it("a wrong call before the right one is a finding", async () => {
    const answer = generateMock.getMockImplementation()!;
    generateMock.mockImplementation(async (input: GenerateInput) => {
      await answer({ ...input, system: `${input.system ?? ""}\n${bodyOf(OTHER_AGENTS_SKILL)}` });
      return answer(input);
    });
    const r = await skillFindings(MADE_UP, flowOf([modelStep("write")]), () => false);
    expect(r.findings).toEqual(WAYS.map(({ way }) =>
      `${MADE_UP}: ${FLOW_REL} write: on the ${way} way the skill(s) ${slugOf(OTHER_AGENTS_SKILL)} reach the step though the person did not set them for this run`));
  }, 60_000);

  // red-first-pin: (a) a model step must name one installed agent for assigned skills to reach it
  it("(a) a model step must name one installed agent for assigned skills to reach it", () => {
    const installed = [agentIdentity(MADE_UP)];
    const flow = (agent_id?: string) =>
      flowOf([partOf("child", { ...modelStep("write"), data: agent_id === undefined ? {} : { agent_id } })]);
    const finding = (problem: string) => [`${MADE_UP}: ${FLOW_REL} write: ${problem}, so no assigned skill reaches the step`];
    const unread = [agentIdentity("@example/unread-pack")];
    expect(agentIdFindings(MADE_UP, flow("unread-pack"), installed, unread)).toEqual({
      findings: [],
      notRead: [`${MADE_UP}: ${FLOW_REL} write: agent_id unread-pack, packs not read: @example/unread-pack`],
      steps: 1,
    });
    const writers = [agentIdentity("@a/writer"), agentIdentity("@b/writer")];
    expect(agentIdFindings(MADE_UP, flow("writer"), installed, writers)).toEqual({
      findings: [],
      notRead: [`${MADE_UP}: ${FLOW_REL} write: agent_id writer, packs not read: @a/writer, @b/writer`],
      steps: 1,
    });
    // Both packs are checked out and neither is an agent.
    expect(agentIdFindings(MADE_UP, flow("writer"), installed)).toEqual({
      findings: finding("unknown agent_id writer"),
      notRead: [],
      steps: 1,
    });
    expect(agentIdFindings(MADE_UP, flow("nobody"), installed, unread).findings).toEqual(finding("unknown agent_id nobody"));
    expect(agentIdFindings(MADE_UP, flow(), installed).findings).toEqual(finding("missing agent_id"));
    expect(agentIdFindings(MADE_UP, flow("made-up-agent"), installed)).toEqual({ findings: [], notRead: [], steps: 1 });
    const both = [...installed, agentIdentity("@other/made-up-agent")];
    expect(agentIdFindings(MADE_UP, flow("made-up-agent"), both).findings).toEqual(finding("ambiguous agent_id made-up-agent"));
    expect(agentIdFindings(MADE_UP, flow(MADE_UP), both).findings).toEqual([]);
  });

  // red-first-pin: (a) outside an optional step an assigned skill reaches a model step whatever it lists
  it("(a) outside an optional step an assigned skill reaches a model step whatever it lists", async () => {
    const r = await skillFindings(MADE_UP, outsideOptionalSteps(), SERVED_WITH_A_KIND_NAME);
    expect(r.steps).toBe(6);
    expect(r.keptLists).toEqual([]);
    expect(r.findings).toEqual([]);
  }, 120_000);

  // red-first-pin: (a) inside an optional step an assigned skill reaches a model step under the list it keeps
  it("(a) inside an optional step an assigned skill reaches a model step under the list it keeps", async () => {
    const r = await skillFindings(MADE_UP, insideOptionalSteps(), (t) => MADE_UP_SERVED.has(t));
    expect(r.steps).toBe(5);
    expect(r.keptLists).toHaveLength(5);
    expect(r.findings).toEqual([]);
  }, 120_000);

  // red-first-pin: (a) a kept list that names a built-in kind a served action shares cancels the assigned skill and is a finding
  it("(a) a kept list that names a built-in kind a served action shares cancels the assigned skill and is a finding", async () => {
    const r = await skillFindings(MADE_UP, collisionStep(), (t) => t === "container_skills");
    expect(r.findings).toEqual([
      `${MADE_UP}: ${FLOW_REL} collision: on the provider container way the assigned skill(s) ${SCOPES.map((s) => `assigned-at-${s}`).join(", ")} do not reach the step`,
    ]);
  }, 60_000);

  // red-first-pin: (a) (c) two model steps that share an id: the list the bridge keeps still cancels the skill and is a finding
  it("(a) (c) two model steps that share an id: the list the bridge keeps still cancels the skill and is a finding", async () => {
    const flow = sharedIdCollision();
    expect(readTrustedOptionalStepToolLimit(JSON.stringify(flow), "collision")).toEqual({ kind: "declared", tools: ["container_skills"] });
    for (const setting of [ASSIGNED_SETTING, CHOSEN_SETTING]) {
      const r = await skillFindings(MADE_UP, flow, (t) => t === "container_skills", setting);
      expect(r.steps).toBe(1);
      expect(r.findings).toEqual([
        `${MADE_UP}: ${FLOW_REL} collision: on the provider container way the ${setting.label} skill(s) ${setting.expected.map(slugOf).join(", ")} do not reach the step`,
      ]);
    }
  }, 60_000);

  // red-first-pin: (g) declared skill dependencies that take a place an assigned skill needs push it out
  it("(g) declared skill dependencies that take a place an assigned skill needs push it out", async () => {
    // Five assigned skills and the person's own personal skill need six of the places a call has.
    for (const [declared, lostIds] of [[DECLARED.slice(0, 2), []], [DECLARED, [ASSIGNED.workspace]]] as const) {
      const set = await withPorts([...declared]);
      const kept = [...declared, ...Object.values(ASSIGNED)].filter((id) => !(lostIds as readonly string[]).includes(id));
      expect(injectedSkillMembers(set).map((m) => m.skillId).sort()).toEqual(["made-up-personal-skill", ...kept].sort());
      for (const { provider, way, transport } of WAYS) {
        const call = await runChosen(provider, async () => set);
        const lost: string[] = [];
        for (const id of [...declared, ...Object.values(ASSIGNED)]) if (!(await skillReached(call!, transport, id))) lost.push(id);
        if (!call!.system?.includes(PERSONAL_BODY)) lost.push("made-up-personal-skill");
        expect(lost, `${way}: ${declared.length} declared`).toEqual(lostIds);
        const carried = await carriedBy(call!);
        for (const id of lostIds) expect(deliveredAnyWay(carried, id), `${way}: ${slugOf(id)} on any way`).toBe(false);
      }
    }
  }, 60_000);

  // red-first-pin: (g) an agent that declares several skill dependencies keeps the person's assigned skills
  it("(g) an agent that declares several skill dependencies keeps the person's assigned skills", async () => {
    const r = await skillFindings("@example/made-up-many-agent", flowOf([modelStep("step", undefined, { agent_id: "made-up-many-agent" })]), () => false);
    expect(r.steps).toBe(1);
    expect(r.findings).toEqual([]);
  }, 60_000);

  // red-first-pin: (g) a step that requires an output field is judged by its skills alone
  it("(g) a step that requires an output field is judged by its skills alone", async () => {
    const schema = { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] };
    const mediaStep = { ...MADE_UP_STEP, media: { url: MEDIA_URL, kind: "audio" }, cinatra_llm: { capabilityRequired: "media_input" } };
    for (const setting of [ASSIGNED_SETTING, CHOSEN_SETTING]) {
      for (const data of [MADE_UP_STEP, mediaStep]) {
        const flow = flowOf([
          modelStep("closed", undefined, { ...data, output_schema: schema }),
          modelStep("open", undefined, { ...data, open_output_schema: schema }),
        ]);
        const r = await skillFindings(MADE_UP, flow, () => false, setting);
        expect(r.steps).toBe(2);
        expect(r.findings).toEqual([]);
      }
    }
  }, 60_000);

  // red-first-pin: (g) a step reaches the route and the model call with the data it was pinned with
  it("(g) a step reaches the route and the model call with the data it was pinned with", async () => {
    const schema = { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] };
    const data: StepData = {
      agent_id: "made-up-agent",
      system: "PINNED-SYSTEM-TEXT",
      user: "PINNED-USER-TEXT {{ question }}",
      max_steps: 9,
      toolbox_ids: ["cinatra-mcp", "web_search"],
      output_schema: schema,
      completed_error_codes: ["made_up_code"],
      package_version: "1.2.3",
      cinatra_llm: { preferredProvider: "openai", preferredModel: "made-up-model" },
    };
    expect(asSent({ ...data, agent_run_id: "{{ agent_run_id }}", attachments: "{{ files }}", user_envelope: true })).toEqual(data);
    const media = { url: "{{ mediaUrl }}", kind: "{{ kind }}" };
    expect(asSent({ ...data, media }, MEDIA_CALLS[1]).media).toEqual({ ...media, url: MEDIA_CALLS[1].url });
    const { tools, call } = (await throughRoute(data, madeUpTree))!;
    expect(tools).toContainEqual({ type: "web_search" });
    expect(tools.filter((t) => t.type === "shell")).toHaveLength(1);
    expect(call).toMatchObject({ system: data.system, user: data.user, maxSteps: 9, declaredToolboxIds: ["cinatra-mcp"], outputSchema: schema });
    expect(handedCalls()[0]!.preferredModel).toBe("made-up-model");
    generateMock.mockClear();
    const r = await skillFindings(MADE_UP, flowOf([modelStep("write", undefined, data)]), () => false);
    expect(r.findings).toEqual([]);
    // One call for each way; the call of the provider the step names has the model it names. The other two ways are
    // tried without a model.
    expect(generateMock.mock.calls.map(([input]) => input.model)).toEqual(WAYS.map((w) => (w.provider === "openai" ? "made-up-model" : undefined)));
    const [last, ...more] = adapterCalls();
    expect(more).toEqual([]);
    expect(last).toMatchObject({ prompt: data.user, maxSteps: 9 });
    expect(last!.system).toContain(data.system);
    // The other ways a step can name its model: by `model_id`, one of the route's own list, alone or beside a preferred
    // provider or model, and for a provider that is not the configured one.
    const routeSource = await fsp.readFile(path.join(process.cwd(), "src/app/api/llm-bridge/route.ts"), "utf8");
    const listed = /MODEL_ID_ALLOWLIST = new Set<string>\(\[\s*"([^"]+)"/.exec(routeSource)?.[1];
    expect(listed).toBeTruthy();
    const [, configured, another] = WAYS.map((w) => w.provider);
    for (const [named, provider, model] of [
      [{ model_id: listed }, configured, listed],
      [{ model_id: listed, cinatra_llm: { preferredProvider: configured } }, configured, listed],
      [{ model_id: listed, cinatra_llm: { preferredProvider: configured, preferredModel: "made-up-model" } }, configured, "made-up-model"],
      [{ cinatra_llm: { preferredProvider: another, preferredModel: "made-up-model" } }, another, "made-up-model"],
    ] as const) {
      const plain: StepData = { ...data };
      delete plain.cinatra_llm;
      generateMock.mockClear();
      const found = await skillFindings(MADE_UP, flowOf([modelStep("write", undefined, { ...plain, ...named })]), () => false);
      expect(found.findings, JSON.stringify(named)).toEqual([]);
      expect(generateMock.mock.calls.map(([input]) => input.model), JSON.stringify(named)).toEqual(WAYS.map((w) => (w.provider === provider ? model : undefined)));
    }
  }, 60_000);

  // red-first-pin: (g) a step that sends a user envelope is judged by its skills alone
  it("(g) a step that sends a user envelope is judged by its skills alone", async () => {
    const attachment = '{"artifactId": {{ id | tojson }}, "size": {{ size | tojson }}}';
    for (const user of ["{{ userResponse }}", `{"text": {{ question | tojson }}, "attachments": [${attachment}]}`]) {
      const r = await skillFindings(MADE_UP, flowOf([modelStep("write", undefined, { user, user_envelope: true })]), () => false);
      expect(r.steps).toBe(1);
      expect(r.findings).toEqual([]);
    }
  }, 60_000);

  // red-first-pin: (g) an agent's own skill takes its real size of the text budget, its reference files included
  it("(g) an agent's own skill takes its real size of the text budget, its reference files included", async () => {
    const data = { ...MADE_UP_STEP, media: { url: MEDIA_URL, kind: "audio" }, cinatra_llm: { capabilityRequired: "media_input" } };
    const nearlyAll = "x".repeat(resolveInlineSkillBudgetBytes(process.env) - 300);
    const own = "skills/made-up-agent";
    const cases = [
      ["small", { [`${own}/SKILL.md`]: `Read \`${GUIDE}\`.\n`, [`${own}/${GUIDE}`]: "short" }, false],
      ["long-text", { [`${own}/SKILL.md`]: nearlyAll }, true],
      ["long-reference", { [`${own}/SKILL.md`]: `Read \`${GUIDE}\`.\n`, [`${own}/${GUIDE}`]: nearlyAll }, true],
    ] as const;
    for (const [label, files, loses] of cases) {
      const tree = writeTree(path.join(skillRoot, `own-skill-${label}`), [{ name: MADE_UP, pkg: { name: MADE_UP, cinatra: { kind: "agent" } }, files }]);
      for (const media of MEDIA_CALLS) {
        const problem = await mediaFinding(data, tree, ASSIGNED_SETTING, media);
        if (loses) expect(problem, `${label}: ${media.label}`).toMatch(/^the assigned skill\(s\) .* do not reach the step$/);
        else expect(problem, `${label}: ${media.label}`).toBeUndefined();
      }
    }
  }, 60_000);

  // red-first-pin: (g) a step of an inline child flow gets the assignments of the agent the step names
  it("(g) a step of an inline child flow gets the assignments of the agent the step names", async () => {
    const childStep = modelStep("child__write", undefined, { agent_id: "made-up-child-agent" });
    const flow = flowOf([modelStep("own"), partOf("child", childStep)]);
    // Each agent has an assignment of its own, so each step shows whose it got.
    assignParentAndChild();
    const got: Record<string, unknown> = {};
    for (const [id, [data]] of modelStepData(flow)) {
      const handed = await throughRoute(data!, madeUpTree);
      const members = injectedSkillMembers(handed!.injectedSkills).filter((m) => m.rank === "recommendation");
      got[id] = { readFor: bridge.readFor, skills: members.map((m) => m.skillId) };
    }
    expect(got).toEqual({
      own: { readFor: ["@example/made-up-agent"], skills: [ASSIGNED.user] },
      child__write: { readFor: ["@example/made-up-child-agent"], skills: [ASSIGNED.team] },
    });
    // So does each recorded call: the step's own agent's skill, and not the other agent's.
    for (const [step, mine, others] of [[modelStep("own"), ASSIGNED.user, ASSIGNED.team], [partOf("child", childStep), ASSIGNED.team, ASSIGNED.user]] as const) {
      const own = await skillFindings(MADE_UP, flowOf([step]), () => false, { ...ASSIGNED_SETTING, expected: [mine], notSet: [others] });
      expect(own).toMatchObject({ steps: 1, findings: [] });
    }
    // The whole check, with both agents assigned at every scope.
    installAgents(["@example/made-up-agent", "@example/made-up-child-agent"]);
    const r = await skillFindings(MADE_UP, flow, () => false);
    expect(r.steps).toBe(2);
    expect(r.findings).toEqual([]);
  }, 60_000);

  // red-first-pin: (g) both media calls get the assignments of the agent the step names
  it("(g) both media calls get the assignments of the agent the step names", async () => {
    assignParentAndChild();
    const data = { ...MADE_UP_STEP, agent_id: "made-up-child-agent", cinatra_llm: { capabilityRequired: "media_input" } };
    const setting = { ...ASSIGNED_SETTING, expected: [ASSIGNED.team], notSet: [ASSIGNED.user] };
    for (const media of MEDIA_CALLS) {
      expect(await mediaFinding(data, madeUpTree, setting, media)).toBeUndefined();
      expect(bridge.readFor).toEqual([CHILD]);
      const [call] = adapterCalls();
      expect(call!.system).toContain(bodyOf(ASSIGNED.team));
      expect(deliveredAnyWay(await carriedBy(call!), ASSIGNED.user)).toBe(false);
    }

    // Keep the child's rows but record a read for the parent.
    const rows = bridge.assigned.get(CHILD);
    const read = vi.spyOn(bridge.assigned, "get").mockImplementation(() => {
      bridge.readFor[0] = MADE_UP;
      return rows;
    });
    try {
      const problem = `the route read assignments for ${MADE_UP} instead of ${CHILD}`;
      for (const media of MEDIA_CALLS) {
        expect(await mediaFinding(data, madeUpTree, setting, media)).toBe(problem);
      }
      const flow = flowOf([modelStep("write", undefined, { agent_id: data.agent_id })]);
      const r = await skillFindings(MADE_UP, flow, () => false, setting);
      expect(r.findings).toEqual([`${MADE_UP}: ${FLOW_REL} write: ${problem}`]);
    } finally {
      read.mockRestore();
    }
  }, 60_000);

  // red-first-pin: (g) a step that sends media but falls back to text is a finding
  it("(g) a step that sends media but falls back to text is a finding", async () => {
    const flow = flowOf([modelStep("listen", undefined, { ...MADE_UP_STEP, media: { url: MEDIA_URL, kind: "audio" }, cinatra_llm: {} })]);
    const r = await skillFindings(MADE_UP, flow, () => false);
    expect(r.findings).toEqual([
      `${MADE_UP}: ${FLOW_REL} listen: on the media call for an address the provider reads the route must call only adapter.generate exactly once`,
      `${MADE_UP}: ${FLOW_REL} listen: on the media call for an uploaded file the route must call only adapter.generateFromMediaFile exactly once`,
    ]);
  }, 60_000);

  // red-first-pin: (g) an unread pack with the same short name leaves the installed agent's skills intact
  it("(g) an unread pack with the same short name leaves the installed agent's skills intact", async () => {
    const flow = flowOf([modelStep("write")]);
    const r = await skillFindings(MADE_UP, flow, () => false, ASSIGNED_SETTING, madeUpTree, ["@other/made-up-agent"]);
    expect(r.findings).toEqual([]);
    expect(bridge.readFor).toEqual([MADE_UP]);
  }, 60_000);

  // red-first-pin: (g) an unread pack stands in only for the step that names it
  it("(g) an unread pack stands in only for the step that names it", async () => {
    const known = [...bridge.installed];
    const flow = flowOf([modelStep("write", undefined, { agent_id: "unread-pack" })]);
    const r = await skillFindings(MADE_UP, flow, () => false, ASSIGNED_SETTING, madeUpTree, ["@example/unread-pack"]);
    expect(r.findings).toEqual([]);
    expect(bridge.readFor).toEqual(["@example/unread-pack"]);
    expect(bridge.installed).toEqual(known);
  }, 60_000);

  it("an assigned context reaches an override slot of one item and an accumulating slot at every scope", async () => {
    const flow = flowOf([], [
      slotOf("voice", "@example/made-up-voice-artifact", "override", 1),
      slotOf("background", "@example/made-up-notes-artifact", "accumulate", 5),
    ]);
    const r = await contextFindings(MADE_UP, flow);
    expect(r.slots).toBe(2);
    expect(r.cases).toBe(2 * 6);
    expect(r.findings).toEqual([]);
  });

  it("an assigned context reaches a slot for each of the several types the slot accepts", async () => {
    const flow = flowOf([], [
      slotOf("offering", ["@example/made-up-icp-artifact", "@example/made-up-strategy-artifact", "@example/made-up-portfolio-artifact"], "accumulate", 5),
      slotOf("voice", "@example/made-up-voice-artifact", "override", 1),
    ]);
    const r = await contextFindings(MADE_UP, flow);
    // Three types of the first slot and one of the second, at the six (scope, placement) pairs the screen allows
    // (a project's artifact only at the project scope).
    expect(r.cases).toBe((3 + 1) * 6);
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
      `${MADE_UP}: slot second: a @example/made-up-notes-artifact context (bound to the run's project) assigned at the project scope does not reach the run's slot`,
    ]);
  });

  // red-first-pin: (c) outside an optional step a skill chosen at run start reaches a model step whatever it lists
  it("(c) outside an optional step a skill chosen at run start reaches a model step whatever it lists", async () => {
    const r = await skillFindings(MADE_UP, outsideOptionalSteps(), SERVED_WITH_A_KIND_NAME, CHOSEN_SETTING);
    expect(r.steps).toBe(6);
    expect(r.findings).toEqual([]);
  }, 120_000);

  // red-first-pin: (c) inside an optional step a skill chosen at run start reaches a model step under the list it keeps
  it("(c) inside an optional step a skill chosen at run start reaches a model step under the list it keeps", async () => {
    const r = await skillFindings(MADE_UP, insideOptionalSteps(), (t) => MADE_UP_SERVED.has(t), CHOSEN_SETTING);
    expect(r.steps).toBe(5);
    expect(r.findings).toEqual([]);
  }, 120_000);

  // red-first-pin: (c) the chosen set replaces the computed assignment, and a kept list that cancels it is a finding
  it("(c) the chosen set replaces the computed assignment, and a kept list that cancels it is a finding", async () => {
    const set = await chosenSetPromise();
    const ids = JSON.stringify(set);
    for (const id of CHOSEN) expect(ids).toContain(id);
    for (const id of Object.values(ASSIGNED)) expect(ids).not.toContain(id);
    // Each chosen member carries the revision the person's choice pinned; every way delivers that revision's body.
    const members = injectedSkillMembers(set).filter((m) => CHOSEN.includes(m.skillId));
    expect(members.map((m) => [m.skillId, m.revisionId])).toEqual(CHOSEN.map((id) => [id, pinnedRevOf(id)]));
    const r = await skillFindings(MADE_UP, collisionStep(), (t) => t === "container_skills", CHOSEN_SETTING);
    expect(r.findings).toEqual([
      `${MADE_UP}: ${FLOW_REL} collision: on the provider container way the chosen at run start skill(s) ${CHOSEN.map(slugOf).join(", ")} do not reach the step`,
    ]);
  }, 60_000);

  it("(c) a chosen skill revised after the run-start choice reaches the step with its pinned revision's body, on every way", async () => {
    // The choice pinned the revision offered then; the skill's head has since moved to a later revision.
    expect(chosenSelectionRows().map((r) => [r.skillId, r.skillRevisionId])).toEqual(CHOSEN.map((id) => [id, pinnedRevOf(id)]));
    for (const id of CHOSEN) expect(revisionStore.active.get(id)).toBe(laterRevOf(id));
    for (const { provider, way, transport } of WAYS) {
      const call = await runChosen(provider);
      expect(call, way).toBeDefined();
      for (const id of CHOSEN) {
        expect(await skillReached(call!, transport, id, pinnedTextsOf(id), uploadOf(pinnedRevOf(id))), `${way}: ${slugOf(id)} at the pinned revision`).toBe(true);
        expect(otherRevisionReached(await carriedBy(call!), id), `${way}: ${slugOf(id)} at the later revision`).toBe(false);
      }
      // The choice takes the place of the assignment: no way delivers an assigned skill.
      const carried = await carriedBy(call!);
      for (const id of Object.values(ASSIGNED)) expect(deliveredAnyWay(carried, id), `${way}: ${slugOf(id)}`).toBe(false);
    }
  });

  it("(c) a chosen skill revised after the run-start choice brings its pinned revision's reference file, not the one on disk", async () => {
    const id = CHOSEN[0]!;
    const asText = await runChosen("gemini");
    expect(asText!.system).toContain(guideOf(id, pinnedRevOf(id)));
    expect(asText!.system).not.toContain(guideOf(id, laterRevOf(id)));
    expect((asText!.tools ?? []).filter((t) => t.type === "shell" || t.type === "container_skills")).toEqual([]);
    const hosted = await runChosen("openai");
    expect(hosted!.system ?? "").not.toContain(guideOf(id, laterRevOf(id)));
    const reader = (hosted!.tools as LlmTool[]).find((t) => t.type === "shell") as unknown as SkillReader;
    const [read] = await reader.execute({ commands: [`cat /skills/${slugOf(id)}/${GUIDE}`] });
    expect(read!.stdout).toBe(guideOf(id, pinnedRevOf(id)));
  });

  it("(c) a pinned revision that cannot be read fails the step on every way instead of delivering the later revision", async () => {
    const id = CHOSEN[0]!;
    revisionStore.content.set(`${id}@${pinnedRevOf(id)}`, null);
    for (const provider of ["gemini", "openai"] as const) {
      await expect(runChosen(provider)).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
      expect(adapterCalls(), provider).toEqual([]);
    }
    revisionStore.content.delete(`${id}@${pinnedRevOf(id)}`);
    await expect(runChosen("gemini")).rejects.toThrow("holds no such revision");
    // The container's mirror holds only the upload of the later revision.
    revisionStore.mirror.set(id, laterRevOf(id));
    await expect(runChosen("anthropic")).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
    expect(adapterCalls()).toEqual([]);
  });

  it("(c) a chosen revision that is the active one (a rollback) is delivered from the revision store, not the disk projection, on every way", async () => {
    // A rollback made the pinned revision active again; the installed skill on disk still holds the later text.
    for (const id of CHOSEN) revisionStore.active.set(id, pinnedRevOf(id));
    for (const { provider, way, transport } of WAYS) {
      const call = await runChosen(provider);
      expect(call, way).toBeDefined();
      for (const id of CHOSEN) {
        expect(await skillReached(call!, transport, id, pinnedTextsOf(id), uploadOf(pinnedRevOf(id))), `${way}: ${slugOf(id)} at the active pinned revision`).toBe(true);
        expect(otherRevisionReached(await carriedBy(call!), id), `${way}: ${slugOf(id)} from the disk`).toBe(false);
      }
    }
  });

  it("(c) the provider container refuses an upload of another revision, or one that records none, whether the pin is active or earlier", async () => {
    const id = CHOSEN[0]!;
    for (const active of [pinnedRevOf(id), laterRevOf(id)]) {
      revisionStore.active.set(id, active);
      revisionStore.mirror.set(id, laterRevOf(id));
      await expect(runChosen("anthropic"), `active ${active}: upload of another revision`).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
      expect(adapterCalls()).toEqual([]);
      // A legacy mirror row that records no revision.
      revisionStore.mirror.delete(id);
      await expect(runChosen("anthropic"), `active ${active}: upload without a revision`).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
      expect(adapterCalls()).toEqual([]);
      revisionStore.mirror.set(id, pinnedRevOf(id));
      expect(await runChosen("anthropic"), `active ${active}: upload of the pinned revision`).toBeDefined();
    }
  });

  it("(c) a skill that is both a declared dependency and chosen at run start is delivered at the chosen revision, on every way", async () => {
    const id = CHOSEN[0]!;
    const both = () =>
      withPorts([id], [{ skillId: id, skillRevisionId: pinnedRevOf(id) }]);
    const members = injectedSkillMembers(await both());
    expect(members.map((m) => [m.skillId, m.rank, m.revisionId])).toEqual([
      ["made-up-personal-skill", "personal_delta", "personal-rev-1"],
      [id, "declared_dependency", pinnedRevOf(id)],
    ]);
    for (const { provider, way, transport } of WAYS) {
      const call = await runChosen(provider, both);
      expect(call, way).toBeDefined();
      expect(await skillReached(call!, transport, id, pinnedTextsOf(id), uploadOf(pinnedRevOf(id))), `${way}: at the chosen revision`).toBe(true);
      expect(otherRevisionReached(await carriedBy(call!), id), `${way}: at the later revision`).toBe(false);
    }
  });

  it("(d) a person's choice reaches the run on an override slot and an accumulating slot with limits", async () => {
    const flow = flowOf([], [
      { ...slotOf("voice", "@example/made-up-voice-artifact", "override", 1), selectionMode: "interactive" },
      { ...slotOf("background", "@example/made-up-notes-artifact", "accumulate", 2), selectionMode: "interactive", minItems: 1 },
      slotOf("ambient", "@example/made-up-links-artifact", "accumulate", 3),
    ]);
    const r = await selectionFindings(MADE_UP, flow);
    // The autonomous slot asks no person. The voice slot (zero or one) takes the empty choice and its one
    // ref; the background slot (one or two, three artifacts in reach) takes each ref alone, then the first
    // two refs and the last two reversed (the full set is not reachable: two is its maximum).
    expect(r.slots).toBe(2);
    expect(r.choices).toBe(2 + (2 + 2));
    expect(r.findings).toEqual([]);
  });

  it("(d) every count a slot allows reaches the run: empty, each size up to the maximum, and each of several accepted types", async () => {
    const TYPES = ["@example/made-up-notes-artifact", "@example/made-up-links-artifact"];
    const flow = flowOf([], [{ ...slotOf("pool", TYPES, "accumulate", 4), selectionMode: "interactive" }]);
    const r = await selectionFindings(MADE_UP, flow);
    // Three runs (each type alone, then both types in reach) over a slot of zero to four, five artifacts in
    // reach per type: the empty choice, four singles, and at sizes two, three and four a first subset and a
    // reversed last subset: 1 + 4 + 3 * 2 = 11 choices per run.
    expect(r.slots).toBe(1);
    expect(r.choices).toBe(3 * 11);
    expect(r.findings).toEqual([]);
  });

  it("(d) two slots of one kind, the first accumulating, leave the second nothing to choose and are a finding", async () => {
    const flow = flowOf([], [
      { ...slotOf("first", "@example/made-up-notes-artifact", "accumulate", 3), selectionMode: "interactive" },
      { ...slotOf("second", "@example/made-up-notes-artifact", "override"), selectionMode: "interactive" },
    ]);
    const r = await selectionFindings(MADE_UP, flow);
    expect(r.findings).toEqual([
      `${MADE_UP}: slot second (@example/made-up-notes-artifact): the screen offers the person nothing to choose though 4 artifact(s) of its kind are in reach`,
    ]);
  });

  it("(d) a choice the run does not take is a finding", async () => {
    // The world moves between the screen and the person's answer (the artifact the screen showed is
    // gone from the project): the finalize refuses the drifted allocation, so the choice does not reach the run.
    const flow = flowOf([], [{ ...slotOf("voice", "@example/made-up-voice-artifact", "override", 1), selectionMode: "interactive" }]);
    const r = await selectionFindings(MADE_UP, flow, () => {
      contextState.world = contextState.world.filter((a) => a.id !== "in-project-@example/made-up-voice-artifact-1");
    });
    // The empty choice (the slot allows zero) and the one ref: the world moved under both.
    expect(r.choices).toBe(2);
    expect(r.findings).toEqual([
      `${MADE_UP}: slot voice (@example/made-up-voice-artifact): a person's choice of nothing does not reach the run (409 allocation_drift)`,
      `${MADE_UP}: slot voice (@example/made-up-voice-artifact): a person's choice of in-project-@example/made-up-voice-artifact-1 does not reach the run (409 allocation_drift)`,
    ]);
  });

  it("(e) a waived review opens no gate for an output of an agent that declares a lifecycle, under a run elevation, and a review not waived does", () => {
    const pkg = {
      name: MADE_UP,
      cinatra: {
        kind: "agent",
        produces: [{ extension: "@example/made-up-notes-artifact", objectTypeId: "@example/made-up-notes-artifact:note" }],
        lifecycle: { producedTypes: ["@example/made-up-voice-artifact:voice"], repairCapable: true },
      },
    };
    savedRules = [];
    const notWaived = reviewWaiverFindings(MADE_UP, pkg);
    expect(notWaived.types).toBe(2);
    // Without the waiver the core default opens a review for an agent's output, so the check can fail.
    expect(notWaived.findings.length).toBeGreaterThan(0);
    waiveReview();
    const waived = reviewWaiverFindings(MADE_UP, pkg);
    expect(waived.events).toBe(2 * DESTINATION_CLASSES.length * LIFECYCLE_ORIGIN_KINDS.length * CONTINUATION_MODES.length * ELEVATIONS.length);
    expect(waived.findings).toEqual([]);
  });

  it("(e) a waiver for another artifact type leaves this type's review in place", () => {
    const pkg = { name: MADE_UP, cinatra: { kind: "agent", produces: [{ objectTypeId: "@example/made-up-notes-artifact:note" }] } };
    savedRules = [];
    const parsed = parsePolicyBoundInput({
      checkpoint: "review",
      artifactType: "@example/made-up-voice-artifact:voice",
      destinationClass: "none",
      originKind: "agent_produced",
      bound: "forbidden",
    });
    if (!parsed.ok) throw new Error(parsed.error);
    savedRules.push(parsed.value);
    const r = reviewWaiverFindings(MADE_UP, pkg);
    expect(r.findings).toContain(
      `${MADE_UP}: a @example/made-up-notes-artifact:note output (none, agent_produced, checkpointed, no run elevation) opens a review the person waived (core default fires review)`,
    );
    savedRules = [];
  });

  // red-first-pin: (e) a review the flow itself declares: waived, the step passes with no human gate; not waived, it stops for the review
  it("(e) a review the flow itself declares: waived, the step passes with no human gate; not waived, it stops for the review", () => {
    const pkg = {
      name: MADE_UP,
      cinatra: {
        kind: "agent",
        produces: [{ extension: "@example/made-up-notes-artifact", objectTypeId: "@example/made-up-notes-artifact:note" }],
        lifecycle: { producedTypes: ["@example/made-up-voice-artifact:voice"] },
      },
    };
    // Two steps that are not review steps: a model step, and an input step with no marker.
    const flow = flowOf([
      modelStep("write"),
      { component_type: "InputMessageNode", id: "ask", name: "ask", inputs: [{ title: "notes" }], metadata: { cinatra: {} } },
      declaredReviewStep("review-notes", "notes"),
    ]);
    expect(declaredReviewSteps(flow)).toEqual([{ id: "review-notes", targetsInput: "notes" }]);

    // Not waived: the same step stops for the review, with the targets it names pinned.
    savedRules = [];
    const notWaived = declaredReviewFindings(MADE_UP, pkg, flow);
    expect(notWaived.steps).toBe(1);
    expect(notWaived.decisions).toBe(3);
    // Without the waiver the core default opens the review, so the check can fail.
    expect(notWaived.findings).toHaveLength(notWaived.decisions);
    const stopped = declaredReviewDecision("@example/made-up-notes-artifact:note", compiledLifecycle(pkg));
    expect(stopped).toMatchObject({ review: true, targets: DECLARED_TARGETS });
    expect(passesWithNoHumanGate(stopped)).toBe(false);

    // Waived on the review policy screen: the step passes, for every type the agent produces and any other.
    waiveReview();
    const waived = declaredReviewFindings(MADE_UP, pkg, flow);
    const passed = declaredReviewDecision("@example/made-up-notes-artifact:note", compiledLifecycle(pkg));
    savedRules = [];
    expect(waived.decisions).toBe(3);
    expect(waived.findings).toEqual([]);
    expect(passed).toMatchObject({ review: false, waived: true });
    expect(passesWithNoHumanGate(passed)).toBe(true);
  });

  // red-first-pin: (e) a waiver for another artifact type leaves a declared review step stopping for the review
  it("(e) a waiver for another artifact type leaves a declared review step stopping for the review", () => {
    const pkg = { name: MADE_UP, cinatra: { kind: "agent", produces: [{ objectTypeId: "@example/made-up-notes-artifact:note" }] } };
    const flow = flowOf([declaredReviewStep("review-notes", "notes")]);
    savedRules = [];
    const parsed = parsePolicyBoundInput({
      checkpoint: "review",
      artifactType: "@example/made-up-voice-artifact:voice",
      destinationClass: "none",
      originKind: "agent_produced",
      bound: "forbidden",
    });
    if (!parsed.ok) throw new Error(parsed.error);
    savedRules.push(parsed.value);
    const r = declaredReviewFindings(MADE_UP, pkg, flow);
    const stopped = declaredReviewDecision("@example/made-up-notes-artifact:note", compiledLifecycle(pkg));
    savedRules = [];
    expect(stopped).toMatchObject({ review: true, targets: DECLARED_TARGETS });
    expect(r.findings).toContain(
      `${MADE_UP}: ${FLOW_REL} review-notes: a @example/made-up-notes-artifact:note the step names (notes) stops for a review the person waived (core default fires review)`,
    );
  });

  /** A model step that consumes the slot `notes` and declares the given tool list (none when undefined). */
  const consumerStep = (id: string, tools?: unknown) => ({
    ...modelStep(id, tools),
    inputs: [{ title: "notesContextSlotBindings", type: "string" }],
  });
  /** What the run serves the made-up agent: core's read tool, a data tool and a publishing tool of a declared connector. */
  const CONTEXT_SERVED = new Set([CONTEXT_READ_TOOL, "made_up_records_list", "made_up_post_publish"]);
  /** The slot `notes` the made-up agent declares, asked of a person. */
  const NOTES_SLOT = { ...slotOf("notes", "@example/made-up-notes-artifact", "accumulate", 3), selectionMode: "interactive" };

  // red-first-pin: (f) an input named like a slot's answer is read only where the definition declares that slot
  it("(f) an input named like a slot's answer is read only where the definition declares that slot", async () => {
    // No slot declared: the loader feeds nothing into the input, so the step is not a consumer.
    const noSlot = await contextStepFindings(MADE_UP, flowOf([optionalConsumerStep("empty-list", [])]), (t) => CONTEXT_SERVED.has(t));
    expect(noSlot).toEqual({ findings: [], steps: 0 });
    // Another slot declared: the input names a slot the definition does not declare, so it is not a consumer.
    const otherSlot = flowOf([consumerStep("empty-list", [])], [{ ...NOTES_SLOT, slotId: "voice" }]);
    expect(contextConsumerSteps(otherSlot)).toEqual([]);
    // The bare input is a consumer when the definition declares exactly one slot, and not when it declares two.
    const bare = (id: string, tools?: unknown) => ({ ...modelStep(id, tools), inputs: [{ title: "contextSlotBindings", type: "string" }] });
    expect(contextConsumerSteps(flowOf([bare("bare", [])], [NOTES_SLOT]))).toEqual([{ id: "bare", slots: ["notes"] }]);
    expect(contextConsumerSteps(flowOf([bare("bare", [])], [NOTES_SLOT, { ...NOTES_SLOT, slotId: "voice" }]))).toEqual([]);
    // No slot declared, but the definition's own edge feeds the input (an embedded agent its parent feeds): a consumer.
    const fed = flowOf([consumerStep("fed", [])]);
    fed.data_flow_connections = [
      { component_type: "DataFlowEdge", name: "d0", source_node: { $component_ref: "start" }, source_output: "notesContextSlotBindings", destination_node: { $component_ref: "fed" }, destination_input: "notesContextSlotBindings" },
    ] as never;
    expect(contextConsumerSteps(fed)).toEqual([{ id: "fed", slots: ["notes"] }]);
    // A component the definition's node list does not reference is not a consumer.
    const unreferenced = flowOf([], [NOTES_SLOT]);
    (unreferenced.$referenced_components as Record<string, unknown>)["loose"] = consumerStep("loose", []);
    expect(contextConsumerSteps(unreferenced)).toEqual([]);
  });

  /** A consuming model step inside an optional step: the step itself declares `metadata.cinatra.optional`. */
  const optionalConsumerStep = (id: string, tools?: unknown) => asOptionalStep(consumerStep(id, tools));

  // red-first-pin: (f) outside an optional step the bound context reaches a consuming step whatever it lists
  it("(f) outside an optional step the bound context reaches a consuming step whatever it lists", async () => {
    const flow = flowOf(
      [
        modelStep("not-a-consumer", []),
        consumerStep("no-list"),
        consumerStep("empty-list", []),
        consumerStep("data-tools", ["made_up_records_list"]),
        consumerStep("publishing", ["made_up_post_publish"]),
        consumerStep("lists-the-read-tool", [CONTEXT_READ_TOOL, "made_up_records_list"]),
      ],
      [NOTES_SLOT],
    );
    expect(contextConsumerSteps(flow).map((s) => s.id)).toEqual(["data-tools", "empty-list", "lists-the-read-tool", "no-list", "publishing"]);
    const r = await contextStepFindings(MADE_UP, flow, (t) => CONTEXT_SERVED.has(t));
    expect(r.steps).toBe(5);
    expect(r.findings).toEqual([]);
  }, 60_000);

  // red-first-pin: (f) inside an optional step a list without the read tool cancels the bound context and is a finding
  it("(f) inside an optional step a list without the read tool cancels the bound context and is a finding", async () => {
    const flow = flowOf(
      [
        optionalConsumerStep("optional-no-list"),
        optionalConsumerStep("optional-empty-list", []),
        optionalConsumerStep("optional-data-tools", ["made_up_records_list"]),
        optionalConsumerStep("optional-lists-the-read-tool", [CONTEXT_READ_TOOL]),
      ],
      [NOTES_SLOT],
    );
    const r = await contextStepFindings(MADE_UP, flow, (t) => CONTEXT_SERVED.has(t));
    expect(r.steps).toBe(4);
    expect(r.findings).toEqual(
      ["optional-data-tools", "optional-empty-list", "optional-no-list"].flatMap((step) =>
        WAYS.map(
          ({ way }) =>
            `${MADE_UP}: ${FLOW_REL} ${step}: on the ${way} way the step's tool limit leaves out ${CONTEXT_READ_TOOL}, so the context bound to notes does not reach the step`,
        ),
      ),
    );
  }, 60_000);

  // red-first-pin: (f) a run that does not serve the read tool cancels the bound context
  it("(f) a run that does not serve the read tool cancels the bound context", async () => {
    const unserved = await contextStepFindings(MADE_UP, flowOf([consumerStep("no-list")], [NOTES_SLOT]), () => false);
    expect(unserved.findings).toEqual([
      `${MADE_UP}: ${FLOW_REL} no-list: the run's server does not serve ${CONTEXT_READ_TOOL}, so the context bound to notes does not reach the step`,
    ]);
  }, 60_000);
});

// --- the pinned fleet -------------------------------------------------------
type PinnedAgent = { name: string; pkg: unknown; flow: unknown; served: Served };
/** An agent pack without a flow contributes its identity to (a) and its produced types to (e). */
type ConfigOnlyAgent = { name: string; pkg: unknown };
/** How a pinned pack is read: not an agent, an agent pack without a flow (config-only), or an agent with a flow. */
function classifyPack(pkg: { cinatra?: { kind?: string } } | null | undefined, hasFlow: boolean): "not-agent" | "config-only" | "with-flow" {
  if (pkg?.cinatra?.kind !== "agent") return "not-agent";
  return hasFlow ? "with-flow" : "config-only";
}
function readPinnedAgents(): { agents: PinnedAgent[]; notRead: string[]; configOnly: ConfigOnlyAgent[]; tree: ExtensionTree } {
  expect(existsSync(path.join(REPO_ROOT, "extensions")), "run `node scripts/ci/sync-dev-extensions.mjs --pinned` first").toBe(true);
  const required = new Set<string>(
    (JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")).packages ?? []).map(
      (p: { packageName: string }) => p.packageName,
    ),
  );
  const agents: PinnedAgent[] = [];
  const notRead: string[] = [];
  const configOnly: ConfigOnlyAgent[] = [];
  // The route reads a pack where it is installed.
  const tree: ExtensionTree = { root: REPO_ROOT };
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
    catalogueSkills(name, path.join(tree.root, "extensions", name.slice(1)));
    const flowEntry = entries.get(FLOW_REL);
    const packClass = classifyPack(pkg, flowEntry !== undefined);
    if (packClass === "not-agent") {
      read.push({ name, pkg, flow: null });
      continue;
    }
    if (packClass === "config-only" || !flowEntry) {
      configOnly.push({ name, pkg });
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
    agents.push({ name: p.name, pkg: p.pkg, flow: p.flow, served });
  }
  return { agents, notRead, configOnly, tree };
}

describe("every pinned agent: what a person sets on the scope assignment screen reaches its runs", () => {
  let fleet: ReturnType<typeof readPinnedAgents>;
  beforeAll(() => {
    fleet = readPinnedAgents();
    if (fleet.notRead.length) console.info(`[lifecycle-settings] packs pinned for development only, not checked out, not read: ${fleet.notRead.join(", ")}`);
  });

  beforeEach(() => {
    const names = [...fleet.agents, ...fleet.configOnly].map((a) => a.name);
    installAgents(names);
  });

  it("reads the pinned agents and their flows", () => {
    expect(fleet.agents.length).toBeGreaterThan(0);
    // Each of them stands where the route looks for it.
    for (const { name } of [...fleet.agents, ...fleet.configOnly]) {
      expect(existsSync(path.join(fleet.tree.root, "extensions", name.slice(1), "package.json")), name).toBe(true);
    }
  });

  it("a config-only assistant is read by (e), not dropped", () => {
    // Every pinned agent is read either with its flow or, without one, from its package.json alone.
    for (const { name, pkg } of fleet.configOnly) expect((pkg as { cinatra?: { kind?: string } }).cinatra?.kind, name).toBe("agent");
    // With only the required extensions present no pinned agent may be config-only, so the reading is proved
    // on a made-up one: a pack of a package.json alone, classified as a pinned pack is and read by (e) as
    // a pinned config-only agent is.
    const madeUpName = "@example/made-up-config-only-agent";
    const pkg = JSON.parse(
      JSON.stringify({
        name: madeUpName,
        cinatra: {
          kind: "agent",
          produces: [{ extension: "@example/made-up-notes-artifact", objectTypeId: "@example/made-up-notes-artifact:note" }],
          lifecycle: { producedTypes: ["@example/made-up-voice-artifact:voice"] },
        },
      }),
    ) as { cinatra?: { kind?: string } };
    expect(classifyPack(pkg, false)).toBe("config-only");
    savedRules = [];
    const notWaived = reviewWaiverFindings(madeUpName, pkg);
    expect(notWaived.types).toBe(2);
    // Without the waiver the core default opens a review for its output, so the check can fail.
    expect(notWaived.findings.length).toBeGreaterThan(0);
    waiveReview();
    const waived = reviewWaiverFindings(madeUpName, pkg);
    savedRules = [];
    expect(waived.types).toBe(2);
    expect(waived.events).toBe(2 * DESTINATION_CLASSES.length * LIFECYCLE_ORIGIN_KINDS.length * CONTINUATION_MODES.length * ELEVATIONS.length);
    expect(waived.findings).toEqual([]);
  });

  // red-first-pin: (a) every model step of every pinned agent names one installed agent
  it("(a) every model step of every pinned agent names one installed agent", () => {
    const installed = [...fleet.agents, ...fleet.configOnly].map(({ name }) => agentIdentity(name));
    const unread = fleet.notRead.map(agentIdentity);
    const findings: string[] = [];
    let steps = 0;
    for (const { name, flow } of fleet.agents) {
      const r = agentIdFindings(name, flow, installed, unread);
      findings.push(...r.findings);
      for (const line of r.notRead) console.info(`[lifecycle-settings] ${line}`);
      steps += r.steps;
    }
    if (fleet.notRead.length === 0) expect(steps).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  });

  it("(a) a skill assigned at any scope reaches every model step of every pinned agent, on every delivery way", async () => {
    const findings: string[] = [];
    let steps = 0;
    let kept = 0;
    for (const { name, flow, served } of fleet.agents) {
      const r = await skillFindings(name, flow, served, ASSIGNED_SETTING, fleet.tree, fleet.notRead);
      findings.push(...r.findings);
      steps += r.steps;
      kept += r.keptLists.length;
    }
    console.info(`[lifecycle-settings] (a) ${fleet.agents.length} pinned agents, ${steps} model steps (${kept} under a kept tool list), ${WAYS.length} delivery ways each`);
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

  it("(c) the skills chosen at run start reach every model step of every pinned agent, on every delivery way", async () => {
    const findings: string[] = [];
    let steps = 0;
    let kept = 0;
    for (const { name, flow, served } of fleet.agents) {
      const r = await skillFindings(name, flow, served, CHOSEN_SETTING, fleet.tree, fleet.notRead);
      findings.push(...r.findings);
      steps += r.steps;
      kept += r.keptLists.length;
    }
    console.info(`[lifecycle-settings] (c) ${fleet.agents.length} pinned agents, ${steps} model steps (${kept} under a kept tool list), ${WAYS.length} delivery ways each`);
    if (fleet.notRead.length === 0) expect(steps).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);

  it("(d) the context a person selects for a run reaches the run, for every slot of every pinned agent that asks a person", async () => {
    const findings: string[] = [];
    let slots = 0;
    let choices = 0;
    for (const { name, flow } of fleet.agents) {
      const r = await selectionFindings(name, flow);
      findings.push(...r.findings);
      slots += r.slots;
      choices += r.choices;
    }
    console.info(`[lifecycle-settings] (d) ${slots} slots that ask a person, ${choices} choices`);
    if (fleet.notRead.length === 0) expect(choices).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);

  it("(e) a waived review opens no gate for any output of any pinned agent", () => {
    waiveReview();
    const findings: string[] = [];
    let types = 0;
    let events = 0;
    // Every pinned agent, a config-only assistant (no flow) included.
    for (const { name, pkg } of [...fleet.agents, ...fleet.configOnly]) {
      const r = reviewWaiverFindings(name, pkg);
      findings.push(...r.findings);
      types += r.types;
      events += r.events;
    }
    savedRules = [];
    console.info(`[lifecycle-settings] (e) ${fleet.agents.length} agents with a flow and ${fleet.configOnly.length} config-only, ${types} produced types, ${events} produced outputs`);
    if (fleet.notRead.length === 0) expect(events).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  });

  // red-first-pin: (e) a waived review passes every review step the flow of any pinned agent declares
  it("(e) a waived review passes every review step the flow of any pinned agent declares", () => {
    waiveReview();
    const findings: string[] = [];
    let steps = 0;
    let decisions = 0;
    for (const { name, pkg, flow } of fleet.agents) {
      const r = declaredReviewFindings(name, pkg, flow);
      findings.push(...r.findings);
      steps += r.steps;
      decisions += r.decisions;
    }
    savedRules = [];
    console.info(`[lifecycle-settings] (e) ${steps} declared review steps, ${decisions} declared decisions`);
    // Refuse to pass vacuously: with every pinned pack read, the fleet declares review steps (8 today), and each one is decided
    // for at least one type, so an empty `findings` means the steps passed and not that none were read.
    if (fleet.notRead.length === 0) {
      expect(steps).toBeGreaterThan(0);
      expect(decisions).toBeGreaterThanOrEqual(steps);
    }
    expect(findings).toEqual([]);
  });

  // red-first-pin: (f) the context bound to a slot reaches every model step of every pinned agent that consumes it
  it("(f) the context bound to a slot reaches every model step of every pinned agent that consumes it", async () => {
    const findings: string[] = [];
    let steps = 0;
    for (const { name, flow, served } of fleet.agents) {
      const r = await contextStepFindings(name, flow, served);
      findings.push(...r.findings);
      steps += r.steps;
    }
    console.info(`[lifecycle-settings] (f) ${steps} model steps that consume a slot, ${WAYS.length} provider ways each`);
    if (fleet.notRead.length === 0) expect(steps).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);
});
