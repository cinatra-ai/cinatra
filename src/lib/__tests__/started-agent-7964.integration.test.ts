/**
 * cinatra#7964: an agent that an answer started is shown after a reload, also when the
 * answer was stopped before it heard that the agent runs. The same for every other tool
 * of our server that ran for an answer.
 *
 * The road of the chat endpoint, the real transport of the tool server with a real
 * token, the statements of a save, the read behind the page, a real Postgres and a
 * real Redis. The assistant is a stand-in that reports a tool only after its step, as
 * a provider does that calls tools by itself. The tool is a stand-in too.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";

vi.mock("../../../packages/mcp-server/src/actor-identity", async (original) => ({
  ...(await original<object>()),
  resolveOrgRoleFromMembership: async () => "org_member",
}));

type Message = Record<string, unknown>;
type Route = typeof import("@/lib/assistant-runtime/ag-ui-stream-route");

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964s_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const MCP_URL = "http://localhost:3000/api/mcp";
const PERSON = { delegation: "chat", userId: "u-1", orgId: "org-1", platformRole: "member" } as const;

describe.skipIf(!RUN)("an agent that an answer started", () => {
  let db: Client;
  let route: Route;
  let threads: typeof import("@/lib/assistant-thread-store");
  let tokens: typeof import("@/lib/chat-mcp-actor-token");
  let stopAnswer: typeof import("@/lib/assistant-runtime/answer-run").stopAnswer;
  let post: (request: Request) => Promise<Response>;
  let agentRunId: string;
  /** How long the tool needs until it gives its result. */
  let toolMs: number;
  let threadId: string;

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    await db.query(`CREATE TABLE "${SCHEMA}"."metadata" (key text PRIMARY KEY, value text NOT NULL)`);
    // The tables are there: the store must not build the whole application schema.
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    route = await import("@/lib/assistant-runtime/ag-ui-stream-route");
    threads = await import("@/lib/assistant-thread-store");
    tokens = await import("@/lib/chat-mcp-actor-token");
    ({ stopAnswer } = await import("@/lib/assistant-runtime/answer-run"));
    const { resolveChatDelegatedActorForTransport } = await import("@/lib/chat-mcp-actor-authorization");
    const { createMcpServerMount } = await import("@cinatra-ai/mcp-server");
    const { coreDelegatedChatAdmissionSnapshot } = await import("@cinatra-ai/mcp-server/core-delegated-chat-surface");
    post = createMcpServerMount({
      auth: { api: {} },
      getSession: async () => null,
      loadDelegatedChatAdmissionSnapshot: async () => coreDelegatedChatAdmissionSnapshot(),
      verifyDelegatedActorToken: resolveChatDelegatedActorForTransport,
      registerCapabilities: (server) => {
        server.registerTool("agent_run", { description: "A stand-in", inputSchema: z.object({}) }, async () => {
          await delay(toolMs);
          return { content: [{ type: "text", text: JSON.stringify({ runId: agentRunId, status: "queued" }) }] };
        });
        // The chat shows no step for the second one: its registration says so.
        for (const [name, hidden] of [["dashboards_create", false], ["dashboards_update", true]] as const) {
          const config = { description: "A stand-in", inputSchema: z.object({ fails: z.boolean().optional() }), chatStep: { hidden } };
          server.registerTool(name, config, async ({ fails }) => {
            await delay(toolMs);
            if (fails) throw new Error("it does not work");
            return { content: [{ type: "text", text: "{\"id\":\"d-1\"}" }] };
          });
        }
      },
    }).TransportHandlers.POST;
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });
  beforeEach(async () => {
    agentRunId = `agent-${randomUUID()}`;
    toolMs = 50;
    threadId = `t-${randomUUID()}`;
    await save([{ id: "q1", role: "user", content: "Start the agent" }]);
  });

  async function save(messages: Message[]): Promise<void> {
    const thread = { id: threadId, title: "t", createdAt: "2026-12-28T00:00:00.000Z", ownerUserId: "u-1", messages };
    await db.query("BEGIN");
    for (const q of buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: null, actorUserId: "u-1" })) {
      await db.query(q.text, q.values);
    }
    await db.query("COMMIT");
  }
  const load = () => (threads.reconstructThreadPayload(threadId)?.messages ?? []) as Message[];
  /** Each message with the agents that its trace shows. */
  const reload = () =>
    load().map(({ id, content, parts }) => [
      id, content, ((parts ?? []) as Message[]).filter((part) => part.runId).map((part) => [part.name, part.runId, part.status]),
    ]);

  /** What the provider does: it calls the tool of our server by itself. */
  const callTool = async (runId: string, name: string, args: object = {}): Promise<string> => {
    const response = await post(new Request(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.issueChatMcpActorToken(PERSON, { turnRunId: runId })}`,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    return response.text();
  };

  /** One answer that starts the agent. `step`: when the provider reports its step. */
  async function ask(step: Promise<void>): Promise<{ called: Promise<void>; ended: Promise<unknown> }> {
    let called = (): void => {};
    const calls = new Promise<void>((resolve) => { called = resolve; });
    const response = await route.streamAgUiChatTurn({
      request: new Request("https://app.test/api/assistants/chat", { method: "POST" }),
      threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
      container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
      answer: { messageId: "a1", promptMessageId: "q1" },
      runProducer: async (send, signal, { runId }) => {
        send("text", { content: "I start it." });
        const result = callTool(runId, "agent_run");
        called();
        expect(await result).toContain(agentRunId);
        await Promise.race([step, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]);
        send("tool_call", { id: "call-1", name: "agent_run", serverLabel: "cinatra" });
        send("tool_result", { id: "call-1", name: "agent_run", serverLabel: "cinatra", result: JSON.stringify({ runId: agentRunId }) });
        send("done", {});
      },
    } as Parameters<Route["streamAgUiChatTurn"]>[0]);
    return { called: calls, ended: response.text() };
  }
  const never = new Promise<void>(() => {});
  const card = () => [["agent_run", agentRunId, "completed"]];

  it.each([
    ["with its trace", { parts: [{ kind: "text", content: "I start it." }] }],
    ["without a trace", {}],
  ])("is shown when \"Stop\" comes 0.3 s after its start, in a message %s", async (_, trace) => {
    const answer = await ask(never);
    await answer.called;
    await delay(300);
    expect(await stopAnswer({ threadId, answer: "a1" })).toBeTruthy();
    await answer.ended;
    // The page saves what it saw: the text, and nothing of the agent.
    await save([{ id: "q1", role: "user", content: "Start the agent" }, { id: "a1", role: "assistant", content: "I start it.", ...trace }]);
    await vi.waitFor(() => expect(reload()).toEqual([["q1", "Start the agent", []], ["a1", "I start it.", card()]]), 5_000);
    expect((load()[1]!.parts as Message[])[0]).toEqual({ kind: "text", content: "I start it." });

    // The page saves what it shows now. The agent is there once.
    await save(load());
    expect(reload()).toEqual([["q1", "Start the agent", []], ["a1", "I start it.", card()]]);
    // Its own cards find the conversation that started it.
    expect(threads.findAssistantTurnForAgentRun(agentRunId)?.threadId).toBe(threadId);
  });

  it("is shown when \"Stop\" comes before the tool has its result, and no page saved the answer", async () => {
    toolMs = 1_500;
    const answer = await ask(never);
    await answer.called;
    await delay(300);
    await stopAnswer({ threadId, answer: "a1" });
    await answer.ended;
    await vi.waitFor(() => expect(reload()).toEqual([["q1", "Start the agent", []], ["a1", "I start it.", card()]]), 6_000);
  });

  it("notes in the row of its answer that it works, so the answer does not count as silent", async () => {
    const { answerToolQuietMs, noteAnswerTool } = await import("@/lib/assistant-answer-store");
    toolMs = 1_000;
    const runId = randomUUID();
    await db.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, status, message_id, prompt_message_id, answer_slot, lease_expires_at, updated_at)
       VALUES ($1, $2, $1, 'running', 'a1', 'q1', 'conversation', now() + interval '1 minute', now() - interval '5 minutes')`, [runId, threadId]);
    expect(await answerToolQuietMs(runId)).toBeGreaterThan(299_000);
    const called = callTool(runId, "agent_run");
    await vi.waitFor(async () => expect(await answerToolQuietMs(runId)).toBeLessThan(900), 5_000);
    await db.query(`UPDATE "${SCHEMA}"."assistant_turns" SET updated_at = now() - interval '5 minutes' WHERE run_id = $1`, [runId]);
    await called;
    await vi.waitFor(async () => expect(await answerToolQuietMs(runId)).toBeLessThan(900), 5_000);
    // An answer that has ended keeps the time of its end.
    await db.query(`UPDATE "${SCHEMA}"."assistant_turns" SET status = 'completed', updated_at = now() - interval '5 minutes' WHERE run_id = $1`, [runId]);
    expect(await noteAnswerTool(runId)).toBe(false);
    expect(await answerToolQuietMs(runId)).toBeGreaterThan(299_000);
  });

  it("is shown also when the server of the answer stood still, and wrote its end after that", async () => {
    const { changeEndedAnswer, endAnswer } = await import("@/lib/assistant-answer-store");
    const { keepStartedAgent } = await import("@/lib/assistant-runtime/started-agent");
    const runId = randomUUID();
    await db.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, status, message_id, prompt_message_id, answer_slot, lease_expires_at)
       VALUES ($1, $2, $1, 'running', 'a1', 'q1', 'conversation', now() - interval '1 second')`, [runId, threadId]);
    const kept = keepStartedAgent(runId, "agent_run", { content: [{ type: "text", text: JSON.stringify({ runId: agentRunId }) }] });
    // The server is gone as far as anybody knows, so a reload shows the agent now.
    await vi.waitFor(() => expect(reload().at(-1)).toEqual(["a1", "", card()]), 5_000);
    const text = { type: "text", text: "I start it." };
    await endAnswer({ runId, reason: "stopped", content: { format: "assistant-turn-v1", role: "assistant", content: "I start it.", parts: [text] } });
    await kept;
    expect(reload()).toEqual([["q1", "Start the agent", []], ["a1", "I start it.", card()]]);
    expect(await changeEndedAnswer(randomUUID(), () => ({}))).toBe(true); // nothing there, nothing to wait for
  });

  it("is shown once when the answer ends as usual", async () => {
    const answer = await ask(delay(300) as Promise<void>);
    await answer.ended;
    await delay(1_500);
    expect(reload()).toEqual([["q1", "Start the agent", []], ["a1", "I start it.", card()]]);
    const { rows } = await db.query(`SELECT content FROM "${SCHEMA}"."assistant_turns" WHERE run_id IS NOT NULL AND thread_id = $1`, [threadId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].content.dataParts).toEqual([{ kind: "agent_run", toolCallId: "call-1", runId: agentRunId }]);
  });

  describe("and another tool that ran for the answer", () => {
    /** One answer whose provider calls these tools of our server and reports them at the end. */
    async function answer(tools: Array<[string, object?]>, { says = "I look.", ends = false } = {}) {
      let runId = "";
      const results: Array<Promise<string>> = [];
      let called = (): void => {};
      const calls = new Promise<void>((resolve) => { called = resolve; });
      const response = await route.streamAgUiChatTurn({
        request: new Request("https://app.test/api/assistants/chat", { method: "POST" }),
        threadId, mirrorOrgId: null, needsStructuredRow: false, userId: "u-1", isAdmin: false,
        container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null },
        answer: { messageId: "a1", promptMessageId: "q1" },
        runProducer: async (send, signal, identity) => {
          runId = identity.runId;
          if (says) send("text", { content: says });
          results.push(...tools.map(([name, args]) => callTool(runId, name, args)));
          called();
          await Promise.all(results);
          if (!ends) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
          tools.forEach(([name], at) => {
            send("tool_call", { id: `call-${at}`, name, serverLabel: "cinatra" });
            send("tool_result", { id: `call-${at}`, name, serverLabel: "cinatra", result: "{}" });
          });
          send("done", {});
        },
      } as Parameters<Route["streamAgUiChatTurn"]>[0]);
      const ended = response.text();
      await calls;
      return { results: () => Promise.all(results), ended, runId };
    }
    const noted = async (runId: string): Promise<number> =>
      (await db.query(`SELECT jsonb_array_length(ran_tools) AS n FROM "${SCHEMA}"."assistant_turns" WHERE run_id = $1`, [runId])).rows[0].n ?? 0;
    const shown = () => load().map(({ id, content, parts }) => [
      id, content, ((parts ?? []) as Message[]).filter((part) => part.kind === "tool_call").map((part) => [part.name, part.status]),
    ]);
    const question = ["q1", "Start the agent", []];

    it("is shown once when it ends after \"Stop\", also when the page saves it again", async () => {
      toolMs = 1_000;
      const { results, ended, runId } = await answer([["dashboards_create"], ["dashboards_create", { fails: true }], ["dashboards_update"]]);
      await delay(300);
      await stopAnswer({ threadId, answer: "a1" });
      await ended;
      await save([{ id: "q1", role: "user", content: "Start the agent" }, { id: "a1", role: "assistant", content: "I look." }]);
      expect(shown()).toEqual([question, ["a1", "I look.", []]]);
      await results();
      await vi.waitFor(async () => expect(await noted(runId)).toBe(2), 5_000);
      const [first, second] = [shown(), shown()];
      expect(first[1]!.slice(0, 2)).toEqual(["a1", "I look."]);
      // The chat shows no step for `dashboards_update`, so it is not here either.
      expect((first[1]![2] as string[][]).toSorted()).toEqual([["dashboards_create", "completed"], ["dashboards_create", "failed"]]);
      await save(load());
      expect([shown(), second]).toEqual([first, first]);
    });

    it("is all of an answer that was stopped before its first word", async () => {
      const { results, ended, runId } = await answer([["dashboards_create"]], { says: "" });
      await results();
      await vi.waitFor(async () => expect(await noted(runId)).toBe(1), 5_000);
      expect(shown()).toEqual([question]); // The answer still runs: its log says what happens.
      await stopAnswer({ threadId, answer: "a1" });
      await ended;
      await vi.waitFor(() => expect(shown()).toEqual([question, ["a1", "", [["dashboards_create", "completed"]]]]), 5_000);
    });

    it("is shown once when the answer names it itself", async () => {
      const { ended, runId } = await answer([["dashboards_create"]], { ends: true });
      await ended;
      await vi.waitFor(async () => expect(await noted(runId)).toBe(1), 5_000);
      expect(shown()).toEqual([question, ["a1", "I look.", [["dashboards_create", "completed"]]]]);
    });

    it("is not shown of an older answer to the same question that no page saved", async () => {
      await db.query(
        `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, status, message_id, prompt_message_id, ran_tools, created_at)
         VALUES ('t0', $1, 't0', 'completed', 'a0', 'q1', '[{"id":"ran-0","name":"dashboards_create"}]', now() - interval '1 minute')`, [threadId]);
      expect(shown()).toEqual([question, ["a0", "", [["dashboards_create", "completed"]]]]);
      await (await answer([["dashboards_create"]], { says: "The new one.", ends: true })).ended;
      expect(shown()).toEqual([question, ["a1", "The new one.", [["dashboards_create", "completed"]]]]);
    });

    it("is shown when the server of the answer is gone", async () => {
      await db.query(
        `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, status, message_id, prompt_message_id, ran_tools, answer_slot, lease_expires_at)
         VALUES ('t1', $1, 't1', 'running', 'a1', 'q1', '[{"id":"ran-1","name":"dashboards_create"}]', 'conversation', now() - interval '1 second')`, [threadId]);
      expect(shown()).toEqual([question, ["a1", "", [["dashboards_create", "completed"]]]]);
    });

    it("is not shown any more when a person removed the answer", async () => {
      const { results, ended, runId } = await answer([["dashboards_create"]]);
      await results();
      await stopAnswer({ threadId, answer: "a1" });
      await ended;
      await vi.waitFor(async () => expect(await noted(runId)).toBe(1), 5_000);
      expect(shown()).toHaveLength(2);
      await db.query(`UPDATE "${SCHEMA}"."assistant_turns" SET superseded_at = now() WHERE run_id = $1`, [runId]);
      expect(shown()).toEqual([question]);
    });
  });
});
