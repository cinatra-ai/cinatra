/**
 * cinatra#7965: the server can build the turn of a stored person when no page is open.
 *
 * The turn is the real one: the choice of the assistant, the runtime, the call of the
 * provider, the whole schema of the product and the tables of the persons, in a database
 * that this file makes and drops. Only what is outside is a stand-in: the connector of the
 * provider, which is an extension of its own, and the network. The connector reads its key
 * with the real settings of an extension, because that read needs an organization.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { execFileSync } from "node:child_process";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every read of a request, also one whose error is caught.
 *
 * One is allowed, `signedInFrameRole`: it asks who is signed in only to name the role of
 * that person to the skill library, and goes on without a role. A turn of a page names
 * none there either, because it has no frame yet.
 */
const reads = vi.hoisted(() => [] as string[]);
vi.mock("next/headers", () => {
  const read = (what: string) => async () => {
    const from = new Error().stack ?? "";
    if (!from.includes("signedInFrameRole")) reads.push(`${what} ${from}`);
    throw new Error(`${what} was read, and there is no request`);
  };
  return { headers: read("headers"), cookies: read("cookies"), draftMode: read("draftMode") };
});

type Tool = { type: string; headers?: Record<string, string>; execute?: (args: unknown) => Promise<unknown> };
type Question = {
  system: string;
  messages: { role: string; content: string }[];
  tools: Tool[];
  onTextDelta: (text: string) => void;
};
let question: Question;
const order: string[] = [];
const PUBLIC = "https://app.example.test";
const CONNECTOR = "@example/provider-connector";

/** The connector of the provider, as an extension registers it. */
async function installConnector() {
  const { registerCapabilityProvider } = await import("@/lib/extension-capabilities-registry");
  const { createExtensionHostContext } = await import("@/lib/extension-host-context");
  const { settings } = createExtensionHostContext(CONNECTOR, ["settings"]);
  registerCapabilityProvider("llm-provider-adapter", {
    packageName: CONNECTOR,
    impl: {
      providerId: "openai",
      abiVersion: 1,
      createAdapter: async () =>
        (await settings.get("key")) === "the key of org-1"
          ? {
              provider: "openai",
              defaultModel: "gpt-5.5",
              // The provider uses the tool once and then answers.
              stream: async (asked: Question) => {
                question = asked;
                await asked.tools.find((tool) => tool.execute)!.execute!({});
                asked.onTextDelta("Hello");
              },
            }
          : null,
    },
  });
  registerCapabilityProvider("llm-skill-delivery-adapter", {
    packageName: CONNECTOR,
    impl: {
      providerId: "openai",
      abiVersion: 1,
      createSkillDeliveryAdapter: () => ({
        provider: "openai",
        deliver: async () => ({
          tools: [{ type: "function", name: "a_tool", execute: async () => void order.push("the tool ran") }],
          systemContext: "",
          exposure: [],
        }),
      }),
    },
  });
}

const SERVER = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const NAME = `t7965_turn_${process.pid}`;

/** One person in each of two organizations, and an assistant that only the first one has. */
const ROWS = `
  INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "userType") VALUES
    ('u-1', 'P', 'p@example.test', true, now(), now(), 'human'),
    ('u-2', 'Q', 'q@example.test', true, now(), now(), 'human'),
    ('a-1', 'Writer', 'a@example.test', true, now(), now(), 'assistant');
  INSERT INTO organization (id, name, slug, "createdAt") VALUES ('org-1', 'O', 'o', now()), ('org-2', 'R', 'r', now());
  INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES
    ('m-1', 'org-1', 'u-1', 'member', now()), ('m-2', 'org-2', 'u-2', 'member', now());
  INSERT INTO cinatra.assistant_handles (assistant_user_id, handle, origin, package_name)
    VALUES ('a-1', 'writer', 'extension', '@example/writer');
  INSERT INTO cinatra.agent_templates
    (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, agent_kind, assistant_user_id, assistant_config)
    VALUES ('tpl-1', 'Writer', '', '{}', '{}', '{}', '@example/writer', 'assistant', 'a-1',
      '{"persona":"You are the Writer.","skillBundle":["writing"]}');
  INSERT INTO cinatra.installed_extension
    (id, package_name, owner_level, owner_id, organization_id, kind, version, source, assistant_declaration)
    VALUES ('ext-1', '@example/writer', 'organization', 'org-1', 'org-1', 'agent', '1.0.0', '{}', '{}');
  INSERT INTO cinatra.assistant_audience (package_name, subject_kind, subject_id)
    VALUES ('@example/writer', 'organization', 'org-1');`;

describe.skipIf(!RUN)("a turn that the server builds from stored data", () => {
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: SERVER });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const own = new URL(SERVER);
    own.pathname = `/${NAME}`;
    vi.stubEnv("SUPABASE_DB_URL", own.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    // The whole schema in one call needs longer than one question of the tests.
    vi.stubEnv("POSTGRES_SYNC_TIMEOUT_MS", "120000");
    execFileSync(process.execPath, ["scripts/better-auth-migrate.mts"], { env: process.env, stdio: "pipe" });
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    const { writeConnectorConfigToDatabase } = await import("@/lib/database");
    writeConnectorConfigToDatabase("mcp_server", { publicBaseUrl: PUBLIC, publicBaseUrlSource: "manual" });
    writeConnectorConfigToDatabase(`ext:${CONNECTOR}:org-1:key`, "the key of org-1");
    await installConnector();
    vi.stubGlobal("fetch", async (url: unknown) => {
      if (String(url).startsWith(PUBLIC)) return new Response(null, { status: 405 });
      throw new Error(`the test has no network: ${String(url)}`);
    });
    const db = new Client({ connectionString: own.href });
    await db.connect();
    await db.query(ROWS).finally(() => db.end());
  }, 240_000);
  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin.end();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    reads.length = 0;
    order.length = 0;
  });

  async function turnOf(userId: string, orgId: string, assistant?: string) {
    const { resolveUserContextForUserId } = await import("@/lib/auth-session");
    const { prepareChatTurn } = await import("@/lib/assistant-runtime/chat-turn");
    return prepareChatTurn({
      person: { ...(await resolveUserContextForUserId(userId, { activeOrganizationId: orgId })), userId },
      threadId: "t-1",
      messages: [{ role: "user", content: "Hi" }],
      assistant,
      boundCard: null,
      withoutSession: true,
    });
  }

  async function run(turn: Awaited<ReturnType<typeof turnOf>>) {
    if (!turn.ok) throw new Error("the turn was refused");
    const sent: [string, unknown][] = [];
    await turn.runProducer(
      (event, data) => sent.push([event, data]),
      new AbortController().signal,
      { turnId: "turn-1", runId: "run-1" },
      async () => void order.push("asked before the tool"),
    );
    return sent;
  }

  it("runs with its tools under the rights of the person, and nothing looks for a request", async () => {
    const { verifyChatMcpActorToken } = await import("@/lib/chat-mcp-actor-token");
    const turn = await turnOf("u-1", "org-1");
    const sent = await run(turn);

    expect(sent).toContainEqual(["text", { content: "Hello" }]);
    expect(sent.at(-1)).toEqual(["done", {}]);
    expect(order).toEqual(["asked before the tool", "the tool ran"]);
    expect(question.messages).toEqual([{ role: "user", content: "Hi" }]);
    // What the provider calls by itself carries the person and the run of this answer.
    const url = `${PUBLIC}/api/mcp`;
    expect(
      verifyChatMcpActorToken({
        authHeader: question.tools.find((tool) => tool.type === "mcp")!.headers!.Authorization!,
        request: new Request(url),
        expectedAudience: url,
        expectedIssuer: `${PUBLIC}/api/auth`,
      }),
    ).toMatchObject({ userId: "u-1", orgId: "org-1", platformRole: "member", turnRunId: "run-1" });
    expect(turn).toMatchObject({ producerAssistantUserId: null });
    expect(reads).toEqual([]);
  }, 120_000);

  it("runs as the assistant that the person chose", async () => {
    const turn = await turnOf("u-1", "org-1", " Writer ");
    expect(await run(turn)).toContainEqual(["text", { content: "Hello" }]);
    expect(question.system).toContain("You are the Writer.");
    expect(turn).toMatchObject({ producerAssistantUserId: "a-1" });
    expect(reads).toEqual([]);
  }, 120_000);

  it("refuses an assistant that this person does not have, like one that does not exist", async () => {
    expect(await turnOf("u-2", "org-2", "writer")).toEqual({ ok: false });
    expect(await turnOf("u-1", "org-1", "nobody")).toEqual({ ok: false });
    expect(reads).toEqual([]);
  }, 120_000);

  it("would have noticed a read of the session", async () => {
    const { getAuthSession } = await import("@/lib/auth-session");
    await Promise.resolve(getAuthSession()).catch(() => null);
    expect(reads).not.toEqual([]);
  });
});
