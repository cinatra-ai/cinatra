import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { isRunStartToolName } from "../../../chat/src/run-start-tool-names";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID } from "../agent-builder-ids";
import { dispatchAutoGateOpen, setRunWaitNotifier } from "../run-wait-notifier";

const originalSchema = process.env.SUPABASE_SCHEMA;
const TEST_SCHEMA = "cinatra_test_wait_destination_7540";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const TAG = `t7540-${randomUUID().slice(0, 8)}`;
const ORG = `${TAG}-org`;
const STARTER = `${TAG}-starter`;
const OTHER = `${TAG}-other`;
const PEOPLE = [STARTER, OTHER];
const ASSISTANT = "@example/assistant";
const RUNS = `"${TEST_SCHEMA}"."agent_runs"`;
const SHARED_LIST = `"${TEST_SCHEMA}"."extension_co_owners"`;

/** The newest interrupt of each run, as its event log would answer it. */
const frames = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readLatestAgUiInterrupt: async (runId: string) => frames.get(runId) ?? null,
}));

/** What the run raises when it hands a pause to the review surface. */
const REVIEW = { xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, reviewTaskId: "wayflow-review", schema: {}, values: {} };

vi.setConfig({ testTimeout: 60_000 });

let host: typeof import("@/lib/agent-run-wait-notifications");
let store: typeof import("../store");
let dbMod: typeof import("../db");
let c: Client;
let reconstructThreadPayload: typeof import("@/lib/assistant-thread-store").reconstructThreadPayload;
let DURABLE_ASSISTANT_TURN_FORMAT: string;

const join = (userId: string) =>
  c.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now()) ON CONFLICT DO NOTHING`,
    [`m-${userId}`, ORG, userId],
  );

describe.skipIf(!HAS_DB)("cinatra#7540 — stored links for waiting runs", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
    c = new Client({ connectionString: DB_URL });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await c.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(c, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    await c.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [ORG]);
    for (const id of PEOPLE) {
      await c.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $1, $2, true, now(), now())`,
        [id, `${id}@example.test`],
      );
    }
    for (const id of PEOPLE) await join(id);
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_templates"
         (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
       VALUES ($1, $2, 'organization', $2, 'Draft', '', '[]', '{}', '{}', '@example/draft')`,
      [`${TAG}-tpl`, ORG],
    );
    // An assistant that the people of this organization may use.
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_templates"
         (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy,
          package_name, agent_kind, assistant_config, assistant_user_id)
       VALUES ($1, $2, 'organization', $2, 'Assistant', '', '[]', '{}', '{}', $3, 'assistant', '{}', $1)`,
      [`${TAG}-assistant`, ORG, ASSISTANT],
    );
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."assistant_handles" (assistant_user_id, handle, origin, package_name)
       VALUES ($1, $1, 'extension', $2)`,
      [`${TAG}-assistant`, ASSISTANT],
    );
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."installed_extension"
         (id, package_name, owner_level, owner_id, organization_id, version, kind, source, assistant_declaration)
       VALUES ($1, $2, 'organization', $3, $3, '1.0.0', 'agent', '{}', '{}')`,
      [`${TAG}-install`, ASSISTANT, ORG],
    );
    host = await import("@/lib/agent-run-wait-notifications");
    ({ reconstructThreadPayload, DURABLE_ASSISTANT_TURN_FORMAT } = await import("@/lib/assistant-thread-store"));
    store = await import("../store");
    dbMod = await import("../db");
  }, 90_000);

  afterAll(async () => {
    await dbMod?.agentBuilderPool?.end().catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
    await c.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]).catch(() => {});
    await c.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [PEOPLE]).catch(() => {});
    await c.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]).catch(() => {});
    await c.end().catch(() => {});
    if (originalSchema === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = originalSchema;
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  });

  const offerAssistantTo = async (organizationId: string) => {
    await c.query(`DELETE FROM "${TEST_SCHEMA}"."assistant_audience" WHERE package_name = $1`, [ASSISTANT]);
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."assistant_audience" (package_name, subject_kind, subject_id)
       VALUES ($1, 'organization', $2)`,
      [ASSISTANT, organizationId],
    );
  };

  beforeEach(async () => {
    setRunWaitNotifier(host.runWaitNotifier);
    await offerAssistantTo(ORG);
  });
  afterEach(() => {
    frames.clear();
    setRunWaitNotifier(null);
  });

  /** The runs whose cards the conversation draws: the chat's own read, and its condition for a run card. */
  function shownRuns(threadId: string) {
    const messages = (reconstructThreadPayload(threadId)?.messages ?? []) as Array<{
      parts?: Array<{ kind?: string; name?: string; runId?: string }>;
    }>;
    return messages
      .flatMap((m) => m.parts ?? [])
      .flatMap((p) => (p.kind === "tool_call" && isRunStartToolName(p.name) && p.runId ? [p.runId] : []));
  }

  /** The person's message, as the client saves it. */
  async function saveMessage(threadId: string) {
    const ask = `legacy:${randomUUID()}`;
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."assistant_turns" (id, thread_id, role, content, ordinal)
       VALUES ($1, $2, 'user', $3, 0)`,
      [ask, threadId, { id: ask, role: "user", content: "Write a draft" }],
    );
  }

  async function seedRun(owner: string | null = STARTER, setup = false, saved = true) {
    const runId = randomUUID();
    const threadId = randomUUID();
    await c.query(
      `INSERT INTO ${RUNS} (id, template_id, org_id, status, input_params, run_by, a2a_task_id, title)
       VALUES ($1, $2, $3, 'running', '{}', $4, $5, 'Draft')`,
      [runId, `${TAG}-tpl`, ORG, STARTER, setup ? null : `task-${runId}`],
    );
    if (owner) {
      await c.query(
        `INSERT INTO "${TEST_SCHEMA}"."assistant_threads" (id, org_id, owner_user_id, assistant_package)
         VALUES ($1, $2, $3, $4)`,
        [threadId, ORG, owner, ASSISTANT],
      );
      if (saved) await saveMessage(threadId);
      // The assistant's turn, as the server stores it.
      await c.query(
        `INSERT INTO "${TEST_SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, content, created_at)
         VALUES ($1, $2, $3, 'assistant', $4, now() + interval '1 second')`,
        [
          randomUUID(),
          threadId,
          randomUUID(),
          {
            format: DURABLE_ASSISTANT_TURN_FORMAT,
            parts: [{ type: "tool_call", id: "call-1", name: "agent_run" }],
            dataParts: [{ kind: "agent_run", toolCallId: "call-1", runId }],
          },
        ],
      );
      // The conversation shows the run once its first message is saved.
      expect(shownRuns(threadId)).toEqual(saved ? [runId] : []);
    }
    return { runId, threadId, chat: `/chat/example/assistant/${threadId}`, page: `/agents/example/draft/${runId}` };
  }

  const actor = { orgId: ORG, can: () => true };

  async function pause(runId: string, interrupt?: Record<string, unknown>) {
    if (interrupt) frames.set(runId, { xRenderer: "a-form", schema: {}, values: {}, ...interrupt });
    // The transition sends the notification before execution writes the moment.
    await store.transitionRunStatus(runId, "running", "pending_approval", {}, actor);
  }

  async function notification(runId: string, userId = STARTER, reviewTaskId?: string) {
    const key = reviewTaskId
      ? host.autoGateOpenDedupeKey(runId, reviewTaskId)
      : host.runAwaitingHumanDedupeKey(runId);
    const { rows } = await c.query(
      `SELECT href, title, body FROM "${TEST_SCHEMA}"."notifications" WHERE dedupe_key = $1 AND user_id = $2`,
      [key, userId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  it("opens a setup field in the conversation", async () => {
    const { runId, chat } = await seedRun(STARTER, true);
    await pause(runId, { fieldName: "idea" });
    expect(await notification(runId)).toEqual({
      href: chat,
      title: '"Draft" needs your input',
      body: "Open the run to fill in the requested fields.",
    });
  });

  it("opens a context question in the conversation", async () => {
    const { runId, chat } = await seedRun();
    await pause(runId, {
      reviewTaskId: "wayflow-context",
      values: { slotMeta: { slotId: "s", resolutionMode: "ask" }, candidates: [], selectedRefs: [] },
    });
    expect((await notification(runId)).href).toBe(chat);
  });

  it("opens a plain question in the conversation and keeps its current wording", async () => {
    const { runId, chat } = await seedRun();
    await pause(runId, { reviewTaskId: "wayflow-text", values: { stepNumber: 3 } });
    expect(await notification(runId)).toEqual({
      href: chat,
      title: '"Draft" is awaiting your approval',
      body: "Open the run to review and approve the pending step.",
    });
  });

  it("opens a step review in the conversation", async () => {
    const { runId, chat } = await seedRun();
    await pause(runId, REVIEW);
    expect(await notification(runId)).toEqual({
      href: chat,
      title: '"Draft" is awaiting your approval',
      body: "Open the run to review and approve the pending step.",
    });
  });

  it("opens a publish card in the conversation", async () => {
    const { runId, chat } = await seedRun();
    const { insertParkedDecision } = await import("../publish-decision-store");
    await insertParkedDecision({
      orgId: ORG, runId, nodeId: "publish", gateTaskId: "publish-task", a2aContextId: null, surfacedValues: {},
    });
    await pause(runId);
    expect((await notification(runId)).href).toBe(chat);
  });

  it("opens the completed run's policy review in the conversation", async () => {
    const { runId, chat } = await seedRun();
    await store.transitionRunStatus(runId, "running", "completed", {}, actor);
    const { emitArtifactReviewGate } = await import("../artifact-review-gate-store");
    const reviewTaskId = `auto-review:evt-${randomUUID()}`;
    await emitArtifactReviewGate({
      runId, orgId: ORG, reviewTaskId,
      targets: [{ artifactId: randomUUID(), representationRevisionId: randomUUID() }],
    });
    await dispatchAutoGateOpen({ runId, reviewTaskId });
    expect((await notification(runId, STARTER, reviewTaskId)).href).toBe(chat);
  });

  it("opens the run page without a conversation", async () => {
    const { runId, page } = await seedRun(null);
    await pause(runId, REVIEW);
    expect((await notification(runId)).href).toBe(page);
  });

  it("opens the run page for the co-owner and the conversation for the starter", async () => {
    const { runId, chat, page } = await seedRun();
    await c.query(
      `INSERT INTO ${SHARED_LIST} (resource_kind, resource_id, user_id, granted_by) VALUES ('agent_run', $1, $2, $3)`,
      [runId, OTHER, STARTER],
    );
    await store.addRunCoOwner(runId, OTHER, STARTER);
    await pause(runId, REVIEW);
    expect((await notification(runId)).href).toBe(chat);
    expect((await notification(runId, OTHER)).href).toBe(page);
  });

  it("opens the run page when the conversation belongs to somebody else", async () => {
    const { runId, page } = await seedRun(OTHER, true);
    await pause(runId, { fieldName: "idea" });
    expect((await notification(runId)).href).toBe(page);
  });

  it("opens somebody else's conversation for an administrator, who can read it", async () => {
    const { runId, chat } = await seedRun(OTHER, true);
    await c.query(`UPDATE public."user" SET role = 'admin' WHERE id = $1`, [STARTER]);
    try {
      await pause(runId, { fieldName: "idea" });
    } finally {
      await c.query(`UPDATE public."user" SET role = NULL WHERE id = $1`, [STARTER]);
    }
    expect((await notification(runId)).href).toBe(chat);
  });

  it("opens the run page when the assistant is no longer offered to the starter", async () => {
    const { runId, page } = await seedRun();
    await offerAssistantTo(`${TAG}-another-org`);
    await pause(runId, REVIEW);
    expect((await notification(runId)).href).toBe(page);
  });

  it("opens the run page while the conversation has no saved message", async () => {
    const { runId, threadId, page } = await seedRun(STARTER, false, false);
    expect(reconstructThreadPayload(threadId)).toBeNull();
    await pause(runId, { reviewTaskId: "wayflow-text", values: { stepNumber: 3 } });
    expect((await notification(runId)).href).toBe(page);

    await saveMessage(threadId);
    expect(shownRuns(threadId)).toEqual([runId]);
  });

  it("opens the run page when the starter replaced the turn by an edit", async () => {
    const { runId, threadId, page } = await seedRun();
    await c.query(
      `UPDATE "${TEST_SCHEMA}"."assistant_turns" SET superseded_at = now() WHERE thread_id = $1 AND run_id IS NOT NULL`,
      [threadId],
    );
    expect(shownRuns(threadId)).toEqual([]);
    await pause(runId, REVIEW);
    expect((await notification(runId)).href).toBe(page);
  });
});
