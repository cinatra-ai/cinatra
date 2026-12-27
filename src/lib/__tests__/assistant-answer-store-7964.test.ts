// cinatra#7964 — the claim of an answer, without a database.
// `assistant-answer-store-7964.integration.test.ts` asks a real Postgres the rest.
import { beforeEach, describe, expect, it, vi } from "vitest";

const runPostgresQueriesAsync = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { claimAnswer, ANSWER_LEASE_MS, ANSWER_RENEW_MS } = (await import("@/lib/assistant-answer-store")
  .catch(() => ({}))) as typeof import("@/lib/assistant-answer-store");

const none = { rows: [], rowCount: 0 };
/** What the database says to one claim: nothing inserted, and who holds the slot. */
const held = (runId: string, lease: string, over: Record<string, unknown> = {}) => [
  none, none, none,
  { rows: [{ id: `turn-${runId}`, run_id: runId, status: "running", lease, same_message: false, ...over }], rowCount: 1 },
];
const inserted = [none, none, { rows: [{ id: "x" }], rowCount: 1 }, none];

const claim = () => {
  expect(claimAnswer, "the claim exists").toBeTypeOf("function");
  return claimAnswer({ threadId: "t-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", slot: "conversation" });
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
      .mockResolvedValueOnce([none, none, none, none])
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
    runPostgresQueriesAsync.mockResolvedValueOnce(held("r-1", "null", { same_message: true, status: "completed" }));
    expect(await claim()).toEqual({ kind: "joined", runId: "r-1", turnId: "turn-r-1" });
  });

  it("lets a run miss several renewals before its answer counts as lost", () => {
    expect(ANSWER_LEASE_MS / ANSWER_RENEW_MS).toBeGreaterThan(5);
  });
});
