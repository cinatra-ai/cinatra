// The order of the one read of a thread for a reader (cinatra#7807): one
// REPEATABLE READ transaction, the row, the rule, and the content only after a yes.
// red-first-expect: Cannot find package '@/lib/assistant-thread-snapshot'
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Every statement with the number of its connection, and the rule where it is asked. */
const db = vi.hoisted(() => ({ order: [] as string[], released: [] as unknown[], connections: 0, fail: "" }));
vi.mock("@/lib/postgres-async", () => ({
  getPostgresAsyncPool: () => ({
    connect: async () => {
      const connection = ++db.connections;
      return {
        query: async (text: string) => {
          const what = text.includes('."assistant_turns"') ? "turns"
            : text.includes('."assistant_thread_pause_state"') ? "pause"
            : text.includes('."assistant_threads"') ? "row"
            : text;
          db.order.push(`${connection} ${what}`);
          if (db.fail === what) throw new Error("boom");
          return { rows: what === "row" ? [{ id: "t1", owner_user_id: "u1" }] : [] };
        },
        release: (destroy?: boolean) => db.released.push(destroy),
      };
    },
  }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

const read = async (yes: boolean) =>
  (await import("@/lib/assistant-thread-snapshot")).readAssistantThreadSnapshot("t1", {
    actorUserId: "u1",
    admits: () => {
      db.order.push("rule");
      return yes;
    },
  });

const BEGIN = "1 BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

beforeEach(() => {
  db.order.length = 0;
  db.released.length = 0;
  db.connections = 0;
  db.fail = "";
});

describe("readAssistantThreadSnapshot", () => {
  it("reads no content of a thread the rule refuses", async () => {
    expect(await read(false)).toBeNull();
    expect(db.order).toEqual([BEGIN, "1 row", "rule", "1 COMMIT"]);
    expect(db.released).toEqual([undefined]);
  });

  it("reads the content after a yes, inside the same transaction", async () => {
    await read(true);
    expect(db.order).toEqual([BEGIN, "1 row", "rule", "1 turns", "1 pause", "1 COMMIT"]);
    expect(db.released).toEqual([undefined]);
  });

  it("gives up the connection when a statement fails", async () => {
    db.fail = "turns";
    await expect(read(true)).rejects.toThrow("boom");
    expect(db.released).toEqual([true]);
  });
});
