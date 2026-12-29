// cinatra#7964: the claim of an answer, without a database.
// `assistant-answer-store-7964.integration.test.ts` asks a real Postgres the rest.
import { beforeEach, describe, expect, it, vi } from "vitest";

const runPostgresQueriesAsync = vi.hoisted(() => vi.fn());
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

const claim = () => {
  expect(claimAnswer, "the claim exists").toBeTypeOf("function");
  return claimAnswer({
    threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null, orgId: null, assistantUserId: null }, askedBy: "u-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", slot: "conversation",
  });
};

describe("the claim of an answer", () => {
  beforeEach(() => runPostgresQueriesAsync.mockReset());

  it("refuses only after it saw the other answer renew its lease", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(held("r-1", "10:00:20"))
      .mockResolvedValueOnce(held("r-1", "10:00:20"))
      .mockResolvedValueOnce(held("r-1", "10:00:23"));
    expect(await claim()).toEqual({ kind: "taken", runId: "r-1" });
    expect(runPostgresQueriesAsync).toHaveBeenCalledTimes(3);
  });

  it("starts when the other answer ends while the claim waits", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(held("r-1", "10:00:20"))
      .mockResolvedValueOnce(nobody)
      .mockResolvedValueOnce(inserted);
    expect(await claim()).toMatchObject({ kind: "started" });
  });

  it("refuses when a third message got the place first", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(held("r-1", "10:00:20"))
      .mockResolvedValueOnce(held("r-2", "10:00:21"));
    expect(await claim()).toEqual({ kind: "taken", runId: "r-2" });
  });

  it("joins an answer to the same message that has already ended, without a wait", async () => {
    runPostgresQueriesAsync.mockResolvedValueOnce(held("r-1", "null", { same_message: true, running: false }));
    expect(await claim()).toEqual({ kind: "joined", runId: "r-1", turnId: "turn-r-1" });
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
    expect(await claim()).toEqual({ kind: "gone" });
  });

  it("hands on a failure of the database", async () => {
    runPostgresQueriesAsync.mockRejectedValueOnce(Object.assign(new Error("away"), { code: "57P01" }));
    await expect(claim()).rejects.toThrow("away");
  });
});
