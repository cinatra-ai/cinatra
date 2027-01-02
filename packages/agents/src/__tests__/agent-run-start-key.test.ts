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
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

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
  // The start check reads the memberships: a read that works and finds none.
  resolveActorGrantsForUserInOrg: vi.fn(async () => ({ teamIds: [], projectGrants: [] })),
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
  readAgentRunLaunchScopeAnchor: vi.fn(async (): Promise<unknown> => null),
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
// The starter run's raw ceiling column (cinatra#6285): read from the same
// in-memory table below, so a stored value is seen exactly as it was written.
const runRowMock = vi.hoisted(() => ({ readAgentRunRowForOrgWriteAuthority: vi.fn(async (_id: string): Promise<unknown> => null) }));
vi.mock("../org-write-run-row", () => runRowMock);
// The limit of a run is read from its template row; there is no database here.
vi.mock("../agent-run-serde", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-run-serde")>()),
  deriveRunOboCeilingJson: async () => JSON.stringify([{ tier: "organization", id: "org-1" }]),
}));


// ---------------------------------------------------------------------------
// auth-policy mock — we let enforceRunAccess's behavior be controlled per-test
// ---------------------------------------------------------------------------
const authPolicyMock = vi.hoisted(() => ({
  OPERATION_PERMISSION: { execute: "run.resume" },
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
// The three "can it start now" gates and the runtime probe, open unless a case closes one.
const gateMock = vi.hoisted(() => ({
  assertAgentPackageRunnable: vi.fn(async (): Promise<{ error: string } | null> => null),
  preflightWayflowAgent: vi.fn(async (): Promise<Record<string, unknown>> => ({ code: "OK" })),
}));
vi.mock("../runtime-install-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime-install-gate")>()),
  assertAgentPackageRunnable: gateMock.assertAgentPackageRunnable,
}));
vi.mock("../wayflow-preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wayflow-preflight")>()),
  preflightWayflowAgent: gateMock.preflightWayflowAgent,
}));
vi.mock("@/lib/agent-run-readiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-readiness")>()),
  assertAgentRunReadyByPackage: vi.fn(async () => null),
}));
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
// The start check reads the installer and the co-owners: this agent has none.
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionInstalledBy: vi.fn(async () => null),
  readExtensionCoOwners: vi.fn(async () => []),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
  readUserIsPlatformAdminStrict: vi.fn(async () => false),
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
  storeMock.readAgentRunById.mockImplementation((async (id: string) => {
    const hit = rows.find((r) => r.id === id);
    return hit ? { ...hit } : null;
  }) as never);
  runRowMock.readAgentRunRowForOrgWriteAuthority.mockImplementation(async (id: string) => {
    const hit = rows.find((r) => r.id === id) as (Row & { oboCeiling?: unknown }) | undefined;
    return hit ? { orgId: hit.orgId, status: hit.status, oboCeiling: hit.oboCeiling ?? null } : null;
  });
}

async function run(
  input: Record<string, unknown>,
  opts: { userId?: string; org?: string; chat?: boolean; frame?: Record<string, unknown>; oboCeiling?: unknown } = {},
) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  authSessionMock.getAuthSession.mockResolvedValue({
    ...SESSION_WITH_ORG,
    session: { ...SESSION_WITH_ORG.session, activeOrganizationId: opts.org ?? "org-1" },
  });
  const start = () => createAgentBuilderPrimitiveHandlers().agent_run({
    primitiveName: "agent_run",
    input: { templateId: "tpl-1", ...input },
    actor: {
      actorType: opts.chat ? "human" : "model", source: opts.chat ? "mcp" : "agent",
      userId: opts.userId ?? "owner-1", ...(opts.chat ? { launchOrigin: "chat" } : {}),
      ...(opts.oboCeiling ? { oboCeiling: opts.oboCeiling } : {}),
    } as never,
    mode: "deterministic",
  });
  if (!opts.frame) return (await start()) as Record<string, unknown>;
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  return (await mcpRequestContextStorage.run(opts.frame as never, start)) as Record<string, unknown>;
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

  const TIMED = { kind: "scheduled", runAt: "2099-01-01T10:00", timezone: "UTC" };

  it("refuses a time stated the wrong way for its caller, before a run exists -7454", async () => {
    expect((await run({ startAt: "2099-01-01T10:00:00Z" }, { chat: true })).error).toMatch(/person is present/);
    expect((await run({ schedule: TIMED })).error).toMatch(/none is present/);
    expect((await run({ schedule: { ...TIMED, runAt: "2001-01-01T10:00" } }, { chat: true })).error).toMatch(/over or does not exist/);
    expect((await run({ schedule: { ...TIMED, runAt: "2099-02-30T10:00" } }, { chat: true })).error).toMatch(/over or does not exist/);
    const selection = {
      frequency: "weekly", interval: 1, weekdays: [1], dayOfMonth: 1, monthlyMode: "date", nthWeek: 1,
      monthlyWeekday: 1, quarterAnchor: "start", yearlyMonth: 1, hour: 9, minute: 0,
    };
    const weekly = { kind: "recurring", timezone: "Nowhere/None", selection };
    expect((await run({ schedule: weekly }, { chat: true })).error).toMatch(/over or does not exist/);
    expect((await run({ schedule: { kind: "scheduled" } }, { chat: true })).error).toMatch(/cannot|not a schedule/);
    expect(inserts).toBe(0);
    const { START_AT_INVALID } = await import("../later-start");
    expect((await run({ startAt: "invalid" })).error).toBe(START_AT_INVALID);
  });

  it("keeps the stated time on the run and says that it is not confirmed -7454", async () => {
    const answer = await run({ schedule: TIMED }, { chat: true });
    expect(storeMock.createAgentRun.mock.calls[0]?.[0]).toMatchObject({ statedSchedule: TIMED, humanPresent: true });
    expect(answer).toMatchObject({ scheduleConfirmed: false });
    expect(await run({}, { chat: true })).not.toHaveProperty("scheduleConfirmed");
  });

  it("the same key after the stated time has passed still answers the first run, and a new start is refused -7454", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2098-12-31T10:00:00Z"));
      const first = await run({ idempotencyKey: "stated", schedule: TIMED }, { chat: true });
      rows[0]!.status = "pending_trigger";
      vi.setSystemTime(new Date("2099-01-01T10:00:01Z"));
      expect(await run({ idempotencyKey: "stated", schedule: TIMED }, { chat: true })).toMatchObject({
        runId: first.runId, status: "pending_trigger", alreadyStarted: true,
      });
      expect((await run({ idempotencyKey: "another", schedule: TIMED }, { chat: true })).error).toMatch(/over or does not exist/);
      expect(inserts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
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
    expect(second).toMatchObject({ runId: first.runId, status: "queued", alreadyStarted: true, requeued: true });
    expect(inserts).toBe(1);
    expect(enqueueMock.mock.calls.map(([record]) => record.runId)).toEqual([first.runId, first.runId]);
  });

  describe("a queued first run that cannot be put in the queue again now", () => {
    const PACKAGE_NAME = "@acme/thing-agent";
    const packagedTemplate = {
      id: "tpl-1", name: "Thing", agentAuthPolicy: null, status: "published",
      sourceType: "internal", packageName: PACKAGE_NAME, packageVersion: "1.0.0", type: "leaf",
    };
    const expectFirstRunNamed = (answer: Record<string, unknown>, runId: unknown, reason: string) => {
      expect(answer).not.toHaveProperty("error");
      expect(answer).toMatchObject({
        runId, status: "queued", alreadyStarted: true, requeued: false,
        requeueRefusal: { error: expect.stringContaining(reason) },
      });
      expect(String(answer.message)).toContain(reason);
      expect(inserts).toBe(1);
      expect(enqueueMock).toHaveBeenCalledTimes(1);
    };

    beforeEach(() => {
      storeMock.readAgentTemplateById.mockResolvedValue(packagedTemplate as never);
      gateMock.preflightWayflowAgent.mockResolvedValue({ code: "OK" });
      gateMock.assertAgentPackageRunnable.mockResolvedValue(null);
      return () => {
        storeMock.readAgentTemplateById.mockResolvedValue({ ...packagedTemplate, packageName: null } as never);
        gateMock.preflightWayflowAgent.mockResolvedValue({ code: "OK" });
        gateMock.assertAgentPackageRunnable.mockResolvedValue(null);
      };
    });

    it("the runtime lost the package's mount: the answer names the first run and the reason", async () => {
      const first = await run({ idempotencyKey: "task-mount" });
      const lost = {
        code: "WAYFLOW_AGENT_NOT_REGISTERED", error: `${PACKAGE_NAME} is not mounted.`,
        packageName: PACKAGE_NAME, expectedUrl: "http://runtime/agent",
      };
      gateMock.preflightWayflowAgent.mockResolvedValue(lost);
      expectFirstRunNamed(await run({ idempotencyKey: "task-mount" }), first.runId, "is not mounted");
      expect(gateMock.preflightWayflowAgent).toHaveBeenLastCalledWith(PACKAGE_NAME);
      // A key that has no run yet is refused as before, and starts nothing.
      expect(await run({ idempotencyKey: "task-new" })).toEqual(lost);
      expect(inserts).toBe(1);
      // The mount is back: the same key puts the first run in the queue again.
      gateMock.preflightWayflowAgent.mockResolvedValue({ code: "OK" });
      expect(await run({ idempotencyKey: "task-mount" })).toMatchObject({ runId: first.runId, requeued: true });
      expect(enqueueMock).toHaveBeenCalledTimes(2);
    });

    it("the package was archived: the answer names the first run and the reason", async () => {
      const first = await run({ idempotencyKey: "task-archived" });
      gateMock.assertAgentPackageRunnable.mockResolvedValue({ error: "The package is archived." });
      expectFirstRunNamed(await run({ idempotencyKey: "task-archived" }), first.runId, "is archived");
      expect(await run({ idempotencyKey: "task-new" })).toEqual({ code: "AGENT_NOT_INSTALLED", error: "The package is archived." });
      expect(await run({})).toEqual({ code: "AGENT_NOT_INSTALLED", error: "The package is archived." });
      expect(inserts).toBe(1);
      // A first run that already left the queue is answered without a second fact.
      rows[0]!.status = "completed";
      const done = await run({ idempotencyKey: "task-archived" });
      expect(done).toMatchObject({ runId: first.runId, status: "completed", alreadyStarted: true });
      expect(done).not.toHaveProperty("requeued");
    });

    it("the queue refuses the job: the answer names the first run and the reason", async () => {
      const first = await run({ idempotencyKey: "task-queue" });
      enqueueMock.mockClear();
      enqueueMock.mockRejectedValueOnce(new Error("the queue is away"));
      expectFirstRunNamed(await run({ idempotencyKey: "task-queue" }), first.runId, "the queue is away");
    });
  });

  it("a first run this caller may not read is not named", async () => {
    const first = await run({ idempotencyKey: "task-unreadable" });
    storeMock.readAgentRunById.mockRejectedValueOnce(
      new authzMock.AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." }),
    );
    const refused = await run({ idempotencyKey: "task-unreadable" });
    expect(refused).toEqual({ code: "AGENT_RUN_START_KEY_UNREADABLE", error: "Run access denied." });
    expect(JSON.stringify(refused)).not.toContain(String(first.runId));
    expect(inserts).toBe(1);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it.each([".", "_", ":", "/", "-", "a", "7"])("accepts a key that begins with %j", async (begin) => {
    const { AGENT_BUILDER_TOOL_META } = await import("../mcp/schemas");
    const idempotencyKey = `${begin}task`;
    expect(AGENT_BUILDER_TOOL_META.agent_run!.inputSchema.safeParse({ templateId: "tpl-1", idempotencyKey }).success).toBe(true);
    const first = await run({ idempotencyKey });
    expect(first).not.toHaveProperty("error");
    expect(await run({ idempotencyKey })).toMatchObject({ runId: first.runId, alreadyStarted: true });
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
    expect(other).toEqual({ code: "AGENT_RUN_START_KEY_OTHER_AGENT", error: "This idempotencyKey already started a different agent. Nothing was started." });
    expect(inserts).toBe(1);
  });

  it.each(["", " task", "task 1", "task\n1", "x".repeat(201), "täsk"])(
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

// cinatra#6285: a rule project dispatch enforced is kept on the generic road.
// A run started by another run is never wider than that run: the starter's
// PERSISTED ceiling is the compose operand, read server-side. The store mock
// below composes with the real shared primitive, so the minted chain is the
// one createAgentRun would persist.
describe("a run started by another run is never wider than that run", () => {
  type Chain = Array<{ tier: "user" | "team" | "organization" | "workspace" | "project"; id: string }>;
  const ORG = { tier: "organization", id: "org-1" } as const;
  const TEAM_A: Chain = [{ tier: "team", id: "team-a" }, ORG];
  const STARTER = "starter-run";
  const signedFrame = (oboCeiling: Chain = TEAM_A) => ({
    delegatedActor: { delegation: "agent_run" as const, runId: STARTER, userId: "owner-1", orgId: "org-1", platformRole: "member" as const, oboCeiling },
  });
  let childAnchor: Chain = [ORG];
  const minted = new Map<string, Chain>();
  const createdWith = () =>
    (storeMock.createAgentRun.mock.calls as unknown as Array<[{ parentOboCeiling?: Chain | null }]>).map(([input]) => input.parentOboCeiling);

  beforeAll(async () => {
    await import("../mcp/handlers");
  }, 180_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    authPolicyMock.enforceRunAccess.mockImplementation(async () => undefined);
    seedOwnerSession();
    storeMock.readAgentVersionsByTemplate.mockResolvedValue([{ id: "ver-1" }]);
    installRunTable();
    childAnchor = [ORG];
    minted.clear();
    const { composeOboCeilingChain, OboCeilingCompositionError } = await import("@cinatra-ai/mcp-server/obo-ceiling");
    const insert = storeMock.createAgentRun.getMockImplementation()!;
    storeMock.createAgentRun.mockImplementation((async (input: { id: string; templateId: string; parentOboCeiling?: Chain | null }) => {
      let chain: Chain = childAnchor;
      if (input.parentOboCeiling && input.parentOboCeiling.length > 0) {
        const composed = composeOboCeilingChain(input.parentOboCeiling, childAnchor);
        if (!composed.ok) throw new OboCeilingCompositionError(composed);
        chain = composed.chain;
      }
      const row = await insert(input as never);
      if (!minted.has(row.id)) minted.set(row.id, chain);
      return row;
    }) as never);
    // The starting run: a team-anchored agent run, live in the same organization.
    rows.push({ id: STARTER, templateId: "tpl-parent", orgId: "org-1", runBy: "owner-1", status: "running", idempotencyKey: null, oboCeiling: JSON.stringify(TEAM_A) } as never);
  });

  it("copies the starting run's stored launch scope to the child", async () => {
    const anchor = { v: 1, kind: "team", id: "team-a" };
    storeMock.readAgentRunLaunchScopeAnchor.mockResolvedValueOnce(anchor);
    await run({ idempotencyKey: "child-scope" }, { frame: signedFrame() });
    expect(storeMock.readAgentRunLaunchScopeAnchor).toHaveBeenCalledWith(STARTER, "org-1");
    expect(storeMock.createAgentRun.mock.calls[0]?.[0]).toMatchObject({ launchScopeAnchor: anchor });
  });

  it("the child is narrowed by the starting run's persisted ceiling, not by the frame's", async () => {
    // The frame claims a wider ceiling; the persisted chain of the starter decides.
    const child = await run({}, { frame: signedFrame([ORG]), oboCeiling: [ORG] });
    expect(child).toMatchObject({ status: "queued" });
    expect(createdWith()).toEqual([TEAM_A]);
    expect(minted.get(String(child.runId))).toEqual(expect.arrayContaining([{ tier: "team", id: "team-a" }, ORG]));
  });

  it("the verified run seam is narrowed the same way", async () => {
    const child = await run({}, { frame: { verifiedRunScopeId: STARTER } });
    expect(child).toMatchObject({ status: "queued" });
    expect(createdWith()).toEqual([TEAM_A]);
  });

  it("a disjoint chain is refused and starts nothing", async () => {
    childAnchor = [{ tier: "team", id: "team-b" }, ORG];
    const refused = await run({}, { frame: signedFrame() });
    expect(refused).toEqual({ error: "The starting run's scope does not cover this agent. Nothing was started.", code: "AGENT_OBO_CEILING_DISJOINT" });
    expect(inserts).toBe(0);
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it("a starting run that cannot be read in this organization starts nothing", async () => {
    rows[0]!.orgId = "org-2";
    const refused = await run({}, { frame: signedFrame() });
    expect(refused).toHaveProperty("error");
    expect(refused).not.toHaveProperty("runId");
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
    rows.length = 0;
    expect(await run({}, { frame: { verifiedRunScopeId: STARTER } })).not.toHaveProperty("runId");
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
  });

  it("a starting run with no ceiling recorded: nothing to compose, the child keeps its own agent's ceiling", async () => {
    (rows[0] as { oboCeiling?: unknown }).oboCeiling = null;
    const child = await run({}, { frame: { verifiedRunScopeId: STARTER } });
    expect(child).toMatchObject({ status: "queued" });
    expect(createdWith()).toEqual([null]);
    expect(minted.get(String(child.runId))).toEqual([ORG]);
    // A frame that carries its own ceiling still narrows the child.
    const framed = await run({}, { frame: signedFrame(), oboCeiling: TEAM_A });
    expect(framed).toMatchObject({ status: "queued" });
    expect(createdWith()[1]).toEqual(TEAM_A);
  });

  it.each(["not json", "", "[]", "null", JSON.stringify({ tier: "team", id: "team-a" }), JSON.stringify([{ tier: "galaxy", id: "x" }])])(
    "a starting run whose stored ceiling %j is not a valid chain starts nothing",
    async (stored) => {
      (rows[0] as { oboCeiling?: unknown }).oboCeiling = stored;
      const refused = await run({}, { frame: signedFrame() });
      expect(refused).toMatchObject({ error: expect.stringContaining("not a valid chain") });
      expect(refused).not.toHaveProperty("runId");
      expect(storeMock.createAgentRun).not.toHaveBeenCalled();
      expect(enqueueMock).not.toHaveBeenCalled();
    },
  );

  it("a call outside a run frame is unchanged: no parent ceiling, the child's own anchor", async () => {
    const child = await run({});
    expect(child).toMatchObject({ status: "queued" });
    expect(createdWith()).toEqual([null]);
    expect(storeMock.readAgentRunById).not.toHaveBeenCalled();
    expect(runRowMock.readAgentRunRowForOrgWriteAuthority).not.toHaveBeenCalled();
    expect(minted.get(String(child.runId))).toEqual([ORG]);
  });

  it("the same start key from a run still answers with the first run", async () => {
    const first = await run({ idempotencyKey: "child-1" }, { frame: signedFrame() });
    const second = await run({ idempotencyKey: "child-1" }, { frame: signedFrame() });
    expect(first).toMatchObject({ status: "queued" });
    expect(second).toMatchObject({ runId: first.runId, alreadyStarted: true });
    expect(inserts).toBe(1);
    // Every start that reaches the store carries the starter ceiling.
    expect(createdWith().length).toBeGreaterThan(0);
    for (const ceiling of createdWith()) expect(ceiling).toEqual(TEAM_A);
  });
});

describe("the start key helpers", () => {
  it("bounds the key: 1 to 200 characters of letters, digits and . _ : / -", async () => {
    const { isValidAgentRunStartKey } = await import("../run-start-creation-preflight");
    expect(isValidAgentRunStartKey("a")).toBe(true);
    expect(isValidAgentRunStartKey("proj_1/task.2:v-3")).toBe(true);
    expect(isValidAgentRunStartKey("x".repeat(200))).toBe(true);
    expect(isValidAgentRunStartKey("x".repeat(201))).toBe(false);
    expect(isValidAgentRunStartKey(7)).toBe(false);
  });

  it("the tool schema checks and states the same grammar", async () => {
    const { AGENT_RUN_START_KEY_INVALID, isValidAgentRunStartKey } = await import("../run-start-creation-preflight");
    const { AGENT_BUILDER_TOOL_META } = await import("../mcp/schemas");
    const accepts = (idempotencyKey?: string) =>
      AGENT_BUILDER_TOOL_META.agent_run!.inputSchema.safeParse({ templateId: "tpl-1", idempotencyKey }).success;
    expect(accepts("x".repeat(200))).toBe(true);
    expect(accepts("x".repeat(201))).toBe(false);
    expect(accepts()).toBe(true);
    for (const key of ["", " a", "a b", "a\n", "-", ".a", "_", ":", "/x", "a:b/c.d_e-f", "ä"]) {
      expect([key, accepts(key)]).toEqual([key, isValidAgentRunStartKey(key)]);
    }
    const { AGENT_RUN_START_KEY_GRAMMAR } = await import("../run-status");
    const shape = (AGENT_BUILDER_TOOL_META.agent_run!.inputSchema as unknown as { shape: Record<string, { description?: string }> }).shape;
    expect(shape.idempotencyKey!.description).toContain(AGENT_RUN_START_KEY_GRAMMAR);
    expect(AGENT_RUN_START_KEY_INVALID).toContain(AGENT_RUN_START_KEY_GRAMMAR);
  });

  it("binds the person first, then the verified starting run, else no scope", async () => {
    const { agentRunStartKeyScope } = await import("../run-start-creation-preflight");
    expect(agentRunStartKeyScope({ userId: "u", startedByRunId: "r" })).toBe("user:u");
    expect(agentRunStartKeyScope({ userId: null, startedByRunId: "r" })).toBe("run:r");
    expect(agentRunStartKeyScope({})).toBeNull();
  });

  it("derives different stored keys per organization, scope and key", async () => {
    const { deriveAgentRunStartKey } = await import("../run-start-creation-preflight");
    const base = deriveAgentRunStartKey("org-1", "user:u", "k", null);
    expect(deriveAgentRunStartKey("org-1", "user:u", "k", null)).toBe(base);
    expect(deriveAgentRunStartKey("org-2", "user:u", "k", null)).not.toBe(base);
    expect(deriveAgentRunStartKey("org-1", "user:v", "k", null)).not.toBe(base);
    expect(deriveAgentRunStartKey("org-1", "user:u", "k2", null)).not.toBe(base);
  });

  it("binds the scope ceiling as a set: equal ceilings share a key, any other has its own", async () => {
    const { deriveAgentRunStartKey } = await import("../run-start-creation-preflight");
    const org = { tier: "organization", id: "org-1" } as const;
    const team = (id: string) => ({ tier: "team", id }) as const;
    const key = (ceiling: Parameters<typeof deriveAgentRunStartKey>[3]) => deriveAgentRunStartKey("org-1", "user:u", "k", ceiling);
    const base = key([team("a"), org]);
    expect(key([org, team("a"), org])).toBe(base);
    for (const other of [[team("b"), org], [org], null]) expect(key(other)).not.toBe(base);
    expect(key(undefined)).toBe(key(null));
    // The runs above count too: one person, started under two teams, has two keys.
    const person = (...within: Array<ReturnType<typeof team>>) => [{ tier: "user", id: "u", within } as const, org];
    expect(key(person(team("a"), team("b")))).toBe(key(person(team("b"), team("a"))));
    expect(new Set([person(), person(team("a")), person(team("b")), person(team("a"), team("b"))].map(key)).size).toBe(4);
  });
});

describe("agent_run with chosen context items (cinatra#7756)", () => {
  const SLOT = Symbol.for("cinatra.agents.contextStartPicks.v1");
  const hostSlot = globalThis as unknown as Record<symbol, unknown>;
  const checkStartPicks = vi.fn();
  const contextItems = [{ slotId: "brandVoice", artifactId: "art-1" }];

  beforeEach(() => {
    vi.clearAllMocks();
    authPolicyMock.enforceRunAccess.mockImplementation(async () => undefined);
    seedOwnerSession();
    storeMock.readAgentVersionsByTemplate.mockResolvedValue([{ id: "ver-1" }]);
    installRunTable();
    checkStartPicks.mockResolvedValue({ ok: true, stored: '{"brandVoice":[]}' });
    hostSlot[SLOT] = { checkStartPicks, listAgentContextSlots: async () => [] };
  });
  afterEach(() => {
    delete hostSlot[SLOT];
  });
  const expectNoRun = () => {
    expect(storeMock.createAgentRun).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
  };

  it("checks the items for the run it makes and keeps them with it", async () => {
    expect(await run({ contextItems }, { chat: true })).toMatchObject({ runId: expect.any(String) });
    // the insert takes a second argument, so the first one is read on its own
    const [inserted] = storeMock.createAgentRun.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(inserted.contextPicks).toBe('{"brandVoice":[]}');
    expect(checkStartPicks).toHaveBeenCalledWith(
      expect.objectContaining({
        picks: contextItems,
        run: expect.objectContaining({ id: inserted.id, runBy: "owner-1", orgId: "org-1", sourceType: "agent_builder", oboCeiling: [{ tier: "organization", id: "org-1" }] }),
      }),
    );
  });

  it("creates no run for a wrong item and says which one", async () => {
    checkStartPicks.mockResolvedValue({ ok: false, error: "Item art-1 cannot be used." });
    expect((await run({ contextItems }, { chat: true })).error).toBe("Item art-1 cannot be used.");
    expectNoRun();
  });

  it("creates no run when nothing can check the items", async () => {
    delete hostSlot[SLOT];
    expect((await run({ contextItems }, { chat: true })).error).toContain("cannot be checked here");
    expectNoRun();
  });

  it("takes no items where no person is present, and none for a repeating schedule", async () => {
    expect((await run({ contextItems })).error).toMatch(/needs a person/);
    const selection = {
      frequency: "weekly", interval: 1, weekdays: [1], dayOfMonth: 1, monthlyMode: "date", nthWeek: 1,
      monthlyWeekday: 1, quarterAnchor: "start", yearlyMonth: 1, hour: 9, minute: 0,
    };
    const schedule = { kind: "recurring", timezone: "UTC", selection };
    expect((await run({ contextItems, schedule }, { chat: true })).error).toMatch(/repeating schedule/);
    expect(checkStartPicks).not.toHaveBeenCalled();
    expectNoRun();
  });
});
