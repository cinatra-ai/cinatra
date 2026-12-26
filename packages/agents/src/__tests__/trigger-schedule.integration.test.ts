/**
 * Integration tests for trigger-schedule.ts and trigger-release-job.ts.
 *
 * Tests the core trigger scheduling and release behaviors:
 *
 *   scheduleTrigger:
 *     1. immediate → calls markTriggerReleased(runId), returns
 *        { jobSchedulerId: null }.
 *     2. scheduled (future) → enqueues a delayed AGENT_RUN_TRIGGER_RELEASE
 *        job with jobId=`trigger-release-${runId}` and delay=
 *        scheduledAt-now. Returns { jobSchedulerId: id }.
 *     3. scheduled (past) → throws "scheduled time is in the past".
 *     4. recurring → calls queue.upsertJobScheduler with
 *        { pattern, tz } AND { name, data, opts: { attempts: 3,
 *        backoff: { type: "exponential", delay: 5000 } } }.
 *     5. cancelTriggerSchedule(recurring, id) → removeJobScheduler(id).
 *     6. cancelTriggerSchedule(scheduled, id) → getJob(id).remove().
 *
 *   runAgentRunTriggerReleaseJob:
 *     7. type='scheduled' → markTriggerReleased + transitionRunStatus
 *        armed→queued + enqueue AGENT_BUILDER_EXECUTION.
 *     8. type='recurring' → creates a NEW pending_input run with cloned
 *        templateId+inputParams+runBy, arms it as immediate, transitions
 *        pending_input→queued, enqueues execution for the NEW runId.
 *     9. enabled === false → unschedule (recurring) + skip release.
 *    10. Two successive scheduled fires reuse one job id.
 *    11. Deleting a released trigger removes its row.
 *
 * These tests use Postgres and a real BullMQ queue backed by Redis.
 * Spies record queue calls without replacing their behavior.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import {
  scheduleTrigger,
  cancelTriggerSchedule,
} from "../trigger-schedule";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import {
  createOrUpdateRunTrigger,
  readRunTriggerByRunId,
  deleteRunTriggerByRunId,
} from "../trigger-store";
import {
  createAgentRun,
  createAgentTemplate,
  readAgentRunById,
  transitionRunStatus,
} from "../store";
import { db, agentBuilderPool } from "../db";
import { agentRuns, agentTemplates } from "../schema";
import {
  ensureBackgroundJobRuntime,
  getRedisConnection,
} from "@/lib/background-jobs";
import { requireOwnRedisUrl, scheduleCleanup } from "@/lib/test-support/own-redis-url";

const REDIS_KEY = (runId: string) => `trigger:released:${runId}`;

const TEST_ORG_ID = "org-test";
const TEST_USER_ID = "trigger-schedule-member";
const createdTemplateIds: string[] = [];
const AUTH = { orgId: TEST_ORG_ID, can: () => true };

async function ensureParentRun(): Promise<string> {
  const templateId = `tmpl-${randomUUID()}`;
  await createAgentTemplate({
    id: templateId,
    name: "trigger-schedule test fixture",
    sourceNl: "test",
    compiledPlan: [],
    inputSchema: {},
    approvalPolicy: { steps: [] },
    packageName: `@test/${templateId}`,
    orgId: TEST_ORG_ID,
  });
  createdTemplateIds.push(templateId);

  const id = `test-trigger-schedule-${randomUUID()}`;
  await createAgentRun(
    {
      id,
      templateId,
      runBy: TEST_USER_ID,
      inputParams: { hello: "world" },
      orgId: TEST_ORG_ID,
    },
    AUTH,
  );
  return id;
}

describe("trigger-schedule + trigger-release-job", () => {
  let runtime: Awaited<ReturnType<typeof ensureBackgroundJobRuntime>>;
  let redis: Awaited<ReturnType<typeof getRedisConnection>>;
  const createdRunIds: string[] = [];
  let setupStarted = false;

  beforeAll(async () => {
    requireOwnRedisUrl("trigger-schedule.integration.test.ts");
    if (!process.env.SUPABASE_DB_URL) {
      throw new Error(
        "trigger-schedule.integration.test.ts requires SUPABASE_DB_URL — run `cinatra setup branch` first.",
      );
    }
    setupStarted = true;
    // Keep the shared organization and the run owner's live membership.
    await db.execute(sql`
      INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES (${TEST_ORG_ID}, ${"Test Org"}, ${TEST_ORG_ID}, now())
      ON CONFLICT (id) DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES (${TEST_USER_ID}, ${TEST_USER_ID}, ${`${TEST_USER_ID}@example.test`}, false, now(), now())
      ON CONFLICT (id) DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
      VALUES (${`m-${TEST_USER_ID}`}, ${TEST_ORG_ID}, ${TEST_USER_ID}, 'member', now())
      ON CONFLICT (id) DO NOTHING
    `);

    // Keep the worker from executing queued runs before we inspect them.
    runtime = await ensureBackgroundJobRuntime();
    if (!runtime.worker) throw new Error("Expected a BullMQ worker");
    await runtime.worker.pause(true);
    redis = await getRedisConnection();
  });

  afterAll(async () => {
    if (!setupStarted) return;
    const { attempt, finish } = scheduleCleanup();
    // A recurring release can create a clone before its enqueue fails.
    const runIds = new Set(createdRunIds);
    if (createdTemplateIds.length) {
      await attempt(`run lookup for ${createdTemplateIds.join(", ")}`, async () => {
        const runs = await db
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(inArray(agentRuns.templateId, createdTemplateIds));
        for (const run of runs) runIds.add(run.id);
      });
    }
    for (const id of runIds) {
      const releaseId = `trigger-release-${id}`;
      await attempt(`scheduler ${releaseId}`, () =>
        runtime.queue.removeJobScheduler(releaseId),
      );
      for (const jobId of [releaseId, `agent-builder-${id}`]) {
        await attempt(jobId, async () => {
          const job = await runtime.queue.getJob(jobId);
          await job?.remove();
        });
      }
      await attempt(REDIS_KEY(id), () => redis.del(REDIS_KEY(id)));
      // Run deletion also removes the trigger.
      await attempt(`agent_runs ${id}`, () =>
        db.delete(agentRuns).where(eq(agentRuns.id, id)),
      );
    }
    for (const id of createdTemplateIds) {
      await attempt(`agent_templates ${id}`, () =>
        db.delete(agentTemplates).where(eq(agentTemplates.id, id)),
      );
    }
    await attempt("agent builder pool", () => agentBuilderPool.end());
    await finish();
  });

  // --------------------------------------------------------------------------
  // Behavior 1: immediate triggers mark released and return null schedulerId
  // --------------------------------------------------------------------------
  it("scheduleTrigger(immediate) calls markTriggerReleased and returns null jobSchedulerId", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "immediate",
      timezone: "UTC",
      enabled: true,
    });

    const result = await scheduleTrigger({
      runId,
      triggerType: "immediate",
      timezone: "UTC",
    });
    expect(result.jobSchedulerId).toBeNull();

    expect(await redis.exists(REDIS_KEY(runId))).toBe(1);

    const row = await readRunTriggerByRunId(runId);
    expect(row?.releasedAt).toBeInstanceOf(Date);
  });

  // --------------------------------------------------------------------------
  // Behavior 2: scheduled future → enqueueBackgroundJob with delay + jobId
  // --------------------------------------------------------------------------
  it("scheduleTrigger(scheduled, future) enqueues a delayed BullMQ job", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);

    const addSpy = vi.spyOn(runtime.queue, "add");

    const future = new Date(Date.now() + 60_000); // +1 min
    const result = await scheduleTrigger({
      runId,
      triggerType: "scheduled",
      scheduledAt: future,
      timezone: "UTC",
    });

    expect(result.jobSchedulerId).toBe(`trigger-release-${runId}`);
    expect(addSpy).toHaveBeenCalledTimes(1);
    const [name, data, opts] = addSpy.mock.calls[0];
    expect(name).toBe("agent-run-trigger-release");
    expect((data as { runId: string }).runId).toBe(runId);
    expect(opts?.jobId).toBe(`trigger-release-${runId}`);
    expect(typeof opts?.delay).toBe("number");
    expect(opts!.delay!).toBeGreaterThan(0);
    expect(opts!.delay!).toBeLessThanOrEqual(60_000);

    addSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Behavior 3: scheduled past → throws
  // --------------------------------------------------------------------------
  it("scheduleTrigger(scheduled, past) throws", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);

    const past = new Date(Date.now() - 60_000);
    await expect(
      scheduleTrigger({
        runId,
        triggerType: "scheduled",
        scheduledAt: past,
        timezone: "UTC",
      }),
    ).rejects.toThrow(/scheduled time is in the past/);
  });

  // --------------------------------------------------------------------------
  // Behavior 4: recurring → queue.upsertJobScheduler with the cron + tz +
  //              attempts/backoff opts
  // --------------------------------------------------------------------------
  it("scheduleTrigger(recurring) calls upsertJobScheduler with cron, tz, attempts, exponential backoff", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);

    const upsertSpy = vi.spyOn(runtime.queue, "upsertJobScheduler");

    const result = await scheduleTrigger({
      runId,
      triggerType: "recurring",
      cronExpression: "0 9 * * MON",
      timezone: "Europe/London",
    });
    expect(result.jobSchedulerId).toBe(`trigger-release-${runId}`);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const [schedulerId, repeatOpts, jobTemplate] = upsertSpy.mock.calls[0];
    expect(schedulerId).toBe(`trigger-release-${runId}`);
    expect((repeatOpts as { pattern: string }).pattern).toBe("0 9 * * MON");
    expect((repeatOpts as { tz: string }).tz).toBe("Europe/London");
    expect((jobTemplate as { name: string }).name).toBe(
      "agent-run-trigger-release",
    );
    expect((jobTemplate as { data: { runId: string } }).data.runId).toBe(
      runId,
    );
    const opts = (jobTemplate as {
      opts: {
        attempts: number;
        backoff: { type: string; delay: number };
      };
    }).opts;
    expect(opts.attempts).toBe(3);
    expect(opts.backoff.type).toBe("exponential");
    expect(opts.backoff.delay).toBe(5_000);

    upsertSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Behavior 5: cancelTriggerSchedule(recurring) → removeJobScheduler
  // --------------------------------------------------------------------------
  it("cancelTriggerSchedule(recurring) calls removeJobScheduler with the same id", async () => {
    const removeSpy = vi.spyOn(runtime.queue, "removeJobScheduler");

    await cancelTriggerSchedule({
      jobSchedulerId: "trigger-release-some-run",
      triggerType: "recurring",
    });
    expect(removeSpy).toHaveBeenCalledWith("trigger-release-some-run");
    removeSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Behavior 6: cancelTriggerSchedule(scheduled) → getJob(id).remove()
  // --------------------------------------------------------------------------
  it("cancelTriggerSchedule(scheduled) calls getJob(id).remove()", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    const future = new Date(Date.now() + 60_000);
    await scheduleTrigger({
      runId,
      triggerType: "scheduled",
      scheduledAt: future,
      timezone: "UTC",
    });

    const id = `trigger-release-${runId}`;
    expect(await runtime.queue.getJob(id)).toBeDefined();
    const getJobSpy = vi.spyOn(runtime.queue, "getJob");

    await cancelTriggerSchedule({
      jobSchedulerId: id,
      triggerType: "scheduled",
    });
    expect(getJobSpy).toHaveBeenCalledWith(id);
    getJobSpy.mockRestore();
    expect(await runtime.queue.getJob(id)).toBeUndefined();
  });

  // --------------------------------------------------------------------------
  // Behavior 7: scheduled fire → mark released + transition armed→queued +
  //              enqueue AGENT_BUILDER_EXECUTION
  // --------------------------------------------------------------------------
  it("runAgentRunTriggerReleaseJob (scheduled) marks released, transitions armed→queued, enqueues execution", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "scheduled",
      scheduledAt: new Date(Date.now() + 60_000),
      timezone: "UTC",
      enabled: true,
    });
    // Move the run into 'armed' so the release job's transition can succeed.
    // queued (default) → pending_input → armed
    await transitionRunStatus(runId, "queued", "pending_input", undefined, AUTH);
    await transitionRunStatus(runId, "pending_input", "armed", undefined, AUTH);

    const addSpy = vi.spyOn(runtime.queue, "add");

    await runAgentRunTriggerReleaseJob({ runId }, "stub-job-id");

    // Redis flag set
    expect(await redis.exists(REDIS_KEY(runId))).toBe(1);
    // DB releasedAt set
    const row = await readRunTriggerByRunId(runId);
    expect(row?.releasedAt).toBeInstanceOf(Date);
    // Run transitioned to queued
    const updated = await readAgentRunById(runId);
    expect(updated?.status).toBe("queued");
    // Execution job enqueued
    const executionCalls = addSpy.mock.calls.filter(
      ([name]) => name === "agent-builder-execution",
    );
    expect(executionCalls).toHaveLength(1);
    expect((executionCalls[0][1] as { runId: string }).runId).toBe(runId);
    expect(executionCalls[0][2]?.jobId).toBe(`agent-builder-${runId}`);

    addSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Behavior 8: recurring fire → clone run + arm immediate + enqueue NEW run
  // --------------------------------------------------------------------------
  it("runAgentRunTriggerReleaseJob (recurring) clones the run, arms immediate, enqueues execution for NEW runId", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "recurring",
      cronExpression: "0 9 * * MON",
      timezone: "UTC",
      enabled: true,
      jobSchedulerId: `trigger-release-${runId}`,
    });

    const addSpy = vi.spyOn(runtime.queue, "add");

    await runAgentRunTriggerReleaseJob({ runId }, "stub-job-id");

    const original = await readAgentRunById(runId);
    expect(original?.status).toBe("queued"); // schedule-defining run unchanged

    // Find the new run via the enqueue call
    const executionCalls = addSpy.mock.calls.filter(
      ([name]) => name === "agent-builder-execution",
    );
    expect(executionCalls).toHaveLength(1);
    const newRunId = (executionCalls[0][1] as { runId: string }).runId;
    expect(newRunId).not.toBe(runId);
    createdRunIds.push(newRunId);

    const newRun = await readAgentRunById(newRunId);
    expect(newRun).not.toBeNull();
    expect(newRun!.status).toBe("queued"); // pending_input → queued
    expect(original!.runBy).toBe(TEST_USER_ID);
    expect(newRun!.runBy).toBe(original!.runBy);
    expect(newRun!.templateId).toBe(original!.templateId);
    expect(newRun!.inputParams).toEqual({ hello: "world" });

    // New run has its own immediate trigger, marked released
    const newTrigger = await readRunTriggerByRunId(newRunId);
    expect(newTrigger?.triggerType).toBe("immediate");
    expect(newTrigger?.releasedAt).toBeInstanceOf(Date);

    addSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Behavior 9: enabled=false → unschedule (recurring) + skip release
  // --------------------------------------------------------------------------
  it("runAgentRunTriggerReleaseJob unschedules a recurring trigger when enabled=false and skips release", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "recurring",
      cronExpression: "0 9 * * MON",
      timezone: "UTC",
      enabled: false,
      jobSchedulerId: `trigger-release-${runId}`,
    });

    const removeSpy = vi.spyOn(runtime.queue, "removeJobScheduler");
    const addSpy = vi.spyOn(runtime.queue, "add");

    await runAgentRunTriggerReleaseJob({ runId }, "stub-job-id");

    expect(removeSpy).toHaveBeenCalledWith(`trigger-release-${runId}`);

    // No release: Redis flag NOT set; DB releasedAt still null
    expect(await redis.exists(REDIS_KEY(runId))).toBe(0);
    const row = await readRunTriggerByRunId(runId);
    expect(row?.releasedAt).toBeNull();
    // No execution enqueue
    const executionCalls = addSpy.mock.calls.filter(
      ([name]) => name === "agent-builder-execution",
    );
    expect(executionCalls).toHaveLength(0);

    removeSpy.mockRestore();
    addSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Behavior 10: BullMQ deduplicates two sequential fires by job id
  // --------------------------------------------------------------------------
  it("two scheduled fires one after the other enqueue twice with the same id and leave one execution job", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "scheduled",
      scheduledAt: new Date(Date.now() + 60_000),
      timezone: "UTC",
      enabled: true,
    });
    await transitionRunStatus(runId, "queued", "pending_input", undefined, AUTH);
    await transitionRunStatus(runId, "pending_input", "armed", undefined, AUTH);

    const addSpy = vi.spyOn(runtime.queue, "add");

    // Wait for the first fire to finish before starting the second.
    await runAgentRunTriggerReleaseJob({ runId }, "stub-job-id-1");
    await runAgentRunTriggerReleaseJob({ runId }, "stub-job-id-2");

    const executionCalls = addSpy.mock.calls.filter(
      ([name]) => name === "agent-builder-execution",
    );
    expect(executionCalls).toHaveLength(2);
    const jobId = `agent-builder-${runId}`;
    for (const [, data, opts] of executionCalls) {
      expect(data).toMatchObject({ runId });
      expect(opts?.jobId).toBe(jobId);
    }

    const jobs = await runtime.queue.getJobs();
    const executions = jobs.filter(
      (job) => job.name === "agent-builder-execution" && job.data.runId === runId,
    );
    expect(executions.map((job) => job.id)).toEqual([jobId]);

    addSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  // Cleanup helper test (also exercises that delete works after release)
  // --------------------------------------------------------------------------
  it("deleteRunTriggerByRunId removes a released trigger row", async () => {
    const runId = await ensureParentRun();
    createdRunIds.push(runId);
    await createOrUpdateRunTrigger({
      runId,
      triggerType: "immediate",
      timezone: "UTC",
      enabled: true,
    });
    await scheduleTrigger({
      runId,
      triggerType: "immediate",
      timezone: "UTC",
    });
    await deleteRunTriggerByRunId(runId);
    expect(await readRunTriggerByRunId(runId)).toBeNull();
  });
});
