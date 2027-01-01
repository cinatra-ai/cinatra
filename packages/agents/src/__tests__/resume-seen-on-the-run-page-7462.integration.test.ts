/**
 * cinatra#7462: what the run page reads after a stopped run was resumed: the real stream route over the real event log
 * (real Redis), the real stop and the real resume (real Postgres).
 *
 *   CINATRA_TEST_DB_URL=... REDIS_URL=... pnpm --filter @cinatra-ai/agents test:integration resume-seen-on-the-run-page-7462
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_resume_page_7462";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const ORG = "org-7462";
const USER = "user-7462";

const wire = vi.hoisted(() => ({ sendTask: vi.fn(), minting: null as null | (() => Promise<unknown>) }));
vi.mock("@/lib/auth-session", async (orig) => {
  const session = { user: { id: "user-7462" }, session: { activeOrganizationId: "org-7462" } };
  return {
    ...(await orig<Record<string, unknown>>()),
    getAuthSession: async () => session, requireAuthSession: async () => session, isPlatformAdmin: () => false,
    resolveOrgRoleForUser: async () => "member",
    resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [], orgRole: "member" }),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@cinatra-ai/a2a", async (orig) => ({ ...(await orig<Record<string, unknown>>()), createExternalA2AClient: async () => ({ sendTask: wire.sendTask }) }));
vi.mock("../wayflow-url", async (orig) => ({ ...(await orig<Record<string, unknown>>()), resolveWayflowUrl: () => "http://wayflow.test" }));
vi.mock("../wayflow-run-token-carrier", async (orig) => ({ ...(await orig<Record<string, unknown>>()), mintResumeRunTokenMetadata: async () => { await wire.minting?.(); return {}; } }));
vi.mock("../store", async (orig) => ({ ...(await orig<Record<string, unknown>>()), readAgentTemplateById: async () => ({ id: "tpl", packageName: "@example-org/made-up-agent" }) }));

let admin: Client;
let GET: (request: Request, context: { params: Promise<{ runId: string }> }) => Promise<Response>;
let action: typeof import("../orchestrator-actions");
let publishAgUiEvent: (runId: string, event: never) => Promise<unknown>;
let dbMod: typeof import("../db");

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  // Who may start the agent is no part of the question.
  vi.spyOn(await import("../agent-run-serde"), "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
  ({ GET } = await import("@/app/api/agents/runs/[runId]/stream/route"));
  ({ publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server") as never);
  action = await import("../orchestrator-actions");
  dbMod = await import("../db");
}, 120_000);
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

type Frame = { id: string; type: string; status?: string };
/** The run's frames as the page gets them. `until` ends the reading; without it the server ends the stream. */
async function read(runId: string, query = "", until?: (frame: Frame) => boolean): Promise<Frame[]> {
  const page = new AbortController();
  const response = await GET(new Request(`https://app.test/api/agents/runs/${runId}/stream${query}`, { signal: page.signal }), { params: Promise.resolve({ runId }) });
  expect(response.status).toBe(200);
  const frames: Frame[] = [];
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true });
    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const entry = /^id: (\S+)\ndata: (.*)$/.exec(text.slice(0, end));
      text = text.slice(end + 2);
      if (!entry) continue;
      const frame = { id: entry[1], ...JSON.parse(entry[2]) } as Frame;
      frames.push(frame);
      if (until?.(frame)) { page.abort(); return frames; }
    }
  }
  return frames;
}
const words = (frames: Frame[]) => frames.map(({ type, status }) => (status ? `${type} ${status}` : type));
const statusOf = async (runId: string) => (await admin.query(`SELECT status FROM "${TEST_SCHEMA}"."agent_runs" WHERE id = $1`, [runId])).rows[0].status;

/** A run whose flow started and was then stopped by its person. */
async function stoppedRun(): Promise<string> {
  const runId = `run-${randomUUID()}`;
  await admin.query(`INSERT INTO "${TEST_SCHEMA}"."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, a2a_task_id)
    VALUES ($1, 'tpl', $2, 'running', '{}', $3, 'attempt-before', 'ctx-' || $1, 'task-1-' || $1)`, [runId, ORG, USER]);
  await publishAgUiEvent(runId, { type: "RUN_STARTED", threadId: runId, runId } as never);
  expect(await action.cancelOrchestratorAction(runId)).toEqual({ ok: true });
  return runId;
}

/** The resume of this run, held while the flow works; `end` lets the flow answer. */
function resume(runId: string, state = "completed") {
  let end!: () => void;
  const works = new Promise<void>((go) => (end = go));
  let sent!: () => void;
  const working = new Promise<void>((go) => (sent = go));
  wire.sendTask.mockImplementationOnce(async () => {
    sent();
    await works;
    const said = { role: "agent", parts: [{ kind: "text", text: "Which one?" }] };
    return { id: `task-2-${runId}`, contextId: `ctx-${runId}`, kind: "task", status: { state, message: said }, history: [said] };
  });
  return { answer: action.resumeStoppedOrchestratorAction(runId), working, end };
}

describe.skipIf(!HAS_DB)("the run page after a stopped run was resumed", () => {
  it("a page that was open reads the start while the flow works, and then the end", async () => {
    const runId = await stoppedRun();
    const seen = await read(runId);
    expect(words(seen)).toEqual(["RUN_STARTED", "RUN_FINISHED stopped"]);
    const after = `?after=${seen.at(-1)!.id}`;
    // The page follows the log before the run has started again.
    const start = read(runId, after, (frame) => frame.type === "RUN_STARTED");
    const { answer, working, end } = resume(runId);
    await working;
    const started = await start;
    expect(words(started)).toEqual(["RUN_STARTED"]);
    expect(seen.map(({ id }) => id)).not.toContain(started[0].id);
    end();
    expect(await answer).toEqual({ ok: true });
    const all = await read(runId, after);
    expect(all[0].id).toBe(started[0].id);
    expect(words(all).filter((word) => word === "RUN_STARTED")).toHaveLength(1);
    expect(words(all).at(-1)).toBe("RUN_FINISHED completed");
  });

  it("a page loaded while the flow works reads a run that works, not its old end", async () => {
    const runId = await stoppedRun();
    const { answer, working, end } = resume(runId);
    await working;
    let starts = 0;
    expect(words(await read(runId, "", (frame) => frame.type === "RUN_STARTED" && ++starts === 2))).toEqual(["RUN_STARTED", "RUN_STARTED"]);
    end();
    await answer;
  });

  it.each([["completed", "RUN_FINISHED completed"], ["failed", "RUN_ERROR"], ["input-required", "INTERRUPT"]])(
    "a page loaded after the resumed flow answered '%s' reads that, not the old end", async (state, last) => {
      const runId = await stoppedRun();
      const { answer, end } = resume(runId, state);
      end();
      await answer;
      const frames = words(await read(runId, "", (frame) => last.startsWith(frame.type) && frame.status !== "stopped"));
      expect(frames).not.toContain("RUN_FINISHED stopped");
      expect(frames.at(-1)).toBe(last);
    });

  it("a run stopped again after its resume reads as stopped", async () => {
    const runId = await stoppedRun();
    const { answer, working, end } = resume(runId);
    await working;
    expect(await action.cancelOrchestratorAction(runId)).toEqual({ ok: true });
    end();
    await answer;
    expect(words(await read(runId))).toEqual(["RUN_STARTED", "RUN_STARTED", "RUN_FINISHED stopped"]);
  });

  it("a run that is put back because its message could not be sent reads as stopped", async () => {
    const runId = await stoppedRun();
    wire.sendTask.mockRejectedValueOnce(new Error("no connection"));
    expect(await action.resumeStoppedOrchestratorAction(runId)).toEqual({ ok: false, error: "resume failed" });
    expect(await statusOf(runId)).toBe("stopped");
    expect(words(await read(runId))).toEqual(["RUN_STARTED", "RUN_STARTED", "RUN_FINISHED stopped"]);
  });

  it("a run stopped again before its message is sent reads as stopped", async () => {
    const runId = await stoppedRun();
    wire.minting = async () => {
      wire.minting = null;
      // A stop whose end is in the log before the start of this attempt: here it writes the row alone.
      await admin.query(`UPDATE "${TEST_SCHEMA}"."agent_runs" SET status = 'stopped' WHERE id = $1`, [runId]);
      throw new Error("the run no longer runs under this attempt");
    };
    expect(await action.resumeStoppedOrchestratorAction(runId)).toEqual({ ok: false, error: "resume failed" });
    expect(words(await read(runId))).toEqual(["RUN_STARTED", "RUN_STARTED", "RUN_FINISHED stopped"]);
  });

  it("every end that a start follows is passed over, a failed one too", async () => {
    const runId = await stoppedRun();
    for (const type of ["RUN_STARTED", "RUN_ERROR", "RUN_STARTED", "RUN_FINISHED"]) await publishAgUiEvent(runId, { type, threadId: runId, runId } as never);
    expect(words(await read(runId))).toEqual(["RUN_STARTED", "RUN_STARTED", "RUN_STARTED", "RUN_FINISHED"]);
  });
});
