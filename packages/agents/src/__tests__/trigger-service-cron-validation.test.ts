/**
 * Recurring-trigger cron validation — parser-contract coverage in the UNIT run.
 *
 * WHY THIS FILE EXISTS. The only existing coverage of `setRunTriggerForActor`'s
 * recurring-trigger validation lives in `trigger-handlers.integration.test.ts`,
 * a DB-backed `*.integration.test.ts` file: the default vitest run excludes it
 * and CI skips the integration step when no test database is provisioned. So a
 * `cron-parser` major that moved the parser entry point would have degraded
 * EVERY recurring trigger to `cron-parser unavailable` with a fully green
 * pipeline, and a major that made timezone validation lazy would have let an
 * unknown IANA zone through arm-time validation to fail at first fire.
 *
 * These tests run in the DEFAULT unit run and use the REAL `cron-parser` (it is
 * deliberately NOT mocked) so both classes fail loudly here. Everything the
 * service touches BEFORE the cron branch — the run read, the schedule/store
 * writes, the PM bridge — is mocked, so the suite needs no database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const TEST_RUN_ID = "run-cron-validation";
const TEST_USER_ID = "user-cron-validation";

const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {},
}));
const triggerStore = vi.hoisted(() => ({
  createOrUpdateRunTrigger: vi.fn(async (_row: { cronExpression: string }) => undefined),
  readRunTriggerByRunId: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  deleteRunTriggerByRunId: vi.fn(async () => undefined),
}));
const schedule = vi.hoisted(() => ({
  scheduleTrigger: vi.fn(async () => ({ jobSchedulerId: "sched-cron-validation" })),
  cancelTriggerSchedule: vi.fn(async () => undefined),
}));

// cinatra#2981 — the trigger claim reaches Postgres for its advisory lock, and
// this tier has no database. The pass-through preserves the CONTRACT the claim
// gives its callers — the body decides on the row as read at claim time — while
// the row itself keeps coming from this file's own mocked store.
vi.mock("../trigger-claim", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-claim")>();
  const { readRunTriggerByRunId } = await import("../trigger-store");
  return {
    ...actual,
    withTriggerClaim: async (
      runId: string,
      body: (
        live: Awaited<ReturnType<typeof readRunTriggerByRunId>>,
      ) => Promise<unknown>,
    ) => body(await readRunTriggerByRunId(runId)),
  };
});

vi.mock("../store", () => store);
vi.mock("../trigger-store", () => triggerStore);
vi.mock("../trigger-schedule", () => schedule);
vi.mock("../recommendation-hold", () => ({
  maybeHoldRunForRecommendation: vi.fn(async () => ({ held: false })),
}));
vi.mock("@/lib/org-write/authority", () => ({
  verifySessionAuthority: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: vi.fn(async () => undefined),
  deleteRunTriggerPmTask: vi.fn(async () => undefined),
}));

import { DEFAULT_RECURRING_CONFIG, parseCronToRecurring } from "../trigger-recurrence";
import { setRunTriggerForActor, updateRunTriggerScheduleForActor } from "../trigger-service";

const actor = { userId: TEST_USER_ID, source: "mcp" as const };

/**
 * Arm a recurring trigger and return the service verdict. The service is
 * driven for real; only its collaborators are stubbed.
 */
async function armRecurring(cronExpression: string | undefined, timezone?: string) {
  return setRunTriggerForActor(actor, {
    runId: TEST_RUN_ID,
    triggerType: "recurring",
    ...(cronExpression === undefined ? {} : { cronExpression }),
    ...(timezone === undefined ? {} : { timezone }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  store.readAgentRunById.mockResolvedValue({
    id: TEST_RUN_ID,
    runBy: TEST_USER_ID,
    templateId: "tmpl-cron-validation",
    orgId: "org-cron-validation",
    status: "pending_input",
  });
  triggerStore.readRunTriggerByRunId.mockResolvedValue(null);
  schedule.scheduleTrigger.mockResolvedValue({ jobSchedulerId: "sched-cron-validation" });
});

describe("setRunTriggerForActor — recurring cron validation", () => {
  it("accepts a standard 5-field expression (the parser entry point resolves)", async () => {
    const result = await armRecurring("0 9 * * MON");
    // The precise failure this guards: an unresolved parser entry point makes
    // the service fail closed on EVERY recurring trigger.
    expect(result).not.toEqual({ ok: false, error: "cron-parser unavailable" });
    expect(result.ok).toBe(true);
  });

  it("accepts a predefined macro expression", async () => {
    await expect(armRecurring("@daily")).resolves.toMatchObject({ ok: true });
  });

  it("accepts an explicit IANA timezone", async () => {
    await expect(armRecurring("0 9 * * MON", "Europe/Berlin")).resolves.toMatchObject({
      ok: true,
    });
  });

  it("rejects an UNKNOWN timezone at arm time, not at first fire", async () => {
    // The parser accepts an unknown zone at parse time and only fails on the
    // first iteration step; validation must not defer that to the moment the
    // schedule comes due.
    const result = await armRecurring("0 9 * * MON", "Not/AZone");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe("The schedule has no valid time zone.");
    expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
  });

  it("rejects an unparseable expression", async () => {
    const result = await armRecurring("not a cron expression");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/^invalid cron expression/);
  });

  it("rejects an out-of-range field", async () => {
    const result = await armRecurring("99 * * * *");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/^invalid cron expression/);
  });

  it("rejects a missing expression", async () => {
    await expect(armRecurring(undefined)).resolves.toEqual({
      ok: false,
      error: "cronExpression is required for recurring triggers",
    });
  });

  it("rejects an over-long expression before parsing", async () => {
    await expect(armRecurring("*".repeat(257))).resolves.toEqual({
      ok: false,
      error: "cronExpression too long (max 256 chars)",
    });
  });

  it("does not write a trigger row or a schedule when validation fails", async () => {
    await armRecurring("not a cron expression");
    expect(triggerStore.createOrUpdateRunTrigger).not.toHaveBeenCalled();
    expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
  });
});

// red-first-pin: reachable dates 7453 accepts 0 9 28,31 2 * 7453
// red-first-pin: reachable dates 7453 accepts 0 9 31 2,3 * 7453
// red-first-pin: reachable dates 7453 accepts 0 9 31 2 2 7453
// red-first-pin: reachable dates 7453 accepts 0 9 * * 2#4 7453
// red-first-pin: reachable dates 7453 accepts 0 9 * * TUE#1 7453
describe("reachable dates 7453", () => {
  it.each(["0 9 28,31 2 *", "0 9 31 2,3 *", "0 9 31 2 2", "0 9 * * 2#4", "0 9 * * TUE#1"])("accepts %s 7453", async (cron) => {
    await expect(armRecurring(cron)).resolves.toMatchObject({ ok: true });
  });
});

async function install(cron: string, expected: string) {
  expect(await armRecurring(cron)).toMatchObject({ ok: true });
  const row = triggerStore.createOrUpdateRunTrigger.mock.calls[0][0];
  expect(row.cronExpression).toBe(expected);
  expect(schedule.scheduleTrigger).toHaveBeenCalledWith(expect.objectContaining({ cronExpression: expected }));
  triggerStore.readRunTriggerByRunId.mockResolvedValue(row);
  vi.clearAllMocks();
  return row.cronExpression;
}

function save(cron: string, changes: { hour?: number } = {}) {
  const rows = parseCronToRecurring(cron);
  expect(rows).not.toBeNull();
  return updateRunTriggerScheduleForActor(actor, {
    runId: TEST_RUN_ID,
    schedule: {
      kind: "recurring", timezone: "UTC",
      selection: { ...DEFAULT_RECURRING_CONFIG, ...rows, ...changes },
    },
  });
}

describe("read back 7453", () => {
  // red-first-pin: read back 7453 saves 0 9 * * 1,3,5 twice 7453
  // red-first-pin: read back 7453 saves 0 9 2 1,4,7,10 * twice 7453
  // red-first-pin: read back 7453 saves 0 9 2 3,6,9,12 * twice 7453
  // red-first-pin: read back 7453 saves 0 9 25 12 * twice 7453
  // red-first-pin: read back 7453 saves 0 9 15 * * twice 7453
  // red-first-pin: read back 7453 saves 0 9 * * * twice 7453
  // red-first-pin: read back 7453 saves 0 9 3 */2 * twice 7453
  it.each([
    ["0 9 * * MON", "0 9 * * 1"],
    ["0 9 * * mon,fri", "0 9 * * 1,5"],
    ["0 9 * * MON-FRI", "0 9 * * 1,2,3,4,5"],
    ["0 9 * * 1-5", "0 9 * * 1,2,3,4,5"],
    ["0 9 * * 5-7", "0 9 * * 0,5,6"],
    ["0 9 * * 7", "0 9 * * 0"],
    ["0 9 * * 1,3,5", "0 9 * * 1,3,5"],
    ["0 9 ? * Thu", "0 9 * * 4"],
    ["0 9 25 DEC ?", "0 9 25 12 *"],
    ["0 9 2 jan,apr,jul,oct *", "0 9 2 1,4,7,10 *"],
    ["@daily", "0 0 * * *"],
    ["@weekly", "0 0 * * 0"],
    ["@monthly", "0 0 1 * *"],
    ["@yearly", "0 0 1 1 *"],
    ["@annually", "0 0 1 1 *"],
    ["0 9 2 1,4,7,10 *", "0 9 2 1,4,7,10 *"],
    ["0 9 2 3,6,9,12 *", "0 9 2 3,6,9,12 *"],
    ["0 9 25 12 *", "0 9 25 12 *"],
    ["0 9 15 * *", "0 9 15 * *"],
    ["0 9 * * *", "0 9 * * *"],
    ["0 9 */3 * *", "0 9 */3 * *"],
    ["0 9 */45 * *", "0 9 */45 * *"],
    ["0 9 3 */2 *", "0 9 3 */2 *"],
    ["00 09 * * 1", "0 9 * * 1"],
    ["0 9 * MAR tue#2", "0 9 * 3 2#2"],
    ["0 9 2 4,7,10,1 *", "0 9 2 1,4,7,10 *"],
    ["0 9 2 12,9,6,3 *", "0 9 2 3,6,9,12 *"],
    ["0 9 2 1-10/3 *", "0 9 2 1,4,7,10 *"],
    ["0 9 * 10,1,4,7 TUE#2", "0 9 * 1,4,7,10 2#2"],
    ["0 9 * * 1-5/2", "0 9 * * 1,3,5"],
    ["0 9 * * */2", "0 9 * * 0,2,4,6"],
    ["0 9 * * 4-6,0", "0 9 * * 0,4,5,6"],
    ["0 9 * * 0-6", "0 9 * * 0,1,2,3,4,5,6"],
    ["0 9 1-31/3 * *", "0 9 */3 * *"],
    ["0 9 3 1-11/2 *", "0 9 3 */2 *"],
    ["0 9 1-31 1-12 *", "0 9 * * *"],
    ["0 9 5-5 * *", "0 9 5 * *"],
    ["0 9 * 3,6,9,12 FRI#4", "0 9 * 3,6,9,12 5#4"],
    ...[1, 2, 3, 4].flatMap((n) => ["2", "TUE"].map((day) => [
      `0 9 * * ${day}#${n}`, `0 9 * * 2#${n}`,
    ])),
  ])("saves %s twice 7453", async (cron, expected) => {
    const stored = await install(cron, expected);
    expect(await save(stored)).toMatchObject({ ok: true });
    expect(triggerStore.createOrUpdateRunTrigger.mock.calls[0][0].cronExpression).toBe(expected);
    expect(schedule.scheduleTrigger).toHaveBeenCalledWith(expect.objectContaining({ cronExpression: expected }));
  });

  it("changes only the hour of the first Tuesday 7453", async () => {
    const cron = "0 9 * * TUE#1";
    triggerStore.readRunTriggerByRunId.mockResolvedValue({ triggerType: "recurring", cronExpression: cron });
    expect(await save(cron, { hour: 10 })).toMatchObject({ ok: true });
    expect(triggerStore.createOrUpdateRunTrigger.mock.calls[0][0].cronExpression).toBe("0 10 * * 2#1");
  });
});

async function expectBlockedSave() {
  expect(await save("0 9 * * 1")).toEqual({
    ok: false, error: "This schedule can't be changed here. Change it in the chat.",
  });
  expect(triggerStore.createOrUpdateRunTrigger).not.toHaveBeenCalled();
  expect(triggerStore.deleteRunTriggerByRunId).not.toHaveBeenCalled();
  expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
  expect(schedule.cancelTriggerSchedule).not.toHaveBeenCalled();
  expect(store.transitionRunStatus).not.toHaveBeenCalled();
}

it.each([
  "*/15 * * * *", "0 * * * *", "0 9 1,15 * *", "0 9 L * *",
  "30 0 9 * * *", "0 9 15 * 2", "0 9 8-14 * 2", "0 9 * * 5L", "@hourly",
  "0 9 3 2-12/2 *", "0 9 2-31/2 * *", "0 9 2 1,4,7 *", "0 9 1-5/2 * 1", "0 9-17/4 * * 1-5/2",
])("keeps %s verbatim and refuses a form save 7453", async (cron) => {
  await install(cron, cron);
  await expectBlockedSave();
});

it.each([
  ["H 9 * * *", "H"], ["H/15 * * * *", "H"], ["0 9 * * H", "H"],
  ["@minutely", "@minutely"], ["@secondly", "@secondly"],
])("refuses %s, which the queue cannot read 7453", async (cron, part) => {
  expect(await armRecurring(cron)).toEqual({
    ok: false, error: `invalid cron expression: ${part} is not supported`,
  });
  expect(triggerStore.createOrUpdateRunTrigger).not.toHaveBeenCalled();
  expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
});

it.each([
  "0 9 1-31/3 * *", "0 9 3 1-11/2 *", "0 9 2 4,7,10,1 *", "0 9 2 1-10/3 *", "0 9 * * */2",
])("refuses a form save over a stored %s, which the card reads as other days 7453", async (cron) => {
  triggerStore.readRunTriggerByRunId.mockResolvedValue({ triggerType: "recurring", cronExpression: cron });
  await expectBlockedSave();
});

it("checks the schedule again under the claim 7453", async () => {
  await install("0 * * * *", "0 * * * *");
  const prior = { triggerType: "recurring", cronExpression: "0 9 * * 1" };
  triggerStore.readRunTriggerByRunId.mockResolvedValueOnce(prior).mockResolvedValueOnce(prior);
  await expectBlockedSave();
});
