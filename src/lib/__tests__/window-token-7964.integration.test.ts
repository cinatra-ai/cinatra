/**
 * cinatra#7964: the token of the window on a public site works while its answer runs, on a
 * real Postgres with the real tokens. The sign-in of the person is a stand-in: its table
 * belongs to another part of the application.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

vi.mock("@/lib/widget-session-binding", () => ({ readWidgetTokenParentLiveness: () => "live" }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const SCHEMA = `t7964w_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const THREADS = `"${SCHEMA}"."assistant_threads"`;
const TURNS = `"${SCHEMA}"."assistant_turns"`;
const MCP_URL = "http://localhost:3000/api/mcp";
const VISITOR = { userId: "u-1", orgId: "org-1", instanceId: "site-1", kind: "wordpress", jti: "j-1", parentJti: "p-1", assistant: "assistant-1" } as const;

describe.skipIf(!RUN)("the token of the window on a public site", () => {
  let db: Client;
  let store: typeof import("@/lib/assistant-answer-store");
  let check: typeof import("@/lib/widget-mcp-actor-authorization");
  let tokens: typeof import("@/lib/widget-mcp-actor-token");

  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = SCHEMA;
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    for (const q of assistantThreadSchemaQueries(SCHEMA)) await db.query(q.text);
    // The tables are there: the store must not build the whole application schema.
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
    store = await import("@/lib/assistant-answer-store");
    check = await import("@/lib/widget-mcp-actor-authorization");
    tokens = await import("@/lib/widget-mcp-actor-token");
  });
  afterAll(async () => {
    const { getPostgresAsyncPool } = await import("@/lib/postgres-async");
    await getPostgresAsyncPool(DB_URL).end();
    await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await db.end();
  });

  async function claim(threadId: string): Promise<string> {
    const got = await store.claimAnswer({
      threadId, checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, messageId: randomUUID(), promptMessageId: null, slot: store.CONVERSATION_SLOT,
    });
    if (got.kind !== "started") throw new Error(`expected a new answer, got ${got.kind}`);
    return got.runId;
  }
  const works = (runId: string): boolean => check.resolveWidgetDelegatedActorForTransport({
    authHeader: `Bearer ${tokens.issueWidgetMcpActorToken({ ...VISITOR, turnRunId: runId }, { audience: MCP_URL })}`,
    request: new Request(MCP_URL), expectedAudience: MCP_URL, expectedIssuer: "http://localhost:3000/api/auth",
  }) !== null;

  it("works while its answer runs, for every state of that answer", async () => {
    type Answer = { runId: string; threadId: string };
    const renew = (left: boolean) => ({ runId }: Answer) => store.checkAnswer(runId, { renew: true, left });
    const end = (reason: "done" | "error" | "stopped") => ({ runId }: Answer) => store.endAnswer({ runId, reason, content: null });
    /** The last renewal was so many seconds ago. */
    const ago = (seconds: number) => ({ runId }: Answer) =>
      db.query(`UPDATE ${TURNS} SET lease_expires_at = lease_expires_at - $2 * interval '1 second' WHERE run_id = $1`, [runId, seconds]);
    const withoutLease = ({ runId }: Answer) => db.query(`UPDATE ${TURNS} SET lease_expires_at = NULL WHERE run_id = $1`, [runId]);
    // What happens to the answer, one after the other, and whether its token works then.
    const states: Record<string, [Array<(answer: Answer) => Promise<unknown>>, boolean]> = {
      "it runs": [[], true],
      "it runs, and its server renewed it 15 seconds ago": [[renew(false), ago(15)], true],
      "it goes on without its page": [[renew(true)], true],
      "it goes on without its page, and its server renewed it 15 seconds ago": [[renew(true), ago(15)], true],
      "it goes on without its page, and a renewal from before that comes late": [[renew(true), renew(false)], true],
      "it was told to stop": [[({ threadId, runId }) => store.requestAnswerStop({ threadId, answer: runId })], false],
      "it ended well": [[end("done")], false],
      "it ended with an error": [[end("error")], false],
      "it ended as stopped": [[end("stopped")], false],
      "it ended, and the next one runs": [[end("done"), ({ threadId }) => claim(threadId)], false],
      "its conversation was deleted": [[({ threadId }) => db.query(`DELETE FROM ${THREADS} WHERE id = $1`, [threadId])], false],
      "no server renews it any more": [[renew(false), ago(20)], false],
      "no server renews it any more, without its page": [[renew(true), ago(20)], false],
      "no server renews it any more, without its page and at the end of its long lease": [[renew(true), ago(590)], false],
      "its server only stood still, and renewed it again": [[renew(false), ago(20), renew(false)], true],
      "a server from before the lease runs it": [[withoutLease], true],
      "a server from before the lease ended it": [[withoutLease, end("done")], false],
    };
    const seen: Record<string, boolean> = {};
    for (const [name, [steps]] of Object.entries(states)) {
      const threadId = `t-${randomUUID()}`;
      await db.query(`INSERT INTO ${THREADS} (id, owner_user_id) VALUES ($1, 'u-1')`, [threadId]);
      const runId = await claim(threadId);
      for (const step of steps) await step({ runId, threadId });
      seen[name] = works(runId);
    }
    expect(seen).toEqual(Object.fromEntries(Object.entries(states).map(([name, [, expected]]) => [name, expected])));
  });
});
