// cinatra#6459 (maintainer decision of 2026-12-22) — a package job queued
// during an agent run runs later, outside the run. The jobs port records the
// run and the person's decision of the run's visit on the job; when the job's
// worker calls an outward tool, the MCP boundary admits it only on that
// decision, and refuses (and audits) it without one. A job queued outside any
// run keeps today's decision.
//
// A made-up package registers a worker through its real jobs port and queues
// through the real `ctx.jobs.enqueue`; the real outer job dispatcher hands the
// job to the boot-registered package-job dispatcher; the worker calls the real
// `enforceMcpBoundary` with a core tool that acts outward. Test doubles:
// the queue (held, no Redis), the per-organisation access slot, the audit
// writer, and the decision read of the run store.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@/lib/register-run-wait-notifier", () => ({}));
vi.mock("@/lib/background-jobs-notify", () => ({
  notifyJobLifecycle: vi.fn(async () => undefined),
  notifyJobStarted: vi.fn(async () => undefined),
}));

const { queuedJobs, readDecisionMock, readRunMock } = vi.hoisted(() => ({
  queuedJobs: [] as Array<{ name: string; data: Record<string, unknown> }>,
  readDecisionMock: vi.fn<(runId: string, decisionId: string) => Promise<unknown>>(),
  readRunMock: vi.fn<(runId: string) => Promise<unknown>>(),
}));
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readDecisionOfRun: readDecisionMock,
  readAgentRunById: readRunMock,
}));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAuthSession: async () => null,
  getActorContext: async () => null,
}));
// Queue edge: the queue holds what is added (wire data), no Redis.
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<typeof import("bullmq")>();
  class HeldQueue {
    async add(name: string, data: Record<string, unknown>) {
      queuedJobs.push({ name, data: JSON.parse(JSON.stringify(data)) });
      return { id: `held-${queuedJobs.length}` };
    }
    async getJob() {
      return null;
    }
    async waitUntilReady() {}
    async close() {}
  }
  class InertWorker {
    on() {
      return this;
    }
    async waitUntilReady() {}
    async close() {}
  }
  class InertQueueEvents {
    on() {
      return this;
    }
    async close() {}
  }
  return { ...actual, Queue: HeldQueue, Worker: InertWorker, QueueEvents: InertQueueEvents };
});
vi.mock("ioredis", () => ({
  default: class InertRedis {
    on() {
      return this;
    }
    async quit() {
      return "OK";
    }
  },
}));

import type { Job } from "bullmq";
import { UnrecoverableError } from "bullmq";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import * as auditModule from "@/lib/authz/audit";
import { enforceMcpBoundary, type McpBoundaryDecision } from "@/lib/authz/mcp-boundary";
import { __dispatchBackgroundJobForS2Tests as dispatch } from "@/lib/background-jobs";
import { createExtensionHostContext } from "@/lib/extension-host-context";

const loadJobDispatch = () => import("../extension-job-dispatch");

const PKG = "@made-up-vendor/made-up-run-job-extension";
const LOCAL = "made-up-send";
const WORKERS_KEY = Symbol.for("@cinatra-ai/host:extension-job-workers");
// A core tool whose registration states that it acts outward; a member may call it off a run frame.
const OUTWARD_TOOL = "agent_registry_publish";
const REASON = "outward_effect_requires_recorded_decision";

const person: ActorContext = {
  principalType: "HumanUser",
  principalId: "u-person",
  organizationId: "org-person",
  platformRole: "member",
  orgRole: "member",
  authSource: "ui",
  policyVersion: POLICY_VERSION,
};

const runFrame = (extra: Record<string, unknown> = {}) =>
  ({ orgId: "org-person", userId: "u-person", runId: "run-1", ...extra }) as never;

const released = { id: "decision-1", runId: "run-1", orgId: "org-person", status: "released", decidedBy: "u-person" };

type Access = (packageName: string, actor: ActorContext) => Promise<{ actor: ActorContext } | { refused: string }>;
const slots = globalThis as unknown as { __cinatraExtensionJobAccess?: Access } & Record<symbol, unknown>;

let auditSpy: ReturnType<typeof vi.spyOn>;
let decisions: McpBoundaryDecision[];

/** Registers the made-up worker: it calls the outward tool through the boundary, as the job's person. */
function registerOutwardWorker() {
  const ctx = createExtensionHostContext(PKG, ["jobs"]);
  ctx.jobs.registerWorker(LOCAL, async () => {
    decisions.push(
      await enforceMcpBoundary({
        primitiveName: OUTWARD_TOOL,
        declaresOutward: true,
        ctx: { orgId: "org-person", userId: "u-person" },
        delegatedRestricted: false,
      }),
    );
  });
  return ctx;
}

async function runQueuedJob() {
  expect(queuedJobs).toHaveLength(1);
  const { name, data } = queuedJobs[0]!;
  return dispatch({ name, id: "job-1", data } as unknown as Job);
}

beforeEach(async () => {
  queuedJobs.length = 0;
  decisions = [];
  readDecisionMock.mockReset();
  slots.__cinatraExtensionJobAccess = async (_packageName, actor) => ({ actor });
  (await loadJobDispatch()).registerExtensionJobDispatch();
  (slots[WORKERS_KEY] as Map<string, unknown> | undefined)?.clear();
  auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
});

afterEach(() => {
  delete slots.__cinatraExtensionJobAccess;
  (slots[WORKERS_KEY] as Map<string, unknown> | undefined)?.clear();
  auditSpy.mockRestore();
});

describe("a package job queued from an agent run carries the run and the person's decision (cinatra#6459)", () => {
  it("queued on a run frame with a released decision: the job records both, and its outward call is admitted", async () => {
    readDecisionMock.mockResolvedValue(released);
    const ctx = registerOutwardWorker();
    await mcpRequestContextStorage.run(runFrame({ verifiedPublishDecisionId: "decision-1" }), () =>
      withActorContext(person, () => ctx.jobs.enqueue(LOCAL, { n: 1 })),
    );
    expect(queuedJobs[0]?.data.__agentRun).toEqual({
      runId: "run-1",
      orgId: "org-person",
      publishDecisionId: "decision-1",
    });
    await runQueuedJob();
    expect(decisions).toEqual([{ allowed: true }]);
    expect(readDecisionMock).toHaveBeenCalledWith("run-1", "decision-1");
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: OUTWARD_TOOL,
        decision: "allowed",
        runId: "run-1",
        metadata: expect.objectContaining({ via: "job_carried_decision", publishDecisionId: "decision-1" }),
      }),
    );
  });

  it("queued on a run frame without a decision: the job's outward call is refused, and the refusal is recorded", async () => {
    const ctx = registerOutwardWorker();
    await mcpRequestContextStorage.run(runFrame(), () =>
      withActorContext(person, () => ctx.jobs.enqueue(LOCAL, { n: 1 })),
    );
    expect(queuedJobs[0]?.data.__agentRun).toEqual({ runId: "run-1", orgId: "org-person", publishDecisionId: null });
    await runQueuedJob();
    expect(decisions).toEqual([{ allowed: false, reason: `${REASON}:job_decision_missing`, shouldBlock: true }]);
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: OUTWARD_TOOL,
        decision: "denied",
        runId: "run-1",
        metadata: expect.objectContaining({ reason: `${REASON}:job_decision_missing`, boundary: "package_job" }),
      }),
    );
  });

  it("a carried decision that is not released (or of another organisation) refuses the outward call", async () => {
    const ctx = registerOutwardWorker();
    await mcpRequestContextStorage.run(runFrame({ verifiedPublishDecisionId: "decision-1" }), () =>
      withActorContext(person, () => ctx.jobs.enqueue(LOCAL, { n: 1 })),
    );
    for (const row of [null, { ...released, status: "parked", decidedBy: null }, { ...released, orgId: "org-other" }]) {
      readDecisionMock.mockResolvedValueOnce(row);
      await runQueuedJob();
    }
    readDecisionMock.mockRejectedValueOnce(new Error("store down"));
    await runQueuedJob();
    expect(decisions.map((d) => d.reason)).toEqual([
      `${REASON}:job_decision_not_released`,
      `${REASON}:job_decision_not_released`,
      `${REASON}:job_decision_not_released`,
      `${REASON}:action_person_decision_unavailable`,
    ]);
  });

  // red-first-expect: the job names the run
  it("queued while the run's own execution job works: the job records the run, and its outward call needs a decision", async () => {
    const ctx = registerOutwardWorker();
    readRunMock.mockResolvedValueOnce({ id: "run-1", orgId: "org-person", projectId: null, resetGeneration: 0 });
    // The second read stands inside the frame of the execution job, where the package queues.
    readRunMock.mockImplementationOnce(async () => {
      await ctx.jobs.enqueue(LOCAL, { n: 1 });
      return null;
    });
    const { runAgentBuilderExecutionJob } = await import("../../../packages/agents/src/execution");
    await withActorContext(person, () => runAgentBuilderExecutionJob({ runId: "run-1" }, "job-0"));
    expect(queuedJobs[0]?.data.__agentRun, "the job names the run").toEqual({
      runId: "run-1", orgId: "org-person", publishDecisionId: null,
    });
    await runQueuedJob();
    expect(decisions).toEqual([{ allowed: false, reason: `${REASON}:job_decision_missing`, shouldBlock: true }]);
  });

  // red-first-expect: instead of rejecting
  it("queued in the frame of an execution job without an organisation: nothing is queued", async () => {
    const ctx = registerOutwardWorker();
    const queue = mcpRequestContextStorage.run({ runAttempt: { runId: "run-1", resetGeneration: 0 } }, () =>
      ctx.jobs.enqueue(LOCAL, { n: 1 }));
    await expect(queue).rejects.toThrow(/names no organisation/);
    expect(queuedJobs).toEqual([]);
  });

  it("a job queued outside any run keeps today's decision and reads no decision", async () => {
    const ctx = registerOutwardWorker();
    await withActorContext(person, () => ctx.jobs.enqueue(LOCAL, { n: 1 }));
    expect(queuedJobs[0]?.data).not.toHaveProperty("__agentRun");
    await runQueuedJob();
    expect(decisions).toEqual([{ allowed: true }]);
    expect(readDecisionMock).not.toHaveBeenCalled();
  });

  it("a package cannot set the run record itself, and a malformed record is refused before the worker runs", async () => {
    const ctx = registerOutwardWorker();
    await expect(
      withActorContext(person, () =>
        ctx.jobs.enqueue(LOCAL, { __agentRun: { runId: "run-x", orgId: "org-person", publishDecisionId: "d" } }),
      ),
    ).rejects.toThrow(/"__agentRun" is not allowed/);
    expect(queuedJobs).toEqual([]);
    const outcome = await dispatch({
      name: `${PKG}/${LOCAL}`,
      id: "job-1",
      data: { __actorContext: person, __agentRun: { runId: "run-1", orgId: "org-other", publishDecisionId: null } },
    } as unknown as Job).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(UnrecoverableError);
    expect(String(outcome)).toMatch(/record of the agent run it was queued from is not readable/);
    expect(decisions).toEqual([]);
  });

  it("a record of the person's organisation whose run or decision id the run store cannot read is refused before the worker runs", async () => {
    registerOutwardWorker();
    const bad = [
      { runId: "   ", orgId: "org-person", publishDecisionId: "decision-1" },
      { runId: "run-1", orgId: "org-person", publishDecisionId: " \t " },
      { runId: "run-1", orgId: "org-person", publishDecisionId: "d".repeat(257) },
      { runId: "r".repeat(257), orgId: "org-person", publishDecisionId: null },
    ];
    for (const agentRun of bad) {
      const outcome = await dispatch({
        name: `${PKG}/${LOCAL}`,
        id: "job-1",
        data: { __actorContext: person, __agentRun: agentRun },
      } as unknown as Job).then(
        () => "ran",
        (err: unknown) => err,
      );
      expect(outcome).toBeInstanceOf(UnrecoverableError);
      expect(String(outcome)).toMatch(/record of the agent run it was queued from is not readable/);
    }
    expect(decisions).toEqual([]);
    expect(readDecisionMock).not.toHaveBeenCalled();
  });
});
