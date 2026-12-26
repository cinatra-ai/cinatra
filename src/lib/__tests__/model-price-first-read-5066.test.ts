// cinatra#5066: an instance without a stored price list reads it once soon after
// boot instead of after a week. The read is the weekly job itself, first due
// after a minute, so its one job id keeps it one read and a failed read leaves
// the weekly schedule in place.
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

import { BACKGROUND_JOB_NAMES, LITELLM_PRICING_SYNC_LOOP_JOB_ID } from "@/lib/background-jobs-names";
import { BACKGROUND_JOB_REGISTRY } from "@/lib/background-jobs-registry";
import { systemLoopPhases } from "@/lib/boot/phases/system-loops";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { runLiteLlmSync } from "../../../packages/metric-cost-api/src/litellm-sync";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
const NOW = Date.parse("2027-03-01T00:00:00.000Z");
const KEY = "model_price_list_stored";
const RECORD: Array<[string, unknown]> = [[KEY, { storedAt: "2027-03-01T00:00:00.000Z" }]];
const PRICE_LIST_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** The row boot inserts, and the same model priced by a person. */
const seedRow = (): Row => ({
  id: "seed-openai-gpt4o",
  provider: "openai",
  model_name: "gpt-4o",
  input: "2.50000000",
  output: "10.00000000",
  cache: "1.25000000",
  source: "litellm",
});
const manualRow = (): Row => ({ ...seedRow(), id: "by-hand", input: "7.00000000", source: "manual" });

const download = vi.fn<typeof fetch>();
const readPriceList = vi.fn<() => Promise<unknown>>();
const downloads = (body: unknown, status = 200) => download.mockImplementation(async () => Response.json(body, { status }));
const listed = { litellm_provider: "openai", input_cost_per_token: 2e-6, output_cost_per_token: 8e-6 };
const provided = { provider: "openai", model: "gpt-4o", inputPerMillion: 2, outputPerMillion: 8 };
const installProvider = () =>
  registerCapabilityProvider("model-price-list", { packageName: "@fixture-org/prices", impl: { readPriceList } });

/** The two roads a list takes, each offering the one model of `seedRow`. */
const roads = [
  {
    road: "the download of core",
    use: () => {},
    reads: () => expect(download).toHaveBeenCalledExactlyOnceWith(PRICE_LIST_URL, { signal: expect.any(AbortSignal) }),
    cacheAfter: null,
  },
  {
    road: "an installed provider",
    use: installProvider,
    reads: () => expect(readPriceList).toHaveBeenCalledExactlyOnceWith(),
    cacheAfter: "1.25000000",
  },
];

/** One boot: run the real seed phase and answer the job it enqueued, whole. */
async function boot() {
  h.enqueue.mockClear();
  const phase = systemLoopPhases().find((p) => p.name === "seed-litellm-pricing-sync");
  await phase!.run();
  expect(h.enqueue.mock.calls).toHaveLength(1);
  const [name, data, options] = h.enqueue.mock.calls[0]!;
  expect([name, data]).toEqual([BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC, {}]);
  return options;
}

const jobDue = (delay: number) => ({
  jobId: LITELLM_PRICING_SYNC_LOOP_JOB_ID,
  delay,
  overwriteIfStale: true,
  skipWorker: true,
  inheritActorContext: false,
});

/** Run the job when it is due: the real handler, which re-delays it by a week. */
async function runDueJob() {
  const moveToDelayed = vi.fn<(timestamp: number, token?: string) => Promise<void>>(async () => {});
  const job = { id: LITELLM_PRICING_SYNC_LOOP_JOB_ID, name: BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC, data: {}, token: "token-1", moveToDelayed };
  await expect(
    BACKGROUND_JOB_REGISTRY[BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC].handle(job as never, job.id),
  ).rejects.toThrow(expect.objectContaining({ name: "DelayedError" }));
  expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + WEEK, "token-1");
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
  download.mockReset();
  downloads({ "gpt-4o": listed });
  vi.stubGlobal("fetch", download);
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
    h.table = [seedRow()];
    expect(await boot()).toEqual(jobDue(MINUTE));
  });

  it.each(roads)(
    "a list stored through $road is not read early again, also when it only updated a row boot inserts",
    async ({ use, reads, cacheAfter }) => {
      use();
      h.table = [seedRow()];
      expect(await boot()).toEqual(jobDue(MINUTE));
      await runDueJob();
      reads();
      expect(h.table).toEqual([{ ...seedRow(), input: "2.00000000", output: "8.00000000", cache: cacheAfter }]);
      expect([...h.values]).toEqual(RECORD);
      // The queue lost the job: the next boot plans it anew.
      expect(await boot()).toEqual(jobDue(WEEK));
    },
  );

  it.each(roads)(
    "a list from $road whose every price a person entered writes nothing and no record",
    async ({ use, reads }) => {
      use();
      h.table = [manualRow()];
      expect(await boot()).toEqual(jobDue(MINUTE));
      await runDueJob();
      reads();
      expect(h.table).toEqual([manualRow()]);
      expect([...h.values]).toEqual([]);
      expect(await runLiteLlmSync()).toEqual({ inserted: 0, updated: 0, skipped: 0, errors: 0 });
      expect(await boot()).toEqual(jobDue(MINUTE));
    },
  );

  it("a list that would only set stored prices to zero writes nothing and no record", async () => {
    installProvider();
    readPriceList.mockResolvedValue([{ ...provided, inputPerMillion: 0, outputPerMillion: 0 }]);
    h.table = [seedRow()];
    expect(await runLiteLlmSync()).toEqual({ inserted: 0, updated: 0, skipped: 0, errors: 0 });
    expect(h.table).toEqual([seedRow()]);
    expect([...h.values]).toEqual([]);
    expect(await boot()).toEqual(jobDue(MINUTE));
  });

  it("a list with one new price beside one entered by hand counts the new one and is recorded", async () => {
    installProvider();
    readPriceList.mockResolvedValue([provided, { ...provided, model: "gpt-new" }]);
    h.table = [manualRow()];
    expect(await runLiteLlmSync()).toEqual({ inserted: 1, updated: 0, skipped: 0, errors: 0 });
    expect(h.table).toEqual([
      manualRow(),
      { id: expect.any(String), provider: "openai", model_name: "gpt-new", input: "2.00000000", output: "8.00000000", cache: null, source: "litellm" },
    ]);
    expect([...h.values]).toEqual(RECORD);
    expect(await boot()).toEqual(jobDue(WEEK));
  });

  const downloaded = roads[0]!.reads;
  const asked = roads[1]!.reads;
  it.each([
    ["the download fails", () => void downloads({}, 500), downloaded],
    ["the download has no price", () => void downloads({}), downloaded],
    ["an installed provider fails", () => (installProvider(), void readPriceList.mockRejectedValue(new Error("unreachable"))), asked],
    ["an installed provider answers no row", () => (installProvider(), void readPriceList.mockResolvedValue([])), asked],
    ["the prices cannot be stored", () => void (h.insertFails = true), downloaded],
  ])("an early read leaves the weekly job and no record when %s", async (_failure, breakIt, reads) => {
    breakIt();
    expect(await boot()).toEqual(jobDue(MINUTE));
    await runDueJob();
    reads();
    expect(h.table).toEqual([]);
    expect([...h.values]).toEqual([]);
    expect(await boot()).toEqual(jobDue(MINUTE));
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
  });

  it("stores the prices even when the record cannot be written", async () => {
    const down = new Error("database is down");
    h.writeValue.mockImplementation(() => {
      throw down;
    });
    expect(await runLiteLlmSync()).toEqual({ inserted: 1, updated: 0, skipped: 0, errors: 0 });
    expect(h.table).toEqual([
      { id: expect.any(String), provider: "openai", model_name: "gpt-4o", input: "2.00000000", output: "8.00000000", cache: null, source: "litellm" },
    ]);
    expect(h.writeValue).toHaveBeenCalledExactlyOnceWith(KEY, RECORD[0]![1]);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "[litellm-sync] The price list is stored, but that could not be recorded:",
      down,
    );
  });
});
