// The order of the one read of a thread for a reader (cinatra#7807): one
// REPEATABLE READ transaction, the row, the rule, and the content only after a yes.
// red-first-expect: Cannot find package '@/lib/assistant-thread-snapshot'
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ sent: [] as string[], released: [] as unknown[], fail: "" }));
vi.mock("@/lib/postgres-async", () => ({
  getPostgresAsyncPool: () => ({
    connect: async () => ({
      query: async (text: string) => {
        db.sent.push(text);
        if (db.fail && text.includes(db.fail)) throw new Error("boom");
        return { rows: text.includes('."assistant_threads"') ? [{ id: "t1", owner_user_id: "u1" }] : [] };
      },
      release: (destroy?: boolean) => db.released.push(destroy),
    }),
  }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

const read = async (yes: boolean) =>
  (await import("@/lib/assistant-thread-snapshot")).readAssistantThreadSnapshot("t1", {
    actorUserId: "u1",
    admits: () => yes,
  });

beforeEach(() => {
  db.sent.length = 0;
  db.released.length = 0;
  db.fail = "";
});

describe("readAssistantThreadSnapshot", () => {
  it("reads no content of a thread the rule refuses", async () => {
    expect(await read(false)).toBeNull();
    expect(db.sent).toHaveLength(3);
    expect(db.sent[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(db.sent[1]).toContain('."assistant_threads"');
    expect(db.sent[2]).toBe("COMMIT");
    expect(db.released).toEqual([undefined]);
  });

  it("reads the content after a yes, inside the same transaction", async () => {
    await read(true);
    expect(db.sent).toHaveLength(5);
    expect(db.sent[2]).toContain('."assistant_turns"');
    expect(db.sent[4]).toBe("COMMIT");
  });

  it("gives up the connection when a statement fails", async () => {
    db.fail = '."assistant_turns"';
    await expect(read(true)).rejects.toThrow("boom");
    expect(db.released).toEqual([true]);
  });
});
