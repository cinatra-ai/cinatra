/**
 * Starting an agent through the real agent_run handler path (the real
 * enforceRunAccess, no injected roles): the team and project decision reads the
 * memberships of the ACTOR'S OWN user id from the store, never the cookie
 * session of whoever else is signed in, and an actor without a user has no
 * memberships. All agents, people and teams are made up.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Auth-session mock
// ---------------------------------------------------------------------------
const SESSION_WITH_ORG = {
  user: {
    id: "owner-1",
    role: "user",
    name: "Owner",
    email: "owner@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  session: {
    id: "s1",
    activeOrganizationId: "org-1",
    userId: "owner-1",
    expiresAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    token: "t",
  },
};

const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  // cinatra#1940 P3: handleAgentBuilderRun now resolves a run-creation
  // authority for the guarded creation perimeter — the resolver's
  // delegating-principal path reads the membership role through THIS mocked
  // module. "member" keeps the allowed-actor paths this suite pins flowing
  // (the authority semantics themselves are covered by the org-write suites).
  resolveOrgRoleForUser: vi.fn(async () => "member"),
  // The store read of ONE user's memberships in ONE organization.
  resolveActorGrantsForUserInOrg: vi.fn(
    async (userId: string): Promise<{ teamIds: string[]; projectGrants: unknown[] }> =>
      ({ teamIds: TEAMS_BY_USER[userId] ?? [], projectGrants: [] }),
  ),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

// ---------------------------------------------------------------------------
// Store mock
// ---------------------------------------------------------------------------
const storeMock = vi.hoisted(() => ({
  // cinatra#2485 C: the shared run-scope guard rides `./store`'s surface.
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
  createAgentTemplate: vi.fn(),
  createAgentVersion: vi.fn(),
  readAgentVersionsByTemplate: vi.fn(async () => [{ id: "ver-1" }]),
  createAgentRun: vi.fn(async (args: { id: string; templateId: string }) => ({
    id: args.id,
    templateId: args.templateId,
    status: "queued",
    runBy: "owner-1",
    orgId: "org-1",
    inputParams: {},
    stepResults: null,
    startedAt: null,
    completedAt: null,
    error: null,
    title: null,
    createdAt: new Date(),
    versionId: null,
    sourceType: "internal",
    sourceId: null,
    packageVersion: null,
    a2aTaskId: null,
    a2aContextId: null,
    parentRunId: null,
    agUiEnabled: null,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: null,
    authPolicy: null,
  })),
  readAgentTemplates: vi.fn(),
  readAgentTemplateById: vi.fn(async () => ({
    id: "tpl-1",
    name: "Test Template",
    agentAuthPolicy: {
      runListVisibility: "owner",
      runDataVisibility: "owner",
      runExecuteVisibility: "owner",
      allowRunSharing: false,
    },
    status: "published",
    sourceType: "internal",
    packageName: null,
    type: "leaf",
  })),
  readAgentRunById: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunMessages: vi.fn(),
  appendAgentRunMessage: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class extends Error {
    code: string;
    constructor(message: string, code = "stale_from_status") {
      super(message);
      this.code = code;
    }
  },
  updateAgentTemplate: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  readAgentTemplateVersions: vi.fn(),
  readAgentTemplateVersionById: vi.fn(),
  diffSnapshots: vi.fn(),
  createAgentTemplateVersionIfChanged: vi.fn(),
  rollbackAgentTemplateToVersion: vi.fn(),
  setAgentTemplatePackageName: vi.fn(),
  bulkStopAgentRuns: vi.fn(),
  bulkStopAgentRunsByTemplate: vi.fn(),
  readAgentTemplateByPackageName: vi.fn(),
  updateAgentTemplatePackageVersion: vi.fn(),
  writeHitlPrompt: vi.fn(async () => undefined),
  readRunCoOwners: vi.fn(async () => []),
  resolveRunCoOwnerUserIds: vi.fn(async () => []),
}));
vi.mock("../store", () => storeMock);


// ---------------------------------------------------------------------------
// The REAL enforceRunAccess and kernel decide; only the audit write is stubbed.
// ---------------------------------------------------------------------------
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  logAuditEvent: vi.fn(async () => undefined),
}));

// The agents a project binds (only the later-start tests below reach it).
const projectBindingMock = vi.hoisted(() => ({
  resolveAgentProjectAccess: vi.fn(async (): Promise<Record<string, unknown>> => ({ granted: false })),
}));
vi.mock("@/lib/authz/agent-project-access", () => projectBindingMock);

const ORG = "org-1";
const TEAM = "team-made-up";
// Store memberships, keyed by user id.
const TEAMS_BY_USER: Record<string, string[]> = {
  "team-member": [TEAM],
  "cookie-user": [TEAM],
};

// ---------------------------------------------------------------------------
// Transitive dep mocks
// ---------------------------------------------------------------------------
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("@/lib/mcp-pagination", () => ({
  decodeCursor: vi.fn(() => 0),
  buildListPage: vi.fn(() => ({ items: [], nextCursor: null })),
}));
// The agent's install records: its installer and co-owners are trusted parties
// for the start check.
const permissionsStoreMock = vi.hoisted(() => ({
  readExtensionInstalledBy: vi.fn(async (): Promise<string | null> => null),
  readExtensionCoOwners: vi.fn(async (): Promise<{ userId: string }[]> => []),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => permissionsStoreMock);
vi.mock("@/lib/better-auth-db", () => ({
  // The cookie-session road would answer with the signed-in cookie user's team.
  readTeamsForUser: vi.fn(async () => [{ id: "team-made-up" }]),
  readUserIsPlatformAdminStrict: vi.fn(async () => false),
  readProjectGrantsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
const TEAM_AGENT = {
  id: "tpl-1",
  name: "Made-up team agent",
  orgId: ORG,
  ownerLevel: "organization",
  ownerId: ORG,
  creatorId: "agent-creator",
  agentAuthPolicy: {
    runListVisibility: [`team:${TEAM}`],
    runDataVisibility: [`team:${TEAM}`],
    runExecuteVisibility: [`team:${TEAM}`],
    allowRunSharing: false,
  },
  status: "published",
  sourceType: "internal",
  packageName: null,
  type: "leaf",
};

async function start(actor: Record<string, unknown>): Promise<unknown> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return createAgentBuilderPrimitiveHandlers().agent_run({
    primitiveName: "agent_run",
    input: { templateId: "tpl-1" },
    actor: actor as never,
    mode: "deterministic",
  });
}

describe("agent_run start applies the agent's execute access for the actor's own memberships", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authSessionMock.getAuthSession.mockResolvedValue(null);
    authSessionMock.isPlatformAdmin.mockReturnValue(false);
    storeMock.readAgentTemplateById.mockResolvedValue(TEAM_AGENT as never);
  });

  it("a cookieless team member is admitted (memberships read for the actor's own user id)", async () => {
    const result = await start({ actorType: "model", source: "agent", userId: "team-member", orgId: ORG });
    expect(result).toMatchObject({ status: "queued" });
    expect(storeMock.createAgentRun).toHaveBeenCalled();
    expect(authSessionMock.resolveActorGrantsForUserInOrg).toHaveBeenCalledWith("team-member", ORG, undefined, undefined, { throwOnReadError: true });
  });

  it("a delegated actor in a request carrying another user's session cookie gets only its own memberships", async () => {
    authSessionMock.getAuthSession.mockResolvedValue({
      ...SESSION_WITH_ORG,
      user: { ...SESSION_WITH_ORG.user, id: "cookie-user" },
      session: { ...SESSION_WITH_ORG.session, userId: "cookie-user" },
    });
    const result = await start({ actorType: "model", source: "agent", userId: "delegated-outsider", orgId: ORG });
    expect(result).toHaveProperty("error");
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
    // Whatever else a read is given: every one is for the actor's own user.
    const readFor = (authSessionMock.resolveActorGrantsForUserInOrg.mock.calls as unknown[][]).map(([userId]) => userId);
    expect(new Set(readFor)).toEqual(new Set(["delegated-outsider"]));
  });

  it("a model actor without a user is refused for a team agent", async () => {
    const result = await start({ actorType: "model", source: "agent", orgId: ORG });
    expect(result).toHaveProperty("error");
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
  });
});

// A start at a later time stays in the project of the run that starts it. That
// project is asked for access exactly as a project the call names, before the run
// is created (cinatra#6834).
describe("a later start in its starter's project needs the person's access to that project", () => {
  const PROJECT = "project-made-up";
  const REFUSED = { code: "AGENT_START_PROJECT_DENIED", error: "Missing project_access grant for project context." };
  const grant = { projectId: PROJECT, effectiveRole: "write", accessSource: "user" };

  async function startLater(actor: Record<string, unknown>) {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    return mcpRequestContextStorage.run({ runId: "run-starter", verifiedRunScopeId: "run-starter" } as never, () =>
      createAgentBuilderPrimitiveHandlers().agent_run({
        primitiveName: "agent_run",
        input: { templateId: "tpl-1", startAt: new Date(Date.now() + 3_600_000).toISOString() },
        actor: { actorType: "human", source: "a2a", userId: "team-member", orgId: ORG, orgRole: "member", ...actor } as never,
        mode: "agentic",
      }),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.readAgentTemplateById.mockResolvedValue(TEAM_AGENT as never);
    storeMock.readAgentRunById.mockResolvedValue({ id: "run-starter", orgId: ORG, runBy: "team-member", projectId: PROJECT, status: "running" });
  });

  it("a person without access to the starter's project is refused, and no run is created", async () => {
    expect(await startLater({ projectGrants: [] })).toEqual(REFUSED);
    expect(await startLater({})).toEqual(REFUSED);
    expect(await startLater({ projectGrants: [{ ...grant, projectId: "project-other" }] })).toEqual(REFUSED);
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
  });

  it("a person who reaches the agent only through a project binding is asked for the starter's project too", async () => {
    projectBindingMock.resolveAgentProjectAccess.mockResolvedValue({ granted: true, viaProjectId: "project-other", role: "write" });
    storeMock.readAgentRunById.mockResolvedValue({ id: "run-starter", orgId: ORG, runBy: "outsider", projectId: PROJECT, status: "running" });
    const outsider = { userId: "outsider", projectGrants: [{ ...grant, projectId: "project-other" }] };
    // The person has that grant now, too.
    authSessionMock.resolveActorGrantsForUserInOrg.mockResolvedValueOnce({ teamIds: [], projectGrants: outsider.projectGrants });
    expect(await startLater(outsider)).toEqual(REFUSED);
    expect(projectBindingMock.resolveAgentProjectAccess).toHaveBeenCalled();
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
  });
});
