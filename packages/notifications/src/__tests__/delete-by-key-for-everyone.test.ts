// cinatra#6437 — several people are told about one waiting run (its starter and its
// co-owners), all under the run's one key. When the wait ends the rows of all of
// them go, and the caller learns whose they were. The host adapters are a double:
// the async runner records the statement and answers with rows.
// red-first-expect: is not a function
import { beforeEach, describe, expect, it } from "vitest";

import { setNotificationsHostAdapters } from "../host-adapters";
import { deleteNotificationsByDedupeKeyForEveryoneAsync } from "../service";

const statements: Array<{ text: string; values: unknown[] }> = [];

beforeEach(() => {
  statements.length = 0;
  setNotificationsHostAdapters({
    getPostgresConnectionString: () => "postgres://test-double",
    ensurePostgresSchema: () => {},
    postgresSchema: "cinatra",
    runPostgresQueriesSync: () => {
      throw new Error("the clear must take the async seam");
    },
    getAuthSession: async () => null,
    buildActorContext: async () => {
      throw new Error("not used");
    },
    runPostgresQueriesAsync: async ({ queries }) => {
      for (const query of queries) statements.push({ text: query.text, values: query.values ?? [] });
      return [{ rows: [{ user_id: "starter" }, { user_id: "co-1" }] }];
    },
  });
});

describe("cinatra#6437 — deleteNotificationsByDedupeKeyForEveryoneAsync", () => {
  it("deletes by the exact key, names no person, and answers whose rows went", async () => {
    await expect(
      deleteNotificationsByDedupeKeyForEveryoneAsync({ dedupeKey: "run-awaiting-human:R1" }),
    ).resolves.toEqual(["starter", "co-1"]);
    expect(statements).toHaveLength(1);
    expect(statements[0]!.values).toEqual(["run-awaiting-human:R1"]);
    expect(statements[0]!.text.replace(/\s+/g, " ")).toBe(
      'DELETE FROM "cinatra"."notifications" WHERE dedupe_key = $1 AND user_id IS NOT NULL RETURNING user_id',
    );
  });

  it("an empty key deletes nothing", async () => {
    await expect(deleteNotificationsByDedupeKeyForEveryoneAsync({ dedupeKey: "" })).resolves.toEqual([]);
    expect(statements).toHaveLength(0);
  });
});
