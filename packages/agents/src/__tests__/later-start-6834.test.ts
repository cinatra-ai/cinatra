/**
 * The optional start time of `agent_run` (cinatra#6834): how the time is read,
 * when it is refused, what the created run gets, and what a call that finds a run
 * says about it. The stores and the queue are stand-ins here; the whole
 * road on a real database is start-at-a-later-time-6834.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const h = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  trigger: null as null | Record<string, unknown>,
  readRun: vi.fn(),
  /** The steps of a schedule in their order, and what happens instead of one of them. */
  steps: [] as unknown[],
  instead: {} as Record<string, () => unknown>,
  claimEnds: null as null | (() => never),
  ceiling: vi.fn(),
}));
const step = async (name: string, detail: unknown, act: () => void = () => {}) => {
  h.steps.push([name, detail]);
  await (h.instead[name] ?? act)();
};

vi.mock("../agent-run-serde", () => ({ starterRunCeiling: vi.fn(async () => null), deriveRunOboCeilingJson: h.ceiling }));
vi.mock("../store", () => ({
  readAgentRunById: h.readRun,
}));
vi.mock("../lifecycle-coordinator", () => ({
  advanceAgentRun: ({ release: { from, to } }: { release: { from: string; to: string } }) =>
    step("arm", [from, to], () => { h.row = { ...h.row, status: to }; }),
}));
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => (h.trigger ? { ...h.trigger } : null)),
  createOrUpdateRunTrigger: (row: Record<string, unknown>) => step("row", row, () => { h.trigger = { releasedAt: null, stoppedAt: null, ...row }; }),
  deleteRunTriggerByRunId: (id: string) => step("delete row", id, () => { h.trigger = null; }),
}));
vi.mock("../trigger-schedule", () => ({ cancelTriggerSchedule: (job: unknown) => step("cancel job", job) }));
vi.mock("../trigger-claim", () => ({
  withTriggerClaim: async (_id: string, body: (live: unknown) => Promise<unknown>) => {
    const done = await body(h.trigger);
    h.claimEnds?.();
    return done;
  },
}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "agent-run-trigger-release" },
  ensureBackgroundJobRuntime: async () => ({}),
  enqueueBackgroundJob: (name: string, data: unknown, options: unknown) => step("job", { name, data, options }),
}));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: vi.fn(async () => ({})) }));
vi.mock("@/lib/pm-integration-providers", () => ({ syncRunTriggerPmTask: (task: unknown) => step("mirror", task) }));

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
  h.readRun.mockReset().mockImplementation(async () => (h.row ? { ...h.row } : null));
  h.steps = [];
  h.instead = {};
  h.claimEnds = null;
});

describe("the start time agent_run takes", () => {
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
    expect(m.startAtPastRefusal("2027-03-01T08:00:00Z", now)).toEqual({ code: "START_AT_PAST", error: m.START_AT_PAST });
    expect(m.startAtPastRefusal("2027-03-01T09:00:00.999Z", now)).toEqual({ code: "START_AT_PAST", error: m.START_AT_PAST });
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
  const JOB = `later-start-release-${RUN}`;
  const names = () => h.steps.map((s) => (s as [string])[0]);
  const NOT_SET = { error: `The schedule could not be set. Run ${RUN} exists. Stop that run before you start the same work in another way.`, runId: RUN };

  it("gets a job of its own and then the row that names it, at the exact instant, and the answer is what is stored", async () => {
    const { answerLaterStart } = await laterStart();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(AT) - 5_000);
    try {
      const answer = await answerLaterStart(created, input({ startAt: "2999-03-01T10:00:00.250+01:00" }));
      expect(answer).toEqual({ runId: RUN, status: "armed", startAt: AT, message: `Run ${RUN} waits for its start time ${AT} (status: armed).` });
    } finally {
      clock.mockRestore();
    }
    expect(h.steps).toEqual([
      ["arm", ["pending_input", "armed"]],
      ["job", { name: "agent-run-trigger-release", data: { runId: RUN }, options: { jobId: JOB, delay: 5_000, attempts: 3, backoff: { type: "exponential", delay: 5_000 } } }],
      ["row", { runId: RUN, triggerType: "scheduled", scheduledAt: new Date(AT), timezone: "UTC", enabled: true, jobSchedulerId: JOB }],
      ["mirror", { runId: RUN, triggerType: "scheduled", scheduledAt: AT, cronExpression: null, timezone: "UTC", enabled: true }],
    ]);
  });

  it("is a success when its near time came before the answer, and a refusal when it was stopped meanwhile", async () => {
    const { answerLaterStart } = await laterStart();
    h.instead.mirror = () => { h.row = row({ status: "running" }); };
    const started = (await answerLaterStart(created, input())) as Answer;
    expect(started.error).toBeUndefined();
    expect(started.message).toContain("was already let go (status: running)");
    h.row = row();
    h.trigger = null;
    h.instead.mirror = () => { h.row = row({ status: "stopped" }); };
    expect(((await answerLaterStart(created, input())) as Answer).error).toContain("is stopped and will not start");
  });

  it("a write that reports a failure ends the schedule, is not tried again, and no reading makes it a success", async () => {
    const { answerLaterStart } = await laterStart();
    const lost = () => { throw new Error("write failed on internal-host"); };
    for (const [name, steps] of [
      ["arm", ["arm"]],
      ["job", ["arm", "job"]],
      ["row", ["arm", "job", "row", "delete row", "cancel job"]],
    ] as const) {
      // The write landed, or everything reads as if the run had been let go.
      for (const landed of [() => {}, () => { h.row = row({ status: "armed" }); h.trigger = trigger(); }, () => { h.row = row({ status: "running" }); }]) {
        h.row = row();
        h.trigger = null;
        h.steps = [];
        h.instead = { [name]: () => { landed(); lost(); } };
        h.readRun.mockClear();
        expect(await answerLaterStart(created, input()), name).toEqual(NOT_SET);
        expect(names(), name).toEqual(steps);
        expect(h.readRun, name).not.toHaveBeenCalled();
      }
    }
  });

  it("keeps the job of a row that could not be taken away", async () => {
    const { answerLaterStart } = await laterStart();
    h.instead = { row: () => { throw new Error("down"); }, "delete row": () => { throw new Error("down"); } };
    expect(await answerLaterStart(created, input())).toEqual(NOT_SET);
    expect(names()).toEqual(["arm", "job", "row", "delete row"]);
  });

  it("writes nothing over a schedule that somebody else set meanwhile", async () => {
    const { answerLaterStart } = await laterStart();
    h.trigger = trigger();
    expect(await answerLaterStart(created, input())).toEqual(NOT_SET);
    expect(h.steps).toEqual([]);
    expect(h.trigger).toEqual(trigger());
  });

  it("is set once every write succeeded, though the claim or the mirror ends in an error", async () => {
    const { answerLaterStart } = await laterStart();
    h.claimEnds = () => { throw new Error("the connection was cut"); };
    h.instead.mirror = () => { throw new Error("down"); };
    expect(((await answerLaterStart(created, input())) as Answer).message).toContain("waits for its start time");
  });

  it("says that its state is not known when it cannot be read after it was set", async () => {
    const { answerLaterStart } = await laterStart();
    h.readRun.mockRejectedValue(new Error("down"));
    expect(await answerLaterStart(created, input())).toEqual({ error: `Run ${RUN} could not be read, so its state is not known. Check that run before you start it again.`, runId: RUN });
  });

  it("a refusal of the start flow goes through as it is", async () => {
    const { answerLaterStart } = await laterStart();
    expect(await answerLaterStart({ error: "Template not found" }, input())).toEqual({ error: "Template not found" });
    expect(h.steps).toEqual([]);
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
    expect(h.steps).toEqual([]);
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
    expect(h.steps).toEqual([]);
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
      expect(project).toEqual({ code: "AGENT_RUN_START_KEY_OTHER_SCOPE", error: "This key already names a run in another project. Nothing was started or changed. Use another key for this project." });
      expect(await repeat({ projectId: null })).toEqual(project);
      h.row = row({ status, oboCeiling: null });
      expect(await repeat()).toEqual({ code: "AGENT_RUN_START_KEY_OTHER_SCOPE", error: "This key already names a run with another scope limit. Nothing was started or changed. Use another key for this scope." });
    }
    expect(h.steps).toEqual([]);
  });

  it("counts the places a scope limit is within, in any order (cinatra#7659)", async () => {
    const person = (...within: object[]) => [{ tier: "user", id: "user-1", within }, { tier: "organization", id: "org-1" }];
    const [one, two] = [{ tier: "team", id: "team-1" }, { tier: "team", id: "team-2" }];
    h.trigger = trigger();
    h.ceiling.mockImplementation(async () => JSON.stringify(person(one, two)));
    h.row = row({ status: "armed", oboCeiling: person(two, one) });
    expect((await repeat()).error).toBeUndefined();
    for (const within of [[], [one], [two]]) {
      h.row = row({ status: "armed", oboCeiling: person(...within) });
      expect(await repeat()).toMatchObject({ code: "AGENT_RUN_START_KEY_OTHER_SCOPE", error: expect.stringContaining("another scope limit") });
    }
  });

  it("is refused without a word about the run when the run or the scope limit cannot be read", async () => {
    const refused = { code: "AGENT_RUN_START_KEY_NOT_COMPARED", error: "This key already names a run that could not be compared with this call. Nothing was started or changed." };
    h.row = row({ status: "armed" });
    h.trigger = trigger();
    h.ceiling.mockRejectedValueOnce(new Error("down"));
    expect(await repeat()).toEqual(refused);
    h.readRun.mockRejectedValue(new Error("down"));
    expect(await repeat()).toEqual(refused);
  });
});
