/**
 * Owner-only execute gate coverage for handleAgentBuilderRun
 * (agent_run MCP handler).
 *
 * These tests assert the execute gate runs before creation and enqueue,
 * preserves owner and admin allow paths, denies non-owner access, and applies
 * A2A token-scope gating.
 *
 * Tests 1-2: allow paths (owner / admin).
 * Tests 3: deny path (non-owner, owner-only policy).
 * Tests 4-5: A2A actor scope gating.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { AuthzError } from "@/lib/authz";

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
  readAgentRunLaunchScopeAnchor: vi.fn(async () => null),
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
// What a creation reads before its insert: the starter is a run of this organization, and it owns the agent.
vi.mock("../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "curator-3749", orgId: "org-1", ownerLevel: "organization", ownerId: "org-1" }] }) }) }) },
}));
// The verified starter's raw ceiling column (cinatra#6285).
const runRowMock = vi.hoisted(() => ({ readAgentRunRowForOrgWriteAuthority: vi.fn(async (_id: string): Promise<unknown> => null) }));
vi.mock("../org-write-run-row", () => runRowMock);


// ---------------------------------------------------------------------------
// auth-policy mock — we let enforceRunAccess's behavior be controlled per-test
// ---------------------------------------------------------------------------
const authPolicyMock = vi.hoisted(() => ({
  OPERATION_PERMISSION: { execute: "run.resume" },
  enforceRunAccess: vi.fn(async () => undefined) as ReturnType<typeof vi.fn>,
}));
vi.mock("../auth-policy", async (importOriginal) => ({ ...(await importOriginal<typeof import("../auth-policy")>()), ...authPolicyMock }));

// ---------------------------------------------------------------------------
// authz mock — for logAuditEvent
// ---------------------------------------------------------------------------
const authzMock = vi.hoisted(() => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error {
    statusCode: number;
    reason: string;
    constructor({ statusCode, reason, message }: { statusCode: number; reason: string; message: string }) {
      super(message);
      this.statusCode = statusCode;
      this.reason = reason;
    }
  },
}));
vi.mock("@/lib/authz", () => authzMock);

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
  readOrgsWithTeamsForUser: vi.fn(async () => [{ id: "org-1", name: "", teams: [] }]),
  readProjectGrantsForUser: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn(async () => false),
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));

// ---------------------------------------------------------------------------
// Background jobs mock (also needed as named import)
// ---------------------------------------------------------------------------
import { enqueueBackgroundJob } from "@/lib/background-jobs";

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
function seedOwnerSession(): void {
  authSessionMock.getAuthSession.mockResolvedValue(SESSION_WITH_ORG);
  authSessionMock.isPlatformAdmin.mockReturnValue(false);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
/** The real creation up to its insert: what it refuses is refused here, and the answer is the place it stores. */
async function realChecks(input: { id: string }) {
  const { assertAgentRunScopeAuthorized, placeOfNewRun } = await import("../agent-run-serde");
  await assertAgentRunScopeAuthorized({ ...input, stage: "create", runId: input.id } as never);
  return placeOfNewRun(input as never);
}

describe("agent_run owner-only execute gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: allow (will be overridden per test for deny cases)
    authPolicyMock.enforceRunAccess.mockImplementation(async () => undefined);
    // Default: owner session
    seedOwnerSession();
    // Default store state
    storeMock.readAgentVersionsByTemplate.mockResolvedValue([{ id: "ver-1" }]);
    storeMock.createAgentRun.mockImplementation((async (input: { id: string }) => ({
      ...(await realChecks(input)),
      id: "run-1",
      templateId: "tpl-1",
      status: "queued",
      runBy: "owner-1",
      orgId: "org-1",
      inputParams: {},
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
      stepResults: null,
      startedAt: null,
      completedAt: null,
      error: null,
      title: null,
    })) as never);
    storeMock.readAgentTemplateById.mockResolvedValue({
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
    });
  });

  // -------------------------------------------------------------------------
  // Test 1 — Allow: owner actor, owner-only policy → run created
  // -------------------------------------------------------------------------
  it("Test 1: owner actor allowed — createAgentRun is called and returns { runId, status }", async () => {
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const handlers = createAgentBuilderPrimitiveHandlers();

    const result = await handlers.agent_run({
      primitiveName: "agent_run",
      input: { templateId: "tpl-1" },
      actor: { actorType: "model", source: "agent", userId: "owner-1" },
      mode: "deterministic",
    });

    expect(result).toMatchObject({ status: "queued" });
    expect(result).toHaveProperty("runId");
    expect(storeMock.createAgentRun).toHaveBeenCalled();
    expect(enqueueBackgroundJob).toHaveBeenCalled();
    // Gate must have been called before creation
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      expect.objectContaining({ runBy: "owner-1" }),
      expect.objectContaining({ userId: "owner-1" }),
      "execute",
      // the actor's own standing, read from the store for its user id
      expect.objectContaining({ actorOrganizationId: "org-1", platformRole: "member" }),
    );
  });

  // -------------------------------------------------------------------------
  // Test 1b — the start check is a template-execute probe: it names the
  // agent's own trusted parties, never the caller as an owner of the agent.
  // -------------------------------------------------------------------------
  it("Test 1b: the start check carries the agent's trusted parties (owner, creator, installer, co-owners)", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue({
      id: "tpl-1",
      name: "Test Template",
      ownerLevel: "user",
      ownerId: "agent-owner",
      creatorId: "agent-creator",
      agentAuthPolicy: {
        runListVisibility: ["team:team-made-up"],
        runDataVisibility: ["team:team-made-up"],
        runExecuteVisibility: ["team:team-made-up"],
        allowRunSharing: false,
      },
      status: "published",
      sourceType: "internal",
      packageName: null,
      type: "leaf",
    } as never);
    permissionsStoreMock.readExtensionInstalledBy.mockResolvedValueOnce("agent-installer");
    permissionsStoreMock.readExtensionCoOwners.mockResolvedValueOnce([{ userId: "agent-coowner" }]);

    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    await createAgentBuilderPrimitiveHandlers().agent_run({
      primitiveName: "agent_run",
      input: { templateId: "tpl-1" },
      actor: { actorType: "model", source: "agent", userId: "same-org-member", orgId: "org-1" },
      mode: "deterministic",
    });

    const probe = authPolicyMock.enforceRunAccess.mock.calls[0]?.[0] as {
      templateExecuteProbe?: { trustedUserIds: string[] };
    };
    expect(probe.templateExecuteProbe).toBeDefined();
    expect([...(probe.templateExecuteProbe?.trustedUserIds ?? [])].sort()).toEqual(
      ["agent-coowner", "agent-creator", "agent-installer", "agent-owner"],
    );
    expect(probe.templateExecuteProbe?.trustedUserIds).not.toContain("same-org-member");
  });

  // -------------------------------------------------------------------------
  // Test 2 — Allow: platform_admin actor → run created regardless of policy
  // -------------------------------------------------------------------------
  it("Test 2: platform_admin actor allowed — createAgentRun is called", async () => {
    // Admin session
    authSessionMock.getAuthSession.mockResolvedValue({
      ...SESSION_WITH_ORG,
      user: { ...SESSION_WITH_ORG.user, role: "admin" },
    });
    authSessionMock.isPlatformAdmin.mockReturnValue(true);

    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const handlers = createAgentBuilderPrimitiveHandlers();

    const result = await handlers.agent_run({
      primitiveName: "agent_run",
      input: { templateId: "tpl-1" },
      actor: { actorType: "model", source: "agent", userId: "admin-user", orgId: "org-1", platformRole: "platform_admin" },
      mode: "deterministic",
    });

    expect(result).toMatchObject({ status: "queued" });
    expect(storeMock.createAgentRun).toHaveBeenCalled();
    // Gate must have been called
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      expect.objectContaining({ runBy: "admin-user" }),
      expect.objectContaining({ userId: "admin-user" }),
      "execute",
      expect.objectContaining({ actorOrganizationId: "org-1", platformRole: "platform_admin" }),
    );
  });

  // -------------------------------------------------------------------------
  // Test 3 — Deny: non-owner actor + owner-only policy → error, no DB write
  // -------------------------------------------------------------------------
  it("Test 3: non-owner denied — returns { error } and does NOT create run or enqueue job", async () => {
    // enforceRunAccess throws for non-owner
    authPolicyMock.enforceRunAccess.mockRejectedValueOnce(
      new authzMock.AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }),
    );

    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const handlers = createAgentBuilderPrimitiveHandlers();

    const result = await handlers.agent_run({
      primitiveName: "agent_run",
      input: { templateId: "tpl-1" },
      actor: { actorType: "model", source: "agent", userId: "user-2", orgId: "org-1" },
      mode: "deterministic",
    }) as Record<string, unknown>;

    expect(result).toHaveProperty("error");
    expect(typeof result.error).toBe("string");
    expect((result.error as string).toLowerCase()).toContain("denied");
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
    expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    // Audit log denial
    expect(authzMock.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "denied", operation: "create" }),
    );
  });

  // -------------------------------------------------------------------------
  // Test 4 — Allow: A2A actor with required execute scope → run created
  // -------------------------------------------------------------------------
  it("Test 4: a2a actor with execute scope allowed — createAgentRun is called", async () => {
    // enforceRunAccess allows (default mock behavior)
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const handlers = createAgentBuilderPrimitiveHandlers();

    const result = await handlers.agent_run({
      primitiveName: "agent_run",
      input: { templateId: "tpl-1" },
      actor: { actorType: "a2a", source: "a2a", userId: "owner-1", tokenScopes: ["agent.execute"] },
      mode: "deterministic",
    });

    expect(result).toMatchObject({ status: "queued" });
    expect(storeMock.createAgentRun).toHaveBeenCalled();
    // Gate must have been called with the a2a actor
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      expect.objectContaining({ runBy: "owner-1" }),
      expect.objectContaining({ actorType: "a2a", tokenScopes: ["agent.execute"] }),
      "execute",
      expect.objectContaining({ actorOrganizationId: "org-1", platformRole: "member" }),
    );
  });

  // -------------------------------------------------------------------------
  // Test 5 — Deny: A2A actor missing execute scope → error, no DB write
  // -------------------------------------------------------------------------
  it("Test 5: a2a actor missing execute scope denied — returns { error } and does NOT create run", async () => {
    // enforceRunAccess throws for missing scope
    authPolicyMock.enforceRunAccess.mockRejectedValueOnce(
      new authzMock.AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }),
    );

    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const handlers = createAgentBuilderPrimitiveHandlers();

    const result = await handlers.agent_run({
      primitiveName: "agent_run",
      input: { templateId: "tpl-1" },
      actor: { actorType: "a2a", source: "a2a", userId: "owner-1", tokenScopes: ["agent.read"] },
      mode: "deterministic",
    }) as Record<string, unknown>;

    expect(result).toHaveProperty("error");
    expect(typeof result.error).toBe("string");
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
    expect(enqueueBackgroundJob).not.toHaveBeenCalled();
  });
});


// #3749: stamp every child from a VERIFIED run frame, never caller claims.
describe("agent_run records its verified starter independently of an orchestrator parent", () => {
  const STARTER_PLACE = JSON.stringify([{ tier: "organization", id: "org-1" }, { tier: "user", id: "owner-1" }]);
  beforeEach(() => {
    vi.clearAllMocks();
    authPolicyMock.enforceRunAccess.mockResolvedValue(undefined);
    authSessionMock.getAuthSession.mockResolvedValue(SESSION_WITH_ORG);
    authSessionMock.isPlatformAdmin.mockReturnValue(false);
    // The insert is a stand-in; what the creation checks before it, and the place it stores, are real.
    storeMock.createAgentRun.mockImplementation((async (input: { id: string; templateId: string }) => {
      return { ...input, ...(await realChecks(input)), status: "queued" };
    }) as never);
    runRowMock.readAgentRunRowForOrgWriteAuthority.mockImplementation(async (id: string) =>
      id === "curator-3749" ? { orgId: "org-1", status: "running", oboCeiling: STARTER_PLACE } : null);
  });

  it.each(["verified-seam", "signed-obo"] as const)("records each child for %s", async (source) => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const frame = source === "verified-seam"
      ? { verifiedRunScopeId: "curator-3749" }
      : { delegatedActor: { delegation: "agent_run" as const, runId: "curator-3749", userId: "owner-1", orgId: "org-1", platformRole: "member" as const, oboCeiling: [] } };
    for (let i = 0; i < 3; i++) {
      const result = await mcpRequestContextStorage.run(frame, () => createAgentBuilderPrimitiveHandlers().agent_run({
        primitiveName: "agent_run", input: { templateId: "tpl-1" },
        actor: { actorType: "model", source: "agent", userId: "owner-1" }, mode: "deterministic",
      }));
      expect(result).toMatchObject({ status: "queued" });
    }
    expect(storeMock.createAgentRun).toHaveBeenCalledTimes(3);
    expect(storeMock.readAgentRunLaunchScopeAnchor).toHaveBeenCalledWith("curator-3749", "org-1");
    for (const [input] of storeMock.createAgentRun.mock.calls) {
      expect(input).toHaveProperty("launchScopeAnchor", null);
      expect(input).toMatchObject({ startedByRunId: "curator-3749" });
      expect(input).not.toHaveProperty("parentRunId");
      // The creation reads the place of the run named here, so none is handed over (cinatra#7659).
      expect(input).not.toHaveProperty("parentOboCeiling");
    }
    for (const { value } of storeMock.createAgentRun.mock.results) {
      expect(await value).toMatchObject({ startedByRunId: "curator-3749", parentRunId: null, oboCeiling: STARTER_PLACE });
    }
  });

  it("ignores the ambient run header and a caller-supplied starter", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const input = { templateId: "tpl-1", startedByRunId: "forged-input", parentRunId: "forged-parent" };
    const result = await mcpRequestContextStorage.run({ runId: "ambient-header" }, () => createAgentBuilderPrimitiveHandlers().agent_run({
      primitiveName: "agent_run", input, actor: { actorType: "model", source: "agent", userId: "owner-1" }, mode: "deterministic",
    }));
    expect(result).toMatchObject({ status: "queued" });
    const created = storeMock.createAgentRun.mock.calls[0]?.[0];
    expect(created).toMatchObject({ startedByRunId: null });
    expect(created).not.toHaveProperty("parentRunId");
  });
});
