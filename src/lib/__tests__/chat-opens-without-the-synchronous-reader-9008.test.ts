// A read through the synchronous reader stops the whole server until it is answered.
// Here that reader fails on every call. What the chat page asks for when it opens still
// answers: the list of chats, the chat, the autosave setting and the notifications (cinatra#9008).
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  queries: [] as Array<{ text: string; values?: unknown[] }>,
  /** The answers of an open transaction, in the order of its reads. */
  inTransaction: [] as Array<Array<Record<string, unknown>>>,
}));
const who = vi.hoisted(() => ({ admin: false, org: "org-1" as string | null }));

vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/postgres-sync")>()),
  runPostgresQueriesSync: () => {
    throw new Error("the synchronous reader was called");
  },
}));
vi.mock("@/lib/postgres-async", () => ({
  getPostgresAsyncPool: () => ({
    connect: async () => ({
      query: async (text: string) => ({ rows: text.startsWith("SELECT") ? (db.inTransaction.shift() ?? []) : [] }),
      release: () => {},
    }),
  }),
  runPostgresQueriesAsync: async (input: { queries: Array<{ text: string; values?: unknown[] }> }) => {
    db.queries.push(...input.queries);
    return input.queries.map(() => ({ rows: db.rows, rowCount: db.rows.length }));
  },
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u1" }, session: { activeOrganizationId: who.org } }),
  isPlatformAdmin: () => who.admin,
  getActorContext: async () => ({ principalId: "u1" }),
  resolveActorGrantsForUserInOrg: vi.fn(),
}));
vi.mock("@/lib/projects-store-dao", () => ({ readProjectById: vi.fn() }));
vi.mock("@/lib/sealed-room", () => ({ assertProjectReadAccess: vi.fn() }));

import { GET as getNotifications } from "@/app/api/notifications/route";
import { handleGetChatCaptureConfig } from "@/lib/assistant-chat-capture-http";
import { handleGetAssistantThreadById, handleListAssistantThreads } from "@/lib/assistant-thread-http";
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
  db.inTransaction.length = 0;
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

  it("finds a chat by its title for the page", async () => {
    db.rows = [row(ID, "01")];
    expect(await outcome(DEFAULT_CHAT_ROUTE_RESOLVER_DEPS.resolveThreadIdBySlug("@example/helper", null, "chat-01"))).toBe(ID);
    expect(db.queries.map((q) => q.values)).toEqual([["@example/helper", null, "chat-01"]]);
  });

  it.each([
    ["id", (deps: typeof DEFAULT_CHAT_ROUTE_RESOLVER_DEPS) => deps.resolveUnboundThreadIdById!(ID)],
    ["title", (deps: typeof DEFAULT_CHAT_ROUTE_RESOLVER_DEPS) => deps.resolveUnboundThreadIdBySlug!("chat-01")],
  ])("finds the person's own chat without an assistant by its %s, and nobody else's", async (_by, find) => {
    db.rows = [{ ...row(ID, "01"), assistant_package: null }];
    expect(await outcome(find(DEFAULT_CHAT_ROUTE_RESOLVER_DEPS))).toBe(ID);
    // The read, then the note of the default assistant on the chat.
    expect(db.queries.map((q) => q.text.trim().split(" ")[0])).toEqual(["SELECT", "UPDATE"]);
    db.queries.length = 0;
    db.rows = [{ ...row(ID, "01"), assistant_package: null, owner_user_id: "u2" }];
    expect(await outcome(find(DEFAULT_CHAT_ROUTE_RESOLVER_DEPS))).toBeNull();
    expect(db.queries).toHaveLength(1);
  });

  it("gives a chat with its messages", async () => {
    const turn = {
      id: "legacy:m1", role: "user", ordinal: 0, run_id: null, created_at: new Date("2026-01-01T00:00:00Z"),
      content: { id: "m1", role: "user", content: "hello", createdAt: "2026-01-01T00:00:00.000Z" },
    };
    db.inTransaction.push([row(ID, "01")], [turn], []);
    const answer = await outcome(handleGetAssistantThreadById(ID).then((res) => res.json()));
    expect(answer).toMatchObject({ id: ID, title: "chat 01", messages: [{ content: "hello" }] });
  });

  it.each([
    { stored: "nothing", rows: [], enabled: false, own: null },
    { stored: "both values", rows: [["skill_autosave", '{"enabled":true}'], ["skill_autosave_user:u1", '{"chatCaptureEnabled":false}']], enabled: true, own: false },
    { stored: "a value that is not JSON", rows: [["skill_autosave", "{"]], enabled: false, own: null },
  ])("gives the autosave setting with one awaited query ($stored)", async ({ rows, enabled, own }) => {
    db.rows = rows.map(([key, value]) => ({ key: `connector_config:${key}`, value }));
    expect(await outcome(handleGetChatCaptureConfig().then((res) => res.json()))).toEqual({
      enabled, userCanConfigure: false, userCanSeeIndicator: true, userChatCaptureEnabled: own,
    });
    expect(db.queries.map((q) => q.values)).toEqual([[["connector_config:skill_autosave", "connector_config:skill_autosave_user:u1"]]]);
  });

  it("gives the person's notifications with one awaited query", async () => {
    db.rows = [{ id: "n1", user_id: "u1", kind: "success", title: "Done", body: "", created_at: new Date("2026-01-01T00:00:00Z") }];
    const answer = await outcome(getNotifications().then((res) => res.json()));
    expect(answer).toMatchObject({ notifications: [{ id: "n1", title: "Done", createdAt: "2026-01-01T00:00:00.000Z" }] });
    expect(db.queries.map((q) => q.values)).toEqual([["u1", 200]]);
  });
});
