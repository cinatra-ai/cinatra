// cinatra#7964: the claim of an answer, without a database.
// `assistant-answer-store-7964.integration.test.ts` asks a real Postgres the rest.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runPostgresQueriesAsync = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", () => {
  const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  return { setTimeout: wait, default: { setTimeout: wait } };
});
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { claimAnswer } = (await import("@/lib/assistant-answer-store")
  .catch(() => ({}))) as typeof import("@/lib/assistant-answer-store");

const none = { rows: [], rowCount: 0 };
/** What the database says to one claim: nothing inserted, and who holds the slot. */
const held = (runId: string, lease: string, over: Record<string, unknown> = {}) => [
  none, none,
  { rows: [{ turn_id: `turn-${runId}`, run_id: runId, running: true, stopping: false, lease, same_message: false, ...over }], rowCount: 1 },
];
const nobody = [none, none, { rows: [{ turn_id: null, run_id: null }], rowCount: 1 }];
const inserted = [none, { rows: [{ id: "x" }], rowCount: 1 }, none];

const claim = (signal?: AbortSignal) => {
  expect(claimAnswer, "the claim exists").toBeTypeOf("function");
  return claimAnswer({
    signal,
    threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null, orgId: null, assistantUserId: null }, askedBy: "u-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", slot: "conversation",
  });
};

describe("the claim of an answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    runPostgresQueriesAsync.mockReset();
  });
  afterEach(() => vi.useRealTimers());
  /** The reply to a claim after `time`, or "waits". */
  const after = async (time: number, asked: ReturnType<typeof claim>) => {
    await vi.advanceTimersByTimeAsync(time);
    return Promise.race([asked, Promise.resolve("waits")]);
  };

  it("refuses only after it saw the other answer renew its lease, however long that takes", async () => {
    runPostgresQueriesAsync.mockResolvedValue(held("r-1", "10:00:20"));
    const asked = claim();
    expect(await after(5_000, asked)).toBe("waits");
    runPostgresQueriesAsync.mockResolvedValue(held("r-1", "10:00:23"));
    expect(await after(300, asked)).toEqual({ kind: "taken", runId: "r-1" });
  });

  it("gives the save of the page a whole period between two signs of life, also when one comes at once", async () => {
    runPostgresQueriesAsync.mockResolvedValueOnce(held("r-1", "10:00:20")).mockResolvedValue(held("r-1", "10:00:23"));
    const asked = claim();
    expect(await after(2_900, asked)).toBe("waits");
    expect(await after(200, asked)).toEqual({ kind: "taken", runId: "r-1" });
  });

  it("does not refuse for an answer that was told to stop in the meantime", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(held("r-1", "10:00:20")).mockResolvedValueOnce(held("r-1", "10:00:23"))
      .mockResolvedValue(held("r-1", "10:00:23", { stopping: true }));
    const asked = claim();
    expect(await after(5_000, asked)).toBe("waits");
    runPostgresQueriesAsync.mockResolvedValue(inserted);
    expect(await after(300, asked)).toMatchObject({ kind: "started" });
  });

  it("starts when the other answer ends while the claim waits", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(held("r-1", "10:00:20"))
      .mockResolvedValueOnce(nobody)
      .mockResolvedValueOnce(inserted);
    expect(await after(600, claim())).toMatchObject({ kind: "started" });
  });

  it("refuses when a third message got the place first", async () => {
    runPostgresQueriesAsync.mockResolvedValueOnce(held("r-1", "10:00:20")).mockResolvedValue(held("r-2", "10:00:21"));
    expect(await after(3_100, claim())).toEqual({ kind: "taken", runId: "r-2" });
  });

  it("joins an answer to the same message that has already ended, without a wait", async () => {
    runPostgresQueriesAsync.mockResolvedValueOnce(held("r-1", "null", { same_message: true, running: false }));
    expect(await claim()).toEqual({ kind: "joined", runId: "r-1", turnId: "turn-r-1", reader: expect.any(String) });
  });

  it("does not wait in a transaction, which would hold locks", async () => {
    runPostgresQueriesAsync.mockResolvedValueOnce(inserted);
    await claim();
    expect(runPostgresQueriesAsync.mock.calls[0]![0]).not.toHaveProperty("transaction");
  });

  it("ends when the conversation is not the checked one any more", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(held("r-1", "10:00:20"))
      .mockResolvedValueOnce([none, none, none]);
    expect(await after(300, claim())).toEqual({ kind: "gone" });
  });

  it.each<[string, string | null, boolean, Record<string, unknown>]>([
    ["another message", "10:00:20", false, { kind: "taken", runId: "r-old" }],
    ["another message, without a lease", null, false, { kind: "taken", runId: "r-old" }],
    ["the same message", "10:00:20", true, { kind: "joined", runId: "r-old", turnId: "turn-r-old" }],
  ])("comes to an end when the running answer says nothing and nobody closes it, for %s", async (_which, lease, same_message, result) => {
    runPostgresQueriesAsync.mockImplementation(async ({ queries }: { queries: unknown[] }) =>
      queries.length === 1 ? [{ rows: [{ lease, alive: false }], rowCount: 1 }] : held("r-old", lease as string, { same_message }));
    const asked = claim();
    expect(await after(28_900, asked)).toBe("waits");
    expect(await after(1_500, asked)).toMatchObject(result);
  });

  it("comes to an end when it finds neither a place nor the answer that has it", async () => {
    runPostgresQueriesAsync.mockResolvedValue(nobody);
    const asked = claim().catch((err: Error) => err.message);
    expect(await after(28_900, asked as never)).toBe("waits");
    expect(await after(1_500, asked as never)).toMatch(/no end/);
  });

  describe("when the database takes a question and does not reply", () => {
    /** The answers that the database has. */
    const stored = new Set<string>();
    type Statements = { queries: Array<{ text: string; values: unknown[] }> };
    /** Its reply comes after `ms`, and only then it has written an answer that found its place. */
    const replies = (ms: number, result: unknown[]) => async ({ queries }: Statements) => {
      if (queries[0]!.text.startsWith("DELETE")) return void (queries[0]!.values[0] as string[]).forEach((id) => stored.delete(id));
      await new Promise((resolve) => { setTimeout(resolve, ms); });
      if (result === inserted) stored.add(queries[1]!.values[0] as string);
      return result;
    };
    const same = { same_message: true };
    beforeEach(() => stored.clear());

    it.each<[string, () => void]>([
      ["from the first look on", () => { runPostgresQueriesAsync.mockImplementation(replies(75_000, inserted)); }],
      ["to a later look", () => {
        runPostgresQueriesAsync
          .mockImplementationOnce(replies(9_000, held("r-1", "10:00:20"))).mockImplementationOnce(replies(9_000, nobody))
          .mockImplementation(replies(75_000, inserted));
      }],
      ["to its first word as a reader", () => {
        runPostgresQueriesAsync.mockImplementationOnce(replies(9_000, held("r-1", "10:00:20", same))).mockReturnValue(new Promise(() => {}));
      }],
    ])("fails after thirty seconds, and leaves no answer behind that nobody runs: %s", async (_when, database) => {
      database();
      const asked = claim().then(() => "a result", (err: Error) => err.message);
      expect(await after(29_900, asked as never)).toBe("waits");
      expect(await after(200, asked as never)).toMatch(/did not reply/);
      await vi.advanceTimersByTimeAsync(100_000);
      expect([...stored]).toEqual([]);
    });

    it("leaves no answer behind either when its page goes away meanwhile", async () => {
      const page = new AbortController();
      runPostgresQueriesAsync.mockImplementation(replies(5_000, inserted));
      const asked = claim(page.signal);
      await vi.advanceTimersByTimeAsync(1_000);
      page.abort();
      // The answer that this look wrote is run.
      expect(await after(4_100, asked)).toEqual({ kind: "started", runId: expect.any(String), turnId: [...stored][0] });
      // A look that wrote nothing ends the claim.
      runPostgresQueriesAsync.mockImplementation(replies(5_000, held("r-1", "10:00:20")));
      const later = new AbortController();
      const refused = claim(later.signal).catch((err: Error) => err.name);
      await vi.advanceTimersByTimeAsync(1_000);
      later.abort();
      expect(await after(4_300, refused as never)).toBe("AbortError");
      expect(stored.size).toBe(1);
    });
  });

  describe("which waits as a reader of the answer to the same message", () => {
    /** What the database did, in its order: it counted this reader, or it forgot it. */
    let did: string[];
    /** The replies to a claim, one for each look. The last one is the reply to every later look. */
    const database = (looks: Array<() => unknown>, countsAfter = 0) =>
      runPostgresQueriesAsync.mockImplementation(async ({ queries }: { queries: Array<{ text: string; values: unknown[] }> }) => {
        const [{ text, values }] = queries as [{ text: string; values: unknown[] }];
        if (queries.length === 3) return (looks.length > 1 ? looks.shift()! : looks[0]!)();
        if (text.startsWith("DELETE")) return [none];
        await new Promise((resolve) => { setTimeout(resolve, text.includes("read_by - ") ? 0 : countsAfter); });
        did.push(`${text.includes("read_by - ") ? "forgets" : "counts"} ${values.includes(reader()) ? "it" : "somebody else"} at ${values[0]}`);
        return [{ rows: [{ lease: "10:00:20", alive: true }], rowCount: 1 }];
      });
    /** The name of the reader: the run that the claim would start. */
    const reader = () => runPostgresQueriesAsync.mock.calls[0]![0].queries[1].values[2];
    const same = (lease: string) => () => held("r-1", lease, { same_message: true });
    const silent = () => new Promise(() => {});
    beforeEach(() => { did = []; });

    it.each<[string, Array<() => unknown>, { counts?: number; leaves?: number }, unknown]>([
      ["its page goes away while it waits", [same("10:00:20")], { leaves: 1_000 }, "AbortError"],
      ["its page goes away before the database counted it", [same("10:00:20")], { counts: 5_000, leaves: 1_000 }, "AbortError"],
      ["the database counts it only after the claim has failed", [same("10:00:20")], { counts: 40_000 }, "Error"],
      ["the database says nothing to its next look", [same("10:00:20"), silent], {}, "Error"],
      ["the conversation is not the checked one any more", [same("10:00:20"), () => [none, none, none]], {}, { kind: "gone" }],
      ["the answer was lost, and the message gets a new one", [same("10:00:20"), () => inserted], {},
        { kind: "started", runId: expect.any(String), turnId: expect.any(String) }],
    ])("is no reader any more when %s", async (_when, looks, { counts, leaves }, result) => {
      database(looks, counts);
      const page = new AbortController();
      if (leaves) setTimeout(() => page.abort(), leaves);
      const asked = claim(page.signal).catch((err: Error) => err.name);
      expect(await after(31_000, asked as never)).toEqual(result);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(did).toEqual(["counts it at r-1", "forgets it at r-1"]);
    });

    it("stays the reader of the answer that it joins", async () => {
      database([same("10:00:20"), same("10:00:23")]);
      expect(await after(300, claim())).toEqual({ kind: "joined", runId: "r-1", turnId: "turn-r-1", reader: reader() });
      await vi.advanceTimersByTimeAsync(100_000);
      expect(did).toEqual(["counts it at r-1"]);
    });
  });

  it("hands on a failure of the database", async () => {
    runPostgresQueriesAsync.mockRejectedValue(Object.assign(new Error("away"), { code: "57P01" }));
    await expect(claim()).rejects.toThrow("away");
  });
});
