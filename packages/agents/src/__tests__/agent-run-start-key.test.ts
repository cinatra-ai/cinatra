/**
 * The optional start key of `agent_run` (cinatra#6285 step 4), at the handler.
 *
 * The caller's key is bound to (organization, caller scope, key) and stored as
 * a digest. The store below keeps an in-memory `agent_runs` keyed the way the
 * partial-unique index is, so a repeated key answers with the first run exactly
 * as `createAgentRun` does; the real-database proof of the same contract,
 * concurrent starts included, is `agent-run-start-key.integration.test.ts`.
 * The harness is the one `mcp-run-create-execute-gate.test.ts` uses.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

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
  readAgentRunByIdempotencyKey: vi.fn(async (): Promise<unknown> => null),
  resolveRunCoOwnerUserIds: vi.fn(async () => []),
}));
vi.mock("../store", () => storeMock);


// ---------------------------------------------------------------------------
// auth-policy mock — we let enforceRunAccess's behavior be controlled per-test
// ---------------------------------------------------------------------------
const authPolicyMock = vi.hoisted(() => ({
  enforceRunAccess: vi.fn(async () => undefined) as ReturnType<typeof vi.fn>,
  startFailureAnswer: vi.fn((err: unknown) => ({ error: `Run failed: ${err instanceof Error ? err.message : String(err)}` })),
}));
vi.mock("../auth-policy", () => authPolicyMock);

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
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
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
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
function seedOwnerSession(): void {
  authSessionMock.getAuthSession.mockResolvedValue(SESSION_WITH_ORG);
  authSessionMock.isPlatformAdmin.mockReturnValue(false);
}


// The enqueue chokepoint, observed: the launch fence's own calls are what this
// suite counts (its real dispatch guard reads a database this tier has not got).
const enqueueMock = vi.hoisted(() =>
  vi.fn(async (record: { runId: string }) => ({ runId: record.runId, jobId: record.runId, status: "queued" })),
);
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: enqueueMock,
}));

// ---------------------------------------------------------------------------
// An in-memory agent_runs with the partial-unique idempotency index.
// ---------------------------------------------------------------------------
type Row = { id: string; templateId: string; orgId: string; runBy: string | null; status: string; idempotencyKey: string | null };
const rows: Row[] = [];
let inserts = 0;

function installRunTable(): void {
  rows.length = 0;
  inserts = 0;
  storeMock.createAgentRun.mockImplementation((async (input: {
    id: string; templateId: string; orgId: string; runBy?: string; idempotencyKey?: string; initialStatus?: string;
  }) => {
    if (input.idempotencyKey) {
      const hit = rows.find((r) => r.idempotencyKey === input.idempotencyKey);
      if (hit) {
        if (hit.orgId !== input.orgId || hit.templateId !== input.templateId) {
          throw new Error("[createAgentRun] idempotency key collision with mismatched provenance");
        }
        return { ...hit };
      }
    }
    const row: Row = {
      id: input.id, templateId: input.templateId, orgId: input.orgId, runBy: input.runBy ?? null,
      status: input.initialStatus ?? "queued", idempotencyKey: input.idempotencyKey ?? null,
    };
    rows.push(row);
    inserts += 1;
    return { ...row };
  }) as never);
  storeMock.readAgentRunByIdempotencyKey.mockImplementation((async (key: string, orgId: string) => {
    const hit = rows.find((r) => r.idempotencyKey === key && r.orgId === orgId);
    return hit ? { ...hit } : null;
  }) as never);
}

async function run(input: Record<string, unknown>, opts: { userId?: string; org?: string; chat?: boolean } = {}) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  authSessionMock.getAuthSession.mockResolvedValue({
    ...SESSION_WITH_ORG,
    session: { ...SESSION_WITH_ORG.session, activeOrganizationId: opts.org ?? "org-1" },
  });
  return (await createAgentBuilderPrimitiveHandlers().agent_run({
    primitiveName: "agent_run",
    input: { templateId: "tpl-1", ...input },
    actor: {
      actorType: opts.chat ? "human" : "model", source: opts.chat ? "mcp" : "agent",
      userId: opts.userId ?? "owner-1", ...(opts.chat ? { launchOrigin: "chat" } : {}),
    } as never,
    mode: "deterministic",
  })) as Record<string, unknown>;
}

describe("agent_run optional idempotencyKey (cinatra#6285 step 4)", () => {
  // The handler graph is large: load it once here, not inside the first case's time limit.
  beforeAll(async () => {
    await import("../mcp/handlers");
  }, 180_000);

  beforeEach(() => {
    vi.clearAllMocks();
    authPolicyMock.enforceRunAccess.mockImplementation(async () => undefined);
    seedOwnerSession();
    storeMock.readAgentVersionsByTemplate.mockResolvedValue([{ id: "ver-1" }]);
    installRunTable();
  });

  it("the same key twice yields one run; the second answer is the first run", async () => {
    const first = await run({ idempotencyKey: "project-7/task-3" });
    rows[0]!.status = "running";
    const second = await run({ idempotencyKey: "project-7/task-3" });
    expect(first).toMatchObject({ status: "queued" });
    expect(first).not.toHaveProperty("alreadyStarted");
    expect(second).toMatchObject({ runId: first.runId, alreadyStarted: true });
    expect(String(second.message)).toContain("No second run was started");
    expect(inserts).toBe(1);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it("concurrent starts with the same key yield one run", async () => {
    // Both calls miss the read and race to the insert: the unique index answers
    // the loser with the winner's row, and the launch fence starts nothing more.
    storeMock.readAgentRunByIdempotencyKey.mockImplementation((async () => null) as never);
    const answers = await Promise.all([1, 2, 3, 4].map(() => run({ idempotencyKey: "task-9" })));
    expect(answers.filter((a) => "error" in a)).toEqual([]);
    expect(new Set(answers.map((a) => a.runId)).size).toBe(1);
    expect(answers.filter((a) => a.alreadyStarted === true)).toHaveLength(3);
    expect(inserts).toBe(1);
  });

  it("a first run still queued is enqueued again, never created again (a lost job is repaired)", async () => {
    const first = await run({ idempotencyKey: "task-lost" });
    const second = await run({ idempotencyKey: "task-lost" });
    expect(second).toMatchObject({ runId: first.runId, status: "queued", alreadyStarted: true });
    expect(inserts).toBe(1);
    expect(enqueueMock.mock.calls.map(([record]) => record.runId)).toEqual([first.runId, first.runId]);
  });

  it("a repeated start from a conversation releases nothing the first launch parked", async () => {
    // The read misses, as it does in a race, so the second start reaches the fence.
    storeMock.readAgentRunByIdempotencyKey.mockImplementation((async () => null) as never);
    const first = await run({ idempotencyKey: "task-parked" }, { chat: true });
    expect(first).not.toHaveProperty("error");
    expect(rows[0]!.status).toBe("pending_input");
    storeMock.transitionRunStatus.mockClear();
    enqueueMock.mockClear();
    const second = await run({ idempotencyKey: "task-parked" }, { chat: true });
    expect(second).toMatchObject({ runId: first.runId, status: "pending_input", alreadyStarted: true });
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it("different keys yield two runs", async () => {
    const a = await run({ idempotencyKey: "task-a" });
    const b = await run({ idempotencyKey: "task-b" });
    expect(a.runId).not.toBe(b.runId);
    expect(inserts).toBe(2);
  });

  it("no key behaves exactly as before: no key reaches the store, every start creates a run", async () => {
    const a = await run({});
    const b = await run({});
    expect(a.runId).not.toBe(b.runId);
    expect(storeMock.readAgentRunByIdempotencyKey).not.toHaveBeenCalled();
    for (const [input] of storeMock.createAgentRun.mock.calls as unknown as Array<[Record<string, unknown>]>) {
      expect(input.idempotencyKey).toBeUndefined();
    }
  });

  it("the stored key is a digest bound to the organization and the caller, never the key itself", async () => {
    await run({ idempotencyKey: "task-secretish-123" });
    const stored = rows[0]?.idempotencyKey ?? "";
    expect(stored).toMatch(/^agent-run-start:[0-9a-f]{64}$/);
    expect(stored).not.toContain("task-secretish-123");
  });

  it("the same key from another organization does not return the foreign run", async () => {
    const mine = await run({ idempotencyKey: "task-1" }, { org: "org-1" });
    const theirs = await run({ idempotencyKey: "task-1" }, { org: "org-2" });
    expect(theirs).not.toHaveProperty("alreadyStarted");
    expect(theirs.runId).not.toBe(mine.runId);
    expect(rows.map((r) => r.orgId).sort()).toEqual(["org-1", "org-2"]);
  });

  it("the same key from another person in the same organization does not return their run", async () => {
    const mine = await run({ idempotencyKey: "task-1" }, { userId: "owner-1" });
    const theirs = await run({ idempotencyKey: "task-1" }, { userId: "user-2" });
    expect(theirs).not.toHaveProperty("alreadyStarted");
    expect(theirs.runId).not.toBe(mine.runId);
  });

  it("a key that already started a different agent is refused and starts nothing", async () => {
    await run({ idempotencyKey: "task-1" });
    storeMock.readAgentTemplateById.mockResolvedValueOnce({
      id: "tpl-2", name: "Other", agentAuthPolicy: null, status: "published", sourceType: "internal", packageName: null, type: "leaf",
    } as never);
    const other = await run({ templateId: "tpl-2", idempotencyKey: "task-1" });
    expect(other).toEqual({ error: "This idempotencyKey already started a different agent. Nothing was started." });
    expect(inserts).toBe(1);
  });

  it.each(["", " task", "task 1", "task\n1", "x".repeat(201), "-task", "täsk"])(
    "refuses the malformed key %j before any store read",
    async (bad) => {
      const out = await run({ idempotencyKey: bad });
      expect(out).toMatchObject({ error: expect.stringMatching(/^idempotencyKey must be 1 to 200 characters/) });
      expect(storeMock.readAgentTemplateById).not.toHaveBeenCalled();
      expect(storeMock.createAgentRun).not.toHaveBeenCalled();
    },
  );

  it("a repeated start still needs a caller who may start the agent", async () => {
    await run({ idempotencyKey: "task-1" });
    authPolicyMock.enforceRunAccess.mockRejectedValueOnce(
      new authzMock.AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }),
    );
    const denied = await run({ idempotencyKey: "task-1" });
    expect(denied).toHaveProperty("error");
    expect(denied).not.toHaveProperty("runId");
  });
});

describe("the start key helpers", () => {
  it("bounds the key: 1 to 200 characters of letters, digits and . _ : / -", async () => {
    const { isValidAgentRunStartKey, AGENT_RUN_START_KEY_MAX_LENGTH } = await import("../agent-run-start-key");
    expect(isValidAgentRunStartKey("a")).toBe(true);
    expect(isValidAgentRunStartKey("proj_1/task.2:v-3")).toBe(true);
    expect(isValidAgentRunStartKey("x".repeat(AGENT_RUN_START_KEY_MAX_LENGTH))).toBe(true);
    expect(isValidAgentRunStartKey("x".repeat(AGENT_RUN_START_KEY_MAX_LENGTH + 1))).toBe(false);
    expect(isValidAgentRunStartKey(7)).toBe(false);
  });

  it("the tool schema states the same bound", async () => {
    const { AGENT_RUN_START_KEY_MAX_LENGTH } = await import("../agent-run-start-key");
    const { AGENT_BUILDER_TOOL_META } = await import("../mcp/schemas");
    const accepts = (idempotencyKey?: string) =>
      AGENT_BUILDER_TOOL_META.agent_run!.inputSchema.safeParse({ templateId: "tpl-1", idempotencyKey }).success;
    expect(accepts("x".repeat(AGENT_RUN_START_KEY_MAX_LENGTH))).toBe(true);
    expect(accepts("x".repeat(AGENT_RUN_START_KEY_MAX_LENGTH + 1))).toBe(false);
    expect(accepts()).toBe(true);
  });

  it("binds the person first, then the verified starting run, else no scope", async () => {
    const { agentRunStartKeyScope } = await import("../agent-run-start-key");
    expect(agentRunStartKeyScope({ userId: "u", startedByRunId: "r" })).toBe("user:u");
    expect(agentRunStartKeyScope({ userId: null, startedByRunId: "r" })).toBe("run:r");
    expect(agentRunStartKeyScope({})).toBeNull();
  });

  it("derives different stored keys per organization, scope and key", async () => {
    const { deriveAgentRunStartKey } = await import("../agent-run-start-key");
    const base = deriveAgentRunStartKey("org-1", "user:u", "k");
    expect(deriveAgentRunStartKey("org-1", "user:u", "k")).toBe(base);
    expect(deriveAgentRunStartKey("org-2", "user:u", "k")).not.toBe(base);
    expect(deriveAgentRunStartKey("org-1", "user:v", "k")).not.toBe(base);
    expect(deriveAgentRunStartKey("org-1", "user:u", "k2")).not.toBe(base);
  });
});
