import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { runWaitNotifier } from "@/lib/agent-run-wait-notifications";
import { resolveAgentRunHref } from "../../../notifications/src/agent-run-href";
import { dispatchRunWaitTransition, setRunWaitNotifier } from "../run-wait-notifier";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { resolveProposalForRun } from "../trigger-schedule-proposal-service";
import { setRunTriggerForActor } from "../trigger-service";
import { readRunTriggerByRunId } from "../trigger-store";

const runId = "r";
const key = "trigger-release-r";
const at = "2027-01-12T10:00:00.000Z";
const next = "2027-01-13T10:00:00.000Z";
const reader = { userId: "owner", orgId: "org" };
const run = { id: runId, title: "Brief", status: "armed", templateId: "t", runBy: reader.userId, orgId: reader.orgId };
type Row = Record<string, unknown>;
let row: Row;
let missing: string | null;
let unreadable: boolean;
let archived: boolean;
let paused: boolean;
let refused: Error | null;
let race: Row | null;
let condition: { sql: string; params: unknown[] } | undefined;
const notices = new Map<string, Row>();
const queue = new Set<string>();

vi.mock("../db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => [row] }) }),
    insert: () => ({ values: (values: Row) => ({
      onConflictDoUpdate: ({ set }: { set: Row }) => ({
        returning: () => values.runId === runId ? [Object.assign(row, set)] : [values],
      }),
    }) }),
    update: () => ({ set: (patch: Row) => ({
      where: (where: SQL) => {
        const query = new PgDialect().sqlToQuery(where);
        if (patch.missedStart) {
          condition = query;
          if (race) {
            Object.assign(row, race);
            return { returning: () => [] };
          }
        }
        if (query.params.includes(runId)) Object.assign(row, patch);
        return { returning: () => [row] };
      },
    }) }),
  },
}));
vi.mock("../trigger-claim", () => ({
  TriggerClaimUnavailableError: class extends Error {},
  withTriggerClaim: async (id: string, body: (live: unknown) => unknown) => body(await readRunTriggerByRunId(id)),
}));
vi.mock("../store", () => ({
  readAgentRunById: async () => run,
  readAgentTemplateById: async () => ({ id: "t", orgId: "org", packageName: "@example/brief" }),
  createAgentRunPendingInput: async () => {
    if (refused) throw refused;
    return { ...run, id: "copy", status: "pending_input" };
  },
  recordRunLifecycleMoment: async () => undefined,
  transitionRunStatus: async () => undefined,
  RunTransitionError: class extends Error {},
}));
vi.mock("@cinatra-ai/agents", () => import("../store"));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@cinatra-ai/notifications/server", () => ({
  resolveAgentRunHref: (data: unknown) => resolveAgentRunHref(data),
  createNotificationForUserAsync: async (userId: string, input: Row, options: Row) => {
    const id = String(input.dedupeKey);
    if (!notices.has(id)) notices.set(id, { userId, ...input, ...options });
  },
  deleteNotificationsByDedupeKeyForEveryoneAsync: async ({ dedupeKey }: { dedupeKey: string }) => notices.delete(dedupeKey),
}));
vi.mock("../trigger-schedule-proposal-store", () => ({
  readInstallIntent: async () => null, readProposalConsumeByRunId: async () => null,
}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: async () => undefined,
  ensureBackgroundJobRuntime: async () => ({ queue: { getJob: async () => null } }),
  getRedisConnection: async () => ({ set: async () => undefined, del: async () => undefined }),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async ({ runId }: { runId: string }) => queue.add(runId),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: paused ? "paused" : "no-provider" }),
  syncRunTriggerPmTask: async () => undefined,
}));
vi.mock("@/lib/agent-run-readiness", () => ({
  assertAgentRunReadyByPackage: async () => {
    if (unreadable) throw new Error("offline");
    return missing ? { unconfiguredConnectors: [{ displayName: missing }] } : null;
  },
}));
vi.mock("@/lib/authz", async (orig) => ({ ...(await orig<typeof import("@/lib/authz")>()), logAuditEvent: () => undefined }));
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()), verifySessionAuthority: async () => ({}),
}));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => archived }));

const fire = (due = at) => runAgentRunTriggerReleaseJob({ runId },
  row.triggerType === "scheduled" ? String(row.jobSchedulerId) : `repeat:${key}:${Date.parse(due)}`);
const card = () => resolveProposalForRun(runId, reader);
const notice = () => notices.get("run-start-missed:r");
const title = "The run on 12.01.2027, 11:00 did not start.";
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(at) + 120000 });
  setRunWaitNotifier(runWaitNotifier);
  run.status = "armed";
  row = { runId, triggerType: "recurring", enabled: true, timezone: "Europe/Berlin", jobSchedulerId: key,
    cronExpression: "0 11 * * *", missedStart: null, updatedAt: new Date(0), stoppedAt: null, releasedAt: null };
  notices.clear();
  queue.clear();
  missing = "CRM";
  refused = null;
  race = null;
  paused = archived = unreadable = false;
  condition = undefined;
});
afterEach(() => {
  setRunWaitNotifier(null);
  vi.useRealTimers();
});

it("keeps the first notice until a copy starts and moves the note each time -6981", async () => {
  await fire();
  expect(row).toMatchObject({ missedStart: { at, reason: "connection" }, enabled: true, jobSchedulerId: key, updatedAt: new Date(0) });
  expect(notice()).toMatchObject({
    userId: "owner", title: '"Brief" did not start', kind: "warning", body: "Missing connection: CRM.",
    metadata: { missedStart: { runId } },
    href: "/agents/example/brief/r/trigger",
    fence: { values: [runId, "owner", at], precondition: expect.stringMatching(/agent_run_triggers.*run_id\s*=\s*run.id.*missed_start\s*->>\s*'at'\s*=\s*\$3.*FOR SHARE OF run, \w+/i) },
  });
  expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: { title, text: "Missing connection: CRM. Connect it, and it starts again at the next time." } });
  unreadable = true;
  expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: { title, text: "It tries again at the next time." } });
  unreadable = false;
  missing = "x".repeat(500);
  expect(await card()).toMatchObject({ problem: { title, text: expect.stringMatching(/^.{1,400}$/) } });
  missing = "Mail";
  expect(await card()).toMatchObject({ saveRefusal: null, problem: { title, text: "Missing connection: Mail. Connect it, and it starts again at the next time." } });
  await fire(next);
  expect(row.missedStart).toEqual({ at: next, reason: "connection" });
  expect([...notices.values()]).toMatchObject([{ body: "Missing connection: CRM." }]);
  missing = null;
  expect(await card()).toMatchObject({ canSave: true, problem: { title: "The run on 13.01.2027, 11:00 did not start.", text: "It tries again at the next time." } });
  await fire("2027-01-14T10:00:00Z");
  expect(queue.has("copy")).toBe(true);
  expect(row.missedStart).toBeNull();
  expect(notices.size).toBe(0);
  missing = "Mail";
  await fire("2027-01-15T10:00:00Z");
  expect(notice()?.body).toBe("Missing connection: Mail.");
});

it("reads only a missed instant and a known reason -6981", async () => {
  for (const missedStart of [{ at: "yesterday", reason: "access" }, { at, reason: "unknown" }, { at }]) {
    row.missedStart = missedStart;
    expect((await readRunTriggerByRunId(runId))?.missedStart).toBeNull();
  }
});

it("reports unfinished setup only while open -6981", async () => {
  missing = null;
  run.status = "pending_approval";
  await fire();
  expect(row.missedStart).toEqual({ at, reason: "setup" });
  expect(notice()?.body).toBe("The setup is not finished.");
  expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: { title, text: "The setup is not finished. Finish it, and it starts again at the next time." } });
  run.status = "armed";
  expect(await card()).toMatchObject({ saveRefusal: null, problem: { title, text: "It tries again at the next time." } });
});

it("reports a refused launch and preserves the refusal -6981", async () => {
  missing = null;
  refused = Object.assign(new Error(), { code: "AGENT_TEMPLATE_SCOPE_DENIED" });
  await expect(fire()).rejects.toBe(refused);
  expect(row.missedStart).toEqual({ at, reason: "access" });
  expect(notice()?.body).toBe("You can't start this agent.");
  expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: { title, text: "The person who set the schedule was not allowed to start this agent. It tries again at the next time." } });
});

it("releasing a one-off clears its warning -6981", async () => {
  Object.assign(row, { triggerType: "scheduled", scheduledAt: new Date(at), cronExpression: null });
  await fire();
  expect(notice()?.body).toBe("Missing connection: CRM.");
  missing = null;
  await fire();
  expect(queue.has(runId)).toBe(true);
  expect(row.missedStart).toBeNull();
  expect(notices.size).toBe(0);
});

it("a new time and stopping the armed run each clear a missed one-off -6981", async () => {
  Object.assign(row, { triggerType: "scheduled", scheduledAt: new Date(at), cronExpression: null });
  await fire();
  expect(notice()?.body).toBe("Missing connection: CRM.");
  expect(row.missedStart).toEqual({ at, reason: "connection" });
  expect(await card()).toMatchObject({ saveRefusal: null, problem: { title, text: "Missing connection: CRM. Connect it, then set a new time." } });
  missing = null;
  expect(await card()).toMatchObject({ saveRefusal: null, problem: { title, text: "Set a new time." } });
  expect(await setRunTriggerForActor({ userId: "owner", source: "ui" },
    { runId, triggerType: "scheduled", scheduledAt: next.slice(0, 16), timezone: "UTC" })).toMatchObject({ ok: true });
  expect(row.missedStart).toBeNull();
  expect(notices.size).toBe(0);
  missing = "Mail";
  await fire(next);
  expect(notice()?.body).toBe("Missing connection: Mail.");
  await dispatchRunWaitTransition({ runId, from: "armed", to: "stopped", humanWaitGate: false });
  expect(notices.size).toBe(0);
});

it.each([["change", { jobSchedulerId: "other" }], ["stop", { stoppedAt: new Date(0), enabled: false }]])("a concurrent %s wins -6981", async (_, change) => {
  race = change;
  await fire();
  expect(condition?.sql).toContain('"run_id" =');
  expect(condition?.sql).toContain('"enabled" =');
  expect(condition?.sql).toMatch(/"stopped_at" is null/i);
  expect(condition?.sql).toContain('"job_scheduler_id" =');
  expect(condition?.sql).toContain('"cron_expression" =');
  expect(condition?.params).toEqual(expect.arrayContaining([runId, true, key]));
  expect(row.missedStart).toBeNull();
  expect(notices.size).toBe(0);
});

// red-first-pin: skips an archived organization -6981
// red-first-pin: skips a paused task -6981
describe("skips", () => {
  it("an archived organization -6981", async () => {
    archived = true;
    await fire();
    expect(row.missedStart).toBeNull();
    expect(notices.size).toBe(0);
  });
  it("a paused task -6981", async () => {
    paused = true;
    await fire();
    expect(row.missedStart).toBeNull();
    expect(notices.size).toBe(0);
  });
});

it("a broken notifier leaves the decision intact -6981", async () => {
  const fail = async () => { throw new Error("offline"); };
  setRunWaitNotifier({ ...runWaitNotifier, onStartMissed: fail, onStartMissedOver: fail });
  await fire();
  expect(row.missedStart).toEqual({ at, reason: "connection" });
  missing = null;
  await fire(next);
  expect(queue.has("copy")).toBe(true);
  expect(row.missedStart).toBeNull();
});
