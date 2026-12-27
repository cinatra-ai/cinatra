import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { createTriggerHandlers } from "../../../trigger/src/mcp/handlers";
import { triggerConfigSetSchema } from "../../../trigger/src/mcp/schemas";
import { handleAgentRunTriggerGet, handleAgentRunTriggerSet } from "../mcp/handlers";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { proposeTriggerSchedule } from "../trigger-schedule-propose";
import { installIntentFor } from "../trigger-schedule-proposal-service";
import { setRunTriggerForActor } from "../trigger-service";
import { createOrUpdateRunTrigger, readRunTriggerByRunId, type TriggerRecord } from "../trigger-store";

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
  ensureBackgroundJobRuntime: async () => ({ queue: { getJob: async () => null } }),
}));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: async () => ({ ok: true }) }));
vi.mock("@/lib/pm-integration-providers", () => ({ syncRunTriggerPmTask: async () => undefined }));
vi.mock("@/lib/agent-run-enqueue", () => ({}));
vi.mock("../recommendation-hold", () => ({}));
vi.mock("../lifecycle-coordinator", () => ({}));
vi.mock("../trigger-gate", () => ({}));
vi.mock("@cinatra-ai/agents", () => import("../trigger-service"));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("../agent-creation-review", () => ({ REVIEWER_LANE_PACKAGES: [] }));
vi.mock("@/lib/primitive-handlers", () => ({}));
vi.mock("@/lib/auth-session", () => ({}));
vi.mock("@/lib/authz", () => ({ AuthzError: class extends Error {} }));
vi.mock("../actions", () => ({}));
vi.mock("../compiler", () => ({}));
vi.mock("../install-from-package", () => ({}));
vi.mock("../review-task-actions", () => ({}));
vi.mock("../auth-policy", () => ({}));
vi.mock("@cinatra-ai/skills", () => ({}));
vi.mock("@cinatra-ai/objects", () => ({}));

const runId = "run-7564";
const actor = { actorType: "human", source: "mcp", userId: "owner" } as const;
const mode = "deterministic" as const;
const instant = "2026-07-14T09:30:15.123Z";
const berlin = "Europe/Berlin";
const handlers = createTriggerHandlers();
const agent = {
  async set(value: unknown) {
    const input = AGENT_BUILDER_TOOL_META.agent_run_trigger_set.inputSchema.parse(value) as
      Parameters<typeof handleAgentRunTriggerSet>[0]["input"];
    return handleAgentRunTriggerSet({ primitiveName: "agent_run_trigger_set", actor, mode, input });
  },
  get: () => handleAgentRunTriggerGet({
    primitiveName: "agent_run_trigger_get", actor, mode, input: { runId },
  }),
};
const config = {
  async set(value: unknown) {
    const input = triggerConfigSetSchema.parse(value);
    return handlers.trigger_config_set({ primitiveName: "trigger_config_set", actor, mode, input });
  },
  get: () => handlers.trigger_config_get({
    primitiveName: "trigger_config_get", actor, mode, input: { runId },
  }),
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  memory.row = null;
  memory.enqueue.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

async function expectScheduled(iso: string) {
  const row = await readRunTriggerByRunId(runId);
  expect(row?.scheduledAt?.toISOString()).toBe(iso);
  expect(memory.enqueue).toHaveBeenCalledWith(
    "release", { runId }, expect.objectContaining({ delay: Date.parse(iso) - Date.now() }),
  );
}

// red-first-pin: agent_run_trigger_set stores and queues the Z instant in UTC -7564
// red-first-pin: agent_run_trigger_set stores and queues the Z instant in Europe/Berlin -7564
// red-first-pin: trigger_config_set stores and queues the Z instant in UTC -7564
// red-first-pin: trigger_config_set stores and queues the Z instant in Europe/Berlin -7564
// red-first-pin: trigger_config_set accepts the unchanged getter result -7564
for (const [name, tool] of [["agent_run_trigger_set", agent], ["trigger_config_set", config]] as const) {
  describe(name, () => {
    for (const timezone of ["UTC", berlin]) {
      it(`stores and queues the Z instant in ${timezone} -7564`, async () => {
        const input = { runId, triggerType: "scheduled", scheduledAt: instant, timezone };
        expect(await tool.set(input)).toMatchObject({ runId });
        await expectScheduled(instant);
      });
    }

    it("accepts the unchanged getter result -7564", async () => {
      await createOrUpdateRunTrigger({
        runId, triggerType: "scheduled", scheduledAt: new Date(instant), timezone: berlin,
      });
      const result = await tool.get();
      expect(result).toMatchObject({ scheduledAt: instant, cronExpression: null, timezone: berlin });
      expect(await tool.set(result)).toMatchObject({ runId });
      await expectScheduled(instant);
      expect((await readRunTriggerByRunId(runId))?.jobSchedulerId).toEqual(expect.any(String));
    });
  });
}

async function expectInvalidDate(tool: typeof agent) {
  const input = { runId, triggerType: "scheduled", scheduledAt: "2026-02-30T09:30:00Z" };
  await expect(tool.set(input)).rejects.toBeInstanceOf(ZodError);
  expect(await readRunTriggerByRunId(runId)).toBeNull();
  expect(memory.enqueue).not.toHaveBeenCalled();
}

describe("tool validation", () => {
  // red-first-pin: tool validation agent_run_trigger_set rejects February 30 -7564
  it("agent_run_trigger_set rejects February 30 -7564", () => expectInvalidDate(agent));

  // red-first-pin: tool validation trigger_config_set rejects February 30 -7564
  it("trigger_config_set rejects February 30 -7564", () => expectInvalidDate(config));

  it("agent_run_trigger_set accepts a null scheduledAt for recurring triggers -7564", () => {
    const input = { runId, triggerType: "recurring", scheduledAt: null, cronExpression: "0 9 * * *" };
    expect(AGENT_BUILDER_TOOL_META.agent_run_trigger_set.inputSchema.parse(input)).toMatchObject(input);
  });
});

function schedule(scheduledAt: string, timezone = berlin) {
  return setRunTriggerForActor(actor, { runId, triggerType: "scheduled", scheduledAt, timezone });
}

const invalid = { ok: false, error: "scheduledAt is not a valid ISO datetime" };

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

describe("one-off service", () => {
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

  // red-first-pin: one-off service February 29 of a leap year stands -7564
  it("February 29 of a leap year stands -7564", async () => {
    expect(await schedule("2028-02-29T23:30:00Z")).toMatchObject({ ok: true });
    await expectScheduled("2028-02-29T23:30:00.000Z");
  });

  // red-first-pin: one-off service Berlin uses winter time -7564
  it("Berlin uses winter time -7564", async () => {
    expect(await schedule("2026-01-14T09:30")).toMatchObject({ ok: true });
    await expectScheduled("2026-01-14T08:30:00.000Z");
  });

  // red-first-pin: one-off service Berlin uses summer time -7564
  it("Berlin uses summer time -7564", async () => {
    expect(await schedule("2026-07-14T09:30")).toMatchObject({ ok: true });
    await expectScheduled("2026-07-14T07:30:00.000Z");
  });

  // red-first-pin: one-off service rejects invalid text -7564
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

  // red-first-pin: one-off service proposals still refuse runAt with Z -7564
  it("proposals still refuse runAt with Z -7564", async () => {
    expect(await proposeTriggerSchedule({
      templateId: "template", orgId: "org", userId: actor.userId,
      schedule: { kind: "scheduled", runAt: instant, timezone: berlin },
    })).toEqual({ ok: false, reason: "past_time" });
  });
});
