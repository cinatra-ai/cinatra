/**
 * cinatra#7965: what a person does with the messages that wait, through the real routes, on a
 * real Postgres and a real Redis with the whole schema of the product.
 *
 * The routes, the rights, the store, the cards, the look and the run of an answer are the real
 * ones. Stand-ins are the sign-in, the home of the conversation, and the assistant, which
 * writes down what it is asked and under whose name.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Turn = {
  messages: { role: string; content: string }[]; userId: string; sessionOrgId: string | null; sessionId: string;
  boundCard?: unknown; send: (event: string, data: unknown) => void; stopSignal: AbortSignal;
};
const fake = vi.hoisted(() => ({
  session: null as unknown,
  asked: [] as { thread: string; user: string; org: string | null; words: string[]; card: boolean }[],
  answer: (async () => {}) as (words: string) => Promise<void>,
}));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getAuthSession: async () => fake.session,
  requireActorContext: async () => ({ principalType: "HumanUser", principalId: "of the session", teamIds: [] }),
}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: async () => ({ ok: true, container: { assistantPackage: null, instanceId: null } }),
}));
vi.mock("@/app/api/chat/runner", () => ({
  describeLlmRuntimeUnavailability: async () => null,
  runChatTurn: async (turn: Turn) => {
    const words = turn.messages.map(({ role, content }) => (role === "assistant" ? `[${content}]` : content));
    fake.asked.push({ thread: turn.sessionId, user: turn.userId, org: turn.sessionOrgId, words, card: turn.boundCard !== undefined });
    const stopped = new Promise((resolve) => turn.stopSignal.addEventListener("abort", resolve, { once: true }));
    await Promise.race([fake.answer(words.at(-1)!), stopped]);
    turn.send("text", { content: `re ${words.at(-1)}` });
    turn.send("done", {});
  },
}));

const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const NAME = `t7965_actions_${process.pid}`;
const PLACE = "conversation";
const TURNS = `cinatra."assistant_turns"`;

const ROWS = `
  INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "userType", role) VALUES
    ('u-1', 'A', 'a@example.test', true, now(), now(), 'human', 'user'),
    ('u-2', 'B', 'b@example.test', true, now(), now(), 'human', 'user');
  INSERT INTO organization (id, name, slug, "createdAt") VALUES ('org-1', 'O', 'o', now()), ('org-2', 'R', 'r', now());
  INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES
    ('m-1', 'org-1', 'u-1', 'member', now()), ('m-2', 'org-1', 'u-2', 'member', now()), ('m-3', 'org-2', 'u-2', 'member', now());
  INSERT INTO team (id, name, slug, "organizationId", "createdAt") VALUES ('team-1', 'T', 't', 'org-1', now());
  INSERT INTO "teamMember" (id, "teamId", "userId", "createdAt") VALUES ('tm-1', 'team-1', 'u-1', now()), ('tm-2', 'team-1', 'u-2', now());
  INSERT INTO cinatra.agent_templates (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, org_id, creator_id)
    VALUES ('tpl-1', 'Agent', '', '{}', '{}', '{}', '@example/agent', 'org-1', 'u-1');`;

let admin: Client;
let db: Client;
let store: typeof import("@/lib/assistant-waiting-store");
let runs: typeof import("@/lib/assistant-runtime/answer-run");
let read: typeof import("@/lib/assistant-thread-store").reconstructThreadPayload;
let chat: (request: Request) => Promise<Response>;
type Handler = (request: Request, context: { params: Promise<{ threadId: string; messageId: string }> }) => Promise<Response>;
let routes: { all: Record<string, Handler>; one: Record<string, Handler>; send: Record<string, Handler>; stop: Record<string, Handler> };

const signIn = (id: string, org: string | null = "org-1") => {
  fake.session = { user: { id, role: "user" }, session: { activeOrganizationId: org } };
};
const request = (method: string, path: string, body?: unknown) =>
  new Request(`https://app.test/api/assistants/${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** The status, and the code when there is one. */
async function call(route: keyof typeof routes, method: string, threadId: string, messageId = "", body?: unknown, query = ""): Promise<string> {
  const handler = routes[route]?.[method];
  expect(handler, `${method} of ${route} exists`).toBeTypeOf("function");
  const response = await handler!(request(method, `threads/${threadId}/x${query}`, body), { params: Promise.resolve({ threadId, messageId }) });
  const said = response.status === 204 ? {} : ((await response.json()) as { code?: string; result?: string });
  return [response.status, said.code ?? said.result].filter(Boolean).join(" ");
}
const add = (threadId: string, id: string, behind?: string, more: object = {}) =>
  call("all", "POST", threadId, "", { message: { id, content: `text of ${id}` }, ...(behind ? { behind } : {}), ...more });
/** The page sees `answer` running. */
const sendNow = (threadId: string, id: string, answer: string | null = "a-1") => call("send", "POST", threadId, id, { answer });
const patch = (threadId: string, id: string, body: object) => call("one", "PATCH", threadId, id, body);
const stop = (threadId: string, answer: string) => call("stop", "POST", threadId, "", { answer });

type Seen = { hold: string | null; messages: { message: { id: string; content: string }; askedByUserId: string; beingEdited: boolean; refused: boolean; next: boolean }[] };
async function seen(threadId: string): Promise<Seen> {
  const response = await routes.all.GET!(request("GET", "x"), { params: Promise.resolve({ threadId, messageId: "" }) });
  expect(response.status).toBe(200);
  return (await response.json()) as Seen;
}
/** What the page sees: why they wait, and which. */
const waits = async (threadId: string) => {
  const { hold, messages } = await seen(threadId);
  return [hold ?? "free", ...messages.map(({ message, refused }) => (refused ? `${message.id} refused` : message.id))].join(" ");
};
const soon = (threadId: string, what: string) => vi.waitFor(async () => expect(await waits(threadId)).toBe(what), { timeout: 8_000 });
/** The last words of each question, without those of `question`. */
const answered = (threadId: string) => fake.asked.filter(({ thread }) => thread === threadId).map(({ words }) => words.at(-1));
const look = async (threadId: string) =>
  (await import("@/lib/assistant-runtime/waiting-messages")).lookAtWaiting({ threadId, place: PLACE });
/** At each end of an answer, as the server from its start on, without the timer. */
const serverLooks = async () => (await import("@/lib/assistant-runtime/watch-waiting-messages")).watchWaitingMessages(AbortSignal.abort());
/** The assistant is asked a moment after the messages have gone. */
const begun = (threadId: string) => vi.waitFor(() => expect(answered(threadId)).not.toEqual([]), { timeout: 8_000 });
const quiet = (threadId: string) => vi.waitFor(async () =>
  expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1 AND status = 'running'`, [threadId])).rows).toEqual([]), { timeout: 8_000 });
const shown = (threadId: string) => ((read(threadId)?.messages ?? []) as { role: string; content: string }[])
  .map(({ role, content }) => (role === "assistant" ? `[${content}]` : content));

async function conversation(owner: "u-1" | "the team" = "u-1", several = false): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO cinatra."assistant_threads" (id, owner_user_id, team_id, origin, scalars) VALUES ($1, $2, $3, 'legacy-chat', $4)`,
    [id, owner === "u-1" ? owner : null, owner === "u-1" ? null : "team-1", several ? { slackMode: true } : null]);
  return id;
}
/** The page writes a message down, before it asks. */
const save = (threadId: string, id: string, n: number, content = `text of ${id}`) => db.query(
  `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal) VALUES ($1, $2, 'user', 'completed', $3, $4) ON CONFLICT DO NOTHING`,
  [`legacy:${threadId.length}:${threadId}:${id}`, threadId, JSON.stringify({ id, role: "user", content }), n],
);
/** The page saves its whole list, with the statements of the application. */
async function pageSaves(threadId: string, ...ids: string[]) {
  const { buildAssistantThreadMirrorQueries } = await import("@/lib/project-inheritance");
  const messages = [{ id: "q-1", role: "user", content: "question 1" }, ...ids.map((id) => ({ id, role: "user", content: `text of ${id}` }))];
  // Two pages can save at once, and each needs a transaction of its own.
  const page = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await page.connect();
  try {
    await page.query("BEGIN");
    for (const { text, values } of buildAssistantThreadMirrorQueries({
      schemaName: "cinatra", explicitMirrorOrgId: "org-1", actorUserId: "u-1", thread: { id: threadId, title: "T", ownerUserId: "u-1", messages },
    })) await page.query(text, values);
    await page.query("COMMIT");
  } finally {
    await page.end();
  }
}
/** A question whose answer runs until the test ends it. */
async function question(threadId: string, n = 1) {
  await save(threadId, `q-${n}`, n, `question ${n}`);
  let end: (how: string) => void = () => {};
  const until = new Promise<string>((resolve) => { end = resolve; });
  const answer = await runs.startAnswer({
    threadId, assistantUserId: null, messageId: `a-${n}`, promptMessageId: `q-${n}`,
    produce: async (send, signal) => {
      send("text", { content: `answer ${n}` });
      const how = await Promise.race([until, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      if (how === "error") throw new Error("the provider failed");
      send("done", {});
    },
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  return { end: async (how = "well") => { end(how); await answer.ended; } };
}
/** A new message at the ordinary endpoint, as the page sends it: saved, and then asked. */
async function ask(threadId: string, id: string, over: { text?: string; card?: object; answer?: object; role?: string } = {}): Promise<string> {
  const text = over.text ?? `text of ${id}`;
  await save(threadId, id, 90, text);
  const response = await chat(request("POST", "chat", {
    threadId, messages: [{ role: "user", content: "before" }, { role: over.role ?? "user", content: text }],
    answer: { messageId: `re-${id}`, promptMessageId: id, takeWaiting: true, ...over.answer },
    ...(over.card ? { boundCard: over.card } : {}),
  }));
  const body = await response.text();
  return response.headers.get("content-type") === "text/event-stream" ? `${response.status} answered` : `${response.status} ${(JSON.parse(body) as { result?: string; code?: string }).result ?? body}`;
}
/** An agent of A that asks something since `ago` seconds. */
async function agentAsks(ago = 30) {
  const runId = `run-${randomUUID()}`;
  await db.query(`INSERT INTO cinatra."agent_runs" (id, template_id, org_id, run_by, status, input_params, created_at)
    VALUES ($1, 'tpl-1', 'org-1', 'u-1', 'pending_input', '{}', now() - $2 * interval '1 second')`, [runId, ago]);
  return { runId, decide: () => db.query(`UPDATE cinatra."agent_runs" SET status = 'running' WHERE id = $1`, [runId]) };
}
/** An answer from before shows the card of this run. */
const showed = (threadId: string, runId: string, ago = 20, question = "q-0") => db.query(
  `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, end_reason, message_id, prompt_message_id, answer_slot, content, created_at)
   VALUES ($1, $2, $1, 'assistant', 'completed', 'done', $1, $5, 'conversation', $3, now() - $4 * interval '1 second')`,
  [randomUUID(), threadId, JSON.stringify({
    format: "assistant-turn-v1", content: "", dataPartSlots: [null], dataParts: [{ kind: "agent_run", toolCallId: "c-1", runId }],
    parts: [{ type: "tool_call", id: "c-1", name: "agent_run" }, { type: "tool_result", id: "c-1", name: "agent_run" }],
  }), ago, question],
);

describe.skipIf(!RUN)("what a person does with the messages that wait", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: process.env.SUPABASE_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const own = new URL(process.env.SUPABASE_DB_URL!);
    own.pathname = `/${NAME}`;
    vi.stubEnv("SUPABASE_DB_URL", own.href);
    vi.stubEnv("SUPABASE_SCHEMA", "cinatra");
    // The whole schema in one call needs longer than one question of the tests.
    vi.stubEnv("POSTGRES_SYNC_TIMEOUT_MS", "120000");
    execFileSync(process.execPath, ["scripts/better-auth-migrate.mts"], { env: process.env, stdio: "pipe" });
    (await import("@/lib/outside-requests")).keepStartOfServer();
    (await import("@/lib/postgres-schema-init")).ensurePostgresSchema();
    db = new Client({ connectionString: own.href });
    await db.connect();
    await db.query(ROWS);
    store = await import("@/lib/assistant-waiting-store");
    runs = await import("@/lib/assistant-runtime/answer-run");
    read = (await import("@/lib/assistant-thread-store")).reconstructThreadPayload;
    const none = () => ({}) as Record<string, Handler>;
    routes = {
      all: await import("@/app/api/assistants/threads/[threadId]/waiting/route").catch(none) as Record<string, Handler>,
      one: await import("@/app/api/assistants/threads/[threadId]/waiting/[messageId]/route").catch(none) as Record<string, Handler>,
      send: await import("@/app/api/assistants/threads/[threadId]/waiting/[messageId]/send/route").catch(none) as Record<string, Handler>,
      stop: await import("@/app/api/assistants/threads/[threadId]/stop/route") as unknown as Record<string, Handler>,
    };
    chat = (await import("@/app/api/assistants/chat/route")).POST;
    await serverLooks();
  }, 240_000);
  afterAll(async () => {
    await db?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin.end();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    signIn("u-1");
    fake.asked.length = 0;
    fake.answer = async () => {};
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await serverLooks();
  });

  it("stores three messages while an answer runs, shows them in order, and sends them after it", async () => {
    const thread = await conversation();
    const first = await question(thread);
    for (const id of ["m-1", "m-2", "m-3"]) expect(await add(thread, id, "a-1")).toBe("202 added");
    expect(await seen(thread)).toEqual({
      hold: null,
      messages: ["m-1", "m-2", "m-3"].map((id) => ({
        message: { id, role: "user", content: `text of ${id}` }, askedByUserId: "u-1", assistant: null, beingEdited: false, refused: false, next: false,
      })),
    });
    await first.end();
    await soon(thread, "free");
    await quiet(thread);
    expect(fake.asked).toEqual([{ thread, user: "u-1", org: "org-1", words: ["question 1", "[answer 1]", "text of m-1", "text of m-2", "text of m-3"], card: false }]);
    expect(shown(thread).at(-1)).toBe("[re text of m-3]");
  });

  it("stores a message once, and never one that was sent or asked already", async () => {
    const thread = await conversation();
    const first = await question(thread);
    expect(await add(thread, "m-1", "a-1")).toBe("202 added");
    expect(await add(thread, "m-1", "a-1")).toBe("202 waits-already");
    // The page has asked this one itself, and did not hear that it got through.
    expect(await add(thread, "q-1", "a-1")).toBe("202 sent-already");
    expect(await waits(thread)).toBe("free m-1");
    await first.end();
    await soon(thread, "free");
    await quiet(thread);
    expect(await add(thread, "m-1", "a-1")).toBe("202 sent-already");
    expect(shown(thread)).toEqual(["question 1", "[answer 1]", "text of m-1", "[re text of m-1]"]);
  });

  it("stores a question whose answer was taken away, because the person asks it again", async () => {
    const thread = await conversation();
    const first = await question(thread);
    await first.end();
    await db.query(`UPDATE ${TURNS} SET superseded_at = now() WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]);
    const second = await question(thread, 2);
    expect(await add(thread, "q-1", "a-2")).toBe("202 added");
    expect(await call("one", "DELETE", thread, "q-1")).toBe("204");
    await second.end();
  });

  it.each(["while the answer runs", "after it, when the server has not looked yet"])("waits with the others at an open card, added %s and without the name of an answer", async (when) => {
    const thread = await conversation();
    // The person saw this card before, and it holds nothing.
    await save(thread, "q-before", 0);
    await showed(thread, (await agentAsks()).runId, 25, "q-before");
    const first = await question(thread);
    await add(thread, "m-1", "a-1");
    const card = await agentAsks(0);
    await showed(thread, card.runId);
    runs.onAnswerEnded(() => {});
    if (when.startsWith("after")) await first.end();
    expect(await add(thread, "m-2")).toBe("202 added");
    await first.end();
    await look(thread);
    await soon(thread, "card m-1 m-2");
    await card.decide();
    await look(thread);
    await soon(thread, "free");
    await quiet(thread);
    expect(answered(thread)).toEqual(["text of m-2"]);
  });

  describe("a new message at the ordinary endpoint", () => {
    it.each([
      ["a stop", async (thread: string, first: Awaited<ReturnType<typeof question>>) => { await stop(thread, "a-1"); await first.end(); }, "stopped"],
      ["an error", async (_: string, first: Awaited<ReturnType<typeof question>>) => first.end("error"), "error"],
    ] as const)("takes the ones along that wait after %s, in one answer", async (_name, end, hold) => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await add(thread, "m-2", "a-1");
      await end(thread, first);
      await soon(thread, `${hold} m-1 m-2`);
      expect(await ask(thread, "m-3")).toBe("202 added");
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked.map(({ words }) => words.slice(-3))).toEqual([["text of m-1", "text of m-2", "text of m-3"]]);
      // The page asks again, because it did not hear the reply.
      expect(await ask(thread, "m-3")).toBe("202 sent-already");
      expect(shown(thread)).toEqual(["question 1", "[answer 1]", "text of m-1", "text of m-2", "text of m-3", "[re text of m-3]"]);
      expect(fake.asked).toHaveLength(1);
    });

    it("goes behind them also when no look has stored yet that the person has to go on, and a card is open", async () => {
      const ends = {
        "a stop": async (thread: string, first: Awaited<ReturnType<typeof question>>) => { await stop(thread, "a-1"); await first.end(); },
        "an error": async (_: string, first: Awaited<ReturnType<typeof question>>) => first.end("error"),
        "a server that is gone": (thread: string) => db.query(`UPDATE ${TURNS} SET lease_expires_at = now() - interval '1 second' WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]),
        "a question without an answer": async (thread: string, first: Awaited<ReturnType<typeof question>>) => {
          await first.end();
          await db.query(`UPDATE cinatra."assistant_waiting_lanes" SET behind = 'a-never', look_after = now() - interval '1 second' WHERE thread_id = $1`, [thread]);
        },
      };
      runs.onAnswerEnded(() => {});
      for (const [name, end] of Object.entries(ends)) for (const [road, write] of [["chat", ask], ["waiting", add]] as const) {
        const thread = await conversation();
        const first = await question(thread);
        await add(thread, "m-1", "a-1");
        await showed(thread, (await agentAsks(0)).runId);
        await end(thread, first);
        expect(await write(thread, "m-2"), `${name}, ${road}`).toBe("202 added");
        await soon(thread, "free");
        await quiet(thread);
        expect(answered(thread), `${name}, ${road}`).toEqual(["text of m-2"]);
        await first.end();
      }
    });

    it("is answered once when it is sent twice at the same moment", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await first.end("error");
      await soon(thread, "error m-1");
      // The second request asks whether the message is known, and is slow after that.
      let go: () => void = () => {};
      const before = store.waitedBefore;
      const slow = vi.spyOn(store, "waitedBefore").mockImplementationOnce(async (...about) => {
        const known = await before(...about);
        await new Promise<void>((resolve) => { go = resolve; });
        return known;
      });
      const second = ask(thread, "m-2");
      await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
      expect(await ask(thread, "m-2")).toBe("202 added");
      await soon(thread, "free");
      await quiet(thread);
      go();
      expect(await second).toBe("202 sent-already");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-2"]);
    });

    it("takes them along when the question before them got no answer", async () => {
      const thread = await conversation();
      await add(thread, "m-1", "a-never");
      await db.query(`UPDATE cinatra."assistant_waiting_lanes" SET look_after = now() - interval '1 second' WHERE thread_id = $1`, [thread]);
      await look(thread);
      expect(await waits(thread)).toBe("unanswered m-1");
      expect(await ask(thread, "m-2")).toBe("202 added");
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked.map(({ words }) => words)).toEqual([["text of m-1", "text of m-2"]]);
    });

    it("is answered alone and at once when nothing waits", async () => {
      const thread = await conversation();
      expect(await ask(thread, "m-1")).toBe("200 answered");
      expect(fake.asked).toMatchObject([{ words: ["before", "text of m-1"], card: false }]);
    });

    it("is answered alone at an open card, and the others go on waiting for the card", async () => {
      const thread = await conversation();
      const card = await agentAsks(-1); // It came while the answer ran.
      await showed(thread, card.runId);
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await first.end();
      await soon(thread, "card m-1");
      expect(await ask(thread, "m-2")).toBe("200 answered");
      await quiet(thread);
      expect(await waits(thread)).toBe("card m-1");
      await card.decide();
      await look(thread);
      expect(await waits(thread)).toBe("free");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-2", "text of m-1"]);
    });

    it("is answered alone when it is the answer to a card, and the others stay", async () => {
      const refs = await import("@/lib/lifecycle/lifecycle-card-ref");
      const thread = await conversation();
      const card = await agentAsks();
      await db.query(`UPDATE cinatra."agent_runs" SET status = 'pending_approval' WHERE id = $1`, [card.runId]);
      await db.query(`INSERT INTO cinatra."artifact_review_gates" (id, run_id, org_id, review_task_id, status, pinned_targets)
        VALUES ($1, $1, 'org-1', $1, 'pending', '[]')`, [card.runId]);
      await showed(thread, card.runId);
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await stop(thread, "a-1");
      await first.end();
      await soon(thread, "stopped m-1");
      const ref = refs.encodeLifecycleGateRef({ runId: card.runId, reviewTaskId: card.runId })!;
      for (const [id, text] of [["m-2", "please continue"], ["m-3", "reject it"]] as const) {
        expect(await ask(thread, id, { card: { refs: [ref], screenRunIds: [] }, text }), text).toBe("200 answered");
        await quiet(thread);
      }
      expect(fake.asked).toMatchObject([{ card: true }, { card: true }]);
      expect(await waits(thread)).toBe("stopped m-1");
    });

    it("does not open the way for the others past a card that came before its own answer", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      const card = await agentAsks(0);
      await showed(thread, card.runId);
      // The server has not looked yet when the person writes at the card, and then once more.
      runs.onAnswerEnded(() => {});
      await first.end();
      const second = await question(thread, 2);
      await add(thread, "m-2", "a-2");
      await serverLooks();
      await second.end();
      await soon(thread, "card m-1 m-2");
      await card.decide();
      await look(thread);
      await soon(thread, "free");
      await quiet(thread);
    });

    it("goes behind them with an old card on the screen when it is not the answer to that card", async () => {
      const thread = await conversation();
      const card = await agentAsks();
      await showed(thread, card.runId);
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await stop(thread, "a-1");
      await first.end();
      await soon(thread, "stopped m-1");
      expect(await ask(thread, "m-2", { card: { refs: [], screenRunIds: [card.runId] }, text: "what is the time" })).toBe("202 added");
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked).toMatchObject([{ card: false }]);
    });

    it("goes to the end while a page changes one of them, and all are sent when the change ends", async () => {
      const thread = await conversation();
      // The person saw this card before the first of them was written.
      await showed(thread, (await agentAsks()).runId);
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      expect(await patch(thread, "m-1", { editing: "begin", page: "p-1" })).toBe("204");
      await first.end();
      expect(await ask(thread, "m-2")).toBe("202 added");
      expect(await waits(thread)).toBe("free m-1 m-2");
      expect(await patch(thread, "m-1", { text: "new words", page: "p-1" })).toBe("204");
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked.map(({ words }) => words.slice(-2))).toEqual([["new words", "text of m-2"]]);
    });

    it("is answered alone when the server refused all that wait", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await db.query(`UPDATE cinatra."assistant_waiting_messages" SET refused_at = now() WHERE thread_id = $1`, [thread]);
      await first.end();
      expect(await ask(thread, "m-2")).toBe("200 answered");
      await quiet(thread);
      expect(await waits(thread)).toBe("free m-1 refused");
    });

    it("is answered after those of another person, and each one with the rights of its writer", async () => {
      const thread = await conversation("the team");
      const first = await question(thread);
      signIn("u-2");
      expect(await add(thread, "m-1", "a-1")).toBe("202 added");
      await stop(thread, "a-1");
      await first.end();
      await soon(thread, "stopped m-1");
      signIn("u-1");
      expect(await ask(thread, "m-2")).toBe("202 added");
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked.map(({ user, words }) => [user, words.at(-1)])).toEqual([["u-2", "text of m-1"], ["u-1", "text of m-2"]]);
    });

    it.each([
      ["a form was saved, and nothing was written", { role: "assistant" }],
      ["several assistants answer by now", {}],
      ["the page does not name it", { answer: { promptMessageId: null } }],
    ])("takes nothing along when %s", async (name, over) => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await first.end("error");
      await soon(thread, "error m-1");
      if (name.startsWith("several")) await db.query(`UPDATE cinatra."assistant_threads" SET scalars = '{"slackMode": true}' WHERE id = $1`, [thread]);
      expect(await ask(thread, "m-2", over)).toBe("200 answered");
      await quiet(thread);
      expect(await waits(thread)).toBe("error m-1");
    });

    it("is no new message when a question is asked again: it is answered, and the others wait", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      let fail: (error: Error) => void = () => {};
      fake.answer = () => new Promise((_, reject) => { fail = reject; });
      await first.end();
      await soon(thread, "free");
      await begun(thread);
      const { rows: [failed] } = await db.query(`SELECT message_id FROM ${TURNS} WHERE thread_id = $1 AND prompt_message_id = 'm-1'`, [thread]);
      await add(thread, "m-2", failed.message_id);
      fail(new Error("the provider failed"));
      await soon(thread, "error m-2");
      fake.answer = async () => {};
      expect(await ask(thread, "m-1", { answer: { takeWaiting: undefined } })).toBe("200 answered");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-1", "text of m-1"]);
      expect(await waits(thread)).toBe("error m-2");
      expect(await sendNow(thread, "m-2")).toBe("204");
      await soon(thread, "free");
      await quiet(thread);
    });

    it("takes nothing along for a person without an organization", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await first.end("error");
      await soon(thread, "error m-1");
      signIn("u-1", null);
      expect(await ask(thread, "m-2")).toBe("200 answered");
      expect(await waits(thread)).toBe("error m-1");
    });
  });

  describe("send now", () => {
    it("stops the answer that runs and sends the second of three alone; the others follow together", async () => {
      const thread = await conversation();
      await question(thread);
      for (const id of ["m-1", "m-2", "m-3"]) await add(thread, id, "a-1");
      let finish: () => void = () => {};
      fake.answer = (words) => (words === "text of m-2" ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve());
      expect(await sendNow(thread, "m-2")).toBe("204");
      await soon(thread, "free m-1 m-3");
      expect((await db.query(`SELECT end_reason FROM ${TURNS} WHERE thread_id = $1 AND message_id = 'a-1'`, [thread])).rows).toEqual([{ end_reason: "stopped" }]);
      await vi.waitFor(() => expect(answered(thread)).toEqual(["text of m-2"]));
      finish();
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked.map(({ words }) => words.slice(-2))).toEqual([["[answer 1]", "text of m-2"], ["text of m-1", "text of m-3"]]);
    });

    it("sends one that waits after a stop, and the others go on waiting for nobody", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await add(thread, "m-2", "a-1");
      await stop(thread, "a-1");
      await first.end();
      await soon(thread, "stopped m-1 m-2");
      expect(await sendNow(thread, "m-2")).toBe("204");
      await soon(thread, "free");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-2", "text of m-1"]);
    });

    it("stops only the answer that the page names, also when the page asks again later", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      let finish: () => void = () => {};
      fake.answer = (words) => (words === "text of m-1" ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve());
      await first.end();
      await soon(thread, "free");
      await begun(thread);
      await add(thread, "m-2");
      // It did not hear the reply to its first click, and another answer runs by now.
      for (const answer of ["a-1", null]) expect(await sendNow(thread, "m-2", answer)).toBe("204");
      await look(thread);
      expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1 AND stop_requested_at IS NOT NULL`, [thread])).rows).toEqual([]);
      expect(await waits(thread)).toBe("free m-2");
      finish();
      await soon(thread, "free");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-1", "text of m-2"]);
    });

    it("says that a message is being changed, was sent, or does not wait", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await patch(thread, "m-1", { editing: "begin", page: "p-1" });
      expect(await sendNow(thread, "m-1")).toBe("409 being-edited");
      expect(await sendNow(thread, "m-9")).toBe("404");
      // The answer was not stopped for that.
      expect((await db.query(`SELECT 1 FROM ${TURNS} WHERE thread_id = $1 AND stop_requested_at IS NOT NULL`, [thread])).rows).toEqual([]);
      await patch(thread, "m-1", { editing: "leave", page: "p-1" });
      await first.end();
      await soon(thread, "free");
      await quiet(thread);
      expect(await sendNow(thread, "m-1")).toBe("409 already-sent");
    });
  });

  describe("stop", () => {
    it.each(["before", "after"])("holds a message that comes %s it", async (when) => {
      const thread = await conversation();
      const first = await question(thread);
      if (when === "before") await add(thread, "m-1", "a-1");
      expect(await stop(thread, "a-1")).toBe("204");
      if (when === "after") await add(thread, "m-1", "a-1");
      await first.end();
      await soon(thread, "stopped m-1");
      expect(fake.asked).toEqual([]);
      // Without a message there is nothing to say.
      expect(await call("one", "DELETE", thread, "m-1")).toBe("204");
      expect(await waits(thread)).toBe("free");
    });

    it("takes back a send now also when others write at the same moment", async () => {
      for (let n = 0; n < 5; n += 1) {
        const thread = await conversation();
        await question(thread);
        await add(thread, "m-0", "a-1");
        await store.changeWaitingMessage({ threadId: thread, place: PLACE, id: "m-0", page: "", change: { kind: "send-now" } });
        const others = Array.from({ length: 8 }, (_, one) => `m-${one + 1}`);
        await Promise.all([stop(thread, "a-1"), ...others.map((id) => add(thread, id, "a-1"))]);
        await quiet(thread);
        await vi.waitFor(async () => expect(await seen(thread)).toMatchObject({ hold: "stopped" }), { timeout: 8_000 });
        expect((await seen(thread)).messages.map(({ next }) => next)).toEqual(Array(9).fill(false));
      }
      expect(fake.asked).toEqual([]);
    });

    it.each(["message", "run"])("holds them also when the answer had just ended, and the server had not looked yet, by the %s of the answer", async (by) => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      runs.onAnswerEnded(() => {});
      await first.end();
      const { rows: [ended] } = await db.query(`SELECT run_id FROM ${TURNS} WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]);
      expect(await stop(thread, by === "run" ? ended.run_id : "a-1")).toBe("204");
      await serverLooks();
      await look(thread);
      expect(await waits(thread)).toBe("stopped m-1");
      expect(fake.asked).toEqual([]);
    });

    it("holds a message that was on its way when the answer ended and the person stopped it", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await first.end();
      expect(await stop(thread, "a-1")).toBe("204");
      await add(thread, "m-1", "a-1");
      await soon(thread, "stopped m-1");
      expect(fake.asked).toEqual([]);
      // The answer itself stays whole. A new message of the person goes on.
      const { rows } = await db.query(`SELECT end_reason, stop_requested_at FROM ${TURNS} WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]);
      expect(rows).toEqual([{ end_reason: "done", stop_requested_at: null }]);
      await add(thread, "m-2");
      await soon(thread, "free");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-2"]);
    });

    it("changes nothing when they were sent already: the next answer has a stop of its own", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      let finish: () => void = () => {};
      fake.answer = () => new Promise((resolve) => { finish = resolve; });
      await first.end();
      await soon(thread, "free");
      await begun(thread);
      await add(thread, "m-2");
      expect(await stop(thread, "a-1")).toBe("204");
      expect(await waits(thread)).toBe("free m-2");
      fake.answer = async () => {};
      finish();
      await soon(thread, "free");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-1", "text of m-2"]);
    });

    it("changes nothing when it names an answer from before the one that runs", async () => {
      const thread = await conversation();
      const card = await agentAsks(-1);
      await showed(thread, card.runId);
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await first.end();
      await soon(thread, "card m-1");
      let finish: () => void = () => {};
      fake.answer = () => new Promise((resolve) => { finish = resolve; });
      const alone = ask(thread, "m-2");
      await vi.waitFor(() => expect(answered(thread)).toEqual(["text of m-2"]));
      expect(await stop(thread, "a-1")).toBe("204");
      finish();
      expect(await alone).toBe("200 answered");
      await quiet(thread);
      await look(thread);
      expect(await waits(thread)).toBe("card m-1");
      await card.decide();
    });

    it("writes nothing at an answer that still runs", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await store.holdAfterStop({ threadId: thread, answer: "a-1" });
      const { rows } = await db.query(`SELECT status, stop_reason FROM ${TURNS} WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]);
      expect(rows).toEqual([{ status: "running", stop_reason: null }]);
      await first.end();
    });

    it.each(["message", "run"])("takes back a send now, by the %s of the answer that runs", async (by) => {
      const thread = await conversation();
      await question(thread);
      await add(thread, "m-1", "a-1");
      await add(thread, "m-2", "a-1");
      // The order is stored, and the answer has not ended yet.
      await store.changeWaitingMessage({ threadId: thread, place: PLACE, id: "m-2", page: "", change: { kind: "send-now" } });
      expect((await seen(thread)).messages.map(({ next }) => next)).toEqual([false, true]);
      const { rows: [running] } = await db.query(`SELECT run_id FROM ${TURNS} WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]);
      expect(await stop(thread, by === "run" ? running.run_id : "a-1")).toBe("204");
      await quiet(thread);
      await soon(thread, "stopped m-1 m-2");
      expect((await seen(thread)).messages.map(({ next }) => next)).toEqual([false, false]);
    });

    it("comes first or comes too late, at the moment when the server sends", async () => {
      const results = new Set<string>();
      for (let n = 0; n < 12; n += 1) {
        const thread = await conversation();
        const first = await question(thread);
        await add(thread, "m-1", "a-1");
        runs.onAnswerEnded(() => {});
        await first.end();
        await Promise.all([
          look(thread),
          new Promise((resolve) => setTimeout(resolve, n * 2)).then(() => stop(thread, "a-1")),
        ]);
        await quiet(thread);
        const [left, sent] = [await waits(thread), answered(thread).length];
        expect([left, sent]).toEqual(sent === 1 ? ["free", 1] : ["stopped m-1", 0]);
        results.add(left);
      }
      expect(results.size).toBeGreaterThan(0);
    });
  });

  describe("a change", () => {
    it("belongs to one page, and says when that page was too late", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      expect(await patch(thread, "m-1", { text: "x", page: "p-1" })).toBe("409 edit-lost");
      expect(await patch(thread, "m-1", { editing: "begin", page: "p-1" })).toBe("204");
      expect((await seen(thread)).messages).toMatchObject([{ beingEdited: true }]);
      expect(await patch(thread, "m-1", { editing: "begin", page: "p-2" })).toBe("409 being-edited");
      expect(await call("one", "DELETE", thread, "m-1")).toBe("409 being-edited");
      expect(await patch(thread, "m-1", { text: "new words", page: "p-1" })).toBe("204");
      expect((await seen(thread)).messages).toMatchObject([{ message: { id: "m-1", content: "new words" }, beingEdited: false }]);
      // The page did not hear the reply, and saves the same again.
      for (const [text, said] of [["new words", "204"], ["new words\0", "204"], ["other words", "409 edit-lost"]]) {
        expect(await patch(thread, "m-1", { text, page: "p-1" }), text).toBe(said);
      }
      await patch(thread, "m-1", { editing: "begin", page: "p-1" });
      expect(await call("one", "DELETE", thread, "m-1", undefined, "?page=p-1")).toBe("204");
      expect(await call("one", "DELETE", thread, "m-1")).toBe("404");
      await first.end();
      expect(await waits(thread)).toBe("free");
      expect(shown(thread)).toEqual(["question 1", "[answer 1]"]);
    });

    it("is over for a page that slept while another one changed the message", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      const sleeps = () => db.query(`UPDATE cinatra."assistant_waiting_messages" SET editing_until = now() - interval '1 second' WHERE thread_id = $1`, [thread]);
      await patch(thread, "m-1", { editing: "begin", page: "p-1" });
      await sleeps();
      // Nobody else came, so it goes on.
      expect(await patch(thread, "m-1", { editing: "renew", page: "p-1" })).toBe("204");
      await sleeps();
      expect(await patch(thread, "m-1", { editing: "begin", page: "p-2" })).toBe("204");
      expect(await patch(thread, "m-1", { text: "words of page 2", page: "p-2" })).toBe("204");
      for (const late of [{ editing: "renew" }, { text: "old words" }]) expect(await patch(thread, "m-1", { ...late, page: "p-1" })).toBe("409 edit-lost");
      expect((await seen(thread)).messages).toMatchObject([{ message: { content: "words of page 2" }, beingEdited: false }]);
      await first.end();
      await soon(thread, "free");
      await quiet(thread);
    });

    it("is over for a page that slept while another one sent the message now", async () => {
      const thread = await conversation();
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await patch(thread, "m-1", { editing: "begin", page: "p-1" });
      await db.query(`UPDATE cinatra."assistant_waiting_messages" SET editing_until = now() - interval '1 second' WHERE thread_id = $1`, [thread]);
      // It names no answer, so it is sent when the one that runs ends.
      expect(await sendNow(thread, "m-1", null)).toBe("204");
      expect(await patch(thread, "m-1", { editing: "renew", page: "p-1" })).toBe("409 already-sent");
      expect((await seen(thread)).messages).toMatchObject([{ next: true, beingEdited: false }]);
      await first.end();
      await soon(thread, "free");
      await quiet(thread);
      expect(answered(thread)).toEqual(["text of m-1"]);
    });

    it("by another person makes it the word of that person, who needs an organization for it", async () => {
      const thread = await conversation("the team");
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      // Who wrote it can change it without one: it keeps the organization in which it was written.
      signIn("u-1", null);
      await patch(thread, "m-1", { editing: "begin", page: "p-1" });
      expect(await patch(thread, "m-1", { text: "other words", page: "p-1" })).toBe("204");
      signIn("u-2", null);
      await patch(thread, "m-1", { editing: "begin", page: "p-2" });
      expect(await patch(thread, "m-1", { text: "words of B", page: "p-2" })).toBe("409 no-organization");
      signIn("u-2", "org-2");
      expect(await patch(thread, "m-1", { text: "words of B", page: "p-2" })).toBe("204");
      expect((await seen(thread)).messages).toMatchObject([{ askedByUserId: "u-2", message: { content: "words of B" } }]);
      // The same words are no reply to somebody else.
      signIn("u-1");
      expect(await patch(thread, "m-1", { text: "words of B", page: "p-1" })).toBe("409 edit-lost");
      await first.end();
      await soon(thread, "free");
      await quiet(thread);
      expect(fake.asked).toMatchObject([{ user: "u-2", org: "org-2" }]);
    });
  });

  it("refuses a message without an organization, one too many, and one among several assistants", async () => {
    const thread = await conversation();
    const first = await question(thread);
    signIn("u-1", null);
    expect(await add(thread, "m-0", "a-1")).toBe("409 no-organization");
    signIn("u-1");
    for (let n = 1; n <= store.MAX_WAITING_MESSAGES; n += 1) await add(thread, `m-${n}`, "a-1");
    expect(await add(thread, "m-51", "a-1")).toBe("409 too-many");
    expect((await seen(thread)).messages).toHaveLength(store.MAX_WAITING_MESSAGES);
    await stop(thread, "a-1");
    await first.end();
    const several = await conversation("u-1", true);
    await save(several, "q-1", 1);
    expect(await add(several, "m-1")).toBe("409 several-assistants");
  }, 60_000);

  it("leaves a conversation alone in which nothing waits, with the page of today", async () => {
    const thread = await conversation();
    const first = await question(thread);
    await stop(thread, "a-1");
    await first.end();
    expect(await ask(thread, "m-1", { answer: { takeWaiting: undefined } })).toBe("200 answered");
    await quiet(thread);
    const { rows } = await db.query(`SELECT place FROM cinatra."assistant_waiting_lanes" WHERE thread_id = $1`, [thread]);
    expect([rows, shown(thread)]).toEqual([[], ["question 1", "[answer 1]", "text of m-1", "[re text of m-1]"]]);
  });

  it("is in one place only: a page that still has a waiting message in its list does not bring it back", async () => {
    const thread = await conversation();
    const first = await question(thread);
    // The page saves a new message before it knows that it has to wait.
    await pageSaves(thread, "m-1");
    expect(shown(thread)).toEqual(["question 1", "text of m-1"]);
    expect(await add(thread, "m-1", "a-1")).toBe("202 added");
    expect(shown(thread)).toEqual(["question 1"]);
    await pageSaves(thread, "m-1");
    expect([shown(thread), await waits(thread)]).toEqual([["question 1"], "free m-1"]);
    await first.end();
    await soon(thread, "free");
    await quiet(thread);
    await pageSaves(thread, "m-1");
    expect(shown(thread)).toEqual(["question 1", "[answer 1]", "text of m-1", "[re text of m-1]"]);
    expect(answered(thread)).toEqual(["text of m-1"]);
  });

  it("does not come back after it was deleted, with an old copy of a page or a request that comes late", async () => {
    const thread = await conversation();
    const first = await question(thread);
    await add(thread, "m-1", "a-1");
    expect(await call("one", "DELETE", thread, "m-1")).toBe("204");
    await pageSaves(thread, "m-1");
    expect(await add(thread, "m-1", "a-1")).toBe("202 sent-already");
    // Another page that still shows it hears that it is gone, and not that it was sent.
    expect(await sendNow(thread, "m-1")).toBe("404");
    await first.end();
    await quiet(thread);
    expect([shown(thread), await waits(thread), answered(thread)]).toEqual([["question 1", "[answer 1]"], "free", []]);
  });

  it("loses nothing and sends nothing twice, in whatever order a person adds, stops, sends, deletes and goes on", async () => {
    const oneConversation = async (seed: number) => {
      let state = seed + 1;
      /** The same numbers for the same seed. */
      const pick = (below: number) => {
        state = (state * 48271) % 2147483647;
        return state % below;
      };
      const thread = await conversation();
      const first = await question(thread);
      const added: string[] = [];
      const deleted = new Set<string>();
      const step = async () => {
        const { rows: [last] } = await db.query(`SELECT message_id FROM ${TURNS} WHERE thread_id = $1 AND run_id IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`, [thread]);
        const what = pick(8);
        if (what < 3 || added.length === 0) {
          const id = `m-${added.length + 1}`;
          added.push(id);
          expect(await add(thread, id, last.message_id), `seed ${seed}`).toBe("202 added");
          return;
        }
        const id = added[pick(added.length)]!;
        if (what < 5) await stop(thread, last.message_id);
        else if (what < 6) await sendNow(thread, id, last.message_id);
        else if (what < 7) await new Promise((resolve) => setTimeout(resolve, pick(120)));
        else if ((await call("one", "DELETE", thread, id)) === "204") deleted.add(id);
      };
      // Two hands at the same time, as in two tabs.
      for (let n = 0; n < 8; n += 1) await Promise.all([step(), step()]);
      await first.end();
      // Whatever holds them now, the person sends one after the other.
      for (;;) {
        const [, next] = (await waits(thread)).split(" ");
        if (!next) break;
        await sendNow(thread, next);
        await vi.waitFor(async () => {
          // As the timer does it, when a look could not read something.
          await look(thread);
          expect((await waits(thread)).split(" "), `seed ${seed}`).not.toContain(next);
        }, { timeout: 20_000, interval: 1_000 });
      }
      await quiet(thread);
      // An old page that has all of them saves its list.
      await pageSaves(thread, ...added);
      const words = shown(thread).filter((text) => text.startsWith("text of ")).map((text) => text.slice("text of ".length));
      expect(words.toSorted(), `seed ${seed}`).toEqual(added.filter((id) => !deleted.has(id)).sort());
    };
    for (const four of [0, 4, 8]) await Promise.all([0, 1, 2, 3].map((n) => oneConversation(four + n)));
  }, 120_000);

  it("holds a message for a card of the running answer, and not for one from before", async () => {
    for (const [ago, left] of [[30, "free"], [-1, "card m-1"]] as const) {
      const thread = await conversation();
      const card = await agentAsks(ago);
      await showed(thread, card.runId);
      const first = await question(thread);
      await add(thread, "m-1", "a-1");
      await first.end();
      await soon(thread, left);
      await quiet(thread);
      await card.decide();
    }
  });
});
