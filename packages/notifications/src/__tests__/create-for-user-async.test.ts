// cinatra#6437 — one person's row over the async seam: the same statement the
// synchronous writer sends, fence included, and never on the synchronous bridge.
// red-first-expect: is not a function
import { beforeEach, describe, expect, it } from "vitest";

import { setNotificationsHostAdapters } from "../host-adapters";
import { createNotificationForRecipient, createNotificationForUserAsync } from "../service";

type Statement = { text: string; values?: unknown[] };
const sent = { sync: [] as Statement[], async: [] as Statement[] };
let row: Record<string, unknown> | null;

beforeEach(() => {
  sent.sync.length = 0;
  sent.async.length = 0;
  row = { id: "n-1", user_id: "co-1", recipient_kind: "user", topic: "t", kind: "info", title: "T", created_at: new Date(0) };
  const answer = () => [{ rows: row ? [row] : [] }];
  setNotificationsHostAdapters({
    getPostgresConnectionString: () => "postgres://test-double",
    ensurePostgresSchema: () => {},
    postgresSchema: "cinatra",
    runPostgresQueriesSync: ({ queries }) => {
      sent.sync.push(...queries);
      return answer();
    },
    getAuthSession: async () => null,
    buildActorContext: async () => {
      throw new Error("not used");
    },
    runPostgresQueriesAsync: async ({ queries }) => {
      sent.async.push(...queries);
      return answer();
    },
  });
});

const INPUT = { kind: "info" as const, title: "T", body: "B", dedupeKey: "run-awaiting-human:R1" };
const FENCE = { values: ["R1"], precondition: "SELECT id FROM r WHERE id = $1 FOR SHARE" };

describe("cinatra#6437 — createNotificationForUserAsync", () => {
  it("sends the synchronous writer's own fenced statement, over the async seam alone", async () => {
    const written = await createNotificationForUserAsync("co-1", INPUT, { fence: FENCE });
    expect(written?.id).toBe("n-1");
    expect(sent.sync).toHaveLength(0);
    expect(sent.async).toHaveLength(1);

    await createNotificationForRecipient({ kind: "user", userId: "co-1" }, INPUT, {
      recipientUserIds: ["co-1"],
      fence: FENCE,
    });
    expect(sent.async[0]!.text).toBe(sent.sync[0]!.text);
    expect(sent.async[0]!.text).toContain(FENCE.precondition);
    // All but the row's own random id, which follows the fence's one value.
    const withoutId = (values: unknown[] = []) => values.filter((_, i) => i !== 1);
    expect(withoutId(sent.async[0]!.values)).toEqual(withoutId(sent.sync[0]!.values));
  });

  it("answers null when the fence let nothing through, and writes nothing for nobody", async () => {
    row = null;
    expect(await createNotificationForUserAsync("co-1", INPUT, { fence: FENCE })).toBeNull();
    expect(await createNotificationForUserAsync("", INPUT)).toBeNull();
    expect(sent.async).toHaveLength(1);
  });
});
