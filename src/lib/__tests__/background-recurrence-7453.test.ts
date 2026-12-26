import { expect, it, vi } from "vitest";
import * as recurrence from "@cinatra-ai/agents/trigger-recurrence";
import { ensureBackgroundJobRuntime } from "../background-jobs";

const strategies = vi.hoisted(() => [] as (typeof import("bullmq").defaultRepeatStrategy)[]);
vi.mock("bullmq", async (original) => {
  class Runtime {
    constructor(...args: unknown[]) {
      const options = args.at(-1) as { settings?: { repeatStrategy: typeof strategies[number] } };
      strategies.push(options.settings?.repeatStrategy as (typeof strategies)[number]);
    }
    on() {}
    async waitUntilReady() {}
  }
  return { ...await original<typeof import("bullmq")>(), Queue: Runtime, Worker: Runtime };
});
vi.mock("ioredis", () => ({ default: class { on() {} } }));
vi.mock("@/lib/database", () => ({}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@/lib/register-run-wait-notifier", () => ({}));
vi.mock("@/lib/background-jobs-registry", () => ({}));
vi.mock("@/lib/background-jobs-notify", () => ({}));
vi.mock("@cinatra-ai/skills", () => ({
  registerSkillMatchScheduleAtBoot: vi.fn(),
  registerSkillMatchSchedulersAtBoot: vi.fn(),
}));

it("queue and worker share the calendar strategy -7453", async () => {
  const previous = globalThis.__cinatraBackgroundJobRuntime;
  globalThis.__cinatraBackgroundJobRuntime = undefined;
  try {
    await ensureBackgroundJobRuntime();
    expect(strategies).toHaveLength(2);
    expect(strategies[0]).toBeTypeOf("function");
    expect(strategies[0]).toBe(strategies[1]);
    const pattern = recurrence.recurrencePattern({
      selection: { ...recurrence.DEFAULT_RECURRING_CONFIG, interval: 2, weekdays: [1] },
      setOn: "2026-01-07",
    });
    expect(await strategies[0](Date.parse("2026-01-07"), { pattern, tz: "Europe/Berlin" }))
      .toBe(Date.parse("2026-01-19T08:00Z"));
  } finally {
    globalThis.__cinatraBackgroundJobRuntime = previous;
  }
});
