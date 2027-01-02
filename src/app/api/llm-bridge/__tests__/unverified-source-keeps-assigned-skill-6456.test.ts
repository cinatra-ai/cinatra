/**
 * cinatra#6456: skills always reach the step; its tool list governs actions. A
 * run-bound model call whose executing source is not verified is offered no action
 * (the bridge's safety refusal: `{ kind: "declared", tools: [] }`,
 * readRunPolicyBeforeProvider), but every skill of a host-side origin still
 * arrives: a person's assignment on the lifecycle screen at each scope, the older
 * custom assignment table, an admin's skill for everyone (catalogue level system,
 * the system-global tier), a matched skill, the catalogue self-match, and a skill
 * chosen at run start. Each reaches the model call as a member of the injected set,
 * and the skill reader that carries it passes the real offer filter of an empty
 * list and of a data-tool list; an action tool the list does not name is withheld.
 *
 * The run, the injection ports, the real assignment resolver and the injected set
 * are the real bridge (the setup below is the one of
 * assigned-skill-injection-delivery.test.ts); only leaf reads are doubles.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("../../../../../packages/llm/src/registry", () => ({}));
vi.mock("../../../../../packages/llm/src/mcp-access", () => ({}));

const {
  runResolvedSkillAwareDeterministicLlmTaskMock,
  getCustomSkillForCurrentUserAndAgentMock,
  buildActorContextFromRunMock,
  resolveAgentRunMcpActorMock,
  getLlmMcpCredentialsMock,
  readAgentRunByContextIdMock,
  readAgentRunByIdMock,
  readAgentRunByTokenHashMock,
  readAgentRunTokenHashByIdMock,
  readAgentTemplateByIdMock,
  readRunSelectedSkillRevisionsMock,
  readAssignedSkillsForAgentPackageMock,
  resolveDeclaredSkillEdgeForExtensionDirMock,
} = vi.hoisted(() => ({
  runResolvedSkillAwareDeterministicLlmTaskMock: vi.fn(async () => ({
    text: "ok",
    artifacts: [],
  })),
  getCustomSkillForCurrentUserAndAgentMock: vi.fn(
    async (): Promise<{ id: string; content: string; revisionId: string } | null> => null,
  ),
  buildActorContextFromRunMock: vi.fn(),
  resolveAgentRunMcpActorMock: vi.fn(async () => null),
  getLlmMcpCredentialsMock: vi.fn(() => ({ clientId: "c", clientSecret: "s" })),
  readAgentRunByContextIdMock: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  readAgentRunByIdMock: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  readAgentRunByTokenHashMock: vi.fn(
    async (): Promise<{ id: string; orgId: string; runBy: string | null } | null> => null,
  ),
  readAgentRunTokenHashByIdMock: vi.fn(async (): Promise<string | null> => null),
  readAgentTemplateByIdMock: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  readRunSelectedSkillRevisionsMock: vi.fn((): Array<Record<string, unknown>> => []),
  readAssignedSkillsForAgentPackageMock: vi.fn(),
  resolveDeclaredSkillEdgeForExtensionDirMock: vi.fn(
    async (): Promise<{ skillId: string; sourcePath: string } | null> => null,
  ),
}));

vi.mock("server-only", () => ({}));
// The fixture template has no packaged or pinned execution environment.
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: async () => ({}),
}));

const AGENT_PKG = "@example/made-up-agent";
const AGENT_SLUG = "made-up-agent";
const OWNER_PKG = "@example/made-up-list-skill";
const ASSIGNED = `${OWNER_PKG}:list-curation`;
const OTHER_PKG = "@example/made-up-blog";
const AUTO_ONLY = `${OTHER_PKG}:generate-blog-ideas`;
/** Extra assigned / automatically-matched skills for the cap-pressure arm. */
const ASSIGNED_EXTRA = [`${OWNER_PKG}:extra-a`, `${OWNER_PKG}:extra-b`];
const AUTO_EXTRA = Array.from({ length: 4 }, (_, i) => `${OTHER_PKG}:auto-${i + 1}`);

// --- leaf reads behind the S1 seam ------------------------------------------
let catalogSkills: Array<Record<string, unknown>> = [];
let scanned: Array<Record<string, unknown>> = [];
let installStatus: Record<string, "active" | "archived"> = {};
let agentPopulation: Array<Record<string, unknown>> = [];

vi.mock("../../../../../packages/skills/src/agent-skill-assignment-sources", () => ({
  // Revalidation reads the PURE SNAPSHOT; the SYNCING read throws, so a
  // dispatch that reached it would fail the delivery assertions loudly rather
  // than rebuild the whole catalog per run.
  readCatalogSource: async () => {
    throw new Error(
      "readCatalogSource (syncInstalledSkillsToDatabase) must never be reached from a run dispatch",
    );
  },
  readCatalogSnapshotSource: async () => ({ skills: catalogSkills }),
  scanExtensionsSource: async () => scanned,
  readInstallStatusSource: async (names: string[]) =>
    new Map(names.filter((n) => n in installStatus).map((n) => [n, installStatus[n]!])),
  readAgentPopulationSource: async () => agentPopulation,
  readPackageKindSource: async () => "agent",
  isAssistantPackageSource: async () => false,
}));

// --- the S1 assignment store -------------------------------------------------
let assignmentRows: Array<{ skillId: string; scopeKind?: string; scopeId?: string }> = [];
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  readAssignedSkillsForAgentPackage: (pkg: string) =>
    readAssignedSkillsForAgentPackageMock(pkg),
}));

// --- DB readers the resolver uses (layered over the root stub) ---------------
let matchRows: Array<{ skillId: string; matched: boolean; status: string }> = [];
let customRows: Array<Record<string, unknown>> = [];
let systemGlobalIds: string[] = [];

vi.mock("@/lib/database", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@/lib/database");
  return {
    ...actual,
    readAgentSkillMatchesFromDatabase: vi.fn(() => ({ matches: [], matchedAt: "" })),
    replaceAgentSkillMatchesInDatabase: vi.fn(),
    readAgentSkillExclusionsFromDatabase: vi.fn(() => ({ exclusions: [], updatedAt: "" })),
    replaceAgentSkillExclusionsInDatabase: vi.fn(),
    readAgentCatalogFromDatabase: vi.fn(() => ({ agents: [] })),
    replaceAgentCatalogInDatabase: vi.fn(),
    readCustomSkillAssignmentsForAgent: vi.fn(() => customRows),
    readSystemGlobalSkillIdsForAgent: vi.fn(() => systemGlobalIds),
    readSkillLifecycleStates: (ids: string[]) => ({
      ok: true,
      states: new Map(ids.map((id) => [id, "active" as string | null])),
    }),
  };
});

vi.mock("@cinatra-ai/agents/store", () => ({
  readInstalledAgentTemplates: vi.fn(async () => [
    { packageName: AGENT_PKG, name: "Made-up agent", description: "" },
  ]),
}));

vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: vi.fn(() => "/nonexistent-install-dir"),
  resolveDevExtensionSourceRoot: vi.fn(() => "/nonexistent-install-dir"),
}));

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => null),
}));

// --- the skills barrel: the union of what the ROUTE and the RESOLVER need ----
vi.mock("@cinatra-ai/skills", async () => {
  const visibility = await vi.importActual<
    typeof import("../../../../../packages/skills/src/llm-matching/visibility")
  >("../../../../../packages/skills/src/llm-matching/visibility");
  const skillSource = await vi.importActual<
    typeof import("../../../../../packages/skills/src/skill-source")
  >("../../../../../packages/skills/src/skill-source");
  return {
    // Route-side.
    resolveDeclaredSkillEdgeForExtensionDir: resolveDeclaredSkillEdgeForExtensionDirMock,
    getCustomSkillForCurrentUserAndAgent: getCustomSkillForCurrentUserAndAgentMock,
    // Resolver-side.
    filterMatchRowsByVisibility: visibility.filterMatchRowsByVisibility,
    isRuntimeDeliverableLifecycleState: skillSource.isRuntimeDeliverableLifecycleState,
    MANUAL_VERSION: "manual",
    resolveEffectiveSkillAccessPolicy: (skill: { accessPolicy?: unknown } | undefined) =>
      skill?.accessPolicy ?? null,
    readSkillsCatalog: async () => ({ skills: catalogSkills, skillPackages: [] }),
    readSkillsCatalogSnapshot: async () => ({ skills: catalogSkills, skillPackages: [] }),
    skillMatchesStore: {
      readSkillMatchesByAgent: async () => matchRows,
      readAllMatched: async () => [],
      upsertSkillMatch: async () => {},
    },
  };
});

// The REAL resolver — the root vitest alias points `@/lib/agents-store` at a
// stub, so the real module is re-supplied here by relative path. Its own leaf
// reads are the doubles above.
vi.mock("@/lib/agents-store", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../../../../lib/agents-store");
  return { ...actual };
});

vi.mock("@/lib/run-selected-skill-revisions", () => ({
  // The pre-start selection REPLACE (cinatra#3047) — the hold-bound confirm's
  // one guarded write. `true` = it applied, which is what a pre-start run gives.
  replaceRunSelectedSkillRevisionsBeforeStart: vi.fn(() => true),
  readRunSkillChoice: () => {
    const selections = readRunSelectedSkillRevisionsMock();
    return selections.length ? { kind: "selected", selections } : { kind: "unanswered" };
  },
}));

vi.mock("@/lib/better-auth-db", () => import("../../../../../tests/__stubs__/run-owner-membership"));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: buildActorContextFromRunMock,
}));
vi.mock("@/lib/agent-run-actor-resolve", async (importOriginal) => ({
  ...await importOriginal<object>(),
  resolveAgentRunMcpActor: resolveAgentRunMcpActorMock,
}));

vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask: runResolvedSkillAwareDeterministicLlmTaskMock,
  getLlmMcpCredentials: getLlmMcpCredentialsMock,
  resolveConfiguredLlmRuntime: vi.fn(async () => ({
    runtime: { provider: "openai" },
    agentId: "test",
    deterministic: false,
  })),
  createLocalSkillShellTool: vi.fn(() => null),
  openAiModelSupportsShell: (modelId: string) => modelId !== "gpt-5" && modelId !== "gpt-5-mini",
  resolveProviderAdapter: vi.fn(async () => ({})),
  PreferredProviderUnavailableError: class PreferredProviderUnavailableError extends Error {
    requestedProvider: string;
    reason: string;
    constructor(requestedProvider: string, reason: string) {
      super(`Preferred provider ${requestedProvider} unavailable (${reason})`);
      this.requestedProvider = requestedProvider;
      this.reason = reason;
    }
  },
}));

vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
    readAgentRunByContextId: readAgentRunByContextIdMock,
    readAgentRunById: readAgentRunByIdMock,
    readAgentRunByTokenHash: readAgentRunByTokenHashMock,
    readAgentRunTokenHashById: readAgentRunTokenHashByIdMock,
    readAgentTemplateById: readAgentTemplateByIdMock,
    resolveRunExecutionEnvironment: () => ({ kind: "none" }),
    // The run-environment seam narrows on this class; without it the mocked
    // barrel throws before the LLM adapter is reached.
    PinnedRunSnapshotUnreachableError: class PinnedRunSnapshotUnreachableError extends Error {},
    canProviderSatisfyCapability: (provider: string, capability: string): boolean => {
      switch (capability) {
        case "media_input":
          return provider === "gemini";
        case "function_tools":
          return provider === "openai" || provider === "anthropic" || provider === "gemini";
        case "native_mcp":
          return provider === "openai" || provider === "anthropic";
        default:
          return false;
      }
    },
    describeCapabilityRequirement: (): string => "cap",
    OasCinatraLlmSchema: z
      .object({
        preferredProvider: z.enum(["openai", "anthropic", "gemini"]).optional(),
        preferredModel: z.string().min(1).optional(),
        capabilityRequired: z.enum(["media_input", "function_tools", "native_mcp"]).optional(),
      })
      .strict()
      .optional(),
    LLM_PROVIDERS: ["openai", "anthropic", "gemini"] as const,
    LLM_CAPABILITIES: ["media_input", "function_tools", "native_mcp"] as const,
    ALLOWED_MODEL_IDS: {
      openai: ["gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini"],
      anthropic: ["claude-sonnet-4-6", "claude-opus-4-7"],
      gemini: ["gemini-3.5-flash"],
    },
  };
});

vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: vi.fn(async () => ({
    ok: false,
    response: new Response("forbidden", { status: 403 }),
  })),
}));

import {
  injectedCatalogSkillIds,
  injectedSkillMembers,
} from "@cinatra-ai/skills/injection";
import { SELECTION_SOURCES } from "@cinatra-ai/skills/recommendation";
import { createLocalSkillShellTool } from "../../../../../packages/llm/src/tools/skills";
import { restrictStepToolOffers } from "../../../../../packages/llm/src/step-tool-offer-policy";

let POST: (req: Request) => Promise<Response>;

const SCOPED_ACTOR = {
  principalType: "HumanUser" as const,
  principalId: "user-1",
  organizationId: "org-1",
  teamIds: ["team-1"],
  projectIds: ["proj-1"],
  platformRole: "member" as const,
  authSource: "a2a" as const,
  policyVersion: "v2",
};
const VERIFIED_RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  oboCeiling: [{ tier: "organization", id: "org-1" }],
  sourceType: null,
  // No template row: the run-environment binding block is orthogonal to skill
  // injection, and leaving it out keeps this suite about the injected set.
  templateId: null,
  projectId: null,
  dependentInstallId: "inst-7",
};
const PROBE = { id: VERIFIED_RUN.id, orgId: VERIFIED_RUN.orgId, runBy: VERIFIED_RUN.runBy };
/**
 * A genuine WORKER-originated run: the platform, not a human, owns it, so the
 * run row carries `runBy: null`. This is what production means by an actor-less
 * worker run — NOT a human-owned run whose actor build happened to fail.
 */
const WORKER_RUN = { ...VERIFIED_RUN, runBy: null };
const WORKER_PROBE = { id: WORKER_RUN.id, orgId: WORKER_RUN.orgId, runBy: null };
const RUN_TOKEN = "raw-run-token-xyz";

function skillRow(id: string, pkg: string, slug: string) {
  return {
    id,
    name: slug,
    slug,
    description: "",
    content: "",
    packageId: "pkg",
    packageName: pkg,
    packageSlug: pkg.replace(/[@/]/g, "-"),
    usedBy: [],
    level: "workspace",
  };
}

function descriptorRow(pkg: string, dirName: string, slugs: string[]) {
  return {
    pkgDir: `/x/${dirName}`,
    pkgName: pkg,
    pkgDirName: dirName,
    kind: "skill",
    dependencies: [],
    capabilities: {},
    slugs,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.CINATRA_BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-for-assigned-skill";
  const mod = await import("../route");
  POST = mod.POST;
  runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValue({ text: "ok", artifacts: [] });
  getCustomSkillForCurrentUserAndAgentMock.mockResolvedValue(null);
  getLlmMcpCredentialsMock.mockReturnValue({ clientId: "c", clientSecret: "s" });
  buildActorContextFromRunMock.mockRejectedValue(new Error("No membership"));
  resolveAgentRunMcpActorMock.mockResolvedValue(null);
  readAgentRunByContextIdMock.mockResolvedValue(null);
  readAgentRunByIdMock.mockResolvedValue(null);
  readAgentRunByTokenHashMock.mockResolvedValue(null);
  readAgentRunTokenHashByIdMock.mockResolvedValue(null);
  readAgentTemplateByIdMock.mockResolvedValue(null);
  readRunSelectedSkillRevisionsMock.mockReturnValue([]);
  resolveDeclaredSkillEdgeForExtensionDirMock.mockResolvedValue(null);
  readAssignedSkillsForAgentPackageMock.mockImplementation(async (pkg: string) =>
    assignmentRows.map((r, i) => ({
      agentPackageName: pkg,
      skillId: r.skillId,
      ...(r.scopeKind ? { scopeKind: r.scopeKind, scopeId: r.scopeId ?? "" } : {}),
      position: i + 1,
      createdBy: "admin_1",
      createdAt: "2026-08-03T00:00:00.000Z",
    })),
  );

  agentPopulation = [
    { packageId: AGENT_PKG, id: AGENT_SLUG, identifier: AGENT_SLUG, packageSlug: AGENT_SLUG },
  ];
  catalogSkills = [
    skillRow(ASSIGNED, OWNER_PKG, "list-curation"),
    ...ASSIGNED_EXTRA.map((id) => skillRow(id, OWNER_PKG, id.split(":")[1]!)),
    skillRow(AUTO_ONLY, OTHER_PKG, "generate-blog-ideas"),
    ...AUTO_EXTRA.map((id) => skillRow(id, OTHER_PKG, id.split(":")[1]!)),
  ];
  scanned = [
    descriptorRow(OWNER_PKG, "list-curation-skill", [
      "list-curation",
      ...ASSIGNED_EXTRA.map((id) => id.split(":")[1]!),
    ]),
    descriptorRow(OTHER_PKG, "asset-blog", [
      "generate-blog-ideas",
      ...AUTO_EXTRA.map((id) => id.split(":")[1]!),
    ]),
  ];
  installStatus = { [OWNER_PKG]: "active", [OTHER_PKG]: "active" };
  assignmentRows = [];
  matchRows = [];
  customRows = [];
  systemGlobalIds = [];
});

function makeRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/llm-bridge", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cinatra-bridge-token": "test-token-32chars-XYZXYZXYZXYZ",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** The injected set the FAKE LLM adapter was handed. */
function deliveredSet() {
  const calls = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls as unknown[][];
  if (calls.length === 0) throw new Error("the LLM adapter was never invoked");
  return (calls[0]![0] as { injectedSkills: never }).injectedSkills;
}
function deliveredCatalogIds(): string[] {
  return [...injectedCatalogSkillIds(deliveredSet())];
}

/** The step tool policy the model call was handed. */
function deliveredPolicy() {
  const calls = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls as unknown[][];
  return (calls[0]![0] as { stepToolPolicy?: unknown }).stepToolPolicy;
}

const SNAPSHOT_RUN = {
  ...VERIFIED_RUN,
  assignmentScopeSnapshot: { v: 1, orgId: "org-1", teamIds: ["team-1"], projectId: "proj-1", originatingHumanUserId: "user-1" },
};

/** One run-token call without the source-bound headers: no verified executing source. */
async function unverifiedCall(run: Record<string, unknown> = SNAPSHOT_RUN) {
  readAgentRunByTokenHashMock.mockResolvedValue(PROBE);
  readAgentRunByIdMock.mockResolvedValue(run);
  buildActorContextFromRunMock.mockResolvedValue(SCOPED_ACTOR);
  await POST(makeRequest({ user: "hi", agent_id: AGENT_SLUG }, { "x-cinatra-run-token": RUN_TOKEN }));
}

/**
 * The model call's own policy and injected set through the real offer filter: a
 * skill reader over the delivered catalog members (the shape the hosted shell
 * delivery builds), the agent's own mounted skill reader, and a data tool.
 */
function offeredUnder(policy: unknown) {
  const mount = (id: string) => ({ id, name: id, slug: id.replace(/[^a-z0-9-]/gi, "-"), description: "d", sourcePath: `/x/${id}/SKILL.md`, directoryPath: `/x/${id}` });
  const members = injectedSkillMembers(deliveredSet()).filter((m) => m.deliveryMode === "catalog");
  const delivered = createLocalSkillShellTool({ mountedSkills: members.map((m) => mount(m.skillId)) });
  const own = createLocalSkillShellTool({ mountedSkills: [mount("own-skill")] });
  const data = { type: "function", name: "example_lookup", description: "d", parameters: { type: "object" }, execute: async () => null };
  const send = { type: "function", name: "example_send", description: "d", parameters: { type: "object" }, execute: async () => null };
  return { own, delivered, data, offered: restrictStepToolOffers([own, delivered, data, send] as never, policy as never) };
}

/** The skill reached the model call as a host-side member and passes the offer filter of an empty list and of a data-tool list. */
function expectDelivered(skillId: string) {
  expect(deliveredPolicy()).toEqual({ kind: "declared", tools: [] });
  expect(injectedSkillMembers(deliveredSet()).find((m) => m.skillId === skillId)?.rank).toBe("recommendation");
  const empty = offeredUnder(deliveredPolicy());
  expect(empty.offered).toEqual([empty.own, empty.delivered]);
  const data = offeredUnder({ kind: "declared", tools: ["example_lookup"] });
  expect(data.offered).toEqual([data.own, data.delivered, data.data]);
}

describe("an unverified source is offered no action, but every host-side skill still arrives (cinatra#6456)", () => {
  for (const [scopeKind, scopeId] of [["user", "user-1"], ["team", "team-1"], ["project", "proj-1"], ["organization", "org-1"], ["workspace", ""]] as const) {
    it(`a skill a person assigns on the lifecycle screen at the ${scopeKind} scope`, async () => {
      assignmentRows = [{ skillId: ASSIGNED, scopeKind, scopeId }];
      await unverifiedCall();
      expectDelivered(ASSIGNED);
    });
  }

  it("a skill of the older custom assignment table, at the team scope", async () => {
    customRows = [{ skillId: ASSIGNED, agentId: AGENT_SLUG, ownerType: "team", ownerId: "team-1", createdBy: "admin_1" }];
    await unverifiedCall();
    expectDelivered(ASSIGNED);
  });

  it("a skill an admin configures for everyone (catalogue level system)", async () => {
    catalogSkills = [...catalogSkills, { ...skillRow("@example/admin:for-everyone", "@example/admin", "for-everyone"), level: "system" }];
    await unverifiedCall();
    expectDelivered("@example/admin:for-everyone");
  });

  it("a skill of the system-global tier", async () => {
    systemGlobalIds = ["@example/admin:system-global"];
    catalogSkills = [...catalogSkills, skillRow("@example/admin:system-global", "@example/admin", "system-global")];
    await unverifiedCall();
    expectDelivered("@example/admin:system-global");
  });

  it("a skill the application matches to the agent", async () => {
    matchRows = [{ skillId: AUTO_ONLY, matched: true, status: "ok" }];
    await unverifiedCall();
    expectDelivered(AUTO_ONLY);
  });

  it("a skill of the catalogue self-match (level agent, owned by this agent)", async () => {
    catalogSkills = [...catalogSkills, { ...skillRow(`${AGENT_PKG}:own-methodology`, AGENT_PKG, "own-methodology"), level: "agent", agentId: AGENT_PKG }];
    await unverifiedCall();
    expectDelivered(`${AGENT_PKG}:own-methodology`);
  });

  it("a skill the person chose at run start", async () => {
    assignmentRows = [{ skillId: ASSIGNED, scopeKind: "team", scopeId: "team-1" }];
    readRunSelectedSkillRevisionsMock.mockReturnValue([
      { id: "sel-1", runId: VERIFIED_RUN.id, skillId: ASSIGNED, skillRevisionId: "rev-1", selectionSource: SELECTION_SOURCES.userForced, selectedAt: "2026-12-20T00:00:00.000Z" },
    ]);
    readAgentTemplateByIdMock.mockResolvedValue({ packageName: AGENT_PKG });
    await unverifiedCall({ ...SNAPSHOT_RUN, templateId: "template-1" });
    expectDelivered(ASSIGNED);
    expect(injectedSkillMembers(deliveredSet())[0]?.revisionId).toBe("rev-1");
  });
});
