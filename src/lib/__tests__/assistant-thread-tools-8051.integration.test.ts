import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";

// Who may use a chat through the assistant's thread tools (cinatra#8051). The chats, the people,
// their memberships and their roles are rows of a real database. The sign-in, the assistant's
// settings, the model and the event log are stand-ins.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
vi.mock("@/lib/assistant-runtime/runtime", () => ({
  runAssistantTurn: async (_config: unknown, turn: { send: (event: string, data: unknown) => void }) =>
    turn.send("text", { content: "reply" }),
}));
vi.mock("@/lib/assistant-runtime/resolve-runtime-config", () => ({
  resolveAssistantRuntimeConfigByPrincipal: async () => ({
    ok: true, runtimeConfig: {}, mcpPolicy: { enabled: true, restriction: "org-members" },
  }),
}));
vi.mock("@/lib/assistant-audience-closure", () => ({ isAssistantInCallerAudience: async () => true }));
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: async () => "1-1",
  readRecentRunEventsReverse: async () => [],
  expireRunStream: async () => undefined,
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `tools_8051_${randomUUID().replaceAll("-", "")}`;

const people = `
  CREATE TABLE public."user" (id text PRIMARY KEY, username text, name text, email text, role text, "assistantHandle" text);
  CREATE TABLE public.organization (id text PRIMARY KEY, name text, slug text, metadata text);
  CREATE TABLE public.member (id text PRIMARY KEY, "userId" text, "organizationId" text, role text, "createdAt" timestamptz);
  CREATE TABLE public.team (id text PRIMARY KEY, name text, "organizationId" text);
  CREATE TABLE public."teamMember" (id text PRIMARY KEY, "teamId" text, "userId" text, role text);
  INSERT INTO public."user" (id, name, role) VALUES
    ('owner', 'O', 'user'), ('member', 'M', 'user'), ('organization administrator', 'A', 'user'),
    ('workspace administrator', 'W', 'admin'), ('person of another organization', 'P', 'user'), ('assistant', 'B', 'user');
  INSERT INTO public.organization VALUES ('studio', 'S', 'studio'), ('elsewhere', 'E', 'elsewhere');
  INSERT INTO public.member (id, "userId", "organizationId", role) VALUES
    ('1', 'owner', 'studio', 'member'), ('2', 'member', 'studio', 'member'), ('3', 'organization administrator', 'studio', 'admin'),
    ('4', 'workspace administrator', 'studio', 'member'), ('5', 'person of another organization', 'elsewhere', 'owner'),
    ('6', 'assistant', 'studio', 'member');
  INSERT INTO public.team VALUES ('crew', 'C', 'studio');
  INSERT INTO public."teamMember" VALUES ('1', 'crew', 'owner', 'member'), ('2', 'crew', 'member', 'member');
`;

const tools = ["assistant_thread_list", "assistant_thread_get", "assistant_send"] as const;
type Tool = (typeof tools)[number];
/** The kinds of chat as they are stored: a chat that names a team carries no organization. */
const kinds = {
  personal: { owner: "owner", team: null, org: "studio" },
  "personal, with a team": { owner: "owner", team: "crew", org: null },
  team: { owner: null, team: "crew", org: null },
  "without an owner": { owner: null, team: null, org: "studio" },
} as const;
type Kind = keyof typeof kinds;
const persons = [
  "owner", "member", "organization administrator", "workspace administrator", "person of another organization", "assistant",
] as const;
type Person = (typeof persons)[number];

/** Who may use a chat by its id. */
const byId: Record<Kind, readonly Person[]> = {
  personal: ["owner", "assistant"],
  "personal, with a team": [],
  team: ["workspace administrator"],
  "without an owner": ["workspace administrator", "assistant"],
};
/** The list holds the chats of the caller's organization, so none that carries no organization. */
const allows = (tool: Tool, kind: Kind, person: Person) =>
  byId[kind].includes(person) && (tool !== "assistant_thread_list" || kinds[kind].org !== null);

const cases = tools.flatMap((tool) =>
  (Object.keys(kinds) as Kind[]).flatMap((kind) =>
    persons.map((person) => ({ tool, kind, person, allowed: allows(tool, kind, person) })),
  ),
);

type Answer = Record<string, unknown>;
let db: Client;
let call: (tool: Tool, input: object, person: string, orgId?: string) => Promise<Answer>;

describe.skipIf(!enabled)("who may use a chat through the thread tools", () => {
  let created = false;
  beforeAll(async () => {
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${lane}"`);
      created = true;
    } finally {
      await admin.end();
    }
    const url = new URL(base);
    url.pathname = "/" + lane;
    vi.stubEnv("SUPABASE_DB_URL", url.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    for (const key of ["__cinatraBetterAuthPool", "__cinatraPooledDb"]) vi.stubGlobal(key, undefined);
    db = new Client({ connectionString: url.href });
    await db.connect();
    await db.query(people);
    const { ensurePostgresSchema } = await import("@/lib/postgres-schema-init");
    ensurePostgresSchema();
    await db.query("INSERT INTO cinatra.assistant_handles (handle, assistant_user_id) VALUES ('helper', 'assistant')");

    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { registerAssistantMcpPrimitives } = await import("@/lib/assistant-mcp");
    const handlers = new Map<string, (input: unknown) => Promise<{ structuredContent: Answer }>>();
    registerAssistantMcpPrimitives({
      registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler),
    } as unknown as McpRuntimeToolServer);
    call = async (tool, input, person, orgId) => {
      const { rows } = await db.query(
        'SELECT u.role, m."organizationId" AS org FROM public."user" u JOIN public.member m ON m."userId" = u.id WHERE u.id = $1',
        [person],
      );
      const frame = {
        userId: person, orgId: orgId ?? rows[0].org, platformRole: rows[0].role === "admin" ? "platform_admin" : "member",
      };
      return (await mcpRequestContextStorage.run(frame as never, () => handlers.get(tool)!(input))).structuredContent;
    };
  }, 240_000);

  afterAll(async () => {
    if (!created) return;
    await db?.end();
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
    await betterAuthPool.end();
    await __resetPooledDbForTests();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE "${lane}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  /** Every case starts with a private chat of a person who calls no tool. */
  beforeEach(async () => {
    await db.query("DELETE FROM cinatra.assistant_turns");
    await db.query("DELETE FROM cinatra.assistant_threads");
    await store({ owner: "stranger", team: null, org: "studio" }, "of a stranger", { assistant: null });
  });

  /** Stores a chat; a higher `minute` is a later one. */
  async function store(
    chat: { owner: string | null; team: string | null; org: string | null },
    title: string,
    { assistant = "assistant" as string | null, minute = 0 } = {},
  ): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO cinatra.assistant_threads (id, assistant_user_id, owner_user_id, team_id, org_id, title, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, timestamptz '2026-01-01' + make_interval(mins => $7))`,
      [id, assistant, chat.owner, chat.team, chat.org, title, minute],
    );
    return id;
  }

  const inputOf = (tool: Tool, threadId: string) =>
    tool === "assistant_thread_list" ? {}
    : tool === "assistant_thread_get" ? { threadId }
    : { handle: "helper", threadId, message: "hi" };
  const turnsOf = async (id: string) =>
    (await db.query("SELECT count(*)::int AS n FROM cinatra.assistant_turns WHERE thread_id = $1", [id])).rows[0].n;
  const titles = (answer: Answer) => (answer.threads as Array<{ title: string }> | undefined)?.map((t) => t.title);

  /** Calls the tool and checks its whole effect: the chat is used, or it is like one that is not there. */
  async function expectUse(tool: Tool, id: string, person: string, allowed: boolean, orgId?: string) {
    const answer = await call(tool, inputOf(tool, id), person, orgId);
    if (tool === "assistant_thread_list") {
      expect(titles(answer)).toEqual(allowed ? ["the chat"] : []);
      return;
    }
    if (!allowed) {
      expect(answer).toEqual(await call(tool, inputOf(tool, randomUUID()), person, orgId));
      expect(answer.code).toBe("NOT_FOUND");
      expect(await turnsOf(id)).toBe(0);
    } else if (tool === "assistant_thread_get") {
      expect(answer).toMatchObject({ status: "ok", thread: { threadId: id, title: "the chat" } });
    } else {
      expect(answer).toMatchObject({ status: "completed", threadId: id, finalMessage: "reply" });
      expect(await turnsOf(id)).toBe(2);
    }
  }

  it.each(cases)("$tool / $kind / $person: allowed $allowed", async ({ tool, kind, person, allowed }) => {
    await expectUse(tool, await store(kinds[kind], "the chat"), person, allowed);
  });

  describe.each(tools)("%s and the organization of the credential", (tool) => {
    it.each(["owner", "workspace administrator"])("a personal chat of %s is used in its own organization", async (person) => {
      const id = await store({ owner: person, team: null, org: "studio" }, "the chat");
      await expectUse(tool, id, person, false, "elsewhere");
      await expectUse(tool, id, person, true, "studio");
    });

    it("a workspace administrator uses a chat without an owner by its id from every organization", async () => {
      const id = await store(kinds["without an owner"], "the chat");
      await expectUse(tool, id, "workspace administrator", tool !== "assistant_thread_list", "elsewhere");
    });
  });

  it.each([
    { person: "owner", owner: "owner" },
    { person: "workspace administrator", owner: null },
  ])("a page of $person is filled with chats they may read, the latest first", async ({ person, owner }) => {
    for (const minute of [1, 2, 3]) {
      await store({ owner, team: null, org: "studio" }, `readable ${minute}`, { minute });
      await store({ owner: "stranger", team: null, org: "studio" }, `of a stranger ${minute}`, { minute: minute + 10 });
    }
    expect(titles(await call("assistant_thread_list", { limit: 2 }, person))).toEqual(["readable 3", "readable 2"]);
  });
});
