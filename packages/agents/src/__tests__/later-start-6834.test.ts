/**
 * The optional start time of `agent_run` (cinatra#6834): how the time is read,
 * when it is refused, and how the created run gets the existing one-off
 * schedule. The store and the trigger service are stand-ins here; the whole road
 * on a real database is start-at-a-later-time-6834.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

type Row = Record<string, unknown> & { status: string };
const h = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  trigger: null as null | Record<string, unknown>,
  set: vi.fn(),
  stop: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../store", () => ({
  readAgentRunById: vi.fn(async () => (h.row ? { ...h.row } : null)),
}));
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => (h.trigger ? { ...h.trigger } : null)),
}));
vi.mock("../run-resume-under-claim", () => ({ stopRunRespectingPauseClaim: h.stop }));
vi.mock("../trigger-service", () => ({ setRunTriggerForActor: h.set, deleteRunTriggerForActor: h.remove }));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: vi.fn(async () => ({ orgId: "org-1" })) }));

const RUN = "run-later";
const laterStart = () => import("../later-start");
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const row = (over: Partial<Row> = {}) => ({
  id: RUN, orgId: "org-1", runBy: "user-1", projectId: null, status: "pending_input", humanPresent: null, ...over,
});
const input = (over: Record<string, unknown> = {}) => ({
  startAt: inAnHour(), userId: "user-1", packageName: "@example-org/later-agent", ...over,
});
const created = { runId: RUN, status: "pending_input", message: "" };
const repeat = { runId: RUN, status: "pending_input", alreadyStarted: true };
const scheduled = (over: Record<string, unknown> = {}) => ({
  triggerType: "scheduled", scheduledAt: new Date("2999-03-01T09:00:00.000Z"), jobSchedulerId: "trigger-release-run-later",
  enabled: true, releasedAt: null, stoppedAt: null, ...over,
});

beforeEach(() => {
  h.row = row();
  h.trigger = null;
  h.set.mockReset().mockImplementation(async (_actor: unknown, args: { scheduledAt: string }) => {
    h.row = { ...h.row, status: "armed" };
    h.trigger = scheduled({ scheduledAt: new Date(`${args.scheduledAt}Z`) });
    return { ok: true, trigger: null };
  });
  h.stop.mockReset().mockImplementation(async () => {
    h.row = { ...h.row, status: "stopped" };
    return null;
  });
  // As the service does: the row goes, and an `armed` run is stopped with it.
  h.remove.mockReset().mockImplementation(async () => {
    if (h.trigger && h.row?.status === "armed") h.row = { ...h.row, status: "stopped" };
    h.trigger = null;
    return { ok: true };
  });
});

describe("the start time agent_run takes", () => {
  // red-first-expect: to include 'startAt'
  it("the tool's input takes startAt, and an answer without it is unchanged", () => {
    const schema = AGENT_BUILDER_TOOL_META.agent_run!.inputSchema as unknown as { shape: Record<string, unknown> };
    expect(Object.keys(schema.shape)).toContain("startAt");
    expect(schema.shape).toHaveProperty("idempotencyKey");
  });

  it("reads one exact instant and rounds a fraction of a second up, never down", async () => {
    const { readStartAt } = await laterStart();
    expect(readStartAt("2027-03-01T09:00:00Z")?.toISOString()).toBe("2027-03-01T09:00:00.000Z");
    expect(readStartAt("2027-03-01T10:00:00+01:00")?.toISOString()).toBe("2027-03-01T09:00:00.000Z");
    expect(readStartAt("2027-03-01T09:00:00.001Z")?.toISOString()).toBe("2027-03-01T09:00:01.000Z");
    // Finer than a millisecond: a parsed date drops it, the asked instant does not.
    expect(readStartAt("2027-03-01T09:00:00.000500Z")?.toISOString()).toBe("2027-03-01T09:00:01.000Z");
    expect(readStartAt("2027-03-01T10:59:59.000000001+01:00")?.toISOString()).toBe("2027-03-01T10:00:00.000Z");
    expect(readStartAt("2027-03-01T09:00:00.000000Z")?.toISOString()).toBe("2027-03-01T09:00:00.000Z");
    for (const bad of ["2027-03-01T09:00:00", "2027-03-01", "tomorrow", "", 1, null, {}]) {
      expect(readStartAt(bad), String(bad)).toBeNull();
    }
  });

  it("refuses a past time, a time that is no instant and a start of nobody, each with a sentence", async () => {
    const m = await laterStart();
    expect(m.startAtPastRefusal("2020-01-01T00:00:00Z")).toEqual({ error: m.START_AT_PAST });
    expect(m.startAtPastRefusal(inAnHour())).toBeNull();
    expect(m.startAtPastRefusal(undefined)).toBeNull();
    expect(m.startAtInputRefusal("2027-03-01T09:00:00", "user-1")).toEqual({ error: m.START_AT_INVALID });
    expect(m.startAtInputRefusal(inAnHour(), undefined)).toEqual({ error: m.START_AT_NEEDS_A_PERSON });
    expect(m.startAtInputRefusal(undefined, undefined)).toBeNull();
  });
});

describe("the project of a later run", () => {
  it("is its starter's own, and only for the person the starter belongs to", async () => {
    const { starterProjectForLaterStart, START_AT_OTHER_PERSON } = await laterStart();
    h.row = row({ projectId: "project-1" });
    expect(await starterProjectForLaterStart("starter", { userId: "user-1", orgId: "org-1" })).toEqual({ projectId: "project-1" });
    expect(await starterProjectForLaterStart(null, { userId: "user-1", orgId: "org-1" })).toEqual({ projectId: null });
    expect(await starterProjectForLaterStart("starter", { userId: "user-2", orgId: "org-1" })).toEqual({ error: START_AT_OTHER_PERSON });
    expect(await starterProjectForLaterStart("starter", { userId: "user-1", orgId: "org-2" })).toEqual({ error: START_AT_OTHER_PERSON });
  });
});

describe("the schedule of a run that starts later", () => {
  it("sets the existing one-off schedule at the exact instant and answers with the armed run", async () => {
    const { scheduleLaterStart } = await laterStart();
    const answer = await scheduleLaterStart(created, input({ startAt: "2999-03-01T10:00:00+01:00" }));
    expect(h.set).toHaveBeenCalledTimes(1);
    expect(h.set.mock.calls[0]![1]).toEqual({
      runId: RUN, triggerType: "scheduled", scheduledAt: "2999-03-01T09:00:00", timezone: "UTC",
    });
    expect(answer).toMatchObject({ runId: RUN, status: "armed", startAt: "2999-03-01T09:00:00.000Z" });
  });

  it("a repeated start only reads: it answers with a first run whose start is set, or that was let go", async () => {
    const { scheduleLaterStart } = await laterStart();
    h.trigger = scheduled();
    for (const status of ["armed", "stopped"]) {
      h.row = row({ status });
      expect(await scheduleLaterStart({ ...repeat, status }, input())).toMatchObject({ runId: RUN, status, alreadyStarted: true });
    }
    h.trigger = scheduled({ releasedAt: new Date() });
    for (const status of ["armed", "queued", "completed"]) {
      h.row = row({ status });
      expect(await scheduleLaterStart({ ...repeat, status }, input())).toMatchObject({ runId: RUN, status, alreadyStarted: true });
    }
    expect(h.set).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("a repeated start never sets a schedule and never reports a run that is not set to start", async () => {
    const { scheduleLaterStart } = await laterStart();
    const cases: [string, Record<string, unknown> | null, RegExp][] = [
      // The first start is still at work, or ended between the creation and the schedule.
      ["pending_input", null, /not set to start/],
      ["pending_trigger", null, /not set to start/],
      ["armed", null, /not set to start/],
      ["armed", scheduled({ jobSchedulerId: null }), /not set to start/],
      // A person cancelled or switched off its schedule.
      ["armed", scheduled({ stoppedAt: new Date() }), /not set to start/],
      ["armed", scheduled({ enabled: false }), /not set to start/],
      // The first start failed, or a person removed the start time: both end the run.
      ["stopped", null, /was ended without a start time.*needs another key/],
      ["stopped", scheduled({ jobSchedulerId: null }), /was ended without a start time/],
    ];
    for (const [status, trigger, reason] of cases) {
      h.row = row({ status });
      h.trigger = trigger;
      const answer = await scheduleLaterStart({ ...repeat, status }, input());
      expect(Object.keys(answer), status).toEqual(["error"]);
      expect((answer as { error: string }).error).toMatch(reason);
      expect((answer as { error: string }).error).toContain("Nothing was started by this call");
    }
    expect(h.set).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("a repeat that asks for another time is told the time that is really set, and that the run existed", async () => {
    const { scheduleLaterStart } = await laterStart();
    h.row = row({ status: "armed" });
    h.trigger = scheduled();
    const first = { ...repeat, status: "armed" };
    const other = (await scheduleLaterStart(first, input({ startAt: "2999-04-01T09:00:00Z" }))) as { message: string };
    expect(other).toMatchObject({ alreadyStarted: true, startAt: "2999-03-01T09:00:00.000Z" });
    expect(other.message).toContain("It keeps its start time 2999-03-01T09:00:00.000Z; the start time of this call was not taken.");
    const same = (await scheduleLaterStart(first, input({ startAt: "2999-03-01T10:00:00+01:00" }))) as { message: string };
    expect(same.message).not.toContain("was not taken");
    expect(h.set).not.toHaveBeenCalled();
  });

  it("a schedule that cannot be set ends its run and refuses the start, wherever the setting failed", async () => {
    const { scheduleLaterStart } = await laterStart();
    const FAILED = { error: "The later start could not be scheduled, and its run was ended. Nothing will start." };
    const failures: [string, () => Promise<unknown>][] = [
      ["before the run was armed", async () => { throw new Error("connect ECONNREFUSED internal-host"); }],
      ["refused by the service", async () => ({ ok: false, error: "schedule failed: internal-host" })],
      ["at the last write, with the run armed", async () => {
        h.row = { ...h.row, status: "armed" };
        h.trigger = scheduled({ jobSchedulerId: null });
        throw new Error("write failed");
      }],
      ["set, but the row does not read back", async () => {
        h.row = { ...h.row, status: "armed" };
        return { ok: true };
      }],
    ];
    for (const [where, fail] of failures) {
      h.row = row();
      h.trigger = null;
      h.set.mockImplementationOnce(fail);
      expect(await scheduleLaterStart(created, input()), where).toEqual(FAILED);
      expect(h.row, where).toMatchObject({ status: "stopped" });
      expect(h.trigger, where).toBeNull();
      // The same key again: refused, and nothing is set.
      h.set.mockClear();
      expect(await scheduleLaterStart({ ...repeat, status: "stopped" }, input()), where).toHaveProperty("error");
      expect(h.set, where).not.toHaveBeenCalled();
    }
  });

  it("says so when the unscheduled run could not be ended, and names a time that passed meanwhile", async () => {
    const { scheduleLaterStart, START_AT_PAST } = await laterStart();
    h.set.mockResolvedValue({ ok: false, error: "scheduledAt must be in the future" });
    expect(await scheduleLaterStart(created, input({ startAt: "2020-01-01T00:00:00Z" }))).toEqual({ error: START_AT_PAST });
    h.row = row();
    h.stop.mockRejectedValue(new Error("down"));
    const left = (await scheduleLaterStart(created, input())) as { error: string };
    expect(left.error).toMatch(/could not be ended. Check that run/);
    expect(left.error).not.toContain("Nothing will start");
  });
});
