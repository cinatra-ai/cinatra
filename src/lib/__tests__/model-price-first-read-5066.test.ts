// cinatra#5066: an instance without a stored price list reads it once soon after
// boot. The same job retries hourly until a list is stored.
//
// The boot phase, the job handler, the sync, the upsert, the capability registry
// and the record of a stored list are the real ones. Stand-ins: the queue, the
// metadata values, the network, and a database client that keeps the price table
// and applies the conflict clause of the statement it is given.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  provider: string;
  model_name: string;
  input: string;
  output: string;
  cache: string | null;
  source: string;
};

const h = vi.hoisted(() => ({
  table: [] as Array<Record<string, string | null>>,
  insertFails: false,
  beforeTransaction: [] as Array<Record<string, string | null>>,
  values: new Map<string, unknown>(),
  readValue: vi.fn(),
  writeValue: vi.fn(),
  enqueue: vi.fn<(name: string, data: unknown, options: { jobId: string; delay: number }) => Promise<string>>(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<typeof import("@/lib/database")>("@/lib/database")),
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  readMetadataValueFromDatabase: h.readValue,
  writeMetadataValueToDatabase: h.writeValue,
}));
vi.mock("../../../packages/metric-cost-api/src/db", async () => {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  // What Postgres does with the statements of the upsert: a conflicting row is
  // updated only where the clause allows it, and only a written row is returned.
  const query = async (config: { text: string }, params: unknown[]) => {
    const text = config.text.replace(/\s+/g, " ").trim();
    if (text === "begin") h.beforeTransaction = structuredClone(h.table);
    if (text === "rollback") h.table = h.beforeTransaction;
    if (["begin", "commit", "rollback"].includes(text)) return { rows: [] };
    const table = h.table as Row[];
    if (text.startsWith("SELECT provider, model_name FROM")) {
      return { rows: table.map(({ provider, model_name }) => ({ provider, model_name })) };
    }
    const insert = /\(([^)]*)\) values (.*) on conflict (.*)$/.exec(text);
    if (!text.startsWith("insert into") || !insert) throw new Error(`the stand-in database does not know: ${text}`);
    if (h.insertFails) throw new Error("write failed");
    const [, columns, tuples, conflict] = insert;
    const names = columns!.split(", ").map((name) => name.replaceAll("\"", ""));
    const where = / where (.*?)(?: returning .*)?$/.exec(conflict!)?.[1] ?? "";
    const guard = /"source" = \$(\d+)/.exec(where);
    const written: Array<[string, string]> = [];
    for (const tuple of tuples!.match(/\([^)]*\)/g)!) {
      const values = tuple.slice(1, -1).split(", ");
      const given = Object.fromEntries(
        names.map((name, i) => [name, values[i] === "default" ? null : params[Number(values[i]!.slice(1)) - 1]]),
      ) as Record<string, string | null>;
      const next: Row = {
        id: given.id!,
        provider: given.provider!,
        model_name: given.model_name!,
        input: given.input_cost_per_million!,
        output: given.output_cost_per_million!,
        cache: given.cache_read_per_million ?? null,
        source: given.source!,
      };
      const old = table.find((row) => row.provider === next.provider && row.model_name === next.model_name);
      if (!old) {
        table.push(next);
      } else {
        if (guard && old.source !== params[Number(guard[1]) - 1]) continue;
        const zeroes =
          where.includes("excluded.input_cost_per_million = 0") &&
          ((Number(next.input) === 0 && Number(old.input) > 0) ||
            (Number(next.output) === 0 && Number(old.output) > 0) ||
            (next.cache !== null && Number(next.cache) === 0 && Number(old.cache ?? 0) > 0));
        if (zeroes) continue;
        const keepsCache = conflict!.includes("coalesce(excluded.cache_read_per_million");
        Object.assign(old, {
          input: next.input,
          output: next.output,
          cache: keepsCache ? (next.cache ?? old.cache) : next.cache,
          source: next.source,
        });
      }
      if (text.includes(" returning ")) written.push([next.provider, next.model_name]);
    }
    return { rows: written };
  };
  return { db: drizzle({ query } as never) };
});
vi.mock("@/lib/background-jobs", async () => ({
  ...(await vi.importActual<typeof import("@/lib/background-jobs-names")>("@/lib/background-jobs-names")),
  enqueueBackgroundJob: h.enqueue,
}));

import { BACKGROUND_JOB_NAMES, MODEL_PRICE_LIST_SYNC_LOOP_JOB_ID } from "@/lib/background-jobs-names";
import { BACKGROUND_JOB_REGISTRY } from "@/lib/background-jobs-registry";
import { systemLoopPhases } from "@/lib/boot/phases/system-loops";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2027-03-01T00:00:00.000Z");
const KEY = "model_price_list_stored";
const RECORD: Array<[string, unknown]> = [[KEY, { storedAt: "2027-03-01T00:00:00.000Z" }]];

const storedRow = (): Row => ({
  id: "listed",
  provider: "acme",
  model_name: "acme-large",
  input: "2.50000000",
  output: "10.00000000",
  cache: "1.25000000",
  source: "litellm",
});
const manualRow = (): Row => ({ ...storedRow(), id: "by-hand", input: "7.00000000", source: "manual" });

const readPriceList = vi.fn<() => Promise<unknown>>();
const provided = { provider: "acme", model: "acme-large", inputPerMillion: 2, outputPerMillion: 8 };
const installProvider = () =>
  registerCapabilityProvider("model-price-list", { packageName: "@fixture-org/prices", impl: { readPriceList } });

/** One boot: run the real seed phase and answer the job it enqueued, whole. */
async function boot() {
  h.enqueue.mockClear();
  const phase = systemLoopPhases().find((p) => p.name === "seed-model-price-list-sync");
  const reads = readPriceList.mock.calls.length;
  await phase!.run();
  expect(readPriceList).toHaveBeenCalledTimes(reads);
  expect(h.enqueue.mock.calls).toHaveLength(1);
  const [name, data, options] = h.enqueue.mock.calls[0]!;
  expect([name, data]).toEqual([BACKGROUND_JOB_NAMES.MODEL_PRICE_LIST_SYNC, {}]);
  return options;
}

const jobDue = (delay: number) => ({
  jobId: MODEL_PRICE_LIST_SYNC_LOOP_JOB_ID,
  delay,
  overwriteIfStale: true,
  skipWorker: true,
  inheritActorContext: false,
});

async function runDueJob(delay: number) {
  const moveToDelayed = vi.fn<(timestamp: number, token?: string) => Promise<void>>(async () => {});
  const job = { id: MODEL_PRICE_LIST_SYNC_LOOP_JOB_ID, name: BACKGROUND_JOB_NAMES.MODEL_PRICE_LIST_SYNC, data: {}, token: "token-1", moveToDelayed };
  await expect(
    BACKGROUND_JOB_REGISTRY[BACKGROUND_JOB_NAMES.MODEL_PRICE_LIST_SYNC].handle(job as never, job.id),
  ).rejects.toThrow(expect.objectContaining({ name: "DelayedError" }));
  expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + delay, "token-1");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  __resetCapabilityRegistry();
  h.table = [];
  h.insertFails = false;
  h.values.clear();
  h.readValue.mockReset().mockImplementation((key: string, fallback: unknown) => h.values.get(key) ?? fallback);
  h.writeValue.mockReset().mockImplementation((key: string, value: unknown) => void h.values.set(key, value));
  h.enqueue.mockReset().mockResolvedValue("job");
  vi.stubGlobal("fetch", vi.fn());
  readPriceList.mockReset().mockResolvedValue([provided]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the first read of the price list on a new instance", () => {
  it("is due after a minute when no price list was ever stored, as the one weekly job", async () => {
    installProvider();
    expect(await boot()).toEqual(jobDue(MINUTE));
    await runDueJob(WEEK);
    expect(readPriceList).toHaveBeenCalledExactlyOnceWith();
    expect(h.table).toEqual([{ ...storedRow(), id: expect.any(String), input: "2.00000000", output: "8.00000000", cache: null }]);
    expect([...h.values]).toEqual(RECORD);
    expect(await boot()).toEqual(jobDue(WEEK));
  });

  it("records a list that only updated an existing price", async () => {
    installProvider();
    h.table = [storedRow()];
    expect(await boot()).toEqual(jobDue(MINUTE));
    await runDueJob(WEEK);
    expect(h.table).toEqual([{ ...storedRow(), input: "2.00000000", output: "8.00000000" }]);
    expect([...h.values]).toEqual(RECORD);
    expect(await boot()).toEqual(jobDue(WEEK));
  });

  it("does not record a list when every price was entered by hand", async () => {
    // red-first-expect: Cannot find module
    const { runPriceListSync } = await import("../../../packages/metric-cost-api/src/price-list-sync");
    installProvider();
    h.table = [manualRow()];
    expect(await boot()).toEqual(jobDue(MINUTE));
    await runDueJob(HOUR);
    expect(readPriceList).toHaveBeenCalledExactlyOnceWith();
    expect(h.table).toEqual([manualRow()]);
    expect([...h.values]).toEqual([]);
    expect(await runPriceListSync()).toEqual({ inserted: 0, updated: 0, skipped: 0, errors: 0 });
    expect(await boot()).toEqual(jobDue(MINUTE));
  });

  it("a list that would only set stored prices to zero writes nothing and no record", async () => {
    const { runPriceListSync } = await import("../../../packages/metric-cost-api/src/price-list-sync");
    installProvider();
    readPriceList.mockResolvedValue([{ ...provided, inputPerMillion: 0, outputPerMillion: 0 }]);
    h.table = [storedRow()];
    expect(await runPriceListSync()).toEqual({ inserted: 0, updated: 0, skipped: 0, errors: 0 });
    expect(h.table).toEqual([storedRow()]);
    expect([...h.values]).toEqual([]);
    expect(await boot()).toEqual(jobDue(MINUTE));
  });

  it("a list with one new price beside one entered by hand counts the new one and is recorded", async () => {
    const { runPriceListSync } = await import("../../../packages/metric-cost-api/src/price-list-sync");
    installProvider();
    readPriceList.mockResolvedValue([provided, { ...provided, model: "acme-new" }]);
    h.table = [manualRow()];
    expect(await runPriceListSync()).toEqual({ inserted: 1, updated: 0, skipped: 0, errors: 0 });
    expect(h.table).toEqual([
      manualRow(),
      { id: expect.any(String), provider: "acme", model_name: "acme-new", input: "2.00000000", output: "8.00000000", cache: null, source: "litellm" },
    ]);
    expect([...h.values]).toEqual(RECORD);
    expect(await boot()).toEqual(jobDue(WEEK));
  });

  describe.each(["failed read", "empty list", "no provider", "failed write"])("%s", (failure) => {
    beforeEach(() => {
      if (failure !== "no provider") installProvider();
      if (failure === "failed read") readPriceList.mockRejectedValue(new Error("unreachable"));
      if (failure === "empty list") readPriceList.mockResolvedValue([]);
      if (failure === "failed write") h.insertFails = true;
    });

    it("retries in an hour before the first stored list", async () => {
      expect(await boot()).toEqual(jobDue(MINUTE));
      await runDueJob(HOUR);
      expect(readPriceList).toHaveBeenCalledTimes(failure === "no provider" ? 0 : 1);
      expect(h.table).toEqual([]);
      expect([...h.values]).toEqual([]);
      expect(h.writeValue).not.toHaveBeenCalled();
      expect(await boot()).toEqual(jobDue(MINUTE));
    });

    it("keeps all prices and the weekly schedule after a stored list", async () => {
      h.table = [storedRow(), { ...manualRow(), model_name: "acme-small" }];
      const before = structuredClone(h.table);
      h.values.set(KEY, RECORD[0]![1]);
      expect(await boot()).toEqual(jobDue(WEEK));
      await runDueJob(WEEK);
      expect(readPriceList).toHaveBeenCalledTimes(failure === "no provider" ? 0 : 1);
      expect(h.table).toEqual(before);
      expect([...h.values]).toEqual(RECORD);
      expect(h.writeValue).not.toHaveBeenCalled();
    });
  });

  it("keeps the weekly schedule when the record cannot be read", async () => {
    const down = new Error("database is down");
    h.readValue.mockImplementation(() => {
      throw down;
    });
    expect(await boot()).toEqual(jobDue(WEEK));
    expect(h.readValue).toHaveBeenCalledExactlyOnceWith(KEY, null);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "[metric-cost-api] could not read the stored price list; keeping the weekly schedule:",
      down,
    );
    h.readValue.mockClear();
    installProvider();
    readPriceList.mockResolvedValue([]);
    await runDueJob(WEEK);
    expect(h.readValue).toHaveBeenCalledWith(KEY, null);
  });

  it("stores the prices even when the record cannot be written", async () => {
    const { runPriceListSync } = await import("../../../packages/metric-cost-api/src/price-list-sync");
    const down = new Error("database is down");
    installProvider();
    h.writeValue.mockImplementation(() => {
      throw down;
    });
    expect(await runPriceListSync()).toEqual({ inserted: 1, updated: 0, skipped: 0, errors: 0 });
    expect(h.table).toEqual([
      { id: expect.any(String), provider: "acme", model_name: "acme-large", input: "2.00000000", output: "8.00000000", cache: null, source: "litellm" },
    ]);
    expect(h.writeValue).toHaveBeenCalledExactlyOnceWith(KEY, RECORD[0]![1]);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "[price-list-sync] The price list is stored, but that could not be recorded:",
      down,
    );
  });
});
