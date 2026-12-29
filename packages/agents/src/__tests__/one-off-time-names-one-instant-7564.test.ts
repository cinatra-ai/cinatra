import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proposeTriggerSchedule } from "../trigger-schedule-propose";
import { installIntentFor, selectionsFromInstalled } from "../trigger-schedule-proposal-service";
import { setRunTriggerForActor, updateRunTriggerScheduleForActor } from "../trigger-service";
import { readRunTriggerByRunId, type TriggerRecord } from "../trigger-store";

const memory = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  enqueue: vi.fn(async () => undefined),
}));

vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => memory.row ? [memory.row] : [] }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => ({
          returning: async () => {
            memory.row = memory.row
              ? { ...memory.row, ...set }
              : { lastFiredAt: null, stoppedAt: null, ...values };
            return [memory.row];
          },
        }),
      }),
    }),
  },
}));
vi.mock("../trigger-claim", () => ({
  TriggerClaimUnavailableError: class extends Error {},
  withTriggerClaim: async (id: string, body: (row: TriggerRecord | null) => Promise<unknown>) =>
    body(await readRunTriggerByRunId(id)),
}));
vi.mock("../store", () => ({
  readAgentRunById: async (id: string) => ({
    id, runBy: "owner", orgId: "org", templateId: "template", status: "armed",
  }),
  readAgentTemplateById: async (id: string) => ({ id, orgId: "org" }),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: memory.enqueue,
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      getJob: async () => null,
      upsertJobScheduler: async () => undefined,
      removeJobScheduler: async () => true,
    },
  }),
}));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: async () => ({ ok: true }) }));
vi.mock("@/lib/pm-integration-providers", () => ({ syncRunTriggerPmTask: async () => undefined }));
vi.mock("@/lib/agent-run-enqueue", () => ({}));
vi.mock("../recommendation-hold", () => ({}));
vi.mock("../lifecycle-coordinator", () => ({}));
vi.mock("../trigger-gate", () => ({}));
vi.mock("../auth-policy", () => ({}));

const runId = "run-7564";
const actor = { actorType: "human", source: "mcp", userId: "owner" } as const;
const instant = "2026-07-14T09:30:15.123Z";
const berlin = "Europe/Berlin";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-7564-proposals");
  memory.row = null;
  memory.enqueue.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function expectScheduled(iso: string) {
  const row = await readRunTriggerByRunId(runId);
  expect(row?.scheduledAt?.toISOString()).toBe(iso);
  expect(memory.enqueue).toHaveBeenCalledWith(
    "release", { runId }, expect.objectContaining({ delay: Date.parse(iso) - Date.now() }),
  );
}

function schedule(scheduledAt: string, timezone = berlin) {
  return setRunTriggerForActor(actor, { runId, triggerType: "scheduled", scheduledAt, timezone });
}

const invalid = { ok: false, error: "scheduledAt is not a valid ISO datetime" };

describe("near a clock change", () => {
  // Each clock time stands once on that day. The next one is an hour away from the change.
  const CLOCKS = [
    [berlin, "2027-03-28T01:30", "2027-03-28T00:30:00.000Z"],
    [berlin, "2027-10-31T01:30", "2027-10-30T23:30:00.000Z"],
    ["America/New_York", "2027-03-14T03:30", "2027-03-14T07:30:00.000Z"],
    ["America/New_York", "2027-11-07T02:30", "2027-11-07T07:30:00.000Z"],
    ["Australia/Sydney", "2027-10-03T01:30", "2027-10-02T15:30:00.000Z"],
  ];

  it.each(CLOCKS)("%s %s is its own instant for the setter and the install -7564", async (timezone, clock, iso) => {
    expect(installIntentFor({ kind: "scheduled", runAt: clock, timezone })?.scheduledAt?.toISOString()).toBe(iso);
    expect(await schedule(clock, timezone)).toMatchObject({ ok: true });
    await expectScheduled(iso);
  });

  it.each(CLOCKS)("%s %s can be proposed until its own instant -7564", async (timezone, clock, iso) => {
    const propose = () => proposeTriggerSchedule({
      templateId: "template", orgId: "org", userId: actor.userId,
      schedule: { kind: "scheduled", runAt: clock, timezone },
    });
    vi.setSystemTime(Date.parse(iso) - 60_000);
    const before = await propose();
    vi.setSystemTime(Date.parse(iso));
    expect([before, await propose()]).toEqual([
      { ok: true, token: expect.any(String), expiresAt: expect.any(Number) },
      { ok: false, reason: "past_time" },
    ]);
  });

  const propose = (runAt: string, timezone: string) => proposeTriggerSchedule({
    templateId: "template", orgId: "org", userId: actor.userId,
    schedule: { kind: "scheduled", runAt, timezone },
  });

  // Lord Howe moves its clocks by half an hour, Adelaide stands half an hour off.
  it.each([
    [berlin, "2027-03-28T02:00"],
    [berlin, "2027-03-28T02:30"],
    [berlin, "2027-03-28T02:59:59"],
    ["America/New_York", "2027-03-14T02:30"],
    ["Australia/Adelaide", "2027-10-03T02:30"],
    ["Australia/Lord_Howe", "2027-10-03T02:15"],
  ])("%s %s is left out and refused on every road -7674", async (timezone, clock) => {
    expect(await schedule(clock, timezone)).toEqual(invalid);
    expect(memory.row).toBeNull();
    expect(memory.enqueue).not.toHaveBeenCalled();
    expect(installIntentFor({ kind: "scheduled", runAt: clock, timezone })).toBeNull();
    expect(await propose(clock, timezone)).toEqual({ ok: false, reason: "past_time" });
  });

  it("a set start is not moved to a time that is left out -7674", async () => {
    await schedule("2027-03-28T01:30");
    const move = (runAt: string) => updateRunTriggerScheduleForActor(actor, {
      runId, schedule: { kind: "scheduled", runAt, timezone: berlin },
    });
    expect(await move("2027-03-28T02:30")).toEqual(invalid);
    await expectScheduled("2027-03-28T00:30:00.000Z");
    expect(await move("2027-03-28T03:00")).toMatchObject({ ok: true });
    await expectScheduled("2027-03-28T01:00:00.000Z");
  });

  it.each([
    [berlin, "2027-10-31T02:00", "2027-10-31T00:00:00.000Z"],
    [berlin, "2027-10-31T02:30", "2027-10-31T00:30:00.000Z"],
    ["America/New_York", "2027-11-07T01:30", "2027-11-07T05:30:00.000Z"],
    ["Australia/Adelaide", "2027-04-04T02:30", "2027-04-03T16:00:00.000Z"],
    ["Australia/Lord_Howe", "2027-04-04T01:45", "2027-04-03T14:45:00.000Z"],
  ])("%s %s stands twice and starts at the first -7674", async (timezone, clock, iso) => {
    expect(installIntentFor({ kind: "scheduled", runAt: clock, timezone })?.scheduledAt?.toISOString()).toBe(iso);
    expect(await schedule(clock, timezone)).toMatchObject({ ok: true });
    await expectScheduled(iso);
    // It can be proposed until the first one, and no longer.
    vi.setSystemTime(Date.parse(iso) - 1);
    expect(await propose(clock, timezone)).toEqual({ ok: true, token: expect.any(String), expiresAt: expect.any(Number) });
    vi.setSystemTime(Date.parse(iso));
    expect(await propose(clock, timezone)).toEqual({ ok: false, reason: "past_time" });
  });

  it("a set start saved unchanged keeps its instant -7674", async () => {
    const save = (runAt: string, timezone: string) => updateRunTriggerScheduleForActor(actor, {
      runId, schedule: { kind: "scheduled", runAt, timezone },
    });
    // The clock as the card reads it, then what is stored after a save of the same clock.
    const kept: unknown[] = [];
    for (const [timezone, iso] of [
      [berlin, "2027-10-31T00:30:00.000Z"],
      [berlin, "2027-10-31T01:30:00.000Z"],
      ["America/New_York", "2027-11-07T06:30:00.000Z"],
      ["Australia/Lord_Howe", "2027-04-03T15:15:00.000Z"],
      [berlin, "2027-07-14T09:30:15.123Z"],
    ]) {
      await schedule(iso, timezone);
      const shown = selectionsFromInstalled({
        triggerType: "scheduled", scheduledAt: new Date(iso), cronExpression: null, timezone,
      });
      const runAt = shown.kind === "scheduled" ? shown.runAt : "";
      memory.enqueue.mockClear();
      const saved = await save(runAt, timezone);
      const row = await readRunTriggerByRunId(runId);
      kept.push([runAt, saved.ok, row?.scheduledAt?.toISOString(), memory.enqueue.mock.calls.length]);
    }
    expect(kept).toEqual([
      ["2027-10-31T02:30", true, "2027-10-31T00:30:00.000Z", 1],
      ["2027-10-31T02:30", true, "2027-10-31T01:30:00.000Z", 1],
      ["2027-11-07T01:30", true, "2027-11-07T06:30:00.000Z", 1],
      ["2027-04-04T01:45", true, "2027-04-03T15:15:00.000Z", 1],
      ["2027-07-14T11:30", true, "2027-07-14T09:30:15.123Z", 1],
    ]);

    // Another clock or another zone is a change, and is read as on every road.
    await schedule("2027-10-31T01:30:00Z");
    await save("2027-10-31T02:45", berlin);
    await expectScheduled("2027-10-31T00:45:00.000Z");
    await schedule("2027-10-31T01:30:00Z");
    await save("2027-10-31T02:30", "Europe/Paris");
    await expectScheduled("2027-10-31T00:30:00.000Z");
  });

  it("a time beside a recurring schedule is not a set start -7674", async () => {
    const stored = await setRunTriggerForActor(actor, {
      runId, triggerType: "recurring", cronExpression: "0 9 * * *",
      scheduledAt: "2027-10-31T01:30:00Z", timezone: berlin,
    });
    expect(stored).toMatchObject({ ok: true });
    expect(await updateRunTriggerScheduleForActor(actor, {
      runId, schedule: { kind: "scheduled", runAt: "2027-10-31T02:30", timezone: berlin },
    })).toMatchObject({ ok: true });
    await expectScheduled("2027-10-31T00:30:00.000Z");
  });

  // red-first-pin: UTC changes no clock and keeps both hours -7674
  it("UTC changes no clock and keeps both hours -7674", async () => {
    for (const clock of ["2027-03-28T02:30", "2027-10-31T02:30"]) {
      expect(await schedule(clock, "UTC")).toMatchObject({ ok: true });
      await expectScheduled(`${clock}:00.000Z`);
    }
  });
});

// red-first-pin: 2027-01-14T has no time and is refused on every road -7564
// red-first-pin: 2027-01-14T09 has no time and is refused on every road -7564
it.each(["2027-01-14", "2027-01-14T", "2027-01-14T09", "2027-01"])(
  "%s has no time and is refused on every road -7564",
  async (text) => {
    expect(await schedule(text)).toEqual(invalid);
    expect(memory.row).toBeNull();
    expect(installIntentFor({ kind: "scheduled", runAt: text, timezone: berlin })).toBeNull();
    expect(await proposeTriggerSchedule({
      templateId: "template", orgId: "org", userId: actor.userId,
      schedule: { kind: "scheduled", runAt: text, timezone: berlin },
    })).toEqual({ ok: false, reason: "past_time" });
  },
);

describe("a time of another kind", () => {
  const KINDS = {
    number: 12345, zero: 0, null: null, missing: undefined, "empty text": "",
    object: { at: "2026-07-14T09:30" }, list: ["2026-07-14T09:30"],
  };
  type Kind = keyof typeof KINDS;
  /** What a road answers for each kind; a throw is an answer too. */
  async function answers(road: (value: never) => unknown) {
    const said: Partial<Record<Kind, unknown>> = {};
    for (const kind of Object.keys(KINDS) as Kind[]) {
      try {
        said[kind] = await road(KINDS[kind] as never);
      } catch (error) {
        said[kind] = `threw ${(error as Error).name}`;
      }
    }
    return said;
  }
  const all = (answer: unknown) => Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, answer]));

  it("the setter refuses it and stores nothing -7564", async () => {
    const required = { ok: false, error: "scheduledAt is required for scheduled triggers" };
    expect(await answers((value) => schedule(value))).toEqual({
      ...all(invalid), null: required, missing: required, "empty text": required,
    });
    expect(memory.row).toBeNull();
    expect(memory.enqueue).not.toHaveBeenCalled();
  });

  it("a proposal refuses it -7564", async () => {
    expect(await answers((runAt) => proposeTriggerSchedule({
      templateId: "template", orgId: "org", userId: actor.userId,
      schedule: { kind: "scheduled", runAt, timezone: berlin },
    }))).toEqual(all({ ok: false, reason: "past_time" }));
  });

  it("the install of a proposal makes no schedule of it -7564", async () => {
    expect(await answers((runAt) => installIntentFor({ kind: "scheduled", runAt, timezone: berlin }))).toEqual(all(null));
  });
});

describe("one-off time", () => {
  it("a wall clock keeps its half second -7564", async () => {
    expect(await schedule("2026-07-14T09:30:00.500")).toMatchObject({ ok: true });
    await expectScheduled("2026-07-14T07:30:00.500Z");
  });

  it.each([
    { text: "2028-02-30T09:30:00Z" },
    { text: "2028-02-30T09:30:00.000Z" },
    { text: "2028-02-30T09:30" },
    { text: "2027-02-29T09:30" },
  ])("$text is not in the calendar -7564", async ({ text }) => {
    expect(await schedule(text)).toEqual(invalid);
    expect(memory.row).toBeNull();
    expect(memory.enqueue).not.toHaveBeenCalled();
  });

  // red-first-pin: one-off time February 29 of a leap year stands -7564
  it("February 29 of a leap year stands -7564", async () => {
    expect(await schedule("2028-02-29T23:30:00Z")).toMatchObject({ ok: true });
    await expectScheduled("2028-02-29T23:30:00.000Z");
  });

  // red-first-pin: one-off time Berlin uses winter time -7564
  it("Berlin uses winter time -7564", async () => {
    expect(await schedule("2026-01-14T09:30")).toMatchObject({ ok: true });
    await expectScheduled("2026-01-14T08:30:00.000Z");
  });

  // red-first-pin: one-off time Berlin uses summer time -7564
  it("Berlin uses summer time -7564", async () => {
    expect(await schedule("2026-07-14T09:30")).toMatchObject({ ok: true });
    await expectScheduled("2026-07-14T07:30:00.000Z");
  });

  // red-first-pin: one-off time rejects invalid text -7564
  it("rejects invalid text -7564", async () => {
    expect(await schedule("invalid")).toEqual(invalid);
    expect(memory.row).toBeNull();
  });

  it("refuses an unknown wall clock zone without throwing -7564", async () => {
    expect(await schedule("2026-07-14T09:30", "Unknown/Zone")).toEqual(invalid);
    expect(memory.row).toBeNull();
  });

  it("rejects an unknown zone even with Z -7564", async () => {
    expect(await schedule(instant, "Unknown/Zone")).toEqual(invalid);
    expect(memory.row).toBeNull();
  });

  // red-first-pin: one-off time proposals still refuse runAt with Z -7564
  it("proposals still refuse runAt with Z -7564", async () => {
    expect(await proposeTriggerSchedule({
      templateId: "template", orgId: "org", userId: actor.userId,
      schedule: { kind: "scheduled", runAt: instant, timezone: berlin },
    })).toEqual({ ok: false, reason: "past_time" });
  });
});
