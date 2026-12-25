/**
 * The optional start time of `agent_run` (cinatra#6834): how the time is read,
 * when it is refused, what the created run gets, and what a call that finds a run
 * says about it. The store and the trigger service are stand-ins here; the whole
 * road on a real database is start-at-a-later-time-6834.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const h = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  trigger: null as null | Record<string, unknown>,
  readRun: vi.fn(),
  set: vi.fn(),
  ceiling: vi.fn(),
  pending: vi.fn(),
}));

vi.mock("../agent-run-serde", () => ({ starterRunCeiling: vi.fn(async () => null), deriveRunOboCeilingJson: h.ceiling }));
vi.mock("../store", () => ({ readAgentRunById: h.readRun }));
vi.mock("../trigger-store", () => ({ readRunTriggerByRunId: vi.fn(async () => (h.trigger ? { ...h.trigger } : null)) }));
vi.mock("../trigger-schedule", () => ({ oneOffTriggerJobIsPending: h.pending }));
vi.mock("../trigger-service", () => ({ setRunTriggerForActor: h.set }));

const RUN = "run-later";
const AT = "2999-03-01T09:00:00.250Z";
const PAST = "2020-03-01T09:00:00.000Z";
const CEILING = [{ tier: "team", id: "team-1" }, { tier: "organization", id: "org-1" }];
const laterStart = () => import("../later-start");
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const row = (over: Record<string, unknown> = {}) => ({
  id: RUN, orgId: "org-1", runBy: "user-1", projectId: null, status: "pending_input", inputParams: { a: 1, b: { c: 2 } },
  timeoutSeconds: null, oboCeiling: CEILING, ...over,
});
const trigger = (over: Record<string, unknown> = {}) => ({
  triggerType: "scheduled", scheduledAt: new Date(AT), jobSchedulerId: "trigger-release-run-later",
  enabled: true, releasedAt: null, stoppedAt: null, ...over,
});
const input = (over: Record<string, unknown> = {}) => ({
  startAt: AT, inputParams: { b: { c: 2 }, a: 1 }, userId: "user-1",
  timeoutSeconds: null, orgId: "org-1", templateId: "tpl-1", projectId: null, starterRunId: null, frameCeiling: null, ...over,
} as never);
const created = { runId: RUN, status: "pending_input", message: "" };
const found = { runId: RUN, status: "armed", alreadyStarted: true, message: "Already started" };
type Answer = { error?: string; message?: string; status?: string; startAt?: string | null; alreadyStarted?: boolean };

async function repeat(over: Record<string, unknown> = {}) {
  const { answerLaterStart } = await laterStart();
  return (await answerLaterStart(found, input(over))) as Answer;
}

beforeEach(() => {
  h.row = row();
  h.trigger = null;
  h.ceiling.mockReset().mockResolvedValue(JSON.stringify([...CEILING].reverse()));
  h.pending.mockReset().mockResolvedValue(true);
  h.readRun.mockReset().mockImplementation(async () => (h.row ? { ...h.row } : null));
  h.set.mockReset().mockImplementation(async (_actor: unknown, args: { scheduledAt: string }) => {
    h.row = { ...h.row, status: "armed" };
    h.trigger = trigger({ scheduledAt: new Date(`${args.scheduledAt}Z`) });
    return { ok: true };
  });
});

describe("the start time agent_run takes", () => {
  // red-first-expect: to include 'startAt'
  it("the tool's input takes startAt, and keeps the start key", () => {
    const schema = AGENT_BUILDER_TOOL_META.agent_run!.inputSchema as unknown as { shape: Record<string, unknown> };
    expect(Object.keys(schema.shape)).toContain("startAt");
    expect(schema.shape).toHaveProperty("idempotencyKey");
  });

  it("reads one exact instant to the millisecond, and refuses a finer one instead of rounding it", async () => {
    const { readStartAt, startAtInputRefusal, START_AT_INVALID } = await laterStart();
    expect(readStartAt("2027-03-01T09:00:00Z")?.toISOString()).toBe("2027-03-01T09:00:00.000Z");
    expect(readStartAt("2027-03-01T10:00:00.5+01:00")?.toISOString()).toBe("2027-03-01T09:00:00.500Z");
    expect(readStartAt("2027-03-01T09:00:00.001Z")?.toISOString()).toBe("2027-03-01T09:00:00.001Z");
    for (const bad of [
      "2027-03-01T09:00:00.0005Z", "2027-03-01T09:00:00.000500Z", "2027-03-01T09:00:00.000000001+01:00",
      "2027-03-01T09:00:00", "2027-03-01", "2027-02-30T09:00:00Z", "tomorrow", "", 1, null, {},
    ]) {
      expect(readStartAt(bad), String(bad)).toBeNull();
      expect(startAtInputRefusal(bad, "user-1"), String(bad)).toEqual({ error: START_AT_INVALID });
    }
  });

  it("refuses a time that is over or too near and a start of nobody, each with a sentence", async () => {
    const m = await laterStart();
    const now = Date.parse("2027-03-01T09:00:00Z");
    expect(m.startAtPastRefusal("2027-03-01T08:00:00Z", now)).toEqual({ error: m.START_AT_PAST });
    expect(m.startAtPastRefusal("2027-03-01T09:00:00.999Z", now)).toEqual({ error: m.START_AT_PAST });
    expect(m.startAtPastRefusal("2027-03-01T09:00:01Z", now)).toBeNull();
    expect(m.startAtPastRefusal(undefined)).toBeNull();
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

describe("the run a call created", () => {
  it("gets the existing one-off schedule at the exact instant, once, and the answer is what is stored", async () => {
    const { answerLaterStart } = await laterStart();
    const answer = await answerLaterStart(created, input({ startAt: "2999-03-01T10:00:00.250+01:00" }));
    expect(h.set).toHaveBeenCalledTimes(1);
    expect(h.set.mock.calls[0]![1]).toEqual({ runId: RUN, triggerType: "scheduled", scheduledAt: "2999-03-01T09:00:00.250", timezone: "UTC" });
    expect(answer).toEqual({ runId: RUN, status: "armed", startAt: AT, message: `Run ${RUN} waits for its start time ${AT} (status: armed).` });
  });

  it("is a success when its near time came before the answer, and a refusal when it was stopped meanwhile", async () => {
    const { answerLaterStart } = await laterStart();
    h.set.mockImplementationOnce(async () => {
      h.row = row({ status: "running" });
      h.trigger = trigger({ releasedAt: new Date() });
      return { ok: true };
    });
    const started = (await answerLaterStart(created, input())) as Answer;
    expect(started.error).toBeUndefined();
    expect(started.message).toContain("was already let go (status: running)");

    h.set.mockImplementationOnce(async () => {
      h.row = row({ status: "stopped" });
      h.trigger = trigger();
      return { ok: true };
    });
    expect(((await answerLaterStart(created, input())) as Answer).error).toContain("is stopped and will not start");
  });

  it("a schedule that could not be set is a failure that says what exists, and nothing more is written", async () => {
    const { answerLaterStart } = await laterStart();
    const failures: [string, string, () => Promise<unknown>][] = [
      ["before the run was armed", "pending_input", async () => { throw new Error("connect ECONNREFUSED internal-host"); }],
      ["refused by the service", "pending_input", async () => ({ ok: false, error: "schedule failed: internal-host" })],
      ["at the last write, with the run armed", "armed", async () => {
        h.row = row({ status: "armed" });
        h.trigger = trigger({ jobSchedulerId: null });
        throw new Error("write failed on internal-host");
      }],
    ];
    for (const [where, status, fail] of failures) {
      h.row = row();
      h.trigger = null;
      h.set.mockClear().mockImplementationOnce(fail);
      const answer = (await answerLaterStart(created, input())) as Answer;
      expect(answer, where).toMatchObject({
        error: `The schedule could not be set. Run ${RUN} exists without a schedule, so it will not start; it can be stopped.`,
        runId: RUN,
        status,
      });
      expect(JSON.stringify(answer), where).not.toContain("internal-host");
      expect(h.set, where).toHaveBeenCalledTimes(1);
      expect(h.row, where).toMatchObject({ status });
    }
  });

  it("never says that nothing will start when the run was let go, or when its state could not be read", async () => {
    const { answerLaterStart } = await laterStart();
    h.set.mockImplementation(async () => {
      h.row = row({ status: "running" });
      h.trigger = trigger({ releasedAt: new Date() });
      throw new Error("the answer was lost");
    });
    const running = (await answerLaterStart(created, input())) as Answer;
    expect(running.message).toContain("was already let go (status: running)");
    expect(running.error).toBeUndefined();
    expect(h.row).toMatchObject({ status: "running" });

    h.readRun.mockRejectedValue(new Error("down"));
    const unknown = (await answerLaterStart(created, input())) as Answer;
    expect(unknown.error).toBe(`The schedule could not be set. Run ${RUN} could not be read, so its state is not known. Check that run before you start it again.`);
  });

  it("is set when the row is complete and the queue holds its job, whatever the service answered, and not set when the job is gone", async () => {
    const { answerLaterStart } = await laterStart();
    for (const pending of [true, false]) {
      h.pending.mockResolvedValue(pending);
      h.set.mockImplementationOnce(async () => {
        h.row = row({ status: "armed" });
        h.trigger = trigger();
        throw new Error("the answer was lost");
      });
      const answer = (await answerLaterStart(created, input())) as Answer;
      if (pending) expect(answer.message).toContain("waits for its start time");
      else expect(answer.error).toContain("exists without a schedule, so it will not start");
    }
    h.pending.mockRejectedValue(new Error("the queue is down"));
    expect(((await answerLaterStart(created, input())) as Answer).error).toBe(`Run ${RUN} could not be read, so its state is not known. Check that run before you start it again.`);
  });

  it("a refusal of the start flow goes through as it is", async () => {
    const { answerLaterStart } = await laterStart();
    expect(await answerLaterStart({ error: "Template not found" }, input())).toEqual({ error: "Template not found" });
    expect(h.set).not.toHaveBeenCalled();
  });
});

describe("a call whose key already names a run", () => {
  it("succeeds only while that run waits for the same time with the same inputs", async () => {
    h.row = row({ status: "armed" });
    h.trigger = trigger();
    expect(await repeat()).toEqual({
      runId: RUN, status: "armed", startAt: AT, alreadyStarted: true,
      message: `This key already names a run. Nothing was started or changed. Run ${RUN} waits for its start time ${AT} (status: armed).`,
    });
  });

  it("says what is stored in every other state, as an error, and never writes", async () => {
    const ahead = { startAt: AT };
    const over = { scheduledAt: new Date(PAST) };
    const cases: [string, Record<string, unknown>, Record<string, unknown> | null, string, string | null][] = [
      ["armed, no row", { status: "armed" }, null, "has no schedule that will start it (status: armed)", null],
      ["armed, a row without a job", { status: "armed" }, trigger({ jobSchedulerId: null }), "has no schedule that will start it (status: armed)", AT],
      ["armed, cancelled", { status: "armed" }, trigger({ stoppedAt: new Date() }), "has no schedule that will start it (status: armed)", AT],
      ["armed, switched off", { status: "armed" }, trigger({ enabled: false }), "has no schedule that will start it (status: armed)", AT],
      ["armed, now a repeating schedule", { status: "armed" }, trigger({ triggerType: "recurring", scheduledAt: null }), "has no schedule that will start it (status: armed)", null],
      ["created, no schedule yet", { status: "pending_input" }, null, "unless the call that created it is still setting one", null],
      ["at the schedule form", { status: "pending_trigger" }, null, "has no schedule that will start it (status: pending_trigger)", null],
      ["its time is over, not let go", { status: "armed" }, trigger(over), `was to start at ${PAST} and has not started (status: armed)`, PAST],
      // Stopping a run leaves its schedule row, and its job still marks that row released at its time.
      ["stopped before its time", { status: "stopped" }, trigger(), "is stopped and will not start", AT],
      ["stopped, and its time came", { status: "stopped" }, trigger({ ...over, releasedAt: new Date() }), "is stopped and will not start", PAST],
      ["stopped, never scheduled", { status: "stopped" }, null, "is stopped and will not start; it has no start time", null],
      ["failed", { status: "failed" }, trigger({ releasedAt: new Date() }), "is failed and will not start", AT],
      ["released, not queued yet", { status: "armed" }, trigger({ releasedAt: new Date() }), `was to start at ${AT} and has not started (status: armed)`, AT],
      ["queued", { status: "queued" }, trigger({ releasedAt: new Date() }), "was already let go (status: queued)", AT],
      ["completed", { status: "completed" }, trigger({ releasedAt: new Date() }), "was already let go (status: completed)", AT],
      ["started without a start time", { status: "running" }, null, "was already let go (status: running); it has no start time", null],
    ];
    for (const [name, run, stored, says, startAt] of cases) {
      h.row = row(run);
      h.trigger = stored;
      const answer = await repeat(ahead);
      expect(answer.error, name).toContain(says);
      expect(answer.error, name).toContain("Nothing was started or changed.");
      expect(answer, name).toMatchObject({ runId: RUN, status: run.status, startAt, alreadyStarted: true });
      expect(answer.message, name).toBeUndefined();
      if (says.includes("will not start")) expect(answer.error, name).not.toMatch(/waits|let go/);
    }
    expect(h.set).not.toHaveBeenCalled();
  });

  it("refuses another time or other inputs, names the stored time, and changes nothing", async () => {
    h.row = row({ status: "armed" });
    h.trigger = trigger();
    const time = await repeat({ startAt: "2999-04-01T09:00:00Z" });
    expect(time.error).toContain(`waits for its start time ${AT}`);
    expect(time.error).toContain("This call asked for another start time; that was not taken.");
    expect(time.startAt).toBe(AT);
    const inputs = await repeat({ inputParams: { a: 1, b: { c: 3 } } });
    expect(inputs.error).toContain(`waits for its start time ${AT}`);
    expect(inputs.error).toContain("This call asked for other inputs; that was not taken.");
    expect((await repeat({ startAt: "2999-04-01T09:00:00Z", inputParams: {} })).error).toContain("another start time and other inputs");
    expect(h.set).not.toHaveBeenCalled();
    expect(h.trigger).toEqual(trigger());
  });

  it("compares the inputs as the store keeps them", async () => {
    const asked = JSON.parse('{"n":-0,"big":1e400,"list":[-0,{"z":1,"y":null}],"__proto__":{"a":1}}');
    h.row = row({ status: "armed", inputParams: JSON.parse(JSON.stringify(asked)) });
    h.trigger = trigger();
    expect((await repeat({ inputParams: asked })).error).toBeUndefined();
    // A missing key is not the same input as null.
    expect((await repeat({ inputParams: { ...asked, more: null } })).error).toContain("other inputs");
  });

  it("refuses another timeout, and an absent one is another one than ten seconds", async () => {
    h.row = row({ status: "armed", timeoutSeconds: 10 });
    h.trigger = trigger();
    expect((await repeat({ timeoutSeconds: 10 })).error).toBeUndefined();
    for (const timeoutSeconds of [600, null]) {
      expect((await repeat({ timeoutSeconds })).error).toContain("This call asked for another timeout; that was not taken.");
    }
  });

  it("shows nothing of a run in another project or with another scope limit, whatever its state", async () => {
    for (const status of ["armed", "stopped", "running"]) {
      h.trigger = trigger();
      h.row = row({ status, projectId: "project-1" });
      const project = await repeat({ projectId: "project-2" });
      expect(project).toEqual({ error: "This key already names a run in another project. Nothing was started or changed. Use another key for this project." });
      expect(await repeat({ projectId: null })).toEqual(project);
      h.row = row({ status, oboCeiling: null });
      expect(await repeat()).toEqual({ error: "This key already names a run with another scope limit. Nothing was started or changed. Use another key for this scope." });
    }
    expect(h.set).not.toHaveBeenCalled();
  });

  it("is refused without a word about the run when the run or the scope limit cannot be read", async () => {
    const refused = { error: "This key already names a run that could not be compared with this call. Nothing was started or changed." };
    h.row = row({ status: "armed" });
    h.trigger = trigger();
    h.ceiling.mockRejectedValueOnce(new Error("down"));
    expect(await repeat()).toEqual(refused);
    h.readRun.mockRejectedValue(new Error("down"));
    expect(await repeat()).toEqual(refused);
  });
});
