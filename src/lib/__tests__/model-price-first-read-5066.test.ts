// cinatra#5066: an instance without a stored price list reads it once soon after
// boot instead of after a week. The read is the weekly job itself, first due
// after a minute, so its one job id keeps it one read and a failed read leaves
// the weekly schedule in place. The queue and the store are stand-ins; the boot
// phase and the job handler are the real ones.
//
// red-first-pin: a stored price list waits for the weekly schedule
// red-first-pin: keeps the weekly schedule when the stored list cannot be read
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stored: vi.fn<() => Promise<boolean>>(),
  read: vi.fn<() => Promise<unknown>>(),
  enqueue: vi.fn<(name: string, data: unknown, options: { jobId: string; delay: number }) => Promise<string>>(),
  where: vi.fn(),
  rows: [] as Array<{ id: string }>,
}));
vi.mock("../../../packages/metric-cost-api/src/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (clause: never) => {
          h.where(clause);
          return { limit: async () => h.rows };
        },
      }),
    }),
  },
  metadataTable: {},
}));
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/metric-cost-api", () => ({
  hasStoredPriceListRows: h.stored,
  runLiteLlmPricingSyncJob: h.read,
}));
vi.mock("@/lib/background-jobs", async () => ({
  ...(await vi.importActual<typeof import("@/lib/background-jobs-names")>("@/lib/background-jobs-names")),
  enqueueBackgroundJob: h.enqueue,
}));

import { BACKGROUND_JOB_NAMES, LITELLM_PRICING_SYNC_LOOP_JOB_ID } from "@/lib/background-jobs-names";
import { BACKGROUND_JOB_REGISTRY } from "@/lib/background-jobs-registry";
import { systemLoopPhases } from "@/lib/boot/phases/system-loops";

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** Run the real seed phase and answer the one job it enqueued. */
async function seed() {
  const phase = systemLoopPhases().find((p) => p.name === "seed-litellm-pricing-sync");
  await phase!.run();
  expect(h.enqueue).toHaveBeenCalledTimes(1);
  const [name, , options] = h.enqueue.mock.calls[0]!;
  expect(name).toBe(BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC);
  expect(options.jobId).toBe(LITELLM_PRICING_SYNC_LOOP_JOB_ID);
  return options;
}

beforeEach(() => {
  h.stored.mockReset().mockResolvedValue(false);
  h.read.mockReset().mockResolvedValue({});
  h.enqueue.mockReset().mockResolvedValue("job");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the first read of the price list on a new instance", () => {
  it("is due after a minute when no price list is stored, as the one weekly job", async () => {
    expect(await seed()).toMatchObject({ delay: 60_000, overwriteIfStale: true, skipWorker: true });
  });

  it("a stored price list waits for the weekly schedule", async () => {
    h.stored.mockResolvedValue(true);
    expect((await seed()).delay).toBe(WEEK);
  });

  it("an early read that fails leaves the weekly job in place", async () => {
    const options = await seed();
    expect(options.delay).toBeLessThan(WEEK);
    h.read.mockRejectedValue(new Error("list unreachable"));
    const moveToDelayed = vi.fn<(timestamp: number) => Promise<void>>(async () => {});
    const job = { id: options.jobId, name: BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC, data: {}, moveToDelayed };
    const before = Date.now();
    await expect(
      BACKGROUND_JOB_REGISTRY[BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC].handle(job as never, options.jobId),
    ).rejects.toThrow(expect.objectContaining({ name: "DelayedError" }));
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(moveToDelayed.mock.calls[0]![0]).toBeGreaterThanOrEqual(before + WEEK);
  });

  it("keeps the weekly schedule when the stored list cannot be read", async () => {
    h.stored.mockRejectedValue(new Error("database is down"));
    expect((await seed()).delay).toBe(WEEK);
  });
});

describe("what counts as a stored price list", () => {
  it("is a list row, not one of the rows boot inserts and not a price a person entered", async () => {
    const { hasStoredPriceListRows } = await import("../../../packages/metric-cost-api/src/store");
    h.rows = [];
    expect(await hasStoredPriceListRows()).toBe(false);
    const query = new PgDialect().sqlToQuery(h.where.mock.calls[0]![0]);
    expect(query.sql).toContain("not like");
    expect(query.params).toEqual(["litellm", "seed-%"]);
    h.rows = [{ id: "a-list-row" }];
    expect(await hasStoredPriceListRows()).toBe(true);
  });
});
