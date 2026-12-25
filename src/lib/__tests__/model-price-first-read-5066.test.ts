// cinatra#5066: an instance without a stored price list reads it once soon after
// boot instead of after a week. The read is the weekly job itself, first due
// after a minute, so its one job id keeps it one read and a failed read leaves
// the weekly schedule in place. The boot phase, the job handler, the sync and
// the record of a stored list are the real ones. The queue, the database, the
// price table and the network are stand-ins.
//
// red-first-pin: keeps the weekly schedule when the record cannot be read
// red-first-pin: stores the prices even when the record cannot be written
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  readValue: vi.fn(),
  writeValue: vi.fn(),
  upsert: vi.fn<() => Promise<{ inserted: number; updated: number }>>(),
  provider: vi.fn(),
  enqueue: vi.fn<(name: string, data: unknown, options: { jobId: string; delay: number }) => Promise<string>>(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<typeof import("@/lib/database")>("@/lib/database")),
  readMetadataValueFromDatabase: h.readValue,
  writeMetadataValueToDatabase: h.writeValue,
}));
vi.mock("@/lib/llm-provider-surfaces", async () => ({
  ...(await vi.importActual<typeof import("@/lib/llm-provider-surfaces")>("@/lib/llm-provider-surfaces")),
  chooseModelPriceListProvider: h.provider,
}));
vi.mock("../../../packages/metric-cost-api/src/store", async () => ({
  ...(await vi.importActual<typeof import("../../../packages/metric-cost-api/src/store")>(
    "../../../packages/metric-cost-api/src/store",
  )),
  upsertModelPricingRows: h.upsert,
}));
// The price table holds a row that boot inserts, before and after every read.
vi.mock("../../../packages/metric-cost-api/src/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "seed-openai-gpt4o" }] }) }) }),
  },
}));
vi.mock("@/lib/background-jobs", async () => ({
  ...(await vi.importActual<typeof import("@/lib/background-jobs-names")>("@/lib/background-jobs-names")),
  enqueueBackgroundJob: h.enqueue,
}));

import { BACKGROUND_JOB_NAMES, LITELLM_PRICING_SYNC_LOOP_JOB_ID } from "@/lib/background-jobs-names";
import { BACKGROUND_JOB_REGISTRY } from "@/lib/background-jobs-registry";
import { systemLoopPhases } from "@/lib/boot/phases/system-loops";
import { runLiteLlmSync } from "../../../packages/metric-cost-api/src/litellm-sync";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const listed = { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, litellm_provider: "openai" };
const providerRows = [{ provider: "openai", model: "gpt-4o", inputPerMillion: 2, outputPerMillion: 8 }];

/** One boot: run the real seed phase and answer the job it enqueued. */
async function boot() {
  h.enqueue.mockClear();
  const phase = systemLoopPhases().find((p) => p.name === "seed-litellm-pricing-sync");
  await phase!.run();
  expect(h.enqueue).toHaveBeenCalledTimes(1);
  const [name, , options] = h.enqueue.mock.calls[0]!;
  expect(name).toBe(BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC);
  expect(options.jobId).toBe(LITELLM_PRICING_SYNC_LOOP_JOB_ID);
  return options;
}

/** Run the job when it is due: the real handler, which re-delays it by a week. */
async function runDueJob(jobId: string) {
  const moveToDelayed = vi.fn<(timestamp: number) => Promise<void>>(async () => {});
  const job = { id: jobId, name: BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC, data: {}, moveToDelayed };
  const before = Date.now();
  await expect(
    BACKGROUND_JOB_REGISTRY[BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC].handle(job as never, jobId),
  ).rejects.toThrow(expect.objectContaining({ name: "DelayedError" }));
  expect(moveToDelayed).toHaveBeenCalledTimes(1);
  expect(moveToDelayed.mock.calls[0]![0]).toBeGreaterThanOrEqual(before + WEEK);
}

const answer = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));

beforeEach(() => {
  h.values.clear();
  h.readValue.mockReset().mockImplementation((key: string, fallback: unknown) => h.values.get(key) ?? fallback);
  h.writeValue.mockReset().mockImplementation((key: string, value: unknown) => void h.values.set(key, value));
  h.upsert.mockReset().mockResolvedValue({ inserted: 1, updated: 0 });
  h.provider.mockReset().mockReturnValue("not-installed");
  h.enqueue.mockReset().mockResolvedValue("job");
  answer({ "gpt-4o": listed });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the first read of the price list on a new instance", () => {
  it("is due after a minute when no price list was ever stored, as the one weekly job", async () => {
    expect(await boot()).toMatchObject({ delay: 60_000, overwriteIfStale: true, skipWorker: true });
  });

  it.each([
    ["the download of core", () => {}],
    ["an installed provider", () => void h.provider.mockReturnValue({ readPriceList: async () => providerRows })],
  ])("a list stored through %s is not read early again, also when it only updated a row boot inserts", async (_road, choose) => {
    choose();
    h.upsert.mockResolvedValue({ inserted: 0, updated: 1 });
    const first = await boot();
    expect(first.delay).toBe(60_000);
    await runDueJob(first.jobId);
    expect(h.upsert).toHaveBeenCalledTimes(1);
    // The queue lost the job: the next boot plans it anew.
    expect((await boot()).delay).toBe(WEEK);
  });

  it.each([
    ["the download fails", () => void answer({}, 500)],
    ["the list has no price", () => void answer({})],
    ["the prices cannot be stored", () => void h.upsert.mockRejectedValue(new Error("write failed"))],
  ])("an early read leaves the weekly job and no record when %s", async (_failure, breakIt) => {
    breakIt();
    const first = await boot();
    expect(first.delay).toBe(60_000);
    await runDueJob(first.jobId);
    expect((await boot()).delay).toBe(60_000);
  });

  it("keeps the weekly schedule when the record cannot be read", async () => {
    h.readValue.mockImplementation(() => {
      throw new Error("database is down");
    });
    expect((await boot()).delay).toBe(WEEK);
  });

  it("stores the prices even when the record cannot be written", async () => {
    h.writeValue.mockImplementation(() => {
      throw new Error("database is down");
    });
    await expect(runLiteLlmSync()).resolves.toMatchObject({ inserted: 1 });
  });
});
