/**
 * cinatra#7964: after the end of an answer, or a request to stop it, no further tool
 * starts, also when the provider calls it.
 *
 * The real transport of the tool server, the real tokens and a real Postgres. The
 * tool is a stand-in, and so is the membership of the person, whose table belongs to
 * another part of the application.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

vi.mock("../../../packages/mcp-server/src/actor-identity", async (original) => ({
  ...(await original<object>()),
  resolveOrgRoleFromMembership: async () => "org_member",
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964e_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;
const MCP_URL = "http://localhost:3000/api/mcp";
const PERSON = { delegation: "chat", userId: "u-1", orgId: "org-1", platformRole: "member", assistant: "assistant-1" } as const;

describe.skipIf(!RUN)("a tool that the provider calls for an answer", () => {
  let db: Client;
  let store: typeof import("@/lib/assistant-answer-store");
  let tokens: typeof import("@/lib/chat-mcp-actor-token");
  let post: (request: Request) => Promise<Response>;
  /** The tool: it says that it began, and ends when `finish` settles. */
  let began: () => void;
  let finish: Promise<void>;

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    await db.query(`CREATE TABLE "${SCHEMA}"."metadata" (key text PRIMARY KEY, value text NOT NULL)`);
    // The tables are there: the store must not build the whole application schema.
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    store = await import("@/lib/assistant-answer-store");
    tokens = await import("@/lib/chat-mcp-actor-token");
    const { resolveChatDelegatedActorForTransport } = await import("@/lib/chat-mcp-actor-authorization");
    const { verifyAgentRunMcpActorToken } = await import("@/lib/agent-run-mcp-actor-token");
    const { createMcpServerMount } = await import("@cinatra-ai/mcp-server");
    const { coreDelegatedChatAdmissionSnapshot } = await import("@cinatra-ai/mcp-server/core-delegated-chat-surface");
    const mount = createMcpServerMount({
      auth: { api: {} },
      getSession: async () => null,
      loadDelegatedChatAdmissionSnapshot: async () => coreDelegatedChatAdmissionSnapshot(),
      // The same order as in `src/lib/mcp-server.ts`.
      verifyDelegatedActorToken: async (input) =>
        (await resolveChatDelegatedActorForTransport(input)) ?? (await verifyAgentRunMcpActorToken(input)),
      registerCapabilities: (srv) => {
        srv.registerTool("agent_run", { description: "A stand-in", inputSchema: z.object({}) }, async () => {
          began();
          await finish;
          return { content: [{ type: "text", text: "the tool ran" }] };
        });
      },
    });
    post = mount.TransportHandlers.POST;
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });
  beforeEach(() => {
    began = () => {};
    finish = Promise.resolve();
  });

  async function answer(threadId?: string) {
    const id = threadId ?? `t-${randomUUID()}`;
    if (!threadId) await db.query(`INSERT INTO ${THREADS} (id, owner_user_id) VALUES ($1, 'u-1')`, [id]);
    const claim = await store.claimAnswer({
      threadId: id, checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, messageId: randomUUID(), promptMessageId: null, slot: store.CONVERSATION_SLOT,
    });
    if (claim.kind !== "started") throw new Error(`expected a new answer, got ${claim.kind}`);
    const token = tokens.issueChatMcpActorToken(PERSON, { audience: MCP_URL, turnRunId: claim.runId });
    return { threadId: id, runId: claim.runId, token };
  }
  const ask = (token: string, method: string, params: object) => post(new Request(MCP_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  async function callTool(token: string): Promise<string> {
    const response = await ask(token, "tools/call", { name: "agent_run", arguments: {} });
    if (response.status !== 200) return String(response.status);
    return (await response.json()).result.content[0].text;
  }

  it("runs while the answer runs, and does not start after a request to stop it", async () => {
    const { threadId, runId, token } = await answer();
    expect(await callTool(token)).toBe("the tool ran");
    await store.requestAnswerStop({ threadId, answer: runId });
    expect(await callTool(token)).toBe("401");
  });

  it("does not start for a closed answer, also while the next one runs", async () => {
    const first = await answer();
    await store.endAnswer({ runId: first.runId, reason: "done", content: null });
    expect(await callTool(first.token)).toBe("401");
    const second = await answer(first.threadId);
    expect(await callTool(first.token)).toBe("401");
    expect(await callTool(second.token)).toBe("the tool ran");
  });

  it("does not start when the conversation was deleted", async () => {
    const { threadId, token } = await answer();
    await db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId]);
    expect(await callTool(token)).toBe("401");
  });

  it("goes on to its end when the request to stop comes during the call", async () => {
    const { threadId, runId, token } = await answer();
    let release = (): void => {};
    finish = new Promise((resolve) => { release = resolve; });
    const running = new Promise<void>((resolve) => { began = resolve; });
    const call = callTool(token);
    await running;
    await store.requestAnswerStop({ threadId, answer: runId });
    release();
    expect(await call).toBe("the tool ran");
    expect(await callTool(token)).toBe("401");
  });

  it("starts for a token that names no answer, as the box under a run has it", async () => {
    expect(await callTool(tokens.issueChatMcpActorToken(PERSON, { audience: MCP_URL }))).toBe("the tool ran");
  });

  it("leaves the token of an agent alone that a stopped answer had started", async () => {
    const { threadId, runId } = await answer();
    const { issueAgentRunMcpActorToken } = await import("@/lib/agent-run-mcp-actor-token");
    const agent = issueAgentRunMcpActorToken({
      delegation: "agent_run", userId: "u-1", orgId: "org-1", runId: "agent-run-1", platformRole: "member",
      oboCeiling: [{ tier: "organization", id: "org-1" }],
    });
    await store.requestAnswerStop({ threadId, answer: runId });
    expect((await ask(agent, "tools/list", {})).status).toBe(200);
  });

  it("runs until the end of an answer whose page went away, as before", async () => {
    const { runId, token } = await answer();
    await store.checkAnswer(runId, { renew: true, left: true });
    expect(await callTool(token)).toBe("the tool ran");
    await store.endAnswer({ runId, reason: "done", left: true, content: null });
    expect(await callTool(token)).toBe("401");
  });

  it.each([
    ["its page is there", false, "20 seconds"],
    ["its page went away", true, "20 seconds"],
    ["its page went away, and its long lease is nearly over", true, "590 seconds"],
  ])("does not start for an answer that no server renews any more, also without a stored end: %s", async (_name, left, since) => {
    const { readAssistantTurnActivityByRunId } = await import("@/lib/assistant-thread-store");
    const { runId, token } = await answer();
    await store.checkAnswer(runId, { renew: true, left });
    expect([await callTool(token), readAssistantTurnActivityByRunId(runId)]).toEqual(["the tool ran", "active"]);
    // The last renewal was so long ago.
    await db.query(`UPDATE "${SCHEMA}"."assistant_turns" SET lease_expires_at = lease_expires_at - $2::interval WHERE run_id = $1`, [runId, since]);
    expect([await callTool(token), readAssistantTurnActivityByRunId(runId)]).toEqual(["401", "ended"]);
    // Its server only stood still, and nobody closed the answer meanwhile.
    await store.checkAnswer(runId, { renew: true, left });
    expect([await callTool(token), readAssistantTurnActivityByRunId(runId)]).toEqual(["the tool ran", "active"]);
  });

  it("runs for an answer whose page went away, also when a renewal from before comes after that", async () => {
    const { runId, token } = await answer();
    await store.checkAnswer(runId, { renew: true, left: true });
    await store.checkAnswer(runId, { renew: true });
    expect(await callTool(token)).toBe("the tool ran");
  });

  it("does not stop the whole process while the database does not reply", async () => {
    const { token } = await answer();
    await db.query("BEGIN");
    await db.query(`LOCK TABLE "${SCHEMA}"."assistant_turns" IN ACCESS EXCLUSIVE MODE`);
    let beats = 0;
    const heart = setInterval(() => { beats += 1; }, 20);
    try {
      const call = callTool(token);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(beats).toBeGreaterThan(10);
      await db.query("COMMIT");
      expect(await call).toBe("the tool ran");
    } finally {
      clearInterval(heart);
      await db.query("ROLLBACK");
    }
  });

  it("does not start for the window of a website after a request to stop its answer", async () => {
    const { readAssistantTurnActivityByRunId } = await import("@/lib/assistant-thread-store");
    const { threadId, runId } = await answer();
    expect(readAssistantTurnActivityByRunId(runId)).toBe("active");
    await store.requestAnswerStop({ threadId, answer: runId });
    expect(readAssistantTurnActivityByRunId(runId)).toBe("ended");
  });
});
