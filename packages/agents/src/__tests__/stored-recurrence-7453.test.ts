import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { defaultRepeatStrategy } from "bullmq";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as recurrence from "../trigger-recurrence";
import { setRunTriggerForActor, updateRunTriggerScheduleForActor } from "../trigger-service";
import { createOrUpdateRunTrigger, readRunTriggerByRunId } from "../trigger-store";
import { confirmTriggerScheduleProposal, installScheduleForIntent, selectionsFromInstalled } from "../trigger-schedule-proposal-service";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { createMcpRuntimeServer } from "../../../mcp-server/src/runtime-server";
import { mcpRequestContextStorage as serverFrame } from "../../../mcp-server/src/request-context";
import { mcpRequestContextStorage as toolFrame } from "@cinatra-ai/mcp-server";
import { registerTriggerPrimitives } from "../../../trigger/src/mcp/registry";
import { handleAgentRunTriggerGet, handleAgentRunTriggerSet } from "../mcp/handlers";
import * as triggerSchemas from "../../../trigger/src/mcp/schemas";
import { createTriggerHandlers } from "../../../trigger/src/mcp/handlers";
import { SCHEDULE_PROPOSAL_TOOL_META } from "@/lib/lifecycle/schedule-proposal-mcp";

const { DEFAULT_RECURRING_CONFIG } = recurrence;
const insert = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  readRun: vi.fn(async () => ({ id: "run", runBy: "owner", orgId: "org", status: "armed" })),
  pm: vi.fn(async (): Promise<Record<string, unknown>> => ({ kind: "present" })),
  remove: vi.fn(async (_id: string) => true),
  done: vi.fn(),
  release: vi.fn(async () => "retry"),
  park: vi.fn(),
  write: vi.fn((_set: object) => {}),
  mirror: vi.fn(async () => undefined),
  schedule: null as unknown,
  launch: vi.fn(async ({ producer, create }: { producer: string; create: { input: { withinCreateTx?: (tx: unknown, run: object) => Promise<void> } } }) => {
    const run = { id: producer === "recurring_trigger_tick" ? "copy" : "run", orgId: "org" };
    await create.input.withinCreateTx?.({ insert: () => ({ values: insert }) }, run);
    return { carrier: { kind: "run", run } };
  }),
  enqueue: vi.fn(async () => undefined),
  upsert: vi.fn(async (id: string, opts: { pattern: string; tz: string }) => {
    const next = await recurrence.makeRepeatStrategy(defaultRepeatStrategy)(Date.now(), opts);
    return next === undefined ? undefined : { id };
  }),
}));
// The agents suite aliases the server SDK to a ResourceTemplate stub.
vi.mock("@modelcontextprotocol/server", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("@modelcontextprotocol/server");
});
vi.mock("../db", () => ({
  db: {
    insert: () => ({
      values: (values: { runId: string }) => ({
        onConflictDoUpdate: ({ set }: { set: object }) => ({
          returning: () => {
            state.write(set);
            if (values.runId === "copy") return [values];
            state.row = state.row ? { ...state.row, ...set } : { ...values };
            return [state.row];
          },
        }),
      }),
    }),
    update: () => ({
      set: (values: object) => ({
        where: () => {
          if (state.row) state.row = { ...state.row, ...values };
        },
      }),
    }),
    select: () => ({ from: () => ({ where: () => state.row ? [state.row] : [] }) }),
  },
}));
vi.mock("../trigger-claim", () => ({
  TriggerClaimUnavailableError: class extends Error {},
  withTriggerClaim: async (id: string, body: (row: unknown) => unknown) => body(await readRunTriggerByRunId(id)),
}));
vi.mock("../store", () => ({
  readAgentRunById: state.readRun,
  readAgentTemplateById: async () => ({ id: "t", name: "Agent", packageName: "@test/agent", orgId: "org" }),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("@/lib/trigger-schedule-proposal-token", () => ({
  verifyTriggerScheduleProposalToken: () => ({ nonce: "n", templateId: "t", schedule: state.schedule }),
  proposalConsumeKey: (nonce: string) => nonce,
}));
vi.mock("../trigger-schedule-proposal-store", async original => ({
  ...await original<typeof import("../trigger-schedule-proposal-store")>(),
  markInstallIntentArmed: vi.fn(),
  markInstallIntentDone: state.done,
  releaseInstallIntent: state.release,
  parkInstallIntent: state.park,
  readProposalConsume: async () => null,
  claimPendingInstallIntents: async () => [],
}));
vi.mock("@/lib/org-write/authority", () => ({
  verifySessionAuthority: async () => ({ ok: true }), mintSystemWriteAuthority: () => ({}),
}));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: state.mirror,
  readRunTriggerPmState: state.pm,
}));
vi.mock("../trigger-gate", () => ({ markTriggerReleased: vi.fn() }));
vi.mock("../recommendation-hold", () => ({}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: state.enqueue,
  ensureBackgroundJobRuntime: async () => ({
    queue: { upsertJobScheduler: state.upsert, removeJobScheduler: state.remove, getJob: async () => null },
  }),
}));
vi.mock("../runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("../lifecycle-coordinator", () => ({ launchAgentRun: state.launch, advanceAgentRun: vi.fn() }));
vi.mock("@/lib/agent-run-enqueue", () => ({}));
vi.mock("@cinatra-ai/agents", () => import("../trigger-service"));

vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/agent-run-readiness", () => ({ assertAgentRunReadyByPackage: async () => null }));

const client = new Client({ name: "trigger-client", version: "0.0.0" });
beforeAll(async () => {
  const runtime = await createMcpRuntimeServer({
    name: "triggers", version: "0.0.0", registerCapabilities: registerTriggerPrimitives,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await runtime.connect(serverSide);
  await client.connect(clientSide);
  return () => client.close();
});

// This suite aliases the package to a stub with a storage of its own, so the server and the tool each get the frame.
const registeredSet = (input: Record<string, unknown>) => {
  const frame = { userId: "owner", orgId: "org", orgRole: "member" as const };
  return serverFrame.run(frame, () => toolFrame.run(frame, () =>
    client.callTool({ name: "trigger_config_set", arguments: input })));
};

function expectRefusal(answer: unknown, error: string) {
  expect(answer).toMatchObject({
    isError: true, content: [{ type: "text", text: expect.stringContaining(error) }],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.row = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-07T09:00Z"));
  return () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  };
});

const actor = { userId: "owner", source: "mcp" as const };
const tools = createTriggerHandlers();
const args = { runId: "run", triggerType: "recurring" as const, timezone: "Europe/Berlin" };
const save = (selection: unknown, timezone = args.timezone) =>
  setRunTriggerForActor(actor, { ...args, selection, timezone });
const triggerSet = (input: unknown) => tools.trigger_config_set({ actor, input } as never);
const setup = async (selection: unknown, cronExpression = "") => {
  const { shapeTriggerConfig } = await import("../../../../src/app/api/agents/passthrough/trigger-config-shaper");
  return triggerSet(shapeTriggerConfig({ userResponse: JSON.stringify({ ...args, selection, cronExpression }) }, "run"));
};
const tick = () => runAgentRunTriggerReleaseJob({ runId: "run" }, "tick");
const stored = (selection: unknown, timezone = args.timezone) => ({
  ...args, timezone, enabled: true, cronExpression: null, jobSchedulerId: "job",
  recurrence: { selection, setOn: "2026-01-07" }, createdAt: new Date(), updatedAt: new Date(),
});
const base = { ...DEFAULT_RECURRING_CONFIG, weekdays: [1], dayOfMonth: 10 };
const fortnight = { ...base, interval: 2 };
const tuesday = { ...base, frequency: "monthly" as const, monthlyMode: "weekday" as const,
  nthWeek: 2 as const, monthlyWeekday: 2 };
const impossible = { ...base, frequency: "yearly" as const, yearlyMonth: 2, dayOfMonth: 31 };
const cases: [recurrence.RecurringConfig, string | null][] = [
  [{ ...base, frequency: "daily" }, "0 9 * * *"],
  [{ ...base, frequency: "daily", interval: 3 }, null],
  [base, "0 9 * * 1"],
  [fortnight, null],
  [{ ...base, frequency: "monthly" }, "0 9 10 * *"],
  [{ ...base, frequency: "monthly", interval: 2 }, null],
  [tuesday, null],
  [{ ...base, frequency: "quarterly" }, "0 9 10 1,4,7,10 *"],
  [{ ...tuesday, frequency: "quarterly" }, null],
  [{ ...base, frequency: "yearly" }, "0 9 10 1 *"],
  [{ ...tuesday, frequency: "yearly" }, null],
];
const names: Record<string, string> = {
  frequency: "frequency", interval: "interval", weekdays: "weekday", dayOfMonth: "day of the month",
  monthlyMode: "kind of day (date or weekday)", nthWeek: "week of the month", monthlyWeekday: "weekday",
  quarterAnchor: "start or end of the quarter", yearlyMonth: "month", hour: "hour", minute: "minute",
};
/** The fields that a kind uses, spelled out here and not asked of the product. */
function usedFields(c: recurrence.RecurringConfig) {
  const { frequency, interval, weekdays, monthlyMode, dayOfMonth, nthWeek, monthlyWeekday, quarterAnchor, yearlyMonth, hour, minute } = c;
  const day = monthlyMode === "date" ? { monthlyMode, dayOfMonth } : { monthlyMode, nthWeek, monthlyWeekday };
  const own = {
    daily: { interval }, weekly: { interval, weekdays }, monthly: { interval, ...day },
    quarterly: { quarterAnchor, ...day }, yearly: { yearlyMonth, ...day },
  }[frequency];
  return { frequency, ...own, hour, minute };
}
const faults: [string, unknown, string, string][] = [
  ["31 February", impossible, "UTC", "The schedule never starts: no year has this date."],
  ["bad zone", fortnight, "Mars/Base", "The schedule has no valid time zone."],
];

for (const [selection, cronExpression] of cases) {
  const name = recurrence.describeRecurrence(selection);
  const own = usedFields(selection);
  it(`${name} has one representation on both rows and reads back on the card -7453`, async () => {
    const expected = { cronExpression, recurrence: cronExpression ? null : { selection: own, setOn: "2026-01-07" } };
    state.schedule = { kind: "recurring", selection, timezone: args.timezone };
    expect(await confirmTriggerScheduleProposal({ userId: "owner", orgId: "org" }, "token"))
      .toMatchObject({ ok: true });
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert.mock.calls[1][0]).toMatchObject(expected);
    expect(insert.mock.calls[1][0].recurrence).toEqual(expected.recurrence);
    expect(await save(selection)).toMatchObject({ ok: true });
    expect(state.row?.recurrence).toEqual(expected.recurrence);
    expect(state.row?.cronExpression).toBe(cronExpression);
    expect(state.mirror).toHaveBeenCalledWith(expect.objectContaining({ cronExpression }));
    const row = (await readRunTriggerByRunId("run"))!;
    expect(selectionsFromInstalled(row)).toMatchObject({ kind: "recurring", selection: own });
  });
  for (const field of Object.keys(own)) {
    const error = `The schedule has no valid ${names[field]}.`;
    const missing: Record<string, unknown> = { ...selection };
    delete missing[field];
    faults.push([`${name} missing ${field}`, missing, "UTC", error],
      [`${name} wrong ${field}`, { ...selection, [field]: {} }, "UTC", error]);
  }
}

it("lists trigger_config_set with its selection fields -7453", async () => {
  const tool = (await client.listTools()).tools.find(tool => tool.name === "trigger_config_set");
  expect(tool?.inputSchema).toMatchObject({
    type: "object",
    properties: {
      runId: { type: "string" }, triggerType: { type: "string" },
      selection: { type: "object", properties: Object.fromEntries(Object.keys(names).map(key => [key, expect.anything()])) },
    },
  });
});

it("refuses a choice without a time zone at the tool, service and store -7453", async () => {
  const error = "The schedule has no valid time zone.";
  const input = { runId: "run", triggerType: "recurring" as const, selection: fortnight };
  expectRefusal(await registeredSet(input), error);
  expect(await triggerSet(input)).toEqual({ error });
  expect(await setRunTriggerForActor(actor, input)).toEqual({ ok: false, error });
  await expect(createOrUpdateRunTrigger({
    runId: "run", triggerType: "recurring", recurrence: { selection: fortnight, setOn: "2026-01-07" },
  })).rejects.toThrow(error);
  expect(state.row).toBeNull();
  expect(state.upsert).not.toHaveBeenCalled();
  expect(state.enqueue).not.toHaveBeenCalled();
});

it("uses UTC for a cron without a time zone -7453", async () => {
  const cronExpression = "0 9 * * *";
  expect(await triggerSet({ runId: "run", triggerType: "recurring", cronExpression })).toMatchObject({ runId: "run" });
  expect(state.row).toMatchObject({ cronExpression, timezone: "UTC" });
  expect(state.upsert.mock.calls[0][1]).toEqual({ pattern: cronExpression, tz: "UTC" });
});

it("uses UTC for a one-off time without a time zone -7453", async () => {
  const input = { runId: "run", triggerType: "scheduled" as const, scheduledAt: "2026-01-08T09:00" };
  expect(await setRunTriggerForActor(actor, input)).toMatchObject({ ok: true });
  expect(state.row).toMatchObject({ scheduledAt: new Date("2026-01-08T09:00Z"), timezone: "UTC" });
  expect(state.enqueue).toHaveBeenCalledTimes(1);
});

for (const [name, selection, timezone, error] of faults) {
  it(`${name} gives the same refusal everywhere -7453`, async () => {
    const schedule = { kind: "recurring", selection, timezone };
    const proposal = SCHEDULE_PROPOSAL_TOOL_META.inputSchema.safeParse({ templateId: "t", schedule });
    expect(proposal.error?.issues.map(issue => issue.message)).toEqual([error]);
    state.schedule = schedule;
    expect(await confirmTriggerScheduleProposal({ userId: "owner", orgId: "org" }, "token"))
      .toEqual({ ok: false, error });
    expect(await save(selection, timezone)).toEqual({ ok: false, error });
    expectRefusal(await registeredSet({ ...args, selection, timezone }), error);
    expect(await triggerSet({ ...args, selection, timezone })).toEqual({ error });
    expect(state.row).toBeNull();
    expect(state.upsert).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const row = stored(selection, timezone);
    state.row = row;
    await expect(tick()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[trigger-release]", "run", error);
    expect(state.launch).not.toHaveBeenCalled();
    expect(state.row.enabled).toBe(false);
    expect(state.row.recurrence).toEqual(row.recurrence);
    expect(state.remove).toHaveBeenCalledWith("job");
  });
}

it("disables a row with both schedules without changing either -7453", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  state.row = { ...stored(fortnight), cronExpression: "0 9 * * *" };
  const before = structuredClone(state.row);
  vi.setSystemTime(new Date("2026-01-08T09:00Z"));
  await tick();
  expect(state.launch).not.toHaveBeenCalled();
  expect(state.row).toStrictEqual({ ...before, enabled: false, updatedAt: new Date() });
  expect(state.remove).toHaveBeenCalledWith("job");
  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith("[trigger-release]", "run", "A schedule cannot have both a cron expression and a recurrence.");
});

it("preserves a damaged anchor when disabling the schedule -7453", async () => {
  const damaged = { selection: fortnight, setOn: "2026-02-31" };
  state.row = { ...stored(fortnight), recurrence: damaged };
  await expect(tick()).resolves.toBeUndefined();
  expect(state.row).toMatchObject({ enabled: false, recurrence: damaged });
  expect(state.launch).not.toHaveBeenCalled();
});

it("checks the replacement made during the project read -7453", async () => {
  state.row = stored(fortnight);
  state.pm.mockImplementationOnce(async () => {
    state.row = stored(impossible);
    return { kind: "present" };
  });
  await expect(tick()).resolves.toBeUndefined();
  expect(state.launch).not.toHaveBeenCalled();
  expect(state.row).toMatchObject({ enabled: false, recurrence: { selection: impossible } });
});

it("disables a row with neither schedule and rejects a write with both -7453", async () => {
  await expect(createOrUpdateRunTrigger({ ...args, cronExpression: "0 9 * * *",
    recurrence: { selection: fortnight, setOn: "2026-01-07" } })).rejects.toThrow("both");
  expect(state.row).toBeNull();
  state.row = { ...stored(fortnight), recurrence: null };
  await tick();
  expect(state.row.enabled).toBe(false);
  expect(state.launch).not.toHaveBeenCalled();
});

for (const selection of [fortnight, tuesday]) {
  it(`both tools describe ${recurrence.describeRecurrence(selection)} and refuse an empty write -7453`, async () => {
    expect(await save(selection)).toMatchObject({ ok: true });
    const saved = structuredClone(state.row);
    const request = { actor, input: { runId: "run" } } as never;
    const expected = { cronExpression: null, repeats: recurrence.describeRecurrence(selection) };
    const config = await tools.trigger_config_get(request);
    expect(config).toMatchObject(expected);
    const parsed = triggerSchemas.triggerConfigSetSchema.safeParse(config);
    if (!parsed.success) throw parsed.error;
    expect(await triggerSet(config)).toEqual({ error: "cronExpression is required for recurring triggers" });
    expect(state.row).toStrictEqual(saved);

    const run = await handleAgentRunTriggerGet(request);
    expect(run).toMatchObject(expected);
    const result = AGENT_BUILDER_TOOL_META.agent_run_trigger_set!.inputSchema.safeParse(run);
    expect(result.error?.issues.map(issue => issue.path[0])).toContain("cronExpression");
    expect(state.row).toStrictEqual(saved);

    for (const get of [() => tools.trigger_config_get(request), () => handleAgentRunTriggerGet(request)]) {
      state.row = stored(impossible);
      expect(await get()).toMatchObject({ cronExpression: null, repeats: "On its recurring schedule" });
      state.row = structuredClone(saved);
    }
  });
}

it("accepts 29 February and the 31st of every month -7453", async () => {
  for (const choice of [{ ...impossible, dayOfMonth: 29 }, { ...base, frequency: "monthly", dayOfMonth: 31 }]) {
    expect(await save(choice)).toMatchObject({ ok: true });
  }
});

it("keeps the anchor across a save and a hidden field change -7453", async () => {
  expect(await save(fortnight)).toMatchObject({ ok: true });
  vi.setSystemTime(new Date("2026-02-01T10:00Z"));
  for (const choice of [fortnight, { ...fortnight, yearlyMonth: 9 }]) {
    expect(await save(choice)).toMatchObject({ ok: true });
    expect(state.row).toMatchObject({ recurrence: { setOn: "2026-01-07" } });
  }
  expect(await save(fortnight, "UTC")).toMatchObject({ ok: true });
  expect(state.row).toMatchObject({ recurrence: { setOn: "2026-02-01" } });
});

it("a project cron replaces the stored choice -7453", async () => {
  state.row = stored(fortnight);
  const cronExpression = "0 9 1,15 * *";
  state.pm.mockResolvedValueOnce({ kind: "rescheduled", cronExpression });
  await tick();
  expect(state.pm).toHaveBeenCalledWith(expect.objectContaining({ localCronExpression: null }));
  expect(state.row).toMatchObject({ cronExpression, recurrence: null });
});

it("the setup answer keeps the counted weeks and cannot hide a missing day behind a cron -7453", async () => {
  expect(await setup(fortnight)).toMatchObject({ runId: "run" });
  const opts = state.upsert.mock.calls[0][1];
  const next = recurrence.makeRepeatStrategy(async () => undefined);
  const first = await next(Date.now(), opts);
  expect(first).toBe(Date.parse("2026-01-19T08:00Z"));
  expect(await next(first!, opts)).toBe(Date.parse("2026-02-02T08:00Z"));
  const saved = structuredClone(state.row);
  expect(await setup({ ...fortnight, weekdays: undefined }, "0 9 * * 1"))
    .toEqual({ error: "The schedule has no valid weekday." });
  expect(state.row).toEqual(saved);
});

it("a project cron whose row cannot be written keeps the old schedule and its job -7453", async () => {
  const old = stored(fortnight);
  state.row = structuredClone(old);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  state.pm.mockResolvedValueOnce({ kind: "rescheduled", cronExpression: "0 9 1,15 * *" });
  state.write.mockImplementationOnce(() => { throw new Error("Store unavailable."); });
  await tick();
  expect(state.row).toMatchObject({ cronExpression: null, recurrence: old.recurrence, jobSchedulerId: "job" });
  expect(state.upsert).toHaveBeenCalledTimes(1);
  expect(state.remove.mock.calls).toEqual([[state.upsert.mock.calls[0][0]]]);
  expect(state.launch).toHaveBeenCalledTimes(1);
});

// red-first-pin: trigger_config_set cron / broken / refused -7453
// red-first-pin: agent_run_trigger_set cron / broken / refused -7453
// red-first-pin: agent_run_trigger_set cron / throws / drop new -7453
// red-first-pin: card / throws / drop new -7453
it.each([
  ["trigger_config_set choice", "valid", "replace"],
  ["trigger_config_set choice", "31 February", "refused"],
  ["trigger_config_set choice", "throws", "drop new"],
  ["trigger_config_set choice", "no job", "drop new"],
  ["trigger_config_set cron", "valid", "replace"],
  ["trigger_config_set cron", "broken", "refused"],
  ["trigger_config_set cron", "throws", "drop new"],
  ["trigger_config_set cron", "no job", "drop new"],
  ["agent_run_trigger_set cron", "valid", "replace"],
  ["agent_run_trigger_set cron", "broken", "refused"],
  ["agent_run_trigger_set cron", "throws", "drop new"],
  ["agent_run_trigger_set cron", "no job", "drop new"],
  ["card", "valid", "replace"],
  ["card", "31 February", "refused"],
  ["card", "throws", "drop new"],
  ["card", "no job", "drop new"],
  ["form", "valid", "replace"],
  ["form", "31 February", "refused"],
  ["form", "throws", "drop new"],
  ["form", "no job", "drop new"],
  ["setup choice", "valid", "install"],
  ["setup choice", "31 February", "refused"],
  ["setup choice", "throws", "drop new"],
  ["setup choice", "no job", "drop new"],
  ["setup cron", "valid", "install"],
  ["setup cron", "broken", "refused"],
  ["setup cron", "throws", "drop new"],
  ["setup cron", "no job", "drop new"],
  ["project", "valid", "replace"],
  ["project", "broken", "fire old"],
  ["project", "throws", "fire old"],
  ["project", "no job", "fire old"],
  ["proposal choice", "valid", "install"],
  ["proposal choice", "31 February", "park"],
  ["proposal choice", "throws", "retry"],
  ["proposal choice", "no job", "retry"],
  ["proposal cron", "valid", "install"],
  ["proposal cron", "broken", "retry"],
  ["proposal cron", "throws", "retry"],
  ["proposal cron", "no job", "retry"],
] as const)("%s / %s / %s -7453", async (road, outcome, expected) => {
  const proposal = road.startsWith("proposal");
  const old = proposal || road.startsWith("setup") ? null : stored(tuesday);
  state.row = structuredClone(old);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const selection = outcome === "31 February" ? impossible : fortnight;
  const cronExpression = outcome === "broken" ? "broken" : "0 9 1,15 * *";
  const schedule = road.endsWith("cron") || road === "project"
    ? { cronExpression, recurrence: null }
    : { cronExpression: null, recurrence: { selection: usedFields(selection), setOn: "2026-01-07" } };
  const error = outcome === "31 February" ? "The schedule never starts: no year has this date."
    : outcome === "throws" ? "Queue unavailable."
    : outcome === "broken" && expected === "refused" ? "invalid cron expression:"
    : "The queue found no next time for this schedule.";
  if (outcome === "throws") state.upsert.mockRejectedValueOnce(new Error(error));
  if (outcome === "no job") state.upsert.mockResolvedValueOnce(undefined);

  async function change() {
    switch (road) {
      case "trigger_config_set choice":
      case "trigger_config_set cron": {
        const input = road.endsWith("cron") ? { ...args, cronExpression } : { ...args, selection };
        const result = await registeredSet(input);
        return result.isError ? result : result.structuredContent;
      }
      case "agent_run_trigger_set cron":
        return handleAgentRunTriggerSet({ actor, input: { ...args, cronExpression } } as never);
      case "card":
        return updateRunTriggerScheduleForActor(actor, {
          runId: "run", schedule: { kind: "recurring", selection, timezone: args.timezone },
        });
      case "form": return save(selection);
      case "setup choice": return setup(selection);
      case "setup cron": return setup(undefined, cronExpression);
      case "project":
        state.pm.mockResolvedValueOnce({ kind: "rescheduled", cronExpression });
        return tick();
      case "proposal choice":
      case "proposal cron":
        return installScheduleForIntent({
          ...args, ...schedule, scheduledAt: null, orgId: "org", requestedBy: "owner",
          status: "installing", attempts: 1, maxAttempts: 20, leaseToken: "lease", armedAt: null,
        });
    }
  }

  const answer = await change();
  const installed = expected === "replace" || expected === "install";
  const attempted = expected !== "refused" && expected !== "park";
  const id = state.upsert.mock.calls[0]?.[0];
  expect(state.upsert.mock.calls.map(([job]) => job)).toEqual(!attempted ? [] :
    [proposal ? "trigger-release-run" : expect.stringMatching(/^trigger-release-run-.+$/)]);
  expect(state.remove.mock.calls.map(([job]) => job)).toEqual(expected === "replace" ? ["job"]
    : expected === "drop new" || expected === "fire old" ? [id] : []);

  const row = { ...args, ...schedule, scheduledAt: null, enabled: true, jobSchedulerId: id,
    createdAt: new Date(), updatedAt: new Date(), ...(!old && { releasedAt: null }) };
  expect(state.row).toStrictEqual(installed ? row
    : expected === "retry" ? { ...row, jobSchedulerId: null }
    : expected === "fire old" ? { ...old, lastFiredAt: new Date() } : old);

  if (proposal) {
    expect(answer).toBe(installed ? "installed" : expected === "park" ? "failed" : "retry");
    expect(state.done.mock.calls).toEqual(installed ? [["run", "lease"]] : []);
    expect(state.release.mock.calls).toEqual(expected === "retry" ? [["run", "lease", error]] : []);
    expect(state.park.mock.calls).toEqual(expected === "park" ? [["run", "lease", error]] : []);
  } else if (road === "project") {
    expect(answer).toBeUndefined();
    expect(state.launch).toHaveBeenCalledTimes(installed ? 0 : 1);
    if (!installed) expect(warn).toHaveBeenCalledWith(
      "[trigger-release] PM reschedule refresh failed for run", "run", "— firing anyway:", new Error(error),
    );
  } else if (road === "trigger_config_set choice" && outcome === "31 February") {
    expectRefusal(answer, error);
  } else {
    const service = road === "card" || road === "form";
    expect(answer).toEqual(installed
      ? { runId: "run", ...(service && { ok: true }), ...(road !== "card" && { jobSchedulerId: id }) }
      : { ...(service && { ok: false }), error: expect.stringContaining(error) });
  }
});
