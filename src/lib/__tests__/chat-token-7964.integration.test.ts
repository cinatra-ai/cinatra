/**
 * cinatra#7964: after the end of an answer, or a request to stop it, no further tool
 * starts, also when the provider calls it.
 *
 * The real transport of the tool server with the verifiers of the application, the real
 * tokens and a real Postgres. The tools are stand-ins, and so are the membership and the
 * sign-in of the person, whose tables belong to other parts of the application.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createAgUiSinkAdapter } from "@/lib/assistant-runtime/ag-ui-sink-adapter";
import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { verifierOfTheApplication } from "@/lib/test-support/application-mcp-verifiers";

vi.mock("../../../packages/mcp-server/src/actor-identity", async (original) => ({
  ...(await original<object>()),
  resolveOrgRoleFromMembership: async () => "org_member",
}));
vi.mock("@/lib/widget-session-binding", async (original) => ({
  ...(await original<object>()),
  readWidgetTokenParentLiveness: () => "live",
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964e_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const MCP_URL = "http://localhost:3000/api/mcp";
const PERSON = { delegation: "chat", userId: "u-1", orgId: "org-1", platformRole: "member", assistant: "assistant-1" } as const;
const VISITOR = { userId: "u-1", orgId: "org-1", instanceId: "site-1", kind: "wordpress", jti: "j-1", parentJti: "p-1", assistant: "assistant-1" } as const;
/** The flow of the agent that an answer starts, and the step that calls a tool. */
const FLOW = path.resolve(__dirname, "../../../packages/agents/src/__tests__/fixtures/synthetic-gemini-agent.json");
const STEP = "call_llm_bridge";
/** The tool that the window may call. */
const WINDOW_TOOL = "agent_named_start";

describe.skipIf(!RUN)("a tool that the provider calls for an answer", () => {
  let db: Client;
  let store: typeof import("@/lib/assistant-answer-store");
  let tokens: typeof import("@/lib/chat-mcp-actor-token") & typeof import("@/lib/widget-mcp-actor-token");
  let post: (request: Request) => Promise<Response>;
  /** The tool: it says that it began, and ends when `finish` settles. */
  let began: () => void;
  let finish: Promise<void>;
  /** The agent that the last call started: for the one who called, as the real tool does it. */
  let agent: { runId: string; userId: string; orgId: string };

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
    tokens = { ...(await import("@/lib/chat-mcp-actor-token")), ...(await import("@/lib/widget-mcp-actor-token")) };
    const { createMcpServerMount, mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { coreDelegatedChatAdmissionSnapshot } = await import("@cinatra-ai/mcp-server/core-delegated-chat-surface");
    const { isRunExecutedSourceCurrent } = await import("@cinatra-ai/agents/store");
    const mount = createMcpServerMount({
      auth: { api: {} },
      getSession: async () => null,
      loadDelegatedChatAdmissionSnapshot: async () => coreDelegatedChatAdmissionSnapshot(),
      verifyDelegatedActorToken: await verifierOfTheApplication(),
      isRunExecutedSourceCurrent,
      registerCapabilities: (srv) => {
        // Both start an agent: the first one for the chat, the second one for the window on a public site.
        for (const name of ["agent_run", "agent_named_start"]) {
          srv.registerTool(name, { description: "A stand-in", inputSchema: z.object({}) }, async () => {
            began();
            await finish;
            const { userId, orgId } = mcpRequestContextStorage.getStore()!;
            agent = { runId: `agent-${randomUUID()}`, userId: userId!, orgId: orgId! };
            return { content: [{ type: "text", text: "the tool ran" }] };
          });
        }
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
    // The same answer, asked for in the window on a public site.
    const windowToken = tokens.issueWidgetMcpActorToken({ ...VISITOR, turnRunId: claim.runId }, { audience: MCP_URL });
    return { threadId: id, runId: claim.runId, token, windowToken };
  }
  const ask = (token: string, method: string, params: object) => post(new Request(MCP_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  async function callTool(token: string, name = "agent_run"): Promise<string> {
    const response = await ask(token, "tools/call", { name, arguments: {} });
    if (response.status !== 200) return String(response.status);
    return (await response.json()).result.content[0].text;
  }

  /** The run of the agent that `started` names, as its own road leaves it: a running row that is
   *  bound to its flow. Gives the token that the step of this run calls our tools with. */
  async function runAgent(started: typeof agent): Promise<string> {
    const { issueAgentRunMcpActorToken } = await import("@/lib/agent-run-mcp-actor-token");
    const { agentRuns, agentRunOutwardActionPolicies } = await import("@cinatra-ai/agents/schema");
    const { createRunStepToolPolicy } = await import("../../../packages/agents/src/agent-run-serde");
    for (const table of [agentRuns, agentRunOutwardActionPolicies] as PgTable[]) {
      const { name, columns } = getTableConfig(table);
      await db.query(`CREATE TABLE IF NOT EXISTS "${SCHEMA}"."${name}" (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`).join(", ")})`);
    }
    const [contextId, executionAttemptId] = [randomUUID(), randomUUID()];
    const { sourceSha256, executedSourceSha256, declarationSourceSha256, ...policy } = createRunStepToolPolicy({ contextId, rawSource: readFileSync(FLOW, "utf8") });
    const hashes = { sourceSha256, executedSourceSha256, declarationSourceSha256 };
    await db.query(`INSERT INTO "${SCHEMA}"."agent_runs" (id, org_id, run_by, status, a2a_context_id, execution_attempt_id)
      VALUES ($1, $2, $3, 'running', $4, $5)`, [started.runId, started.orgId, started.userId, contextId, executionAttemptId]);
    await db.query(`INSERT INTO "${SCHEMA}"."agent_run_outward_action_policies" (run_id, org_id, execution_attempt_id, policy)
      VALUES ($1, $2, $3, $4)`, [started.runId, started.orgId, executionAttemptId, { ...policy, ...hashes }]);
    return issueAgentRunMcpActorToken({
      delegation: "agent_run", ...started, platformRole: "member", oboCeiling: [{ tier: "organization", id: started.orgId }],
      executionAttemptId, verifiedStepId: STEP, verifiedExecutedSource: { contextId, stepId: STEP, executionAttemptId, ...hashes },
    });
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

  it.each(["a request to stop it", "its end"])("leaves an agent alone that the answer started, after %s", async (what) => {
    const { findAssistantTurnForAgentRun } = await import("@/lib/assistant-thread-store");
    const { threadId, runId, token } = await answer();
    expect(await callTool(token)).toBe("the tool ran");
    const started = agent;
    expect(started).toMatchObject({ userId: "u-1", orgId: "org-1" });
    const agentToken = await runAgent(started);
    // The answer names the agent that it started, in the words of the real adapter. Here its row
    // has them from now on, so that the application finds the answer of this agent at each moment.
    const said = createAgUiSinkAdapter({ runId, threadId, publish: async () => {} });
    said.start();
    said.send("tool_call", { id: "call-1", name: "agent_run" });
    said.send("tool_result", { id: "call-1", name: "agent_run", result: JSON.stringify({ runId: started.runId }) });
    const content = said.durableContent();
    expect(content).toMatchObject({ dataParts: [{ kind: "agent_run", runId: started.runId }] });
    await db.query(`UPDATE ${TURNS} SET content = $2 WHERE run_id = $1`, [runId, content]);
    expect(findAssistantTurnForAgentRun(started.runId)?.runId).toBe(runId);
    expect(await callTool(agentToken)).toBe("the tool ran");

    if (what === "its end") await store.endAnswer({ runId, reason: "done", content });
    else await store.requestAnswerStop({ threadId, answer: runId });
    expect([await callTool(token), await callTool(agentToken)]).toEqual(["401", "the tool ran"]);
    await store.endAnswer({ runId, reason: "stopped", content });
    expect(await callTool(agentToken)).toBe("the tool ran");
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
    const { runId, token, windowToken } = await answer();
    const both = async () => [await callTool(token), await callTool(windowToken, WINDOW_TOOL)];
    await store.checkAnswer(runId, { renew: true, left });
    expect(await both()).toEqual(["the tool ran", "the tool ran"]);
    // The last renewal was so long ago.
    await db.query(`UPDATE ${TURNS} SET lease_expires_at = lease_expires_at - $2::interval WHERE run_id = $1`, [runId, since]);
    expect(await both()).toEqual(["401", "401"]);
    // Its server only stood still, and nobody closed the answer meanwhile.
    await store.checkAnswer(runId, { renew: true, left });
    expect(await both()).toEqual(["the tool ran", "the tool ran"]);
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

  it("runs for the window on a public site while its answer runs, and not after a request to stop it", async () => {
    const { threadId, runId, windowToken } = await answer();
    expect(await callTool(windowToken, WINDOW_TOOL)).toBe("the tool ran");
    await store.requestAnswerStop({ threadId, answer: runId });
    expect(await callTool(windowToken, WINDOW_TOOL)).toBe("401");
  });

  it("does not start for the window on a public site after the end of its answer, also while the next one runs", async () => {
    const first = await answer();
    expect(await callTool(first.windowToken, WINDOW_TOOL)).toBe("the tool ran");
    await store.endAnswer({ runId: first.runId, reason: "done", content: null });
    expect(await callTool(first.windowToken, WINDOW_TOOL)).toBe("401");
    const second = await answer(first.threadId);
    expect([await callTool(first.windowToken, WINDOW_TOOL), await callTool(second.windowToken, WINDOW_TOOL)]).toEqual(["401", "the tool ran"]);
  });
});
