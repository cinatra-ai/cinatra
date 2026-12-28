/**
 * cinatra#7965: the server sends the messages that wait, on a real Postgres and a real
 * Redis, with the whole schema of the product and the tables of the persons.
 *
 * The look, the rights, the choice of the assistant, the run of the answer and its end are
 * the real ones. Only the assistant is a stand-in, which writes down what it is asked, by
 * whom, and what it finds around it. That the turn itself needs no request is asked in
 * `chat-turn-7965.integration.test.ts`, with the real assistant.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { execFileSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** What the assistant was asked. */
type Asked = {
  threadId: string;
  user: string;
  org: string | null;
  role: string;
  assistant: string;
  /** The words of each message, those of the assistant in brackets. */
  words: string[];
  files: number;
  /** The person whose request or MCP call the answer can see. */
  around: unknown[];
};
type Turn = {
  messages: { role: string; content: string; attachments?: unknown[] }[];
  userId: string; platformRole: string; sessionOrgId: string | null; sessionId: string;
  send: (event: string, data: unknown) => void; signal: AbortSignal;
};
const fake = vi.hoisted(() => ({
  answer: (async () => {}) as (turn: unknown, assistant: string) => Promise<void>,
  unavailable: async (): Promise<string | null> => null,
}));
vi.mock("@/app/api/chat/runner", () => ({
  runChatTurn: (turn: unknown) => fake.answer(turn, "cinatra"),
  describeLlmRuntimeUnavailability: () => fake.unavailable(),
}));
vi.mock("@/lib/assistant-runtime/runtime", async (original) => ({
  ...(await original<object>()),
  runAssistantTurn: (config: object, turn: unknown) =>
    fake.answer(turn, JSON.stringify(config).includes("You are the Writer.") ? "writer" : "unknown"),
}));
/** The real worker of the application, with a job that never ends by itself. */
const jobs = vi.hoisted(() => ({ until: Promise.resolve() as Promise<unknown>, running: 0 }));
vi.mock("@/lib/background-jobs-registry", async (original) => ({
  ...(await original<object>()),
  dispatchRegisteredJob: async () => {
    jobs.running += 1;
    await jobs.until;
  },
}));

const SERVER = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const NAME = `t7965_look_${process.pid}`;
const PLACE = "conversation";
const TURNS = `cinatra."assistant_turns"`;
const LANES = `cinatra."assistant_waiting_lanes"`;

/** Two persons in one organization with a team, one of them also in another organization,
 *  and an assistant that only the first organization has. */
const ROWS = `
  INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "userType") VALUES
    ('u-1', 'A', 'a@example.test', true, now(), now(), 'human'),
    ('u-2', 'B', 'b@example.test', true, now(), now(), 'human'),
    ('a-1', 'Writer', 'w@example.test', true, now(), now(), 'assistant');
  INSERT INTO organization (id, name, slug, "createdAt") VALUES ('org-1', 'O', 'o', now()), ('org-2', 'R', 'r', now());
  INSERT INTO team (id, name, slug, "organizationId", "createdAt") VALUES ('team-1', 'T', 't', 'org-1', now());
  INSERT INTO cinatra.assistant_handles (assistant_user_id, handle, origin, package_name)
    VALUES ('a-1', 'writer', 'extension', '@example/writer');
  INSERT INTO cinatra.agent_templates
    (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, agent_kind, assistant_user_id, assistant_config)
    VALUES ('tpl-1', 'Writer', '', '{}', '{}', '{}', '@example/writer', 'assistant', 'a-1',
      '{"persona":"You are the Writer.","skillBundle":["writing"]}');
  INSERT INTO cinatra.installed_extension
    (id, package_name, owner_level, owner_id, organization_id, kind, version, source, assistant_declaration)
    VALUES ('ext-1', '@example/writer', 'organization', 'org-1', 'org-1', 'agent', '1.0.0', '{}', '{}');`;
/** What a test may take away. Each test begins with it. */
const RIGHTS = `
  DELETE FROM member; DELETE FROM cinatra.assistant_audience;
  UPDATE "user" SET role = 'user';
  INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES
    ('m-1', 'org-1', 'u-1', 'member', now()), ('m-2', 'org-1', 'u-2', 'member', now()), ('m-3', 'org-2', 'u-2', 'member', now());
  INSERT INTO cinatra.assistant_audience (package_name, subject_kind, subject_id)
    VALUES ('@example/writer', 'organization', 'org-1');`;

let admin: Client;
let db: Client;
let store: typeof import("@/lib/assistant-waiting-store");
let answers: typeof import("@/lib/assistant-answer-store");
let runs: typeof import("@/lib/assistant-runtime/answer-run");
let server: typeof import("@/lib/assistant-runtime/waiting-messages");
let watch: typeof import("@/lib/assistant-runtime/watch-waiting-messages");

let pool: Pool;
let projects: Pool;
let agents: Pool;
/** How long the pool of the sessions waits for an answer. */
const LIMIT_MS = 6_000;

/**
 * Stands before a real server, so that a connection to it can break. `silence` takes the next
 * connection that sends such words, or each one: it stays open, and nothing goes through it
 * any more. `cut` closes each one that sends such words.
 */
async function wire(address: string) {
  const { hostname, port } = new URL(address);
  let words: RegExp | null = null;
  let cut: RegExp | null = null;
  let each = false;
  let closed = false;
  const open = new Set<Socket>();
  const silent: (() => void)[] = [];
  const listener = createServer((client) => {
    if (closed) return void client.destroy();
    const behind = connect(Number(port), hostname);
    for (const [from, into] of [[client, behind], [behind, client]] as const) {
      open.add(from);
      from.on("error", () => {});
      from.on("close", () => { open.delete(from); into.destroy(); });
    }
    let held: Buffer[] | null = null;
    client.on("data", (data) => {
      if (cut?.test(data.toString("latin1"))) return void client.destroy();
      if (!held && words?.test(data.toString("latin1"))) {
        held = [];
        if (!each) words = null;
        silent.push(() => { for (const part of held?.splice(0) ?? []) behind.write(part); held = null; });
      }
      if (held) held.push(data); else behind.write(data);
    });
    behind.on("data", (data) => client.write(data));
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const here = new URL(address);
  here.hostname = "127.0.0.1";
  here.port = String((listener.address() as AddressInfo).port);
  return {
    address: here.href,
    silence: (what: RegExp, all = false) => { [words, each] = [what, all]; },
    /** How many went silent. */
    silent: () => silent.length,
    cut: (what: RegExp | null) => { cut = what; },
    /** New connections work again. The silent ones say nothing. */
    well: () => { words = null; cut = null; },
    speak: () => { words = null; for (const go of silent.splice(0)) go(); },
    /** The server is gone, until it is there again. */
    away: (now: boolean) => { closed = now; if (now) for (const socket of open) socket.destroy(); },
    end: () => { for (const socket of open) socket.destroy(); listener.close(); },
  };
}
let postgres: Awaited<ReturnType<typeof wire>>;
let redis: Awaited<ReturnType<typeof wire>>;

const request = new AsyncLocalStorage<string>();
const asked: Asked[] = [];
const of = (threadId: string) => asked.filter((one) => one.threadId === threadId);
/** The last words of each question. */
const lastWords = (threadId: string) => of(threadId).map(({ words }) => words.at(-1));

/** What the assistant does with a question. It answers at once, unless the test holds it. */
let behave: (asked: Asked, turn: Turn) => Promise<void> = async () => {};
fake.answer = async (given, assistant) => {
  const turn = given as Turn;
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  const one: Asked = {
    threadId: turn.sessionId, user: turn.userId, org: turn.sessionOrgId, role: turn.platformRole, assistant,
    words: turn.messages.map(({ role, content }) => (role === "assistant" ? `[${content}]` : content)),
    files: turn.messages.flatMap((message) => message.attachments ?? []).length,
    around: [request.getStore(), mcpRequestContextStorage.getStore()].filter(Boolean),
  };
  asked.push(one);
  await behave(one, turn);
  turn.send("text", { content: `re ${one.words.at(-1)}` });
  turn.send("done", {});
};

/** Do it in the middle of a request of this person, on both roads. */
async function inTheRequestOf<Result>(userId: string, work: () => Promise<Result>): Promise<Result> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  return request.run(userId, () => mcpRequestContextStorage.run({ userId, orgId: "org-1" }, work));
}

async function conversation(owner: { ownerUserId?: string; teamId?: string } = { ownerUserId: "u-1" }): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(
    `INSERT INTO cinatra."assistant_threads" (id, owner_user_id, team_id, origin, updated_at) VALUES ($1, $2, $3, 'legacy-chat', now() - interval '1 day')`,
    [id, owner.ownerUserId ?? null, owner.teamId ?? null],
  );
  return id;
}
const ofTheTeam = () => conversation({ teamId: "team-1" });

type Over = { user?: string; org?: string | null; assistant?: string | null; behind?: string | null; content?: object };
const add = (threadId: string, id: string, over: Over = {}) =>
  store.addWaitingMessage({
    threadId, place: PLACE, id, content: { id, role: "user", content: `text of ${id}`, ...over.content },
    askedByUserId: over.user ?? "u-1", askedInOrgId: over.org === undefined ? "org-1" : over.org,
    assistant: over.assistant ?? null, behind: over.behind ?? null, knownCards: [],
  });
const change = (threadId: string, id: string, wanted: Parameters<typeof store.changeWaitingMessage>[0]["change"], page = "page-a") =>
  store.changeWaitingMessage({ threadId, place: PLACE, id, page, change: wanted });
const look = (threadId: string) => {
  expect(server.lookAtWaiting, "the server looks at what waits").toBeTypeOf("function");
  return server.lookAtWaiting({ threadId, place: PLACE });
};
const lane = async (threadId: string) => (await store.readLane({ threadId, place: PLACE }))!;
const waits = async (threadId: string) => (await lane(threadId)).messages.map((m) => (m.refused ? `${m.id} refused` : m.id));

/** A question that the page saved, whose answer runs until the test ends it. */
async function question(threadId: string, n: number) {
  await db.query(
    `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal) VALUES ($1, $2, 'user', 'completed', $3, $4)`,
    [`legacy:${threadId.length}:${threadId}:q-${n}`, threadId, JSON.stringify({ id: `q-${n}`, role: "user", content: `question ${n}` }), n],
  );
  const messageId = `a-${n}`;
  let end: (how: "well" | "with an error") => void = () => {};
  const until = new Promise<string>((resolve) => { end = resolve; });
  const answer = await runs.startAnswer({
    threadId, assistantUserId: null, messageId, promptMessageId: `q-${n}`, several: false,
    produce: async (send, signal) => {
      send("text", { content: `answer ${messageId}` });
      const how = await Promise.race([until, new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("stopped"), { once: true }))]);
      if (how === "with an error") throw new Error("the provider failed");
      send("done", {});
    },
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  const ended = () => vi.waitFor(async () => {
    const { rows } = await db.query(`SELECT status FROM ${TURNS} WHERE run_id = $1`, [answer.runId]);
    expect(rows[0]?.status).not.toBe("running");
  }, { timeout: 10_000 });
  /** Its page goes away and cannot come back, so it gives up its place. */
  const leave = async () => {
    runs.readAnswer(answer.runId)();
    await vi.waitFor(async () =>
      expect((await db.query(`SELECT end_reason FROM ${TURNS} WHERE run_id = $1`, [answer.runId])).rows).toEqual([{ end_reason: "left" }]));
  };
  return { runId: answer.runId, leave, end: (how: "well" | "with an error" = "well") => { end(how); return ended(); } };
}
/** The person presses "Stop". */
const stop = (threadId: string, messageId: string) => answers.requestAnswerStop({ threadId, answer: messageId });

/** Everything that was sent has its answer. */
const settled = (threadId: string) => vi.waitFor(async () => {
  const { rows } = await db.query(`SELECT count(*)::int AS running FROM ${TURNS} WHERE thread_id = $1 AND status = 'running'`, [threadId]);
  expect(rows).toEqual([{ running: 0 }]);
}, { timeout: 10_000 });

/** The conversation as a page reads it. */
async function shown(threadId: string): Promise<string[]> {
  const { reconstructThreadPayload } = await import("@/lib/assistant-thread-store");
  return ((reconstructThreadPayload(threadId)?.messages ?? []) as { role: string; content: string }[])
    .map(({ role, content }) => (role === "assistant" ? `[${content}]` : content));
}

describe.skipIf(!RUN)("the server and the messages that wait", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: SERVER });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const own = new URL(SERVER);
    own.pathname = `/${NAME}`;
    [postgres, redis] = await Promise.all([wire(own.href), wire(process.env.REDIS_URL!)]);
    vi.stubEnv("SUPABASE_DB_URL", own.href);
    vi.stubEnv("REDIS_URL", redis.address);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    // The pool of the application, with a limit that a test can wait for. Only the reads of the
    // persons go through the wire: a synchronous read stops this process, and the wire in it.
    vi.stubEnv("SUPABASE_DB_URL", postgres.address);
    vi.stubEnv("POSTGRES_ASYNC_TIMEOUT_MS", String(LIMIT_MS));
    pool = (await import("@/lib/better-auth-db")).betterAuthPool;
    const { getPooledDb, poolTimeLimits } = await import("@/lib/db/pooled");
    // The object itself: the export asks for the address of the database at each use.
    projects = getPooledDb({ name: "projects-store", poolConfig: poolTimeLimits() });
    expect((await import("@/lib/projects-store")).projectsDb.select).toBeTypeOf("function");
    agents = (await import("@cinatra-ai/agents/db")).agentBuilderPool;
    // Each is made at its first use.
    expect([pool, projects, agents].map(({ totalCount }) => totalCount)).toEqual([0, 0, 0]);
    vi.stubEnv("SUPABASE_DB_URL", own.href);
    vi.stubEnv("POSTGRES_ASYNC_TIMEOUT_MS", undefined);
    vi.stubEnv("BULLMQ_QUEUE_NAME", NAME);
    // The whole schema in one call needs longer than one question of the tests.
    vi.stubEnv("POSTGRES_SYNC_TIMEOUT_MS", "120000");
    execFileSync(process.execPath, ["scripts/better-auth-migrate.mts"], { env: process.env, stdio: "pipe" });
    // As the server does when it starts.
    (await import("@/lib/outside-requests")).keepStartOfServer();
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    db = new Client({ connectionString: own.href });
    await db.connect();
    await db.query(ROWS);
    store = await import("@/lib/assistant-waiting-store");
    answers = await import("@/lib/assistant-answer-store");
    runs = await import("@/lib/assistant-runtime/answer-run");
    server = (await import("@/lib/assistant-runtime/waiting-messages").catch(() => ({}))) as typeof server;
    watch = (await import("@/lib/assistant-runtime/watch-waiting-messages").catch(() => ({}))) as typeof watch;
  }, 240_000);
  afterAll(async () => {
    await db?.end();
    await pool?.end();
    delete globalThis.__cinatraBetterAuthPool;
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin.end();
    for (const one of [postgres, redis]) one?.end();
    vi.unstubAllEnvs();
  });
  /** Nobody hears of the end of an answer, unless the test asks for it. */
  const deaf = () => runs.onAnswerEnded?.(() => {});
  beforeEach(async () => {
    asked.length = 0;
    behave = async () => {};
    fake.unavailable = async () => null;
    deaf();
    await db.query(RIGHTS);
  });
  afterEach(() => vi.restoreAllMocks());
  /** As the server from its start on, without the timer. */
  const hear = () => {
    expect(watch.watchWaitingMessages, "the server hears of the end of an answer").toBeTypeOf("function");
    watch.watchWaitingMessages(AbortSignal.abort());
  };

  describe("when the answer before them ends", () => {
    it("sends three messages with nobody there, in one answer, and the page finds all of it", async () => {
      hear();
      const thread = await conversation();
      const first = await question(thread, 1);
      for (const id of ["m-1", "m-2", "m-3"]) expect(await add(thread, id, { behind: "a-1" })).toBe("added");
      await look(thread);
      // The end of the answer looks. The timer has nothing to do meanwhile.
      expect(await store.lanesToLookAt()).not.toContainEqual({ threadId: thread, place: PLACE });
      expect(await waits(thread)).toEqual(["m-1", "m-2", "m-3"]);
      await first.end();
      await vi.waitFor(async () => expect(await waits(thread)).toEqual([]), { timeout: 5_000 });
      await settled(thread);
      const words = ["question 1", "[answer a-1]", "text of m-1", "text of m-2", "text of m-3"];
      expect(of(thread)).toEqual([{ threadId: thread, user: "u-1", org: "org-1", role: "member", assistant: "cinatra", words, files: 0, around: [] }]);
      expect(await shown(thread)).toEqual([...words, "[re text of m-3]"]);
      const { rows } = await db.query(`SELECT updated_at > now() - interval '1 minute' AS moved FROM cinatra."assistant_threads" WHERE id = $1`, [thread]);
      expect(rows).toEqual([{ moved: true }]);
    });

    it.each(["stopped", "error"] as const)("holds them for the person when it was %s, also after another answer that ends well", async (hold) => {
      hear();
      const thread = await conversation();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      if (hold === "stopped") await stop(thread, "a-1");
      await first.end(hold === "error" ? "with an error" : "well");
      await vi.waitFor(async () => expect(await lane(thread)).toMatchObject({ hold }), { timeout: 5_000 });
      expect(await store.lanesToLookAt()).not.toContainEqual({ threadId: thread, place: PLACE });
      // A form or a call over MCP starts one in between.
      const between = await question(thread, 2);
      await between.end();
      await look(thread);
      expect(await waits(thread)).toEqual(["m-1"]);
      expect(of(thread)).toEqual([]);

      // The person goes on: the new message takes the others along.
      await add(thread, "m-2");
      await look(thread);
      await settled(thread);
      expect(await waits(thread)).toEqual([]);
      expect(of(thread).map(({ words }) => words.slice(-2))).toEqual([["text of m-1", "text of m-2"]]);
    });

    it.each(["stopped", "error"] as const)("sends them with a message that the person writes during a later answer, when one before it was %s", async (hold) => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      if (hold === "stopped") await stop(thread, "a-1");
      await first.end(hold === "error" ? "with an error" : "well");
      await look(thread);
      expect(await lane(thread)).toMatchObject({ hold });
      // This one belongs to the answer that holds them, and only came late.
      await add(thread, "m-2", { behind: "a-1" });
      await look(thread);
      expect(await lane(thread)).toMatchObject({ hold });

      const second = await question(thread, 2);
      await add(thread, "m-3", { behind: "a-2" });
      expect(await lane(thread)).toMatchObject({ hold: null, stopped: false, failed: false });
      await second.end();
      expect(await store.lanesToLookAt()).toContainEqual({ threadId: thread, place: PLACE });
      await look(thread);
      await settled(thread);
      expect(await waits(thread)).toEqual([]);
      expect(of(thread).map(({ words }) => words.slice(-3))).toEqual([["text of m-1", "text of m-2", "text of m-3"]]);
    });

    it("holds them again when the person stops that later answer, too", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      await first.end("with an error");
      await look(thread);
      const second = await question(thread, 2);
      await stop(thread, "a-2");
      await second.end();
      // It was on its way when the person pressed "Stop".
      await add(thread, "m-2", { behind: "a-2" });
      await look(thread);
      expect(await lane(thread)).toMatchObject({ hold: "stopped", messages: [{ id: "m-1" }, { id: "m-2" }] });
      expect(of(thread)).toEqual([]);
    });

    it("counts no answer again that the person had passed, when a message comes late", async () => {
      const thread = await conversation();
      await (await question(thread, 1)).end();
      const second = await question(thread, 2);
      await stop(thread, "a-2");
      await second.end();
      // The person goes on after it, and changes this one meanwhile.
      await add(thread, "m-1");
      await change(thread, "m-1", { kind: "edit" });
      await add(thread, "m-2", { behind: "a-2" });
      expect(await lane(thread)).toMatchObject({ stopped: false });
      await change(thread, "m-1", { kind: "leave" });
      await look(thread);
      await settled(thread);
      expect(of(thread).map(({ words }) => words.slice(-2))).toEqual([["text of m-1", "text of m-2"]]);
    });

    it("holds them when a person stops an answer between the look and the send that the limit has asked to end", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await first.leave();
      await add(thread, "m-1");
      await db.query(`UPDATE ${TURNS} SET stop_requested_at = now(), stop_reason = 'unseen' WHERE thread_id = $1 AND run_id IS NOT NULL`, [thread]);
      fake.unavailable = async () => {
        await db.query(`UPDATE ${TURNS} SET stop_reason = NULL WHERE thread_id = $1 AND run_id IS NOT NULL`, [thread]);
        return null;
      };
      await look(thread);
      expect(await lane(thread)).toMatchObject({ hold: "stopped", messages: [{ id: "m-1" }] });
      expect(of(thread)).toEqual([]);
      await first.end();
    });

    it("counts every answer since they wait, also when the look comes after the next one", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      await stop(thread, "a-1");
      await first.end();
      await (await question(thread, 2)).end();
      await look(thread);
      expect(await lane(thread)).toMatchObject({ hold: "stopped", messages: [{ id: "m-1" }] });
    });

    it("counts no answer from before, and none that the limit of three has ended", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await stop(thread, "a-1");
      await first.end();
      const second = await question(thread, 2);
      await add(thread, "m-1", { behind: "a-2" });
      await second.end();
      // Nobody saw this one, and it had to make room.
      await db.query(
        `INSERT INTO ${TURNS} (id, thread_id, run_id, status, end_reason, stop_requested_at, stop_reason) VALUES ($1, $2, $1, 'error', 'left', now(), 'unseen')`,
        [`unseen-${thread}`, thread],
      );
      expect(await lane(thread)).toMatchObject({ stopped: false, failed: false });
      // One that the person stopped counts, although it had lost its page.
      await db.query(`UPDATE ${TURNS} SET stop_reason = NULL WHERE id = $1`, [`unseen-${thread}`]);
      expect(await lane(thread)).toMatchObject({ stopped: true, failed: false });
      await db.query(`UPDATE ${TURNS} SET stop_reason = 'unseen' WHERE id = $1`, [`unseen-${thread}`]);
      await look(thread);
      await settled(thread);
      expect(lastWords(thread)).toEqual(["text of m-1"]);
    });

    it("holds them at once when the person stops an answer that had lost its page, and goes on with the person", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await first.leave();
      // The page saw no answer, so the message goes at once. The person is faster.
      await add(thread, "m-1");
      await stop(thread, "a-1");
      await look(thread);
      expect(await lane(thread)).toMatchObject({ hold: "stopped", place: "free", messages: [{ id: "m-1" }] });
      expect(of(thread)).toEqual([]);
      await add(thread, "m-2");
      await first.end();
      await look(thread);
      await settled(thread);
      expect(of(thread).map(({ words }) => words.slice(-2))).toEqual([["text of m-1", "text of m-2"]]);
    });

    it("sends what the person writes after a stop, also when the answer ends later", async () => {
      hear();
      const thread = await conversation();
      const first = await question(thread, 1);
      await db.query(`UPDATE ${TURNS} SET stop_requested_at = now() WHERE run_id = $1`, [first.runId]);
      await add(thread, "m-1");
      await first.end();
      await vi.waitFor(async () => expect(await waits(thread)).toEqual([]), { timeout: 5_000 });
      await settled(thread);
      expect(lastWords(thread)).toEqual(["text of m-1"]);
    });

    it("counts the stop of an answer without a page that ran when the person went on", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await first.leave();
      await add(thread, "m-1", { user: "u-1" });
      await change(thread, "m-1", { kind: "edit" });
      await add(thread, "m-2");
      expect(await lane(thread)).toMatchObject({ stopped: false });
      await stop(thread, "a-1");
      await first.end();
      expect(await lane(thread)).toMatchObject({ stopped: true });
    });

    it("waits for an answer that has no row yet, then for the person, and goes on when the row comes", async () => {
      const thread = await conversation();
      await add(thread, "m-1", { behind: "a-1" });
      const asks = async () => (await store.lanesToLookAt()).some(({ threadId }) => threadId === thread);
      await look(thread);
      expect(await lane(thread)).toMatchObject({ behind: "awaited", hold: null });
      expect(await asks()).toBe(false);
      await db.query(`UPDATE ${LANES} SET look_after = now() - interval '1 second' WHERE thread_id = $1`, [thread]);
      expect(await asks()).toBe(true);
      await look(thread);
      expect(await lane(thread)).toMatchObject({ behind: "missing", hold: "unanswered" });
      expect(await asks()).toBe(false);
      const late = await question(thread, 1);
      expect(await asks()).toBe(true);
      await look(thread);
      expect(await lane(thread)).toMatchObject({ behind: "began", hold: null, messages: [{ id: "m-1" }] });
      await late.end();
      await look(thread);
      await settled(thread);
      expect(lastWords(thread)).toEqual(["text of m-1"]);
    });

    it("does not wait longer for an answer when one more message comes", async () => {
      const thread = await conversation();
      const until = async () => (await db.query(`SELECT look_after::text AS until FROM ${LANES} WHERE thread_id = $1`, [thread])).rows[0].until;
      await add(thread, "m-1", { behind: "a-1" });
      const first = await until();
      await add(thread, "m-2", { behind: "a-1" });
      expect(await until()).toBe(first);
      await add(thread, "m-3", { behind: "a-2" });
      expect(await until()).not.toBe(first);
    });

    it("remembers nothing in a lane that was empty", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      await add(thread, "m-2", { behind: "a-1" });
      await stop(thread, "a-1");
      await first.end();
      await look(thread);
      await change(thread, "m-1", { kind: "send-now" });
      expect(await lane(thread)).toMatchObject({ hold: "stopped", sendNext: "m-1" });
      for (const id of ["m-1", "m-2"]) expect(await change(thread, id, { kind: "delete" })).toBe("done");
      const second = await question(thread, 2);
      await add(thread, "m-3", { behind: "a-2" });
      expect(await lane(thread)).toMatchObject({ hold: null, sendNext: null, behind: "began", stopped: false });
      await second.end();
      await look(thread);
      await settled(thread);
      expect(lastWords(thread)).toEqual(["text of m-3"]);
    });
  });

  describe("while the person changes one", () => {
    it("sends nothing by itself, and then all of them in their places", async () => {
      const thread = await conversation();
      const first = await question(thread, 1);
      for (const id of ["m-1", "m-2", "m-3"]) await add(thread, id, { behind: "a-1" });
      await change(thread, "m-2", { kind: "edit" });
      await first.end();
      await look(thread);
      // The person writes one more: it goes to the end.
      await add(thread, "m-4");
      await look(thread);
      expect(of(thread)).toEqual([]);
      await change(thread, "m-2", { kind: "save", text: "new words", userId: "u-1", orgId: "org-1" });
      await look(thread);
      await settled(thread);
      expect(of(thread).map(({ words }) => words.slice(2))).toEqual([["text of m-1", "new words", "text of m-3", "text of m-4"]]);
      expect(await change(thread, "m-2", { kind: "edit" })).toBe("already-sent");
      expect(await add(thread, "m-2")).toBe("sent-already");
      expect(await waits(thread)).toEqual([]);
    });

    it("sends the one that the person wants now, alone, and the others after its answer", async () => {
      hear();
      const thread = await conversation();
      const first = await question(thread, 1);
      for (const id of ["m-1", "m-2", "m-3"]) await add(thread, id, { behind: "a-1" });
      expect(await change(thread, "m-2", { kind: "send-now" })).toBe("done");
      // An order cannot be changed any more. Another message can, and does not hold it.
      for (const wanted of [{ kind: "edit" }, { kind: "save", text: "x", userId: "u-1", orgId: "org-1" }] as const) {
        expect(await change(thread, "m-2", wanted)).toBe("already-sent");
      }
      expect(await change(thread, "m-3", { kind: "edit" })).toBe("done");
      expect(await change(thread, "m-3", { kind: "send-now" })).toBe("being-edited");
      await stop(thread, "a-1");
      await first.end();
      await vi.waitFor(async () => expect(await waits(thread)).toEqual(["m-1", "m-3"]), { timeout: 5_000 });
      await settled(thread);
      expect(lastWords(thread)).toEqual(["text of m-2"]);
      await change(thread, "m-3", { kind: "leave" });
      await look(thread);
      await settled(thread);
      expect(await shown(thread)).toEqual([
        "question 1", "[answer a-1]", "text of m-2", "[re text of m-2]", "text of m-1", "text of m-3", "[re text of m-3]",
      ]);
    });
  });

  describe("under the rights of the one who wrote", () => {
    it("gives each person an answer of their own, and none finds the other", async () => {
      const thread = await ofTheTeam();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      await add(thread, "m-2", { behind: "a-1", user: "u-2" });
      await add(thread, "m-3", { behind: "a-1" });
      // The end of each answer starts the next one, and everything began in a request of A.
      await inTheRequestOf("u-1", async () => hear());
      await inTheRequestOf("u-1", () => first.end());
      await vi.waitFor(async () => expect(await waits(thread)).toEqual([]), { timeout: 10_000 });
      await settled(thread);
      expect(of(thread).map(({ user, words, around }) => [user, words.at(-1), around])).toEqual([
        ["u-1", "text of m-1", []], ["u-2", "text of m-2", []], ["u-1", "text of m-3", []],
      ]);
      const { rows } = await db.query(
        `SELECT asked_by_user_id FROM ${TURNS} WHERE thread_id = $1 AND role = 'assistant' AND message_id <> 'a-1' ORDER BY created_at`, [thread],
      );
      expect(rows.map((row) => row.asked_by_user_id)).toEqual(["u-1", "u-2", "u-1"]);
    });

    it("runs in the organization in which the person wrote it, not in another one of the same person", async () => {
      const thread = await conversation({ ownerUserId: "u-2" });
      for (const org of ["org-2", "org-1"]) {
        await add(thread, `in ${org}`, { user: "u-2", org });
        await look(thread);
        await settled(thread);
      }
      expect(of(thread).map(({ user, org }) => [user, org])).toEqual([["u-2", "org-2"], ["u-2", "org-1"]]);
    });

    it("lets A send the message of B now, as B", async () => {
      const thread = await ofTheTeam();
      const first = await question(thread, 1);
      await add(thread, "m-1", { behind: "a-1" });
      await add(thread, "m-2", { behind: "a-1", user: "u-2" });
      await first.end();
      await inTheRequestOf("u-1", async () => {
        await change(thread, "m-2", { kind: "send-now" });
        await look(thread);
        await settled(thread);
      });
      expect(of(thread).map(({ user, words, around }) => [user, words.at(-1), around])).toEqual([["u-2", "text of m-2", []]]);
    });

    it("sends the words that A put into the message of B as A", async () => {
      const thread = await ofTheTeam();
      await add(thread, "m-1", { user: "u-2" });
      await change(thread, "m-1", { kind: "edit" });
      await change(thread, "m-1", { kind: "save", text: "words of A", userId: "u-1", orgId: "org-1" });
      await look(thread);
      await settled(thread);
      expect(of(thread)).toMatchObject([{ user: "u-1", words: ["words of A"] }]);
    });

    it.each<[string, string, Over]>([
      ["left the organization of the team", `DELETE FROM member WHERE "userId" = 'u-2' AND "organizationId" = 'org-1'`, {}],
      ["left it, and is still in another one", `DELETE FROM member WHERE "userId" = 'u-2' AND "organizationId" = 'org-1'`, { org: "org-2" }],
      ["wrote it in no organization", "SELECT 1", { org: null }],
      ["does not have the assistant any more", "DELETE FROM cinatra.assistant_audience", { assistant: "writer" }],
    ])("refuses the messages of a person who %s, and answers the others", async (_who, taken, over) => {
      hear();
      const thread = await ofTheTeam();
      const first = await question(thread, 1);
      const of2 = { ...over, user: "u-2", behind: "a-1" };
      await add(thread, "m-1", of2);
      await add(thread, "m-2", { behind: "a-1" });
      await add(thread, "m-3", of2);
      await db.query(taken);
      await first.end();
      await vi.waitFor(async () => expect(await waits(thread)).toEqual(["m-1 refused", "m-3 refused"]), { timeout: 5_000 });
      await settled(thread);
      expect(of(thread)).toMatchObject([{ user: "u-1", assistant: "cinatra" }]);
      expect(lastWords(thread)).toEqual(["text of m-2"]);
      expect(await store.lanesToLookAt()).not.toContainEqual({ threadId: thread, place: PLACE });

      // With the right back, "Send now" asks again.
      if (over.org === null) return;
      await db.query(RIGHTS);
      if (over.org === "org-2") return;
      await change(thread, "m-3", { kind: "send-now" });
      await look(thread);
      await settled(thread);
      expect(of(thread).at(-1)).toMatchObject({ user: "u-2", assistant: over.assistant ?? "cinatra" });
      expect(await waits(thread)).toEqual(["m-1 refused"]);
    });

    it("refuses the message of a person who left the organization, also in a conversation of the same person", async () => {
      const thread = await conversation({ ownerUserId: "u-2" });
      await add(thread, "m-1", { user: "u-2" });
      await db.query(`DELETE FROM member WHERE "userId" = 'u-2' AND "organizationId" = 'org-1'`);
      await look(thread);
      expect(await waits(thread)).toEqual(["m-1 refused"]);
      expect(of(thread)).toEqual([]);
    });

    it("refuses the message of a person in the conversation of another one, unless it is an administrator today", async () => {
      const thread = await conversation({ ownerUserId: "u-1" });
      await add(thread, "m-1", { user: "u-2" });
      await db.query(`UPDATE "user" SET role = 'admin' WHERE id = 'u-2'`);
      await look(thread);
      await settled(thread);
      expect(of(thread)).toMatchObject([{ user: "u-2", role: "platform_admin" }]);
      await add(thread, "m-2", { user: "u-2" });
      await db.query(`UPDATE "user" SET role = 'user' WHERE id = 'u-2'`);
      await change(thread, "m-2", { kind: "send-now" });
      await look(thread);
      // The order is over, so the message can be changed again.
      expect(await lane(thread)).toMatchObject({ sendNext: null, messages: [{ id: "m-2", refused: true }] });
      expect(of(thread)).toHaveLength(1);
    });

    it("refuses nobody when the database does not reply, and looks again", async () => {
      const thread = await ofTheTeam();
      await add(thread, "m-1", { assistant: "writer" });
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      for (const table of ["member", `cinatra."assistant_handles"`, `cinatra."assistant_audience"`, "assistant_config"]) {
        const [schema, name] = table.includes(".") ? table.split(".") : ["public", table];
        const [away, back] = name === "assistant_config"
          ? [`ALTER TABLE cinatra.agent_templates RENAME COLUMN ${name} TO gone`, `ALTER TABLE cinatra.agent_templates RENAME COLUMN gone TO ${name}`]
          : [`ALTER TABLE ${schema}.${name} RENAME TO gone`, `ALTER TABLE ${schema}.gone RENAME TO ${name}`];
        await db.query(away);
        said.mockClear();
        await look(thread);
        await db.query(back);
        expect(await waits(thread), table).toEqual(["m-1"]);
        expect(await lane(thread), table).toMatchObject({ hold: null });
        expect(said, table).toHaveBeenCalled();
      }
      expect(await store.lanesToLookAt()).toContainEqual({ threadId: thread, place: PLACE });
      await look(thread);
      await settled(thread);
      expect(of(thread)).toMatchObject([{ assistant: "writer", user: "u-1" }]);
    });
  });

  it("keeps all of them when no provider is there, or the settings of the assistant are broken", async () => {
    const thread = await conversation();
    await add(thread, "m-1");
    await add(thread, "m-2");
    await change(thread, "m-2", { kind: "send-now" });
    fake.unavailable = async () => "no provider";
    await look(thread);
    expect(await lane(thread)).toMatchObject({ hold: "error", sendNext: null });
    expect(await waits(thread)).toEqual(["m-1", "m-2"]);
    fake.unavailable = async () => null;
    // Nothing goes on by itself, but the person can.
    expect(await store.lanesToLookAt()).not.toContainEqual({ threadId: thread, place: PLACE });
    await change(thread, "m-1", { kind: "send-now" });
    await look(thread);
    await settled(thread);
    expect(lastWords(thread)).toEqual(["text of m-1"]);

    const other = await conversation();
    await add(other, "m-1", { assistant: "writer" });
    await db.query(`UPDATE cinatra.agent_templates SET assistant_config = '{"skillBundle": 7}' WHERE id = 'tpl-1'`);
    try {
      await look(other);
    } finally {
      await db.query(`UPDATE cinatra.agent_templates SET assistant_config = '{"persona":"You are the Writer.","skillBundle":["writing"]}' WHERE id = 'tpl-1'`);
    }
    expect(await lane(other)).toMatchObject({ hold: "error", messages: [{ id: "m-1", refused: false }] });
  });

  it("asks as the person, with the files, whatever the message says that it is", async () => {
    const thread = await conversation();
    const attachments = [1, 2].map((n) => ({ artifactId: `art-${n}`, representationRevisionId: `rep-${n}`, digest: "d", mime: "text/plain", originKind: "upload" }));
    await add(thread, "m-1", { content: { role: "assistant", id: "another", attachments, runId: "run-x" } });
    await look(thread);
    await settled(thread);
    expect(of(thread)).toMatchObject([{ words: ["text of m-1"], files: 2 }]);
    expect(await shown(thread)).toEqual(["text of m-1", "[re text of m-1]"]);
  });

  describe("in a server that lives", () => {
    it("sends once when twenty looks come at the same moment", async () => {
      const thread = await conversation();
      await add(thread, "m-1");
      await add(thread, "m-2");
      await Promise.all(Array.from({ length: 20 }, () => look(thread)));
      await settled(thread);
      expect(of(thread).map(({ words }) => words)).toEqual([["text of m-1", "text of m-2"]]);
      expect(await shown(thread)).toEqual(["text of m-1", "text of m-2", "[re text of m-2]"]);
    });

    it("finds by its timer what a server from before leaves, and what a closed page leaves", async () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const [ofOldServer, ofClosedPage] = [await conversation(), await conversation()];
      // A server from before knows the answer, and not the messages.
      const old = await answers.claimAnswer({
        threadId: ofOldServer, assistantUserId: null, messageId: "a-1", promptMessageId: "q-1", slot: answers.CONVERSATION_SLOT,
      });
      if (old.kind !== "started") throw new Error("expected a new answer");
      await add(ofOldServer, "m-1", { behind: "a-1" });
      await add(ofClosedPage, "m-1");
      await change(ofClosedPage, "m-1", { kind: "edit" });
      const end = new AbortController();
      // One round that fails is not the last one.
      await db.query(`ALTER TABLE ${LANES} RENAME TO gone`);
      watch.watchWaitingMessages(end.signal);
      deaf();
      try {
        await vi.waitFor(() => expect(said).toHaveBeenCalled(), { timeout: 9_000 }).finally(() => db.query(`ALTER TABLE cinatra.gone RENAME TO assistant_waiting_lanes`));
        said.mockClear();
        await answers.endAnswer({ runId: old.runId, reason: "done", content: { content: "old" } });
        await vi.waitFor(() => expect(lastWords(ofOldServer)).toEqual(["text of m-1"]), { timeout: 9_000 });
        expect(of(ofClosedPage)).toEqual([]);
        await db.query(`UPDATE cinatra."assistant_waiting_messages" SET editing_until = now() WHERE thread_id = $1`, [ofClosedPage]);
        await vi.waitFor(() => expect(lastWords(ofClosedPage)).toEqual(["text of m-1"]), { timeout: 9_000 });
      } finally {
        end.abort();
      }
      await settled(ofOldServer);
      await settled(ofClosedPage);
      expect(said).not.toHaveBeenCalled();
    });

    it.each(["a provider that does not reply", "a connection to Postgres that went silent"])("goes on with the others when a look does not come back: %s", async (what) => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      let reply = (): void => postgres.speak();
      let hangs = () => postgres.silent() === 1;
      if (what.includes("Postgres")) postgres.silence(/from "member"/i);
      else {
        let calls = 0;
        hangs = () => calls > 0;
        const replied = new Promise<null>((resolve) => { reply = () => resolve(null); });
        fake.unavailable = () => ((calls += 1) === 1 ? replied : Promise.resolve(null));
      }
      const [hanging, other] = [await conversation(), await conversation()];
      await add(hanging, "m-1");
      const end = new AbortController();
      watch.watchWaitingMessages(end.signal);
      deaf();
      try {
        await vi.waitFor(() => expect(hangs()).toBe(true), { timeout: 9_000 });
        await add(other, "m-1");
        await vi.waitFor(() => expect(lastWords(other)).toEqual(["text of m-1"]), { timeout: 16_000, interval: 200 });
        // Nobody has to help with Postgres: the limit of the pool ends the read.
        if (!what.includes("Postgres")) expect(of(hanging)).toEqual([]);
        const named = () => said.mock.calls.map((words) => words.join(" ")).filter((line) => line.includes(`${hanging} has not come back`));
        await vi.waitFor(() => expect(named()).toHaveLength(1), { timeout: 9_000 });
        // It comes back late, and nothing is lost or sent twice.
        if (!what.includes("Postgres")) reply();
        await vi.waitFor(() => expect(lastWords(hanging)).toEqual(["text of m-1"]), { timeout: 9_000 });
      } finally {
        end.abort();
        reply();
      }
      for (const thread of [hanging, other]) {
        await settled(thread);
        expect(await shown(thread)).toEqual(["text of m-1", "[re text of m-1]"]);
      }
    });

    it.each<[string, { silent: RegExp; cut?: RegExp; assistant?: string; lanes?: number; most: number; of?: () => Pool }]>([
      ["the person", { silent: /from "member"/i, most: 2 }],
      ["the projects of the person, one of two broken", { silent: /from public\."teamMember" tm\s+where tm\."userId" = /i, cut: /from public\.member m\s+where m\."userId" = /i, most: 4 }],
      // It keeps one. The rights before it are read with two at a time.
      ["the chosen assistant", { silent: /select "handle".* from [^ ]*"assistant_handles"/i, assistant: "writer", most: 4 }],
      ["the assistants of the person, three at once", { silent: /from [^ ]*"assistant_(tag_alias|audience|pause)"/i, assistant: "writer", most: 6 }],
      ["these assistants for one message, one of three broken", { silent: /from [^ ]*"assistant_(tag_alias|audience)"/i, cut: /from [^ ]*"assistant_pause"/i, assistant: "writer", lanes: 1, most: 3 }],
      // These two have a pool of their own.
      ["the rights in projects", { silent: /"project_access" pa/i, most: 2, of: () => projects }],
      ["the settings of an assistant", { silent: /"assistant_config" from/i, assistant: "writer", most: 2, of: () => agents }],
    ])("leaves connections to the pages when Postgres is silent at the read of %s, and sends all when it is well", async (_what, { silent, cut, assistant, lanes = 12, most, of: asks = () => pool }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const threads = await Promise.all(Array.from({ length: lanes }, () => conversation()));
      for (const thread of threads) await add(thread, "m-1", { assistant: assistant ?? null });
      let kept = 0;
      // As the timer: not again at a conversation whose look has not come back.
      const open = new Map<string, Promise<unknown>>();
      postgres.silence(silent, true);
      postgres.cut(cut ?? null);
      try {
        for (const end = performance.now() + 2.5 * LIMIT_MS; performance.now() < end; await delay(500)) {
          for (const thread of threads) if (!open.has(thread)) open.set(thread, look(thread).finally(() => open.delete(thread)));
          await delay(100);
          kept = Math.max(kept, asks().totalCount - asks().idleCount);
          // Somebody signs in.
          const page = pool.query("SELECT 1 AS here").then(({ rows }) => rows);
          expect(await Promise.race([page, delay(2_000, "no connection")])).toEqual([{ here: 1 }]);
        }
      } finally {
        postgres.well();
      }
      expect(kept, "connections that the looks keep").toBeLessThanOrEqual(most);
      expect(kept).toBeGreaterThan(0);
      // The silent connections never speak again. All is sent, and nothing twice.
      await Promise.all(open.values());
      for (const thread of threads) {
        await vi.waitFor(async () => { await look(thread); expect(of(thread)).toHaveLength(1); }, { timeout: 2 * LIMIT_MS });
        await settled(thread);
        expect(await shown(thread)).toEqual(["text of m-1", "[re text of m-1]"]);
      }
      expect(pool.waitingCount).toBe(0);
    });

    it.each(["gone", "silent"])("keeps each message once when Redis is %s while they are sent", async (how) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      hear();
      const thread = await ofTheTeam();
      await add(thread, "m-1");
      await add(thread, "m-2", { user: "u-2" });
      fake.unavailable = async () => {
        if (how === "gone") redis.away(true); else redis.silence(/xadd/i);
        return null;
      };
      try {
        await look(thread);
        // They are in the conversation, their answer ends with an error, and the others wait.
        await vi.waitFor(async () => expect(await lane(thread)).toMatchObject({ hold: "error", place: "free", failed: true }), { timeout: 40_000, interval: 200 });
        expect(await waits(thread)).toEqual(["m-2"]);
        expect((await shown(thread))[0]).toBe("text of m-1");
        expect(await store.lanesToLookAt()).not.toContainEqual({ threadId: thread, place: PLACE });
      } finally {
        fake.unavailable = async () => null;
        redis.away(false);
        redis.speak();
      }
      await look(thread);
      expect(await waits(thread)).toEqual(["m-2"]);
      // The person goes on, and Redis is there again.
      await add(thread, "m-3", { user: "u-2" });
      await look(thread);
      await vi.waitFor(async () => expect(await waits(thread)).toEqual([]), { timeout: 20_000 });
      await settled(thread);
      const words = await shown(thread);
      for (const id of ["m-1", "m-2", "m-3"]) expect(words.filter((one) => one === `text of ${id}`)).toHaveLength(1);
      expect(words.at(-1)).toBe("[re text of m-3]");
      expect(of(thread).length).toBeLessThanOrEqual(2);
    });

    it("answers while four jobs block the worker, and a fifth one waits", async () => {
      const { BACKGROUND_JOB_NAMES, enqueueBackgroundJob, ensureBackgroundJobRuntime } = await import("@/lib/background-jobs");
      let release = (): void => {};
      jobs.until = new Promise<void>((resolve) => { release = resolve; });
      const thread = await conversation();
      const { queue, worker } = await ensureBackgroundJobRuntime();
      try {
        const [name] = Object.values(BACKGROUND_JOB_NAMES);
        for (let n = 0; n < 5; n += 1) await enqueueBackgroundJob(name!, {}, { inheritActorContext: false });
        await vi.waitFor(() => expect(jobs.running).toBe(4), { timeout: 10_000 });
        await add(thread, "m-1");
        await look(thread);
        await settled(thread);
        expect(await shown(thread)).toEqual(["text of m-1", "[re text of m-1]"]);
        expect([jobs.running, await queue.getWaitingCount()]).toEqual([4, 1]);
      } finally {
        release();
        await worker?.close();
        await queue.obliterate({ force: true });
        await queue.close();
      }
    });
  });
});
