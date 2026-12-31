// A read through the synchronous reader stops the whole server until it is answered.
// Here that reader fails on every call: the list of chats and the page's read of a chat
// by its id still answer, each with one awaited query (cinatra#9008).
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  queries: [] as Array<{ text: string; values?: unknown[] }>,
}));
const who = vi.hoisted(() => ({ admin: false, org: "org-1" as string | null }));

vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/postgres-sync")>()),
  runPostgresQueriesSync: () => {
    throw new Error("the synchronous reader was called");
  },
}));
vi.mock("@/lib/postgres-async", () => ({
  getPostgresAsyncPool: () => {
    throw new Error("no transaction is needed");
  },
  runPostgresQueriesAsync: async (input: { queries: Array<{ text: string; values?: unknown[] }> }) => {
    db.queries.push(...input.queries);
    return input.queries.map(() => ({ rows: db.rows, rowCount: db.rows.length }));
  },
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u1" }, session: { activeOrganizationId: who.org } }),
  isPlatformAdmin: () => who.admin,
  resolveActorGrantsForUserInOrg: vi.fn(),
}));
vi.mock("@/lib/projects-store-dao", () => ({ readProjectById: vi.fn() }));
vi.mock("@/lib/sealed-room", () => ({ assertProjectReadAccess: vi.fn() }));

import { handleListAssistantThreads } from "@/lib/assistant-thread-http";
import { DEFAULT_CHAT_ROUTE_RESOLVER_DEPS } from "@/lib/chat-route-resolver";

const ID = "0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20";
const row = (id: string, day: string) => ({
  id, owner_user_id: "u1", title: `chat ${day}`, assistant_package: "@example/helper", instance_id: null,
  created_at: new Date(`2026-01-${day}T00:00:00Z`), updated_at: new Date(`2026-01-${day}T00:00:00Z`),
});
/** What a read gives, or the text of its failure, so that a failing read is compared too. */
const outcome = (read: Promise<unknown>) => read.catch(String);
const list = async (): Promise<unknown> => (await handleListAssistantThreads()).json();
const summary = (id: string, day: string) => ({
  id, title: `chat ${day}`, createdAt: `2026-01-${day}T00:00:00.000Z`, updatedAt: `2026-01-${day}T00:00:00.000Z`,
  assistantPackage: "@example/helper", instanceId: null,
});

beforeEach(() => {
  db.rows = [];
  db.queries.length = 0;
  who.admin = false;
  who.org = "org-1";
});

describe("opening the chat while the synchronous reader fails", () => {
  it.each([
    { person: "a platform administrator", admin: true, values: ["u1"] },
    { person: "another person", admin: false, values: ["org-1", "u1", 200, true] },
  ])("lists the chats of $person with one awaited query, newest first", async ({ admin, values }) => {
    who.admin = admin;
    db.rows = [row("older", "01"), row("newer", "02")];
    expect(await outcome(list())).toEqual([summary("newer", "02"), summary("older", "01")]);
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0]?.values).toEqual(values);
  });

  it("asks nothing for a person without an active organization", async () => {
    who.org = null;
    expect(await list()).toEqual([]);
    expect(db.queries).toEqual([]);
  });

  it("finds a chat by its id for the page", async () => {
    db.rows = [row(ID, "01")];
    const { resolveThreadIdById } = DEFAULT_CHAT_ROUTE_RESOLVER_DEPS;
    expect(await outcome(resolveThreadIdById("@example/helper", null, ID))).toBe(ID);
    expect(await outcome(resolveThreadIdById("@example/other", null, ID))).toBeNull();
    expect(db.queries).toHaveLength(2);
  });
});
