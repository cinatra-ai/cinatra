// cinatra#6437 — the clear of a run-start skill-choice wait whose run is gone. The sweeper ends the wait of a deleted
// run, and no initiator is left to address its notification row by, so `deleteHoldNotificationByParkAsync` deletes the
// row by the run's per-run key and the wait's own park id alone. This reads the service module directly.
//
// The host adapters are a double: the async runner records every statement it is given and applies its WHERE clause
// to an in-memory table. The clause is read from the statement itself (each `column-or-path = $n` conjunct, evaluated
// against the row with the statement's own values), so the table shows what that exact predicate deletes: the wait's
// own row, and not another person's wait, another wait on the same run, or another row under the same key.
// red-first-expect: deleteHoldNotificationByParkAsync) is not a function
import { beforeEach, describe, expect, it } from "vitest";

import { setNotificationsHostAdapters } from "../host-adapters";
import { deleteHoldNotificationByParkAsync } from "../service";

type Row = { id: string; user_id: string; dedupe_key: string; metadata: Record<string, unknown> };

const statements: Array<{ text: string; values: unknown[] }> = [];
let table: Row[] = [];
let failNext = false;

/** The value a row holds for one left-hand side of the WHERE clause. */
function read(row: Row, lhs: string): unknown {
  const column = lhs.match(/^(\w+)$/);
  if (column) return (row as Record<string, unknown>)[column[1]!];
  const path = lhs.match(/^metadata\s*->\s*'(\w+)'\s*->>\s*'(\w+)'$/);
  if (path) {
    const inner = row.metadata[path[1]!];
    const value = inner && typeof inner === "object" ? (inner as Record<string, unknown>)[path[2]!] : undefined;
    return value === undefined || value === null ? null : String(value);
  }
  throw new Error(`the test double cannot read ${lhs}`);
}

function applyDelete(text: string, values: unknown[]): void {
  const where = text.match(/\bWHERE\b([\s\S]*)$/i)?.[1];
  if (!/^\s*DELETE FROM\b/i.test(text) || !where) throw new Error(`not a DELETE with a WHERE clause: ${text}`);
  const conjuncts = where.split(/\bAND\b/i).map((part) => part.trim());
  const tests = conjuncts.map((part) => {
    const m = part.match(/^(.+?)\s*=\s*\$(\d+)$/);
    if (!m) throw new Error(`the test double reads only "lhs = $n" conjuncts, got: ${part}`);
    return { lhs: m[1]!.trim(), value: values[Number(m[2]) - 1] };
  });
  table = table.filter((row) => !tests.every((t) => read(row, t.lhs) === t.value));
}

beforeEach(() => {
  statements.length = 0;
  failNext = false;
  table = [
    { id: "this-wait", user_id: "user-1", dedupe_key: "run-awaiting-human:R1", metadata: { runAwaitingHuman: { holdParkId: "park-7" } } },
    { id: "another-wait-same-run", user_id: "user-1", dedupe_key: "run-awaiting-human:R1", metadata: { runAwaitingHuman: { holdParkId: "park-8" } } },
    { id: "same-key-no-park", user_id: "user-1", dedupe_key: "run-awaiting-human:R1", metadata: { runAwaitingHuman: {} } },
    { id: "another-person", user_id: "user-2", dedupe_key: "run-awaiting-human:R2", metadata: { runAwaitingHuman: { holdParkId: "park-9" } } },
  ];
  setNotificationsHostAdapters({
    getPostgresConnectionString: () => "postgres://test-double",
    ensurePostgresSchema: () => {},
    postgresSchema: "cinatra",
    runPostgresQueriesSync: () => {
      throw new Error("the by-park delete must take the async seam");
    },
    getAuthSession: async () => null,
    buildActorContext: async () => {
      throw new Error("not used");
    },
    runPostgresQueriesAsync: async ({ queries }) => {
      if (failNext) throw new Error("database down");
      for (const query of queries) {
        statements.push({ text: query.text, values: query.values ?? [] });
        applyDelete(query.text, query.values ?? []);
      }
      return [];
    },
  });
});

describe("cinatra#6437 — deleteHoldNotificationByParkAsync (the wait of a run that is gone)", () => {
  it("deletes exactly that wait's notification: not another wait on the run, not another person's", async () => {
    await expect(
      deleteHoldNotificationByParkAsync({ dedupeKey: "run-awaiting-human:R1", holdParkId: "park-7" }),
    ).resolves.toBe(true);
    expect(table.map((row) => row.id)).toEqual(["another-wait-same-run", "same-key-no-park", "another-person"]);
    expect(statements).toHaveLength(1);
    expect(statements[0]!.text).toMatch(/^\s*DELETE FROM "cinatra"\."notifications"/);
    expect(statements[0]!.values).toEqual(["run-awaiting-human:R1", "park-7"]);
  });

  it("a park id under another run's key deletes nothing", async () => {
    await expect(
      deleteHoldNotificationByParkAsync({ dedupeKey: "run-awaiting-human:R1", holdParkId: "park-9" }),
    ).resolves.toBe(true);
    expect(table).toHaveLength(4);
  });

  it("never reports success when the delete did not run: a failing statement rejects, a missing key or park id is false", async () => {
    failNext = true;
    await expect(
      deleteHoldNotificationByParkAsync({ dedupeKey: "run-awaiting-human:R1", holdParkId: "park-7" }),
    ).rejects.toThrow("database down");
    expect(table).toHaveLength(4);
    failNext = false;
    await expect(deleteHoldNotificationByParkAsync({ dedupeKey: "", holdParkId: "park-7" })).resolves.toBe(false);
    await expect(deleteHoldNotificationByParkAsync({ dedupeKey: "run-awaiting-human:R1", holdParkId: "" })).resolves.toBe(false);
    expect(statements).toHaveLength(0);
    expect(table).toHaveLength(4);
  });
});
