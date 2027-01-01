// The first save of a chat with an assistant of its own (cinatra#7877), on a real Postgres:
// the route, the writer, the thread list and the store are the real ones. Only who is signed
// in and whom that person may use are handed in. They run on a database of their own.
//
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
import { randomUUID } from "node:crypto";
import Module from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

const CONNECTION = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && CONNECTION.length > 0;
const LANE = `first_save_7877_${randomUUID().replaceAll("-", "")}`;

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u" }, session: { activeOrganizationId: "org" } }),
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [] }),
}));
const resolveContainer = vi.hoisted(() => vi.fn());
vi.mock("@/lib/chat-route-resolver", () => ({ resolveChatContainerForCurrentActor: resolveContainer }));
vi.mock("@/lib/chat-capture/enqueue", () => ({ maybeEnqueueChatCaptureForThread: async () => {} }));

// The writer loads two modules with a `require("@/lib/...")` that only the bundler
// resolves. Here Node's loader answers those two requests with the same modules.
const nodeModule = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const nodeLoad = nodeModule._load;

const OWN = { assistantPackage: "@acme/own-assistant", instanceId: "site-1" };
const OTHER = { assistantPackage: "@acme/other-assistant", instanceId: null };

let db: Client;
let http: typeof import("@/lib/assistant-thread-http");
let store: typeof import("@/lib/assistant-thread-store");

async function onServer(text: string) {
  const admin = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 5_000 });
  await admin.connect();
  await admin.query(text).finally(() => admin.end());
}

beforeAll(async () => {
  if (!RUN) return;
  await onServer(`CREATE DATABASE "${LANE}"`);
  const url = new URL(CONNECTION);
  url.pathname = `/${LANE}`;
  vi.stubEnv("SUPABASE_DB_URL", url.href);
  vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
  for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
  db = new Client({ connectionString: url.href });
  await db.connect();
  await db.query(`
    CREATE TABLE public.member (id text PRIMARY KEY, "userId" text, "organizationId" text);
    CREATE TABLE public.team (id text PRIMARY KEY, name text, "organizationId" text);
    INSERT INTO public.member VALUES ('1', 'u', 'org');
    INSERT INTO public.team VALUES ('team', 'T', 'org');`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(db, buildCreateStoreSchemaQueries("cinatra"));
  vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
  const lazy = new Map<string, unknown>([
    ["@/lib/project-inheritance", await import("@/lib/project-inheritance")],
    ["@/lib/artifacts/artifact-refs-store", await import("@/lib/artifacts/artifact-refs-store")],
  ]);
  nodeModule._load = function (this: unknown, request: string, ...rest: unknown[]) {
    return lazy.get(request) ?? nodeLoad.call(this, request, ...rest);
  };
  http = await import("@/lib/assistant-thread-http");
  store = await import("@/lib/assistant-thread-store");
}, 300_000);

afterAll(async () => {
  nodeModule._load = nodeLoad;
  if (!RUN || !db) return;
  await db.end();
  await (await import("@/lib/db/pooled")).__resetPooledDbForTests();
  await onServer(`DROP DATABASE IF EXISTS "${LANE}" WITH (FORCE)`);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  resolveContainer.mockReset();
  resolveContainer.mockResolvedValue({ ok: true, container: OWN });
  if (RUN) await db.query(`DELETE FROM cinatra.assistant_threads`);
});

/** One save of the page; what it answers, or that it failed. */
const save = (id: string, more: Record<string, unknown> = {}) =>
  http.handleSaveAssistantThread(new Request("https://app.test/api/assistants/threads", {
    method: "POST",
    body: JSON.stringify({ id, title: "T", messages: [{ id: `m-${id}`, role: "user", content: "hello" }], chatContainer: OWN, ...more }),
  })).then((res) => res.status, () => "failed");

/** The page after a reload: the list with the assistant of each chat, and the messages of this one. */
async function afterReload(id: string) {
  const list = (await (await http.handleListAssistantThreads()).json()) as Array<{ id: string } & typeof OWN>;
  const chat = store.reconstructThreadPayload(id) as { messages?: Array<{ content: string }> } | null;
  return {
    list: list.map((entry) => [entry.id, entry.assistantPackage, entry.instanceId]),
    messages: chat?.messages?.map((message) => message.content) ?? null,
  };
}

describe.skipIf(!RUN)("the first save of a chat with an assistant of its own", () => {
  it("stores the message and the assistant, and the list hands both back", async () => {
    const id = randomUUID();
    expect(await save(id)).toBe(200);
    expect(await afterReload(id)).toEqual({ list: [[id, OWN.assistantPackage, OWN.instanceId]], messages: ["hello"] });
  });

  it("stores no message either when the assistant can not be stored, and both when it is sent again", async () => {
    const id = randomUUID();
    await db.query(`ALTER TABLE cinatra.assistant_threads ADD CONSTRAINT no_assistant_now CHECK (assistant_package IS NULL)`);
    try {
      expect(await save(id)).toBe("failed");
    } finally {
      await db.query(`ALTER TABLE cinatra.assistant_threads DROP CONSTRAINT no_assistant_now`);
    }
    expect([await afterReload(id), store.getAssistantThread(id)]).toEqual([{ list: [], messages: null }, null]);
    expect(await save(id)).toBe(200);
    expect(await afterReload(id)).toEqual({ list: [[id, OWN.assistantPackage, OWN.instanceId]], messages: ["hello"] });
  });

  it("stores the chat of a team without one, although the site of the page is not confirmed", async () => {
    resolveContainer.mockResolvedValue({ ok: false, code: "unauthorized-instance" });
    const id = randomUUID();
    expect(await save(id, { teamId: "team" })).toBe(200);
    expect(store.getAssistantThread(id)).toMatchObject({ teamId: "team", ownerUserId: null, assistantPackage: null, instanceId: null });
    expect((await afterReload(id)).messages).toEqual(["hello"]);
  });

  it("leaves a chat with the assistant that another request gave it meanwhile", async () => {
    const id = randomUUID();
    resolveContainer.mockImplementation(async () => {
      store.createAssistantThread({ id, ownerUserId: "u", orgId: "org", ...OTHER });
      return { ok: true, container: OWN };
    });
    expect(await save(id)).toBe(200);
    expect(await afterReload(id)).toEqual({ list: [[id, OTHER.assistantPackage, null]], messages: ["hello"] });
  });

  it("saves an older chat all the same when its address is taken among the chats of that assistant", async () => {
    store.createAssistantThread({ id: randomUUID(), ownerUserId: "somebody", orgId: "org", title: "Same title", ...OWN });
    const { id } = store.createAssistantThread({ ownerUserId: "u", orgId: "org", title: "Same title" });
    expect(await save(id)).toBe(200);
    expect(await afterReload(id)).toEqual({ list: [[id, null, null]], messages: ["hello"] });
  });
});
