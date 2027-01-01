/**
 * Regression coverage: approveReviewTaskInternal run-access gate.
 *
 * The helper is auth-neutral by contract, but caller-class-only authenticated
 * entry points (the /api/a2a/resume route) now pass their verified
 * `actorContext` so the helper MIRRORS agent_run_resume — enforcing `execute`
 * THEN `approveHitl` against the resolved run BEFORE any state change, on BOTH
 * the setup-* (#323) and wayflow-* (#322) branches (#1625 F2: resuming a
 * gate drives an execute-tier action, so an approveHitl-only responder is no
 * longer sufficient). This pins:
 *   - when actorContext is supplied and enforceRunAccess THROWS on `execute`
 *     (the FIRST check), no mutation / enqueue happens (deny propagates) — both
 *     setup-* and wayflow-* paths;
 *   - enforceRunAccess is called with the resolved run + the actor + execute;
 *   - when actorContext is omitted, the gate is a no-op (back-compat for the
 *     server-action / MCP callers that already authorized).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#4150: every resume road reads the run's newest publish decision before it
// sends. This suite is about another question, so no publish decision holds its run.
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));

// cinatra#1939 wave 2 (§7.1): the setup CAS runs INSIDE the org-write kernel
// guard now (resumeRunFromSetupApproval). `../db` hands the guard a fake tx that
// answers its own lock/lifecycle/lease queries from kernelAnswers (active org)
// and delegates the writer's CAS to dbMock.update — so the dbMock.update
// assertions below still observe the guarded write.
const kernelAnswers = vi.hoisted(() => ({
  organization: { archivedAt: null as string | null, archiveEpoch: 0 } as
    | { archivedAt: string | null; archiveEpoch: number }
    | null,
  leaseHeld: false,
}));
const dbMock = vi.hoisted(() => {
  const update = vi.fn(() => ({
    set: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [{ id: "updated-row" }]),
      })),
    })),
  }));
  return { update };
});
// cinatra#2485 C: the install-scope run gate reads the agent_runs /
// agent_templates rows straight from the DB (no live Postgres in this suite).
// The gate's own behavior is proven in `agent-template-scope.test.ts`,
// `agent-run-scope-guard.test.ts` and `agent-run-scope-enforcement-wiring.test.ts`
// (which pins that THIS call site keeps its assertion).
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));

vi.mock("../db", async () => {
  const { wrapTxWithOrgWriteKernel } = await import(
    "@cinatra-ai/org-write-kernel/testing"
  );
  const tx = wrapTxWithOrgWriteKernel(
    {
      update: dbMock.update,
      execute: async () => ({ rows: [] }),
      // cinatra#6469: the write reads the run again under its lock; the run waits where the approval was read for.
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "locked-row", status: "pending_approval", a2aTaskId: null, pauseGeneration: 1 }] }) }) }),
    },
    kernelAnswers,
  );
  return {
    db: { transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) },
    agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
  };
});

const bgJobs = vi.hoisted(() => ({
  enqueueBackgroundJob: vi.fn(),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
vi.mock("@/lib/background-jobs", () => bgJobs);

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  writeHitlPrompt: vi.fn(async () => undefined),
}));
vi.mock("../store", () => ({
  ...storeMock,
  readAgentRunById: async (id: string) => { const run = await storeMock.readAgentRunById(id); return run && { pauseGeneration: 1, ...run }; },
}));

const authPolicyMock = vi.hoisted(() => ({
  enforceRunAccess: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));
// Only `enforceRunAccess` is stubbed. `resolveEffectivePolicy` stays REAL so the
// probe's policy assertion below exercises the production resolution order
// (run.authPolicy -> template.agentAuthPolicy -> owner-only default) instead of
// a re-implementation.
vi.mock("../auth-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth-policy")>();
  return { ...actual, enforceRunAccess: authPolicyMock.enforceRunAccess };
});

vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => globalThis.fetch),
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
}));

// cinatra#1939 wave 2 (§7.1): the setup + wayflow resumes ground on the resuming
// principal via resolveOrgRoleForUser; stub the membership read to a member so
// the (real) session mint succeeds on the "allows" / back-compat paths (the
// deny paths throw at enforceRunAccess before ever reaching it).
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));

import { approveReviewTaskInternal } from "../review-task-actions";
import { DEFAULT_AGENT_AUTH_POLICY } from "../auth-policy-types";

const ACTOR = {
  actorType: "a2a" as const,
  source: "a2a" as const,
  userId: "svc-1",
  orgId: "org-1",
  // F2: driving a gate resume is an execute-tier action, so a legitimate A2A
  // responder must carry BOTH run.resume (execute) and run.approveHitl — the
  // exact contract agent_run_resume already enforces.
  tokenScopes: ["run.resume", "run.approveHitl"],
};

describe("approveReviewTaskInternal — actorContext gate", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    storeMock.readRunCoOwners.mockResolvedValue([]);
    authPolicyMock.enforceRunAccess.mockResolvedValue(undefined);
  });

  it("setup-*: denies (propagates enforceRunAccess throw) and never mutates/enqueues", async () => {
    storeMock.readAgentRunById.mockResolvedValue({
      id: "run-1",
      templateId: "tpl-1",
      orgId: "org-victim",
      runBy: "victim-user",
      authPolicy: null,
      status: "pending_approval",
      inputParams: {},
    });
    authPolicyMock.enforceRunAccess.mockRejectedValue(new Error("Run access denied."));

    await expect(
      approveReviewTaskInternal("setup-run-1", "svc-1", { name: "x" }, "name", null, ACTOR),
    ).rejects.toThrow(/Run access denied/);

    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledTimes(1);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(bgJobs.enqueueBackgroundJob).not.toHaveBeenCalled();
  });

  it("setup-*: gate is called BEFORE the not-found error (no existence leak for a null run)", async () => {
    storeMock.readAgentRunById.mockResolvedValue(null);
    // The gate receives null -> production enforceRunAccess throws 404; here the
    // mock is programmed to throw so we assert the gate fires (and the generic
    // 'not found' string is never reached).
    authPolicyMock.enforceRunAccess.mockRejectedValue(new Error("Not found."));

    await expect(
      approveReviewTaskInternal("setup-missing", "svc-1", { x: 1 }, undefined, null, ACTOR),
    ).rejects.toThrow(/Not found\./);
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledTimes(1);
    // execute is the FIRST check (mirrors agent_run_resume) and throws here.
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      null,
      ACTOR,
      "execute",
      undefined,
    );
  });

  it("setup-*: allows when enforceRunAccess resolves — mutates + enqueues with execute+approveHitl gate", async () => {
    storeMock.readAgentRunById.mockResolvedValue({
      id: "run-ok",
      templateId: "tpl-ok",
      orgId: "org-1",
      runBy: "svc-1",
      authPolicy: null,
      status: "pending_approval",
      inputParams: {},
    });

    await approveReviewTaskInternal("setup-run-ok", "svc-1", { name: "x" }, "name", null, ACTOR);

    // BOTH tiers are enforced against the resolved run (execute + approveHitl).
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run-ok", runBy: "svc-1", orgId: "org-1" }),
      ACTOR,
      "execute",
      undefined,
    );
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run-ok", runBy: "svc-1", orgId: "org-1" }),
      ACTOR,
      "approveHitl",
      undefined,
    );
    expect(dbMock.update).toHaveBeenCalledTimes(1);
    expect(bgJobs.enqueueBackgroundJob).toHaveBeenCalledTimes(1);
  });

  // cinatra#2485 item B made this load-bearing: the UI approve action now
  // supplies an actorContext too, so this gate is what stands between an
  // ordinary same-org member and a stranger's run. `enforceRunAccess` SKIPS
  // policy tightening when `effectivePolicy` is falsy, and the authorization
  // kernel's `member` role grants BOTH run.resume and run.approveHitl — so a
  // null policy here would let any org member drive any run's gate.
  it("setup-*: the probe carries a CONCRETE owner-only policy when neither run nor template declares one", async () => {
    storeMock.readAgentRunById.mockResolvedValue({
      id: "run-pol",
      templateId: "tpl-pol",
      orgId: "org-1",
      runBy: "svc-1",
      authPolicy: null,
      status: "pending_approval",
      inputParams: {},
    });
    storeMock.readAgentTemplateById.mockResolvedValue({
      id: "tpl-pol",
      agentAuthPolicy: null,
    });

    await approveReviewTaskInternal("setup-run-pol", "svc-1", { name: "x" }, "name", null, ACTOR);

    const probe = authPolicyMock.enforceRunAccess.mock.calls[0]?.[0] as unknown as {
      effectivePolicy: unknown;
    };
    expect(probe.effectivePolicy).toBeTruthy();
    expect(probe.effectivePolicy).toEqual(DEFAULT_AGENT_AUTH_POLICY);
  });

  it("setup-*: a run-level policy override wins over the default", async () => {
    const override = {
      runListVisibility: ["org"],
      runDataVisibility: ["org"],
      runExecuteVisibility: ["org"],
      allowRunSharing: true,
    };
    storeMock.readAgentRunById.mockResolvedValue({
      id: "run-ov",
      templateId: "tpl-ov",
      orgId: "org-1",
      runBy: "svc-1",
      authPolicy: override,
      status: "pending_approval",
      inputParams: {},
    });

    await approveReviewTaskInternal("setup-run-ov", "svc-1", { name: "x" }, "name", null, ACTOR);

    const probe = authPolicyMock.enforceRunAccess.mock.calls[0]?.[0] as unknown as {
      effectivePolicy: unknown;
    };
    expect(probe.effectivePolicy).toEqual(override);
  });

  it("wayflow-*: denies (propagates throw) before sourceType/sendTask", async () => {
    storeMock.readAgentRunByTaskId.mockResolvedValue({
      id: "run-w",
      templateId: "tpl-w",
      orgId: "org-victim",
      runBy: "victim",
      authPolicy: null,
      status: "pending_approval",
      a2aContextId: "ctx-w",
    });
    authPolicyMock.enforceRunAccess.mockRejectedValue(new Error("Run access denied."));

    await expect(
      approveReviewTaskInternal("wayflow-task-w", "svc-1", undefined, undefined, null, ACTOR),
    ).rejects.toThrow(/Run access denied/);
    // The gate fired against the resolved run before the sourceType guard / any
    // sendTask. execute is the FIRST check and throws here. (readAgentTemplateById
    // is called at most once — by the gate's policy resolution — never a second
    // time for the sourceType branch.)
    expect(authPolicyMock.enforceRunAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run-w", runBy: "victim", orgId: "org-victim" }),
      ACTOR,
      "execute",
      undefined,
    );
    expect(storeMock.readAgentTemplateById.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("back-compat: no actorContext => gate is a no-op (enforceRunAccess not called)", async () => {
    storeMock.readAgentRunById.mockResolvedValue({
      id: "run-bc",
      templateId: "tpl-bc",
      orgId: "org-1",
      runBy: "owner",
      authPolicy: null,
      status: "pending_approval",
      inputParams: {},
    });

    await approveReviewTaskInternal("setup-run-bc", "owner", { name: "x" }, "name");

    expect(authPolicyMock.enforceRunAccess).not.toHaveBeenCalled();
    expect(dbMock.update).toHaveBeenCalledTimes(1);
  });
});
