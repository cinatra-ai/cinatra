/**
 * WHAT A PERSON SETS ON AN AGENT LIFECYCLE SCREEN TAKES EFFECT, WHATEVER THE
 * AGENT DECLARES (cinatra#6457, stages 1 to 4).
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
 *     `readTrustedOptionalModelStep` (packages/agents/src/agent-run-serde.ts,
 *     cinatra#6459) from the flow. Optional model steps get Cinatra's
 *     marked reads and the web search; the skill readers pass every policy, and
 *     without the provider container a skill arrives as instruction text. Other
 *     steps get the default offer.
 *     No flow list decides an offer. An unreadable source is a finding.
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
 *   - (a) The pinned agent packs stand in for the installed agents, including
 *     packs without a flow. If an unknown id matches one or more unread
 *     development packs, the check lists them for the step and defers the
 *     decision until their kinds are known. A step may name another agent.
 *     The key is checked separately from delivery, which uses the same
 *     injected set for each step.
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
 *   - Cinatra's server has a marked context read, a write, and a marked read
 *     under every name a built-in has. Other servers can share these names.
 *     The names of the offer are core's own cut (`withoutBuiltinToolNames`);
 *     that core's server makes its offer with it is read by
 *     src/lib/__tests__/tool-markings-gate.test.ts.
 *
 * STAGE 2 adds, in the same form, over every pinned agent:
 *   (c) The SKILLS a person chooses at run start reach every model step on
 *       each delivery way, whatever the step's tool list. The person's choice
 *       on the offered chips becomes the run's selection rows through the real
 *       confirm derivation (`deriveSelectionFromOfferedSet`); only an unanswered
 *       run gets the assigned skills through the bridge's port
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
 *   - (c) The selection store and the bridge's port are doubles that apply the
 *     port's rule (a non-empty selected set replaces the computed assignment,
 *     each row with its pinned revision).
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
 *       run, (d)) reaches every MODEL STEP that consumes it, whatever the step
 *       lists. A step consumes a slot as the loader wires it
 *       (docker/wayflow/context_subflow_injection.py, `_find_declaration_carriers`,
 *       `_consumer_edges_for_slot`): the step is a node of a Flow definition that
 *       declares the slot and declares the input `<slotId>ContextSlotBindings`,
 *       or the bare `contextSlotBindings` when that definition declares one slot.
 *       An input of that form that the definition's own data edge feeds (the
 *       author's wiring, which the loader leaves alone) is read too; one with
 *       neither behind it is fed by nothing and is not read. The bridge gives
 *       every model step of the run the list of the picked items and the tool
 *       that reads them (`contextItemsForModelStep`,
 *       src/lib/artifacts/context-item-tool.ts, cinatra#5957), beside the
 *       step's own tools. So the context reaches the step when the provider
 *       call is offered that tool and the tool, called as the model calls it,
 *       returns the CONTENT of the item. A tool that returns only data about
 *       the file is a finding. The offer is read behind the real model
 *       orchestration (`runSkillAwareDeterministicLlmTask`), on each provider
 *       way, with the step's tool policy read by the bridge's own reader
 *       `readTrustedOptionalModelStep`
 *       (packages/agents/src/agent-run-serde.ts, cinatra#6459).
 *
 * STAGE 3 LIMITS.
 *   - Only model steps are read; a consumer that is not a model step (a
 *     sub-agent handing the answer down) is not read here.
 *   - A model step whose executed source the bridge cannot verify is offered no
 *     tool at all (src/app/api/llm-bridge/route.ts, `{ kind: "declared", tools:
 *     [] }`); that road is not read here.
 *   - The run's MCP server is the double of (a). (f) does not say that a step
 *     gets that server; the tool that reads the items does not come from it.
 *   - The reader of the items is a double here; the content, the rights and the
 *     record are proven in src/lib/artifacts/__tests__/context-item-read*.test.ts.
 *
 * STAGE 4 LIMITS.
 *   - The bridge's reader is read, not the route that calls it
 *     (src/app/api/llm-bridge/route.ts, `readRunPolicyBeforeProvider`); the
 *     empty offer the route gives a run-bound call whose executed source it
 *     cannot verify is not read as a road of its own.
 *   - Which pinned model steps are optional depends on the pins; the fleet cases
 *     print how many, and the made-up agents prove both roads whatever the pins.
 *
 * NEXT STAGES (not read here): the schedule a person sets, the confirmation
 * card's consent ("do not ask me again"), triggers,
 * permissions, limits, and the skill and context delivery of a config-only assistant (an agent pack
 * without a flow; (a) reads its identity and (e) its produced types).
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite or
 * its fleet cases fail by design.
 */
import type { AgentContextSlot, AgentContextSlotEntry } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { installedGetMock, generateMock, revisionStore } = vi.hoisted(() => ({
  installedGetMock: vi.fn(),
  generateMock: vi.fn(),
  /** (c) The revision table: the active head per skill and the content per skill revision. */
  revisionStore: { active: new Map<string, string>(), content: new Map<string, string | null>(), mirror: new Map<string, string>() },
}));

// No installation keeps its own version here, so every reader takes the shared skill.
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("server-only", () => ({}));
// Loading the bridge route registers the host's connector services; no test here uses them.
vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/lib/run-selected-skill-revisions", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/run-selected-skill-revisions")>(),
  readRunSkillChoice: vi.fn(),
}));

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
vi.mock("@/lib/extension-capabilities-registry", async (importOriginal) => {
  const registry = await importOriginal<typeof import("@/lib/extension-capabilities-registry")>();
  return {
    ...registry,
    resolveCapabilityProviders: (capability: string) =>
      capability === "llm-toolbox"
        ? connectors.map((server) => ({
            impl: { toolboxId: server.serverLabel, build: async () => [server] },
          }))
        : registry.resolveCapabilityProviders(capability),
  };
});
vi.mock("@/lib/external-mcp-toolbox-loader.server", () => ({ loadExternalMcpToolboxBySlug: async () => null }));
vi.mock("@/lib/external-mcp-registry", () => ({
  buildRegisteredExternalMcpServerTools: vi.fn(async () => []),
  buildSingleExternalMcpTool: async (id: string) => outside.find((server) => server.serverLabel === id) ?? null,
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
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database")>()),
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
vi.mock("@cinatra-ai/skills", () => ({ readSkillFileContent: (p: string) => fsp.readFile(p, "utf8") }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: installedGetMock } }),
}));

// --- the context side: the installed manifest, the resolver, the store -----
/** An artifact a slot takes: its package, and the MIME type of its file where the slot's entry names a file form. */
type Kind = { extension: string; form?: string };
type World = Array<Kind & { id: string; sourceScope: Scope; projectId: string | null }>;
type StoredContextRow = { agentPackageName: string; slotId: string; artifactId: string; scopeKind: string; scopeId: string; position: number };
const contextState: { manifests: Map<string, unknown>; world: World; stored: StoredContextRow[] } = {
  manifests: new Map(),
  world: [],
  stored: [],
};
type Scope = "project" | "user" | "team" | "organization" | "workspace";
const SCOPE_WEIGHT: Record<Scope, number> = { project: 0, user: 1, team: 2, organization: 3, workspace: 4 };

/** The package and file form of an entry, as the production search reads them (slotAcceptsItemSql); no item here is marked as sensitive. */
const entryTakes = (entry: AgentContextSlotEntry, a: Kind): boolean =>
  typeof entry === "string"
    ? entry === a.extension
    : (entry.artifact === undefined || entry.artifact === a.extension) &&
      a.form !== undefined &&
      (entry.mimeTypes.includes(a.form) || entry.mimeTypes.includes(`${a.form.split("/")[0]}/*`));

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: async (packageName: string) => contextState.manifests.get(packageName) ?? null,
  // The production resolver's project rule (with a project, that project's
  // artifacts; without, the artifacts bound to no project), its kind filter
  // and its override cut (the narrowest scope only).
  resolveCandidates: async (input: {
    slot: Pick<AgentContextSlot, "acceptedArtifactExtensions" | "resolutionMode">;
    projectId: string | undefined;
  }) => {
    const visible = contextState.world
      .filter((a) => input.slot.acceptedArtifactExtensions.some((e) => entryTakes(e, a)))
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
import { createLocalSkillShellTool } from "../../../packages/llm/src/tools/skills";
import { resetAnthropicSkillSyncMap, setAnthropicSkillSyncMap } from "../../../packages/llm/src/tools/anthropic-skill-sync-map";
import { withActorContext } from "../../../packages/llm/src/actor-context";
import type { GenerateInput, LlmMcpServerTool, LlmResponse, LlmTool } from "../../../packages/llm/src/types";
import { forEachRunStep, isModelBridgeApiNode } from "../../../packages/agents/src/validate-oas-runtime-invariants";
import { readArtifactReviewTargetsInput } from "../../../packages/agents/src/artifact-binding";
import { resolveEffectiveAssignedSkills } from "../../../packages/agents/src/effective-assigned-skills";
import { injectedSkillMembers, resolveInjectedSkillSet } from "@cinatra-ai/skills/injection";
import { resolveCanonicalAgentPackageFrom, type AgentIdentityCandidate } from "@cinatra-ai/skills/agent-package-resolver";
import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";
import { readTrustedContextSlots } from "@/lib/scope-assignment/context-slot-manifest.server";
import { __clearContextAllocationGateCache, planAllocationForGate } from "@/lib/artifacts/context-allocation-gate";
import type { ActorContext } from "@/lib/authz/actor-context";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { declaredDependencies, declaredPrefixes, judgeTool, readCoreMcpTools } from "../../../scripts/audit/step-tools-provided-gate.mjs";
import { acceptedExtensionsForSlot, artifactFitsScopeProject, type ScopeAssignmentReadDeps } from "@/lib/scope-assignment/scope-assignment-reads.server";
import { deriveSelectionFromOfferedSet, type OfferedSkill } from "@cinatra-ai/skills/recommendation";
import { readRunSkillChoice } from "@/lib/run-selected-skill-revisions";
import { buildAgentRunInjectionPorts } from "@/app/api/llm-bridge/route";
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
const ASSIGNED: Record<Scope, string> = Object.fromEntries(
  SCOPES.map((s) => [s, `@example/made-up-skill-pack:assigned-at-${s}`]),
) as Record<Scope, string>;
const DEPENDENCY = "@example/made-up-skill-pack:declared-dependency";
/** (c) The skills a person chooses at run start: a recommended chip, a chip below the threshold, one settled through ADJUST. */
const CHOSEN = ["chosen-recommended", "chosen-below-threshold", "chosen-adjusted"].map((s) => `@example/made-up-skill-pack:${s}`);
const NOT_PERMITTED = "@example/made-up-skill-pack:outside-scope";
const CATALOG = [...Object.values(ASSIGNED), DEPENDENCY, ...CHOSEN, NOT_PERMITTED];
const OWN = "@example/made-up-agent-pack:own-skill";
const slugOf = (id: string) => id.split(":")[1]!;
const bodyOf = (id: string) => `BODY-OF-${slugOf(id)}`;
/** (c) The revision the choice pinned, and the later revision the skill was revised to after the choice. */
const pinnedRevOf = (id: string) => `${slugOf(id)}-rev-1`;
const laterRevOf = (id: string) => `${slugOf(id)}-rev-2`;
/** (c) The pinned revision's body; the installed (later) revision's body is `bodyOf`. */
const pinnedBodyOf = (id: string) => `CHOSEN-REVISION-TEXT-${slugOf(id)}`;
/** (c) The reference file a chosen skill names, and its text at a revision. */
const GUIDE = "references/guide.md";
const guideOf = (id: string, rev: string) => `GUIDE-TEXT-${slugOf(id)}-AT-${rev}`;
/** (c) Core's read of the files stored with a revision, over the revision table. */
const readRevisionFiles = (id: string, rev: string) =>
  revisionStore.content.has(`${id}@${rev}`) ? { files: [{ path: GUIDE, bytes: Buffer.from(guideOf(id, rev)) }] } : null;
/** The provider container's upload made from a revision. */
const uploadOf = (rev: string) => `upload-of-${rev}`;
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
  // (c) Each chosen skill was offered at its pinned revision and revised after the choice.
  revisionStore.active.clear();
  revisionStore.content.clear();
  revisionStore.mirror.clear();
  for (const id of [...CHOSEN, NOT_PERMITTED]) {
    revisionStore.content.set(`${id}@${pinnedRevOf(id)}`, `# ${slugOf(id)}\n${pinnedBodyOf(id)}\n`);
    revisionStore.content.set(`${id}@${laterRevOf(id)}`, `# ${slugOf(id)}\n${bodyOf(id)}\n`);
    revisionStore.active.set(id, laterRevOf(id));
    revisionStore.mirror.set(id, pinnedRevOf(id));
  }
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
    // The upload mirror: one upload per skill, bound to the revision it was made from.
    resolve: async (id: string) => {
      if (!CATALOG.includes(id)) return null;
      const rev = revisionStore.mirror.get(id) ?? null;
      return { skillId: `skill_${slugOf(id)}`, version: rev ? uploadOf(rev) : "1", catalogSkillId: id, revisionId: rev };
    },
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
/** Core's MCP tool for reading a bound context ref. */
const CONTEXT_READ_TOOL = "artifact_representation_get";
/** Every name a built-in has for the model. */
const builtinNames = [...new Set(Object.values(BUILTIN_TOOL_MODEL_FACING_NAMES).flat())];
const registrations = {
  ...Object.fromEntries(builtinNames.map((name) => [name, { annotations: { readOnlyHint: true } }])),
  [CONTEXT_READ_TOOL]: { annotations: { readOnlyHint: true } },
  [UNLISTED_ACTION]: { annotations: { readOnlyHint: false } },
};
const mcpServer = (serverLabel: string, allowedTools: string[] | null): LlmMcpServerTool => ({
  type: "mcp", serverLabel, serverUrl: `https://${serverLabel}.example.invalid/api/mcp`, allowedTools,
});
const own = mcpServer("cinatra", Object.keys(registrations));
const sharedNames = [CONTEXT_READ_TOOL, "skill_file_read", "bash", "container_skills", "web_search", "sandbox_execute"];
const connectors = [mcpServer("records", sharedNames), mcpServer("records-all", null)];
const outside = [mcpServer("archive", sharedNames), mcpServer("archive-all", null)];
const otherServers = [...connectors, ...outside];

async function modelPolicy(source: string, stepId: string, served: Served) {
  const { readTrustedOptionalModelStep } = await import("../../../packages/agents/src/agent-run-serde");
  if (!readTrustedOptionalModelStep(source, stepId)) return { kind: "undeclared" } as const;
  const { isMarkedReadOnly } = await import("../../../packages/mcp-server/src/delegated-chat-tool-policy");
  const { READ_ONLY_STEP_BUILTIN_TOOLS, withoutBuiltinToolNames } = await import("../../../packages/llm/src/index");
  const reads = Object.entries(registrations)
    .filter(([name, config]) => served(name) && isMarkedReadOnly(config))
    .map(([name]) => name);
  const tools = withoutBuiltinToolNames(reads);
  return { kind: "declared", tools, builtinTools: READ_ONLY_STEP_BUILTIN_TOOLS, ownServer: (server: LlmMcpServerTool) => server === own } as const;
}

type SkillReader = { execute: (action: { commands: string[] }) => Promise<Array<{ stdout: string }>> };
/**
 * Whether a recorded provider call carries a skill with the given body: as text, in a skill reader
 * (its SKILL.md read returns the body), or in the container skills tool (the upload named, when one is).
 */
async function skillReached(call: GenerateInput, id: string, body: string = bodyOf(id), upload?: string): Promise<boolean> {
  if ((call.system ?? "").includes(body)) return true;
  for (const t of (call.tools ?? []) as LlmTool[]) {
    const skills = (t as { skills?: Array<{ id?: string; name?: string; slug?: string; catalogSkillId?: string; version?: string }> }).skills;
    if (!Array.isArray(skills)) continue;
    if (t.type === "shell" && skills.some((s) => s.id === id || s.name === slugOf(id) || s.slug === slugOf(id))) {
      const [read] = await (t as unknown as SkillReader).execute({ commands: [`cat /skills/${slugOf(id)}/SKILL.md`] });
      if (read?.stdout.includes(body)) return true;
    }
    if (t.type === "container_skills" && skills.some((s) => s.catalogSkillId === id && (upload === undefined || s.version === upload))) return true;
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

/** Every occurrence, also when child flows reuse an id. */
function modelSteps(flow: unknown) {
  const steps: Array<{ id: string; node: Record<string, unknown> }> = [];
  forEachRunStep(flow, ({ node, id }) => {
    if (id !== null && isModelBridgeApiNode(node)) steps.push({ id, node });
  });
  return steps;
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
    const agentId = typeof raw === "string" ? raw.trim() : "";
    const result = resolveCanonicalAgentPackageFrom(agentId, installed);
    if (result.ok) continue;
    if (result.reason === "unknown") {
      const deferred = resolveCanonicalAgentPackageFrom(agentId, unread);
      const packs = deferred.ok ? [deferred.packageName] : deferred.matches;
      if (packs?.length) {
        notRead.push(`${name}: ${FLOW_REL} ${id}: agent_id ${agentId}, packs not read: ${packs.join(", ")}`);
        continue;
      }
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

async function chosenInjectedSet(cleared = false) {
  const runId = "run-1";
  const agentId = "made-up-agent";
  const rows = [
    ...chosenSelectionRows(),
    { skillId: NOT_PERMITTED, skillRevisionId: pinnedRevOf(NOT_PERMITTED), selectionSource: "recommended_confirmed" },
  ];
  vi.mocked(readRunSkillChoice).mockReturnValueOnce(cleared ? { kind: "none" } : {
    kind: "selected",
    selections: rows.map((row, i) => ({ ...row, id: `selection-${i}`, runId, selectedAt: "2026-12-20T00:00:00Z" })),
  });
  return resolveInjectedSkillSet(
    { kind: "agent-run", agentId, runId, userId: USER },
    buildAgentRunInjectionPorts({
      run: { id: runId, runBy: USER, orgId: ORG, assignmentScopeSnapshot: SNAPSHOT },
      agentId,
      declaredDependencySkillIds: [DEPENDENCY],
      resolveAssignedSkillIds: async () => [...assignedSkillIds(), ...CHOSEN],
    }),
  );
}

let chosenSetCache: ReturnType<typeof chosenInjectedSet> | undefined;
const chosenSetPromise = () => (chosenSetCache ??= chosenInjectedSet());

/**
 * What a skill check delivers and expects: (a) the assigned skills with their installed body, (c) the skills
 * chosen at run start with the body (and container upload) of the revision the choice pinned.
 */
type SkillSetting = {
  label: string;
  expected: readonly string[];
  injected: () => ReturnType<typeof injectedSet>;
  body: (id: string) => string;
  upload?: (id: string) => string;
};
const ASSIGNED_SETTING: SkillSetting = { label: "assigned", expected: Object.values(ASSIGNED), injected: injectedSetPromise, body: bodyOf };
const CHOSEN_SETTING: SkillSetting = {
  label: "chosen at run start",
  expected: CHOSEN,
  injected: chosenSetPromise,
  body: pinnedBodyOf,
  upload: (id) => uploadOf(pinnedRevOf(id)),
};

/** (c) One model call of the chosen set (or the given set) on a provider, with no step tool list. */
async function runChosen(
  provider: (typeof WAYS)[number]["provider"],
  set: () => ReturnType<typeof chosenInjectedSet> = chosenSetPromise,
): Promise<GenerateInput | undefined> {
  captured = undefined;
  const injectedSkills = await set();
  await withActorContext(actor, () =>
    runSkillAwareDeterministicLlmTask({
      provider,
      system: "BASE",
      user: "u",
      injectedSkills,
      readSkillRevisionFiles: readRevisionFiles,
    } as never),
  );
  return captured;
}

/** Findings of (a) or (c) for one agent: each model step and delivery way on which a skill of the setting does not arrive. */
async function skillFindings(
  name: string,
  flow: unknown,
  served: Served,
  setting: SkillSetting = ASSIGNED_SETTING,
): Promise<{ findings: string[]; steps: number; optionalSteps: string[] }> {
  const findings: string[] = [];
  const optionalSteps: string[] = [];
  if (name === MADE_UP) {
    vi.stubEnv("CINATRA_EXECUTION_PLANE_ROLLOUT", "on");
    vi.stubEnv("EXECUTION_BROKER_SECRET", "broker-secret-under-test-0123456789abcdef");
  }
  const steps = modelSteps(flow).map(({ id }) => id);
  const source = JSON.stringify(flow);
  for (const stepId of steps) {
    let policy: Awaited<ReturnType<typeof modelPolicy>>;
    try {
      policy = await modelPolicy(source, stepId, served);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      findings.push(`${name}: ${FLOW_REL} ${stepId}: the run cannot read the step's tool limit (${reason}), so no ${setting.label} skill reaches it`);
      continue;
    }
    if (policy.kind === "declared") optionalSteps.push(stepId);
    for (const { provider, way } of WAYS) {
      captured = undefined;
      const injectedSkills = await setting.injected();
      await withActorContext(actor, () =>
        runSkillAwareDeterministicLlmTask({
          provider,
          system: "BASE",
          user: "u",
          injectedSkills,
          readSkillRevisionFiles: readRevisionFiles,
          ...(name === MADE_UP ? {
            extraTools: [ownMount(), { type: "web_search" }],
            declaredToolboxIds: ["cinatra-mcp", ...otherServers.map((s) => s.serverLabel)],
            cinatraMcpToolOverride: async () => own,
            executionSession: { orgId: ORG, userId: USER, surface: "skill_task" },
            executionExecutor: vi.fn(),
          } : { extraTools: [ownMount(), own] }),
          stepToolPolicy: policy,
        } as never),
      );
      const call = captured as GenerateInput | undefined;
      if (name === MADE_UP && call) {
        const tools = call.tools ?? [];
        const servers = policy.kind === "declared" ? [{ ...own, allowedTools: [CONTEXT_READ_TOOL] }] : [own, ...otherServers];
        expect(tools.filter((t) => t.type === "mcp")).toEqual(provider === "gemini" ? [] : servers);
        const kinds = tools.map((t) => t.type);
        expect(kinds).toContain("web_search");
        // What runs code or touches files stays out of an optional step, and the step is not told that it has it.
        const optional = policy.kind === "declared";
        expect(kinds.includes("sandbox_execution")).toBe(!optional);
        expect((call.system ?? "").includes("sandbox_execute")).toBe(!optional);
        if (provider === "openai") expect(kinds).toContain("shell");
        expect(kinds.includes("container_skills")).toBe(!optional && way === "provider container");
      }
      const lost: string[] = [];
      for (const id of setting.expected) {
        if (!call || !(await skillReached(call, id, setting.body(id), setting.upload?.(id)))) lost.push(id);
      }
      if (lost.length > 0) {
        findings.push(`${name}: ${FLOW_REL} ${stepId}: on the ${way} way the ${setting.label} skill(s) ${lost.map(slugOf).join(", ")} do not reach the step`);
      }
    }
  }
  return { findings, steps: steps.length, optionalSteps };
}

// --- (b) the assigned context reaches its slot -----------------------------
const PLACEMENTS = ["bound to no project", "bound to the run's project"] as const;
/** The project of the scope a person assigns at: a project page's own project, else none. */
const scopeProject = (scope: Scope) => (scope === "project" ? PROJECT : null);
/** The production resolver's tier (deriveSourceScope, src/lib/artifacts/context-resolver.ts): a
 *  project-bound artifact is a project artifact; an unbound one is its owner's, here the workspace's. */
const sourceScopeOf = (projectId: string | null): Scope => (projectId ? "project" : "workspace");
/** The kinds of artifact an entry takes: the package it names, or one kind for each of its file forms. */
const kindsOfEntry = (entry: AgentContextSlotEntry): Kind[] =>
  typeof entry === "string"
    ? [{ extension: entry }]
    : entry.mimeTypes.map((form) => ({ extension: entry.artifact ?? "@example/made-up-file-artifact", form: form.replace("/*", "/made-up") }));
const kindsOf = (slot: AgentContextSlot): Kind[] => slot.acceptedArtifactExtensions.flatMap(kindsOfEntry);
/** The kinds a person can assign for a scope today: the scope page lists by package, so it offers nothing
 *  for an entry with a file form yet (cinatra#7743). Asked of the page's own function. */
const assignableKindsOf = async (slot: AgentContextSlot): Promise<Kind[]> =>
  (await acceptedExtensionsForSlot(slot, { expandAcceptedExtensions: async (named: string[]) => named } as unknown as ScopeAssignmentReadDeps))
    .map((extension) => ({ extension }));
const kindText = (kind: Kind) => (kind.form ? `${kind.extension} as ${kind.form}` : kind.extension);
/** The kind a slot is read with in run `t` (a slot with fewer kinds repeats its kinds, its findings are read once). */
const kindOfRun = (kinds: Kind[], t: number) => kinds[t % kinds.length]!;
/** How many runs cover every kind of every slot: the most kinds any one slot takes. */
const kindRunsOf = (kinds: Kind[][]) => Math.max(1, ...kinds.map((k) => k.length));
/** Findings of (b) for one agent: each offered slot, assignable kind and scope whose run allocation lacks the assigned artifact.
 *  `notAssignable` counts the kinds the slots take and the scope page does not offer yet; (d) reads those of a slot that asks a person. */
async function contextFindings(name: string, flow: unknown): Promise<{ findings: string[]; slots: number; cases: number; notAssignable: number }> {
  const findings: string[] = [];
  let cases = 0;
  contextState.manifests.set(name, flow);
  const offered = await readTrustedContextSlots(name, { readInstalledOas: async () => flow as Record<string, unknown> });
  if (!offered.ok) return { findings: [`${name}: the screen cannot read the agent's slots (${offered.reason})`], slots: 0, cases: 0, notAssignable: 0 };
  const all = await Promise.all(offered.slots.map(async (slot) => ({ slot, kinds: await assignableKindsOf(slot) })));
  const notAssignable = all.reduce((n, { slot, kinds }) => n + kindsOf(slot).length - kinds.length, 0);
  const assignable = all.filter(({ kinds }) => kinds.length > 0);
  for (let t = 0; t < kindRunsOf(assignable.map(({ kinds }) => kinds)); t++) for (const scope of SCOPES) for (const placement of PLACEMENTS) {
    const artifactProject = placement === "bound to the run's project" ? PROJECT : null;
    // The screen and the write path refuse a project's artifact at a broader scope.
    if (!artifactFitsScopeProject(artifactProject, scopeProject(scope))) continue;
    const assignedId = (slotId: string) => `assigned-${slotId}-at-${scope}`;
    contextState.stored = assignable.map(({ slot }) => ({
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
    // assignment first. Run `t` uses the `t`-th assignable kind of each slot.
    contextState.world = assignable.flatMap(({ slot, kinds }) => [
      {
        id: assignedId(slot.slotId),
        ...kindOfRun(kinds, t),
        sourceScope: sourceScopeOf(artifactProject),
        projectId: artifactProject,
      },
      { id: `discovered-${slot.slotId}`, ...kindOfRun(kinds, t), sourceScope: "project" as const, projectId: PROJECT },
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
    for (const { slot, kinds } of assignable) {
      if (t >= kinds.length) continue;
      cases += 1;
      const refs = allocation.slots.find((s) => s.slotId === slot.slotId)?.refs ?? [];
      if (!refs.some((r) => r.artifactId === assignedId(slot.slotId))) {
        findings.push(`${name}: slot ${slot.slotId}: a ${kindText(kindOfRun(kinds, t))} context (${placement}) assigned at the ${scope} scope does not reach the run's slot`);
      }
    }
  }
  contextState.manifests.delete(name);
  return { findings, slots: offered.slots.length, cases, notAssignable };
}

// --- (d) the context a person selects for a run reaches the run ------------
type Ref = { artifactId: string; representationRevisionId: string; semanticAssertionId: string };
const refKey = (r: Ref) => `${r.artifactId}|${r.representationRevisionId}|${r.semanticAssertionId}`;
const RUN_ID = "run-selects";
const post = (body: unknown) =>
  new Request("https://made-up.example.invalid/api/context", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** The artifacts in a person's reach for a slot: enough of each kind in play to fill the slot's maximum and one over. */
const reachFor = (slot: { maxItems?: unknown; resolutionMode: string }) =>
  slot.resolutionMode === "override" ? 2 : typeof slot.maxItems === "number" ? slot.maxItems + 1 : 4;

/**
 * Findings of (d) for one agent: each choice a person can make on a slot's screen that does not reach the run as made.
 * The check runs for each kind each slot takes, a package or a file form (that kind alone in reach) and, for a slot
 * that takes several kinds, once with all its kinds in reach.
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
  const kindRuns = kindRunsOf(offered.slots.map(kindsOf));
  // Run `t` < kindRuns: the t-th kind of each slot alone; the last run (only when a slot takes several kinds): all kinds.
  const runs = kindRuns + (kindRuns > 1 ? 1 : 0);
  for (let t = 0; t < runs; t++) {
    const all = t === kindRuns;
    const inReach = (slot: AgentContextSlot) => (all ? kindsOf(slot) : [kindOfRun(kindsOf(slot), t)]);
    // Nothing assigned; in the run's project, for each slot, artifacts of the kinds in play for the person to choose from.
    contextState.stored = [];
    const reach = Math.max(1, ...offered.slots.map(reachFor));
    contextState.world = [...new Map(offered.slots.flatMap(inReach).map((kind) => [kindText(kind), kind]))].flatMap(([text, kind]) =>
      Array.from({ length: reach }, (_, i) => ({ id: `in-project-${text}-${i + 1}`, ...kind, sourceScope: "project" as const, projectId: PROJECT })),
    );
    for (const slot of offered.slots) {
      if (slot.selectionMode !== "interactive") continue;
      // The all-kinds run is for a slot with several kinds; a slot with fewer kinds than run `t` was read in its own runs.
      if (all ? kindsOf(slot).length < 2 : t >= kindsOf(slot).length) continue;
      askedSlots.add(slot.slotId);
      const kind = inReach(slot).map(kindText).join(" + ");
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
/** The tool through which a model step reads a picked item, and the content of the one item here. */
const PICKED_ITEM_TOOL = "context_read";
const PICKED_CONTENT = "The words inside the picked item.";
vi.mock("@/lib/artifacts/context-item-read", () => ({
  describePickedContextItems: async () => [{ item: "c1", title: "A picked item", type: "Note", mime: "text/markdown" }],
  readPickedContextItem: async ({ item }: { item: string }) => ({ status: "text", item, text: PICKED_CONTENT, start: 0, end: 33, total: 33, next: null }),
}));
type CoreTools = { tools: LlmTool[]; system: string } | undefined;
/** What the bridge gives a step; an older product has no such module. */
const productContextTools = async (): Promise<CoreTools> => {
  const file = "@/lib/artifacts/context-item-tool";
  const product = (await import(/* @vite-ignore */ file).catch(() => null)) as { contextItemsForModelStep: (runId: string) => Promise<CoreTools> } | null;
  return product?.contextItemsForModelStep("run");
};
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
/** Why the context does not reach the model with a recorded provider call, or null when it does. */
async function contextGap(call: GenerateInput | undefined): Promise<string | null> {
  const tool = ((call?.tools ?? []) as LlmTool[]).find((t) => "name" in t && t.name === PICKED_ITEM_TOOL) as
    | { execute: (args: Record<string, unknown>) => Promise<unknown> }
    | undefined;
  if (!call || !tool) return `the step is not offered ${PICKED_ITEM_TOOL}`;
  if (!JSON.stringify(await tool.execute({ item: "c1" })).includes(PICKED_CONTENT)) return `${PICKED_ITEM_TOOL} returns no content`;
  if (!call.system?.includes("A picked item")) return "the step is not told which items were picked";
  return call.system.includes(PICKED_CONTENT) ? "the content stands in the request before the step asks for it" : null;
}

/** Findings of (f) for one agent: each consuming model step and provider way on which the bound context cannot be read. */
async function contextStepFindings(
  name: string,
  flow: unknown,
  served: Served,
  contextTools: () => Promise<CoreTools> = productContextTools,
): Promise<{ findings: string[]; steps: number }> {
  const findings: string[] = [];
  const steps = contextConsumerSteps(flow);
  const source = JSON.stringify(flow);
  for (const { id: stepId, slots } of steps) {
    const what = `the context bound to ${slots.join(", ")}`;
    let policy: Awaited<ReturnType<typeof modelPolicy>>;
    try {
      policy = await modelPolicy(source, stepId, served);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      findings.push(`${name}: ${FLOW_REL} ${stepId}: the run cannot read the step's tool limit (${reason}), so ${what} does not reach it`);
      continue;
    }
    for (const { provider, way } of WAYS) {
      captured = undefined;
      const injectedSkills = await injectedSetPromise();
      const coreTools = await contextTools();
      await withActorContext(actor, () =>
        runSkillAwareDeterministicLlmTask({
          provider,
          system: "BASE",
          user: "u",
          injectedSkills,
          // Given to every way, so only the policy decides here.
          extraTools: [own],
          stepToolPolicy: policy as never,
          coreTools,
        } as never),
      );
      const gap = await contextGap(captured as GenerateInput | undefined);
      if (gap) findings.push(`${name}: ${FLOW_REL} ${stepId}: on the ${way} way ${gap}, so ${what} does not reach the step`);
    }
  }
  return { findings, steps: steps.length };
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
const madeUpServed = (name: string) => Object.hasOwn(registrations, name);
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
const outsideOptionalSteps = () => flowOf([...SKILL_STEP_LISTS.map(([id, tools]) => modelStep(id, tools)), modelStep("refused-form", ["Made Up Tool"])]);
/** Model steps inside an optional step: the offer ignores every list. */
const insideOptionalSteps = () => flowOf(SKILL_STEP_LISTS.map(([id, tools]) => asOptionalStep(modelStep(id, tools))));
/** The connector shares a name with the built-in skill delivery tool. */
const collisionStep = () => flowOf([asOptionalStep(modelStep("collision", ["container_skills"]))]);
/** A nested flow that holds one model step, as a FlowNode of the parent flow. */
const partOf = (id: string, step: Record<string, unknown>) => ({ component_type: "FlowNode", id, name: id, subflow: { ...flowOf([step]), id: `${id}-flow` } });
/** One step id, optional in one nested flow and ordinary in the other. */
const sharedIdCollision = () =>
  flowOf([
    partOf("optional-part", asOptionalStep(modelStep("collision"))),
    partOf("plain-part", modelStep("collision")),
  ]);

describe("made-up agents: a declaration that keeps the setting passes, one that cancels it fails", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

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
    const r = await skillFindings(MADE_UP, outsideOptionalSteps(), madeUpServed);
    expect(r.steps).toBe(6);
    expect(r.optionalSteps).toEqual([]);
    expect(r.findings).toEqual([]);
  }, 120_000);

  it("(a) inside an optional step an assigned skill reaches a model step whatever it lists", async () => {
    const r = await skillFindings(MADE_UP, insideOptionalSteps(), madeUpServed);
    expect(r.steps).toBe(5);
    expect(r.optionalSteps).toHaveLength(5);
    expect(r.findings).toEqual([]);
  }, 120_000);

  it("(a) only Cinatra keeps a shared read and the assigned skill stays available", async () => {
    const r = await skillFindings(MADE_UP, collisionStep(), madeUpServed);
    expect(r.optionalSteps).toEqual(["collision"]);
    expect(r.findings).toEqual([]);
  }, 60_000);

  it("a flow whose optional and ordinary model step share an id does not compile", async () => {
    const { checkOptionalSteps } = await import("../../../packages/agents/src/validate-oas-runtime-invariants");
    expect(checkOptionalSteps(sharedIdCollision(), undefined)).toEqual({ ok: false, error: expect.stringMatching(/^OPTIONAL_STEP_ID: step "collision" is optional in flow "optional-part-flow" and ordinary in flow "plain-part-flow"/) });
  });

  it("(b) a wrong slot list is a finding, not an agent without slots (cinatra#7743)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await contextFindings(MADE_UP, flowOf([], [slotOf("voice", [], "override")]));
    log.mockRestore();
    expect(r).toEqual({ findings: [`${MADE_UP}: the screen cannot read the agent's slots (manifest-unreadable)`], slots: 0, cases: 0, notAssignable: 0 });
  });

  it("(b) (d) a slot for file forms: an item of every form that the search offers can be chosen for a run, and a person can assign only the kinds the scope page offers (cinatra#7743)", async () => {
    const VOICE = "@example/made-up-voice-artifact";
    const entries = [VOICE, { mimeTypes: ["application/pdf", "image/*"] }, { artifact: "@example/made-up-notes-artifact", mimeTypes: ["text/markdown"] }];
    const pool = { ...slotOf("pool", [], "accumulate", 1), acceptedArtifactExtensions: entries, selectionMode: "interactive" };
    const pdfs = { ...slotOf("pdfs", [], "override", 1), acceptedArtifactExtensions: [{ mimeTypes: ["application/pdf"] }], selectionMode: "interactive" };
    // Only the package named whole is assignable, at the six (scope, placement) pairs the screen allows.
    expect(await contextFindings(MADE_UP, flowOf([], [pool]))).toEqual({ findings: [], slots: 1, cases: 6, notAssignable: 3 });
    expect(await contextFindings(MADE_UP, flowOf([], [pdfs]))).toEqual({ findings: [], slots: 1, cases: 0, notAssignable: 1 });
    // Four kinds alone and once together, each with the empty choice and one ref; the PDF slot, its one form alone.
    expect(await selectionFindings(MADE_UP, flowOf([], [pool]))).toEqual({ findings: [], slots: 1, choices: 5 * 2 });
    expect(await selectionFindings(MADE_UP, flowOf([], [pdfs]))).toEqual({ findings: [], slots: 1, choices: 2 });
  });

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

  it("(b) two slots of one kind, the first accumulating: the context assigned to the second reaches the second", async () => {
    // Each slot has a project-bound assignment at the project scope, so the resolver finds the
    // second slot's assignment for the first slot too, as a project artifact like any other.
    const flow = flowOf([], [
      slotOf("first", "@example/made-up-notes-artifact", "accumulate", 2),
      slotOf("second", "@example/made-up-notes-artifact", "override"),
    ]);
    const r = await contextFindings(MADE_UP, flow);
    expect(r.cases).toBe(2 * 6);
    expect(r.findings).toEqual([]);
  });

  // red-first-pin: (c) outside an optional step a skill chosen at run start reaches a model step whatever it lists
  it("(c) outside an optional step a skill chosen at run start reaches a model step whatever it lists", async () => {
    const r = await skillFindings(MADE_UP, outsideOptionalSteps(), madeUpServed, CHOSEN_SETTING);
    expect(r.steps).toBe(6);
    expect(r.findings).toEqual([]);
  }, 120_000);

  it("(c) inside an optional step a skill chosen at run start reaches a model step whatever it lists", async () => {
    const r = await skillFindings(MADE_UP, insideOptionalSteps(), madeUpServed, CHOSEN_SETTING);
    expect(r.steps).toBe(5);
    expect(r.findings).toEqual([]);
  }, 120_000);

  it("(c) the chosen set replaces the computed assignment and survives a connector sharing a built-in name", async () => {
    const set = await chosenSetPromise();
    const ids = JSON.stringify(set);
    for (const id of CHOSEN) expect(ids).toContain(id);
    expect(ids).not.toContain(NOT_PERMITTED);
    for (const id of Object.values(ASSIGNED)) expect(ids).not.toContain(id);
    // Each chosen member carries the revision the person's choice pinned; every way delivers that revision's body.
    const members = injectedSkillMembers(set).filter((m) => CHOSEN.includes(m.skillId));
    expect(members.map((m) => [m.skillId, m.revisionId])).toEqual(CHOSEN.map((id) => [id, pinnedRevOf(id)]));
    const r = await skillFindings(MADE_UP, collisionStep(), madeUpServed, CHOSEN_SETTING);
    expect(r.optionalSteps).toEqual(["collision"]);
    expect(r.findings).toEqual([]);
  }, 60_000);

  it("(c) every box cleared: no offered skill reaches the step", async () => {
    const set = await chosenInjectedSet(true);
    expect(injectedSkillMembers(set).map((member) => member.skillId)).toEqual([DEPENDENCY]);
    for (const { provider, way } of WAYS) {
      const call = await runChosen(provider, async () => set);
      expect(call, way).toBeDefined();
      for (const id of Object.values(ASSIGNED)) expect(await skillReached(call!, id), way).toBe(false);
      for (const id of CHOSEN) {
        expect(await skillReached(call!, id, pinnedBodyOf(id), uploadOf(pinnedRevOf(id))), way).toBe(false);
      }
    }
  });

  it("(c) a chosen skill revised after the run-start choice reaches the step with its pinned revision's body, on every way", async () => {
    // The choice pinned the revision offered then; the skill's head has since moved to a later revision.
    expect(chosenSelectionRows().map((r) => [r.skillId, r.skillRevisionId])).toEqual(CHOSEN.map((id) => [id, pinnedRevOf(id)]));
    for (const id of CHOSEN) expect(revisionStore.active.get(id)).toBe(laterRevOf(id));
    for (const { provider, way } of WAYS) {
      const call = await runChosen(provider);
      expect(call, way).toBeDefined();
      expect(await skillReached(call!, NOT_PERMITTED, pinnedBodyOf(NOT_PERMITTED)), way).toBe(false);
      expect(await skillReached(call!, NOT_PERMITTED), way).toBe(false);
      for (const id of CHOSEN) {
        expect(await skillReached(call!, id, pinnedBodyOf(id), uploadOf(pinnedRevOf(id))), `${way}: ${slugOf(id)} at the pinned revision`).toBe(true);
        expect(await skillReached(call!, id, bodyOf(id), uploadOf(laterRevOf(id))), `${way}: ${slugOf(id)} at the later revision`).toBe(false);
      }
    }
  });

  it("(c) a chosen skill revised after the run-start choice brings its pinned revision's reference file, not the one on disk", async () => {
    const id = CHOSEN[0]!;
    revisionStore.content.set(`${id}@${pinnedRevOf(id)}`, `# ${slugOf(id)}\n${pinnedBodyOf(id)}\nRead \`${GUIDE}\`.\n`);
    mkdirSync(path.join(dirOf(id), "references"), { recursive: true });
    writeFileSync(path.join(dirOf(id), GUIDE), guideOf(id, laterRevOf(id)), "utf8");
    const asText = await runChosen("gemini");
    expect(asText!.system).toContain(guideOf(id, pinnedRevOf(id)));
    expect(asText!.system).not.toContain(guideOf(id, laterRevOf(id)));
    const reader = ((await runChosen("openai"))!.tools as LlmTool[]).find((t) => t.type === "shell") as unknown as SkillReader;
    const [read] = await reader.execute({ commands: [`cat /skills/${slugOf(id)}/${GUIDE}`] });
    expect(read!.stdout).toBe(guideOf(id, pinnedRevOf(id)));
  });

  it("(c) a pinned revision that cannot be read fails the step on every way instead of delivering the later revision", async () => {
    const id = CHOSEN[0]!;
    revisionStore.content.set(`${id}@${pinnedRevOf(id)}`, null);
    for (const provider of ["gemini", "openai"] as const) {
      await expect(runChosen(provider)).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
      expect(captured, provider).toBeUndefined();
    }
    revisionStore.content.delete(`${id}@${pinnedRevOf(id)}`);
    await expect(runChosen("gemini")).rejects.toThrow("holds no such revision");
    // The container's mirror holds only the upload of the later revision.
    revisionStore.mirror.set(id, laterRevOf(id));
    await expect(runChosen("anthropic")).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
    expect(captured).toBeUndefined();
  });

  it("(c) a chosen revision that is the active one (a rollback) is delivered from the revision store, not the disk projection, on every way", async () => {
    // A rollback made the pinned revision active again; the installed skill on disk still holds the later text.
    for (const id of CHOSEN) revisionStore.active.set(id, pinnedRevOf(id));
    for (const { provider, way } of WAYS) {
      const call = await runChosen(provider);
      expect(call, way).toBeDefined();
      for (const id of CHOSEN) {
        expect(await skillReached(call!, id, pinnedBodyOf(id), uploadOf(pinnedRevOf(id))), `${way}: ${slugOf(id)} at the active pinned revision`).toBe(true);
        expect(await skillReached(call!, id, bodyOf(id), uploadOf(laterRevOf(id))), `${way}: ${slugOf(id)} from the disk`).toBe(false);
      }
    }
  });

  it("(c) the provider container refuses an upload of another revision, or one that records none, whether the pin is active or earlier", async () => {
    const id = CHOSEN[0]!;
    for (const active of [pinnedRevOf(id), laterRevOf(id)]) {
      revisionStore.active.set(id, active);
      revisionStore.mirror.set(id, laterRevOf(id));
      await expect(runChosen("anthropic"), `active ${active}: upload of another revision`).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
      expect(captured).toBeUndefined();
      // A legacy mirror row that records no revision.
      revisionStore.mirror.delete(id);
      await expect(runChosen("anthropic"), `active ${active}: upload without a revision`).rejects.toThrow(`pinned to revision "${pinnedRevOf(id)}"`);
      expect(captured).toBeUndefined();
      revisionStore.mirror.set(id, pinnedRevOf(id));
      expect(await runChosen("anthropic"), `active ${active}: upload of the pinned revision`).toBeDefined();
    }
  });

  it("(c) a skill that is both a declared dependency and chosen at run start is delivered at the chosen revision, on every way", async () => {
    const id = CHOSEN[0]!;
    const both = () =>
      resolveInjectedSkillSet(
        { kind: "agent-run", agentId: "made-up-agent", runId: "run-2", userId: USER },
        {
          authorizeAgentRun: async () => ({ ok: true, runOwnerUserId: USER }),
          resolveDeclaredDependencySkills: async () => [{ skillId: id }],
          resolveRunRecommendedSkills: async () => [{ skillId: id, revisionId: pinnedRevOf(id) }],
          resolvePersonalDelta: async () => null,
        } as never,
      );
    const members = injectedSkillMembers(await both());
    expect(members.map((m) => [m.skillId, m.rank, m.revisionId])).toEqual([[id, "declared_dependency", pinnedRevOf(id)]]);
    for (const { provider, way } of WAYS) {
      const call = await runChosen(provider, both);
      expect(call, way).toBeDefined();
      expect(await skillReached(call!, id, pinnedBodyOf(id), uploadOf(pinnedRevOf(id))), `${way}: at the chosen revision`).toBe(true);
      expect(await skillReached(call!, id, bodyOf(id), uploadOf(laterRevOf(id))), `${way}: at the later revision`).toBe(false);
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
  const CONTEXT_SERVED = new Set(["made_up_records_list", "made_up_post_publish"]);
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

  it("(f) outside an optional step the bound context reaches a consuming step whatever it lists", async () => {
    const flow = flowOf(
      [
        modelStep("not-a-consumer", []),
        consumerStep("no-list"),
        consumerStep("empty-list", []),
        consumerStep("data-tools", ["made_up_records_list"]),
        consumerStep("publishing", ["made_up_post_publish"]),
        consumerStep("two-tools", ["made_up_records_list", "made_up_post_publish"]),
      ],
      [NOTES_SLOT],
    );
    expect(contextConsumerSteps(flow).map((s) => s.id)).toEqual(["data-tools", "empty-list", "no-list", "publishing", "two-tools"]);
    const r = await contextStepFindings(MADE_UP, flow, (t) => CONTEXT_SERVED.has(t));
    expect(r.steps).toBe(5);
    expect(r.findings).toEqual([]);
  }, 60_000);

  it("(f) inside an optional step the bound context reaches a consuming step whatever it lists", async () => {
    const flow = flowOf(
      [
        optionalConsumerStep("optional-no-list"),
        optionalConsumerStep("optional-empty-list", []),
        optionalConsumerStep("optional-data-tools", ["made_up_records_list"]),
      ],
      [NOTES_SLOT],
    );
    const r = await contextStepFindings(MADE_UP, flow, (t) => CONTEXT_SERVED.has(t));
    expect(r.steps).toBe(3);
    expect(r.findings).toEqual([]);
  }, 60_000);

  it("(f) a tool that returns no content does not bring the context to the step", async () => {
    const aboutTheFile = async (): Promise<CoreTools> => ({
      system: "A picked item",
      tools: [{ name: PICKED_ITEM_TOOL, description: "d", parameters: { type: "object" }, execute: async () => ({ item: "c1", mime: "text/markdown", sizeBytes: 33 }) }],
    });
    const r = await contextStepFindings(MADE_UP, flowOf([consumerStep("no-list")], [NOTES_SLOT]), () => false, aboutTheFile);
    expect(r.findings).toEqual(
      WAYS.map(({ way }) => `${MADE_UP}: ${FLOW_REL} no-list: on the ${way} way ${PICKED_ITEM_TOOL} returns no content, so the context bound to notes does not reach the step`),
    );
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
function readPinnedAgents(): { agents: PinnedAgent[]; notRead: string[]; configOnly: ConfigOnlyAgent[] } {
  expect(existsSync(path.join(REPO_ROOT, "extensions")), "run `node scripts/ci/sync-dev-extensions.mjs --pinned` first").toBe(true);
  const required = new Set<string>(
    (JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")).packages ?? []).map(
      (p: { packageName: string }) => p.packageName,
    ),
  );
  const agents: PinnedAgent[] = [];
  const notRead: string[] = [];
  const configOnly: ConfigOnlyAgent[] = [];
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
  return { agents, notRead, configOnly };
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
    let optionalCount = 0;
    for (const { name, flow, served } of fleet.agents) {
      const r = await skillFindings(name, flow, served);
      findings.push(...r.findings);
      steps += r.steps;
      optionalCount += r.optionalSteps.length;
    }
    console.info(`[lifecycle-settings] (a) ${fleet.agents.length} pinned agents, ${steps} model steps (${optionalCount} inside optional steps), ${WAYS.length} delivery ways each`);
    // Refuse to pass vacuously: with every pinned pack read, the fleet has model steps.
    if (fleet.notRead.length === 0) expect(steps).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);

  it("(b) a context assigned for a slot at any scope reaches that slot of every pinned agent's runs", async () => {
    const findings: string[] = [];
    let slots = 0;
    let notAssignable = 0;
    for (const { name, flow } of fleet.agents) {
      const r = await contextFindings(name, flow);
      findings.push(...r.findings);
      slots += r.slots;
      notAssignable += r.notAssignable;
    }
    console.info(
      `[lifecycle-settings] (b) ${slots} offered slots, ${SCOPES.length} scopes, ${PLACEMENTS.length} placements each; ` +
        `${notAssignable} file forms the scope page does not offer yet`,
    );
    // Refuse to pass vacuously: with every pinned pack read, the fleet declares slots.
    if (fleet.notRead.length === 0) expect(slots).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);

  it("(c) the skills chosen at run start reach every model step of every pinned agent, on every delivery way", async () => {
    const findings: string[] = [];
    let steps = 0;
    let optionalCount = 0;
    for (const { name, flow, served } of fleet.agents) {
      const r = await skillFindings(name, flow, served, CHOSEN_SETTING);
      findings.push(...r.findings);
      steps += r.steps;
      optionalCount += r.optionalSteps.length;
    }
    console.info(`[lifecycle-settings] (c) ${fleet.agents.length} pinned agents, ${steps} model steps (${optionalCount} inside optional steps), ${WAYS.length} delivery ways each`);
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
