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
  set: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("../store", () => ({
  readAgentRunById: vi.fn(async () => (h.row ? { ...h.row } : null)),
}));
vi.mock("../run-resume-under-claim", () => ({ stopRunRespectingPauseClaim: h.stop }));
vi.mock("../trigger-service", () => ({ setRunTriggerForActor: h.set }));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: vi.fn(async () => ({ orgId: "org-1" })) }));

const RUN = "run-later";
const laterStart = () => import("../later-start");
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const row = (over: Partial<Row> = {}) => ({
  id: RUN, orgId: "org-1", runBy: "user-1", projectId: null, status: "pending_input", humanPresent: null, ...over,
});
const input = (over: Record<string, unknown> = {}) => ({
  startAt: inAnHour(), userId: "user-1", packageName: "@example-org/later-agent", keyed: true, ...over,
});
const created = { runId: RUN, status: "pending_input", message: "" };

beforeEach(() => {
  h.row = row();
  h.set.mockReset().mockImplementation(async () => {
    h.row = { ...h.row, status: "armed" };
    return { ok: true, trigger: null };
  });
  h.stop.mockReset().mockResolvedValue(null);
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
    expect(answer).toMatchObject({ runId: RUN, status: "armed" });
  });

  it("a repeated start sets a schedule its first start did not get to, and never a second one", async () => {
    const { scheduleLaterStart } = await laterStart();
    const again = await scheduleLaterStart({ ...created, alreadyStarted: true }, input());
    expect(again).toMatchObject({ status: "armed", alreadyStarted: true });
    const { reverify } = h.set.mock.calls[0]![2] as { reverify: (row: unknown) => unknown };
    expect(reverify(null)).toBeNull();
    expect(reverify({ jobSchedulerId: null, releasedAt: null })).toBeNull();
    expect(reverify({ jobSchedulerId: "trigger-release-run-later" })).not.toBeNull();
    // A first run that is past that point is answered as it is.
    h.set.mockClear();
    for (const status of ["armed", "queued", "completed", "stopped"]) {
      const first = { runId: RUN, status, alreadyStarted: true };
      expect(await scheduleLaterStart(first, input())).toBe(first);
    }
    expect(h.set).not.toHaveBeenCalled();
  });

  it("never schedules a run that waits for a person's own answer", async () => {
    const { scheduleLaterStart } = await laterStart();
    h.row = row({ humanPresent: true });
    expect(await scheduleLaterStart(created, input())).toBe(created);
    expect(h.set).not.toHaveBeenCalled();
  });

  it("a schedule that cannot be set refuses the start: a keyed run stays for the repeat, any other is stopped", async () => {
    const { scheduleLaterStart } = await laterStart();
    h.set.mockReset().mockRejectedValue(new Error("connect ECONNREFUSED internal-host"));
    const keyed = (await scheduleLaterStart(created, input())) as { error: string };
    expect(keyed.error).toMatch(/start again with the same key/);
    expect(keyed.error).not.toContain("ECONNREFUSED");
    expect(h.stop).not.toHaveBeenCalled();
    expect(await scheduleLaterStart(created, input({ keyed: false }))).toEqual({
      error: "The later start could not be scheduled. Nothing will start.",
    });
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.stop.mock.calls[0]![0]).toMatchObject({ runId: RUN, fromStatus: "pending_input" });
  });
});
