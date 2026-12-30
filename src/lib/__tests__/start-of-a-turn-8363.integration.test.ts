import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Who may start a turn in a chat, asked of the route that starts it. The chats, the people, their
// memberships and their roles are rows of a real database; the sign-in, the model and the event log
// are stand-ins.
const request = vi.hoisted(() => ({
  person: "",
  session: null as null | { user: object; session: object },
  beforeTheWrite: async () => {},
  events: [] as Record<string, unknown>[],
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => request.session } },
  ensureAssistantBootstrap: async () => undefined,
  ensureGoogleAvatarSync: async () => undefined,
  ensureInitialAdminBootstrap: async () => undefined,
  ensureDefaultOrganizationMembership: async () => false,
}));
const answer = async (args: { send: (event: string, data: unknown) => void }) => args.send("done", {});
vi.mock("@/app/api/chat/runner", () => ({
  // The route asks this after the check of the chat and before the first write.
  describeLlmRuntimeUnavailability: async () => (await request.beforeTheWrite(), null),
  runChatTurn: answer,
}));
vi.mock("@/lib/assistant-runtime/runtime", () => ({
  runAssistantTurn: (_config: unknown, args: Parameters<typeof answer>[0]) => answer(args),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: async (_run: string, event: Record<string, unknown>) => String(request.events.push(event)),
  expireRunStream: async () => undefined,
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: async function* () {
    await vi.waitFor(() => expect(request.events.at(-1)?.type).toMatch(/^RUN_(FINISHED|ERROR)$/));
    yield* request.events.map((event, i) => ({ id: `${i}-0`, event }));
  },
}));
// The sign-in of a website widget: whose it is comes from the case.
const ORIGIN = "https://site.example";
vi.mock("@/lib/widget-stream-agents.server", () => ({
  resolveWidgetStreamAgentUnion: async () => ({
    entry: { auth: { tokenConfigKey: "wordpress_widget_auth", instancesConfigKey: "wordpress" } },
  }),
  widgetStreamRequestSource: () => "source",
  reassertWidgetStreamGrantBeforeOboRun: async () => true,
}));
vi.mock("@/lib/widget-stream-auth", () => ({
  resolveWidgetStreamOrigin: () => ORIGIN,
  buildWidgetStreamCorsHeaders: () => ({}),
}));
vi.mock("@/lib/widget-token-broker", () => ({
  consumeWidgetStreamToken: () => ({ ok: true, sub: null, jti: "j", origin: ORIGIN }),
  normalizeOriginStrict: (origin: string) => origin,
}));
vi.mock("@/lib/widget-user-auth", () => ({
  consumeUserWidgetToken: () => ({
    ok: true,
    claims: {
      userId: request.person, orgId: "studio", siteId: "site", client: "wordpress", siteOrigin: ORIGIN,
      agentSlug: "wordpress-content-editor", instanceId: "instance", jti: "u",
    },
  }),
  resolveCanonicalInstanceForOrigin: () => "instance",
}));
vi.mock("@/lib/widget-auth-audit", () => ({ emitWidgetAuthAudit: () => undefined }));
vi.mock("@/lib/widget-chat-resume-token", () => ({ issueWidgetChatResumeToken: () => null }));
vi.mock("@/lib/assistant-registry-reader", () => ({ isBuiltinAssistantByPackage: async () => true }));
vi.mock("@/lib/assistant-selector-audience", () => ({
  isSelectedAssistantVisible: async () => true,
  sessionSelectorCaller: () => ({}),
  widgetSelectorCaller: () => ({}),
}));
vi.mock("@/lib/assistant-runtime/resolve-runtime-config", () => ({
  resolveAssistantRuntimeConfigByPrincipal: async () => ({ ok: true, runtimeConfig: {} }),
}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: async () => ({
    ok: true, container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
  }),
}));

const base = process.env.SUPABASE_DB_URL ?? "";
const enabled = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && base !== "" && !isPlaceholderDbUrl(base);
const lane = `turn_8363_${randomUUID().replaceAll("-", "")}`;

const people = `
  CREATE TABLE public."user" (id text PRIMARY KEY, username text, name text, email text, role text, "assistantHandle" text);
  CREATE TABLE public.organization (id text PRIMARY KEY, name text, slug text, metadata text);
  CREATE TABLE public.member (id text PRIMARY KEY, "userId" text, "organizationId" text, role text, "createdAt" timestamptz);
  CREATE TABLE public.team (id text PRIMARY KEY, name text, "organizationId" text);
  CREATE TABLE public."teamMember" (id text PRIMARY KEY, "teamId" text, "userId" text, role text);
  INSERT INTO public."user" (id, name, role) VALUES
    ('owner', 'O', 'user'), ('member', 'M', 'user'), ('organization-admin', 'A', 'user'), ('workspace-admin', 'W', 'admin'),
    ('assistant', 'B', 'user');
  INSERT INTO public.organization VALUES ('studio', 'S', 'studio');
  INSERT INTO public.member (id, "userId", "organizationId", role) VALUES ('1', 'owner', 'studio', 'member'), ('2', 'member', 'studio', 'member'),
    ('3', 'organization-admin', 'studio', 'admin'), ('4', 'workspace-admin', 'studio', 'member');
  INSERT INTO public.team VALUES ('crew', 'C', 'studio');
  INSERT INTO public."teamMember" VALUES ('1', 'crew', 'owner', 'member');
`;

let db: Client;
let POST: (request: Request) => Promise<Response>;

describe.skipIf(!enabled)("the start of a turn", () => {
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
    await db.query("INSERT INTO cinatra.assistant_handles (handle, assistant_user_id) VALUES ('wordpress', 'assistant')");
    ({ POST } = await import("@/app/api/assistants/chat/route"));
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

  beforeEach(() => {
    request.beforeTheWrite = async () => {};
    request.events = [];
  });

  /** A stored chat: of a person, of a team, or of nobody. */
  async function chat(owner: string | null, team: string | null, id: string = randomUUID()): Promise<string> {
    await db.query(
      "INSERT INTO cinatra.assistant_threads (id, owner_user_id, team_id, org_id) VALUES ($1, $2, $3, $4)",
      [id, owner, team, team ? null : "studio"],
    );
    return id;
  }

  async function start(person: string, surface: "app" | "widget", threadId: string) {
    const { rows } = await db.query('SELECT role FROM public."user" WHERE id = $1', [person]);
    request.person = person;
    request.session = {
      user: { id: person, name: person, email: "", role: rows[0].role },
      session: { id: "s", userId: person, activeOrganizationId: "studio" },
    };
    const response = await POST(new Request("https://app.test/api/assistants/chat", {
      method: "POST",
      headers: surface === "app" ? {} : {
        Authorization: "Bearer cit_1", "X-Cinatra-Widget-User-Token": "cwu_1", "X-Cinatra-Widget-Origin": ORIGIN,
      },
      body: JSON.stringify({
        threadId, messages: [{ role: "user", content: "hi" }], ...(surface === "widget" && { assistant: "wordpress" }),
      }),
    }));
    const text = await response.text();
    const turns = await db.query("SELECT count(*)::int AS n FROM cinatra.assistant_turns WHERE thread_id = $1", [threadId]);
    return { status: response.status, body: response.ok ? "" : JSON.parse(text), turns: turns.rows[0].n };
  }

  const started = { status: 200, body: "", turns: 1 };
  const refused = {
    app: { status: 403, body: { error: "Forbidden" }, turns: 0 },
    widget: { status: 404, body: { error: "Not found" }, turns: 0 },
  };
  const others = ["member", "organization-admin", "workspace-admin"];
  const surfaces = ["app", "widget"] as const;

  describe.each(surfaces)("in the %s", (surface) => {
    it("its owner starts a turn in a personal chat", async () => {
      expect(await start("owner", surface, await chat("owner", null))).toEqual(started);
    });

    it.each(others)("another person does not: %s", async (person) => {
      expect(await start(person, surface, await chat("owner", null))).toEqual(refused[surface]);
    });

    it.each(others)("nor in a chat that takes the id of a new one meanwhile: %s", async (person) => {
      const id = randomUUID();
      request.beforeTheWrite = async () => void (await chat("owner", null, id));
      expect(await start(person, surface, id)).toEqual(refused[surface]);
    });

    it.each(["owner", ...others])("a chat of a team and one without an owner stay open: %s", async (person) => {
      expect(await start(person, surface, await chat(null, "crew"))).toEqual(started);
      request.events = [];
      expect(await start(person, surface, await chat(null, null))).toEqual(started);
    });
  });
});
