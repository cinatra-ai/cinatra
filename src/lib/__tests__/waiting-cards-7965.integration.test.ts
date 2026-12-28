/**
 * cinatra#7965: an open card holds the messages that wait, on a real Postgres with the whole
 * schema of the product and the tables of the persons.
 *
 * The cards, the rights to answer them, the look and the send are the real ones. The
 * assistant and the extension that has a form are stand-ins, and a card is answered by the
 * change that its answer makes in the row behind it.
 *
 *   SUPABASE_DB_URL=<scratch DSN> REDIS_URL=<scratch Redis> pnpm test:server-owned-answer
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The last words of each question, by conversation. */
const asked = vi.hoisted(() => new Map<string, string[]>());
vi.mock("@/app/api/chat/runner", () => ({
  describeLlmRuntimeUnavailability: async () => null,
  runChatTurn: async (turn: { sessionId: string; messages: { content: string }[]; send: (event: string, data: unknown) => void }) => {
    asked.set(turn.sessionId, [...(asked.get(turn.sessionId) ?? []), turn.messages.at(-1)!.content]);
    turn.send("text", { content: "an answer" });
    turn.send("done", {});
  },
}));
/** How often the server stood still for the database. */
const sync = vi.hoisted(() => ({ reads: 0 }));
vi.mock("@/lib/postgres-sync", async (original) => {
  const real = await original<typeof import("@/lib/postgres-sync")>();
  return {
    ...real,
    runPostgresQueriesSync: (...asked: Parameters<typeof real.runPostgresQueriesSync>) => {
      sync.reads += 1;
      return real.runPostgresQueriesSync(...asked);
    },
  };
});
vi.mock("@/lib/wizard-manifest-registry", () => ({
  getAllManifests: async () => [{
    id: "offers",
    widgets: [],
    wizard: { steps: [{ widgetId: "new-offer" }], confirmation: { resourceType: "offer" } },
  }],
}));

const RUN = process.env.CINATRA_SERVER_OWNED_ANSWER_REALDB === "1";
const NAME = `t7965_cards_${process.pid}`;
const PLACE = "conversation";
const FORM_ID = "5f9c2b1e-8a4d-4c7f-9e1b-3d6a8c0f2e47";

/** A is the owner of each run, and B is in the same team and may answer nothing of A. */
const ROWS = `
  INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "userType", role) VALUES
    ('u-1', 'A', 'a@example.test', true, now(), now(), 'human', 'user'),
    ('u-2', 'B', 'b@example.test', true, now(), now(), 'human', 'user');
  INSERT INTO organization (id, name, slug, "createdAt") VALUES ('org-1', 'O', 'o', now());
  INSERT INTO team (id, name, slug, "organizationId", "createdAt") VALUES ('team-1', 'T', 't', 'org-1', now());
  INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES
    ('m-1', 'org-1', 'u-1', 'member', now()), ('m-2', 'org-1', 'u-2', 'member', now());
  INSERT INTO cinatra.agent_templates (id, name, source_nl, compiled_plan, input_schema, approval_policy, org_id, package_name)
    VALUES ('tpl-1', 'Reporter', '', '{}', '{}', '{}', 'org-1', '@example/reporter');
  INSERT INTO cinatra.installed_extension (id, package_name, owner_level, owner_id, organization_id, kind, version, source)
    VALUES ('ext-1', '@example/reporter', 'organization', 'org-1', 'org-1', 'agent', '1.0.0', '{}');`;

let admin: Client;
let db: Client;
let store: typeof import("@/lib/assistant-waiting-store");
let cards: typeof import("@/lib/assistant-runtime/waiting-cards");
let server: typeof import("@/lib/assistant-runtime/waiting-messages");
let refs: typeof import("@/lib/lifecycle/lifecycle-card-ref");
let read: typeof import("@/lib/assistant-thread-store").reconstructThreadPayload;

/** What an answer showed. `page`: a page has saved it too, in this form of its own. */
type Shown = { run?: string; views?: object[]; inStep?: object; content?: string; page?: object };

async function conversation(): Promise<string> {
  const id = `t-${randomUUID()}`;
  await db.query(`INSERT INTO cinatra."assistant_threads" (id, team_id, origin) VALUES ($1, 'team-1', 'legacy-chat')`, [id]);
  return id;
}

/** A question that a page saved, and its answer that has ended. `ago` in seconds is the time
 *  of its start. */
async function answer(threadId: string, id: string, { run, views = [], inStep, content = "", page }: Shown, ago = 60) {
  const save = (message: { id: string }) => db.query(
    `INSERT INTO cinatra."assistant_turns" (id, thread_id, role, status, content, ordinal)
     SELECT $1, $2, $3, 'completed', $4, count(*) FROM cinatra."assistant_turns" WHERE thread_id = $2 AND ordinal IS NOT NULL`,
    [`legacy:${threadId.length}:${threadId}:${message.id}`, threadId, (message as { role?: string }).role ?? "user", JSON.stringify(message)],
  );
  const cards = [...(run ? [{ kind: "agent_run", toolCallId: "call-1", runId: run }] : []), ...views, ...(inStep ? [inStep] : [])];
  await save({ id: `q-${id}`, role: "user", content: `text of q-${id}` } as { id: string });
  await db.query(
    `INSERT INTO cinatra."assistant_turns" (id, thread_id, run_id, role, status, end_reason, message_id, prompt_message_id, answer_slot, content, created_at)
     VALUES ($1, $2, $1, 'assistant', 'completed', 'done', $3, $4, 'conversation', $5, now() - $6 * interval '1 second')`,
    [randomUUID(), threadId, id, `q-${id}`, JSON.stringify({
      format: "assistant-turn-v1",
      content,
      parts: [
        { type: "tool_call", id: "call-1", name: "agent_run" }, { type: "tool_result", id: "call-1", name: "agent_run" },
        ...(content ? [{ type: "text", text: content }] : []),
      ],
      dataParts: cards,
      dataPartSlots: cards.map((card) => (card === inStep ? "call-1" : null)),
    }), ago],
  );
  if (page) await save({ id, role: "assistant", content, ...page } as { id: string });
}

/** A run of A, that began to wait for a person `ago` seconds before. */
async function agent(status: string, over: { parent?: string; ago?: number } = {}): Promise<string> {
  const id = `run-${randomUUID()}`;
  await db.query(
    `INSERT INTO cinatra."agent_runs" (id, template_id, org_id, run_by, status, input_params, parent_run_id, created_at)
     VALUES ($1, 'tpl-1', 'org-1', 'u-1', $2, '{}', $3, now() - $4 * interval '1 second')`, [id, status, over.parent ?? null, over.ago ?? 30],
  );
  return id;
}
/** The run failed, and its person started it again (`resetAgentRun`). */
const startsAgain = (runId: string, status: string) =>
  db.query(`UPDATE cinatra."agent_runs" SET status = $2, reset_generation = reset_generation + 1 WHERE id = $1`, [runId, status]);
const moves = (runId: string, status: string) =>
  db.query(`UPDATE cinatra."agent_runs" SET status = $2, pause_generation = pause_generation + ($2 = 'pending_approval')::int WHERE id = $1`, [runId, status]);

async function review(runId: string, ago = 30): Promise<{ id: string; ref: string; decide: () => Promise<unknown> }> {
  const id = `gate-${randomUUID()}`;
  await db.query(
    `INSERT INTO cinatra."artifact_review_gates" (id, run_id, org_id, review_task_id, status, pinned_targets, created_at)
     VALUES ($1, $2, 'org-1', $1, 'pending', '[]', now() - $3 * interval '1 second')`, [id, runId, ago],
  );
  return {
    id,
    ref: refs.encodeLifecycleGateRef({ runId, reviewTaskId: id })!,
    decide: () => db.query(`UPDATE cinatra."artifact_review_gates" SET status = 'resolved', disposition = 'approve', fingerprint = 'f', resolved_at = now() WHERE id = $1`, [id]),
  };
}
/** The person asked for a change, and the repair made a new review. */
const repair = (from: string, to: string) => db.query(
  `INSERT INTO cinatra."lifecycle_repair" (id, lineage_id, gate_id, org_id, base_artifact_id, base_representation_revision_id, expected_base_revision_id,
     findings, continuation_mode, attempt, route, idempotency_key, status, successor_gate_id)
   VALUES ($1, $1, $2, 'org-1', 'a', 'r', 'r', '[]', 'checkpointed', 1, 'producer_repair', $1, 'repaired', $3)`, [randomUUID(), from, to],
);
async function choiceOfSkills(runId: string, checkpoint = "recommendation") {
  const id = `park-${randomUUID()}`;
  await db.query(
    `INSERT INTO cinatra."lifecycle_continuation_park" (id, run_id, event_id, checkpoint, protected_effect, ttl_expires_at)
     VALUES ($1, $2, $1, $3, 'none', now() + interval '1 day')`, [id, runId, checkpoint],
  );
  return () => db.query(`UPDATE cinatra."lifecycle_continuation_park" SET status = 'released' WHERE id = $1`, [id]);
}

/** The agent asks whether it may publish. */
async function publishes(runId: string, over: { ago?: number; attempt?: number; status?: string } = {}) {
  const id = `publish-${randomUUID()}`;
  await db.query(
    `INSERT INTO cinatra."agent_run_publish_decisions" (id, org_id, run_id, node_id, gate_task_id, surfaced_values, created_at, expires_at, run_generation, status)
     VALUES ($1, 'org-1', $2, 'post', $1, '[]', now() - $3 * interval '1 second', now() + interval '1 day', $4, $5)`,
    [id, runId, over.ago ?? 30, over.attempt ?? 0, over.status ?? "parked"],
  );
}
/** A tool that destroys something waits for the word of the person, since `ago` seconds. */
async function parked(over: { user?: string; ago?: number; surface?: string } = {}) {
  const { parkPendingCall } = await import("@/lib/connector-instance-pending-call-store");
  const call = await parkPendingCall({
    connectorKey: "shop", instanceId: "shop-1", serverId: `server-${randomUUID()}`, toolName: "delete_page", args: { page: 7 },
    inputSchema: {}, rawAnnotations: {}, endpointUrl: "https://shop.example.test/mcp", derivedClass: "destructive",
    surface: over.surface ?? "chat", userId: over.user ?? "u-1", orgId: "org-1",
  });
  if (!("id" in call)) throw new Error(call.outcome);
  await db.query(`UPDATE cinatra."connector_instance_pending_call" SET created_at = now() - $2 * interval '1 second' WHERE id = $1`, [call.id, over.ago ?? 30]);
  return {
    denied: () => db.query(`UPDATE cinatra."connector_instance_pending_call" SET status = 'denied', args = NULL WHERE id = $1`, [call.id]),
    late: () => db.query(`UPDATE cinatra."connector_instance_pending_call" SET expires_at = now() - interval '1 second' WHERE id = $1`, [call.id]),
  };
}

/** A message that waits, as the route will store it: with the cards from before. */
async function add(threadId: string, id: string, over: { user?: string; behind?: string | null } = {}) {
  const messages = (read(threadId)?.messages ?? []) as Record<string, unknown>[];
  expect(cards.cardsFromBefore, "the server knows the open cards").toBeTypeOf("function");
  await store.addWaitingMessage({
    threadId, place: PLACE, id, content: { id, role: "user", content: `text of ${id}` },
    askedByUserId: over.user ?? "u-1", askedInOrgId: "org-1", assistant: null, behind: over.behind ?? null,
    knownCards: await cards.cardsFromBefore({ threadId, messages, behind: over.behind ?? null }),
  });
}
const sendNow = (threadId: string, id: string) =>
  store.changeWaitingMessage({ threadId, place: PLACE, id, page: "page-a", change: { kind: "send-now" } });
const look = (threadId: string) => server.lookAtWaiting({ threadId, place: PLACE });
const lane = async (threadId: string) => (await store.readLane({ threadId, place: PLACE }))!;
/** What the lane says after a look: the hold, and which messages still wait. */
async function after(threadId: string): Promise<string> {
  await look(threadId);
  await vi.waitFor(async () => {
    const { rows } = await db.query(`SELECT 1 FROM cinatra."assistant_turns" WHERE thread_id = $1 AND status = 'running'`, [threadId]);
    expect(rows).toEqual([]);
  }, { timeout: 10_000 });
  const { hold, messages } = await lane(threadId);
  return [hold ?? "free", ...messages.map((message) => (message.refused ? `${message.id} refused` : message.id))].join(" ");
}

describe.skipIf(!RUN)("an open card and the messages that wait", () => {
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
    server = await import("@/lib/assistant-runtime/waiting-messages");
    refs = await import("@/lib/lifecycle/lifecycle-card-ref");
    read = (await import("@/lib/assistant-thread-store")).reconstructThreadPayload;
    cards = (await import("@/lib/assistant-runtime/waiting-cards").catch(() => ({}))) as typeof cards;
  }, 240_000);
  afterAll(async () => {
    await db?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    await admin.end();
    vi.unstubAllEnvs();
  });
  beforeEach(() => asked.clear());
  afterEach(async () => {
    vi.restoreAllMocks();
    // These belong to the person and not to one conversation.
    await db.query(`DELETE FROM cinatra."connector_instance_pending_call"`);
  });

  /** Each kind of card, and what its answer changes. */
  const kinds: [string, () => Promise<{ shown: Shown; answered: () => Promise<unknown> }>][] = [
    ...(["pending_approval", "pending_input", "pending_trigger"] as const).map((status): (typeof kinds)[number] => [
      `an agent that waits in ${status}`,
      async () => {
        const run = await agent(status);
        return { shown: { run }, answered: () => moves(run, "running") };
      },
    ]),
    ["a part of an agent that waits", async () => {
      const run = await agent("running");
      const part = await agent("pending_approval", { parent: run });
      return { shown: { run }, answered: () => moves(part, "running") };
    }],
    ["a review of an agent that has ended", async () => {
      const run = await agent("completed");
      const { decide } = await review(run);
      return { shown: { run }, answered: decide };
    }],
    ["a review that only its card names", async () => {
      const { ref, decide } = await review(await agent("completed"));
      return { shown: { views: [{ viewType: "artifact_review_gate", ref }] }, answered: decide };
    }],
    ["the next review after a change", async () => {
      const [first, next] = [await review(await agent("completed")), await review(await agent("completed"))];
      await first.decide();
      await repair(first.id, next.id);
      return { shown: { inStep: { viewType: "artifact_review_gate", ref: first.ref } }, answered: next.decide };
    }],
    ["the choice of skills", async () => {
      const run = await agent("queued");
      return { shown: { run }, answered: await choiceOfSkills(run) };
    }],
    ["a tool that destroys something", async () => {
      const { denied } = await parked();
      return { shown: { content: "Shall I delete it?" }, answered: denied };
    }],
    ["the same tool, whose time runs out", async () => {
      const { late } = await parked();
      return { shown: { content: "Shall I delete it?" }, answered: late };
    }],
    ["the schedule of an agent", async () => {
      const run = await agent("pending_trigger");
      const ref = refs.encodeScheduleRunRef({ runId: run })!;
      return { shown: { views: [{ viewType: "trigger_schedule_proposal", ref }] }, answered: () => moves(run, "running") };
    }],
    ...([
      ["in its steps", (run: string) => ({ parts: [{ kind: "tool_call", id: "call-1", name: "agent_run", status: "completed", runId: run }] })],
      ["without its steps", (run: string) => ({ thoughtGroups: [{ id: "main", toolCalls: [{ id: "call-1", name: "agent_run", status: "completed", runId: run }] }] })],
    ] as const).map(([form, page]): (typeof kinds)[number] => [`an agent in the copy of a page, ${form}`, async () => {
      const run = await agent("pending_input");
      return { shown: { page: page(run) }, answered: () => moves(run, "running") };
    }]),
    ["a review in the copy of a page with several assistants", async () => {
      const { ref, decide } = await review(await agent("completed"));
      const step = { kind: "tool_call", id: "call-1", name: "artifact_create", status: "completed", views: [{ viewType: "artifact_review_gate", ref }] };
      return { shown: { page: { lifecycleParts: [step] } }, answered: decide };
    }],
    ["the proposal of a schedule", async () => {
      const { mintTriggerScheduleProposalToken } = await import("@/lib/trigger-schedule-proposal-token");
      const { token: ref, consumeKey } = mintTriggerScheduleProposalToken({ templateId: "tpl-1", userId: "u-1", orgId: "org-1", schedule: { kind: "immediate" } })!;
      return {
        shown: { views: [{ viewType: "trigger_schedule_proposal", ref }] },
        answered: async () => db.query(
          `INSERT INTO cinatra."trigger_schedule_proposal_consumes" (consume_key, run_id, org_id, template_id, consumed_by) VALUES ($1, $2, 'org-1', 'tpl-1', 'u-1')`,
          [consumeKey, await agent("completed")],
        ),
      };
    }],
  ];

  it.each(kinds)("holds the messages for %s, until the person has answered it", async (_kind, make) => {
    const thread = await conversation();
    const { shown, answered } = await make();
    await answer(thread, "a-1", shown);
    await add(thread, "m-1", { behind: "a-1" });
    await add(thread, "m-2", { behind: "a-1" });
    expect(await after(thread)).toBe("card m-1 m-2");
    // It can wait for days, so from here on nobody else waits for a look.
    sync.reads = 0;
    expect(await after(thread)).toBe("card m-1 m-2");
    expect(await after(thread)).toBe("card m-1 m-2");
    expect(sync.reads).toBe(0);
    await answered();
    expect(await after(thread)).toBe("free");
    expect(asked.get(thread)).toEqual(["text of m-2"]);
  });

  it("holds nothing for a card from before the answer that the page saw, and the next question of its agent holds", async () => {
    const thread = await conversation();
    const run = await agent("pending_approval", { ago: 300 });
    await answer(thread, "a-1", { run }, 400);
    await answer(thread, "a-2", { content: "Something else." }, 60);
    await add(thread, "m-1", { behind: "a-2" });
    expect(await after(thread)).toBe("free");
    expect(asked.get(thread)).toEqual(["text of m-1"]);

    await add(thread, "m-2", { behind: "a-2" });
    await moves(run, "running");
    await moves(run, "pending_approval");
    expect(await after(thread)).toBe("card m-2");
  });

  it.each(["pending_input", "pending_trigger"])("holds for a card from before that comes again after a new start: %s", async (status) => {
    const thread = await conversation();
    const run = await agent(status, { ago: 300 });
    await answer(thread, "a-1", { run }, 400);
    await answer(thread, "a-2", { content: "Something else." }, 60);
    await add(thread, "m-1", { behind: "a-2" });
    await moves(run, "failed");
    await startsAgain(run, status);
    expect(await after(thread)).toBe("card m-1");
  });

  it("holds for a new question of an agent that began before the answer, and that has published before", async () => {
    const thread = await conversation();
    const run = await agent("pending_approval", { ago: 300 });
    await publishes(run, { ago: 200, status: "released" });
    await db.query(
      `INSERT INTO cinatra."agent_run_hitl_gates" (run_id, review_task_id, x_renderer, input_schema, gate_values, materialized_at)
       VALUES ($1, 'task-1', 'form', '{}', '{}', now() - interval '30 seconds')`, [run]);
    await answer(thread, "a-1", { run }, 60);
    await add(thread, "m-1", { behind: "a-1" });
    expect(await after(thread)).toBe("card m-1");
  });

  it("holds for the question whether an old agent may publish, and not for that of an earlier attempt", async () => {
    const [thread, other] = [await conversation(), await conversation()];
    const [run, again] = [await agent("pending_approval", { ago: 300 }), await agent("pending_approval", { ago: 300 })];
    await publishes(run);
    await publishes(again, { attempt: -1 });
    await answer(thread, "a-1", { run }, 60);
    await answer(other, "a-1", { run: again }, 60);
    for (const id of [thread, other]) await add(id, "m-1", { behind: "a-1" });
    expect(await after(thread)).toBe("card m-1");
    expect(await after(other)).toBe("free");
  });

  it("holds for the question whether to publish of an agent that belongs to nobody, whoever of the organization wrote", async () => {
    const run = await agent("pending_approval");
    await publishes(run);
    const holds = async (user: string) => {
      const thread = await conversation();
      await answer(thread, "a-1", { run });
      await add(thread, "m-1", { behind: "a-1", user });
      return after(thread);
    };
    expect([await holds("u-1"), await holds("u-2")]).toEqual(["card m-1", "free"]);
    await db.query(`UPDATE cinatra."agent_runs" SET run_by = NULL WHERE id = $1`, [run]);
    expect([await holds("u-1"), await holds("u-2")]).toEqual(["card m-1", "card m-1"]);
  });

  describe("a tool that waits for a yes", () => {
    /** Asked without the cards that the person knew: whether there is one at all. */
    const waits = (threadId: string) =>
      cards.cardWaitsFor({ threadId, messages: (read(threadId)?.messages ?? []) as Record<string, unknown>[], known: [], userId: "u-1", orgId: "org-1" }).then((card) => card !== null);

    it.each([
      ["of another person", () => parked({ user: "u-2" })],
      ["from before the answer", () => parked({ ago: 90 })],
      ["that came after the answer", () => parked({ ago: -5 })],
      ["that did not come from a conversation", () => parked({ surface: "session" })],
      ["whose time is over", async () => (await parked()).late()],
    ])("holds nothing when it is one %s", async (_which, make) => {
      const thread = await conversation();
      await make();
      await answer(thread, "a-1", { content: "Something else." }, 60);
      expect(await waits(thread)).toBe(false);
    });

    it("holds in the conversation whose answer called it, and not in another one", async () => {
      const [thread, other] = [await conversation(), await conversation()];
      await parked();
      for (const id of [thread, other]) await answer(id, "a-1", { content: "Shall I delete it?" }, 60);
      // Its answer was over before that. Its page has saved the question again since then.
      await db.query(`UPDATE cinatra."assistant_turns" SET updated_at = now() - interval '50 seconds' WHERE thread_id = $1 AND run_id IS NOT NULL`, [other]);
      await db.query(`UPDATE cinatra."assistant_turns" SET created_at = now() - interval '60 seconds' WHERE thread_id = $1 AND run_id IS NULL`, [other]);
      expect([await waits(thread), await waits(other)]).toEqual([true, false]);
    });

    it("holds nothing when the person asked again", async () => {
      const thread = await conversation();
      await parked();
      await answer(thread, "a-1", { content: "Shall I delete it?" }, 60);
      expect(await waits(thread)).toBe(true);
      await db.query(`UPDATE cinatra."assistant_turns" SET superseded_at = now() WHERE thread_id = $1`, [thread]);
      await answer(thread, "a-2", { content: "Something else." }, 5);
      expect(await waits(thread)).toBe(false);
    });
  });

  it("holds nothing for an agent that waits for a check and not for a person", async () => {
    const thread = await conversation();
    const run = await agent("running");
    await choiceOfSkills(run, "verification");
    await answer(thread, "a-1", { run });
    await add(thread, "m-1", { behind: "a-1" });
    expect(await after(thread)).toBe("free");
  });

  it("goes on holding when the person writes another message at the open card", async () => {
    const thread = await conversation();
    await answer(thread, "a-1", { run: await agent("pending_input") });
    await add(thread, "m-1", { behind: "a-1" });
    expect(await after(thread)).toBe("card m-1");
    await add(thread, "m-2");
    expect(await after(thread)).toBe("card m-1 m-2");
  });

  it("holds nothing for a card that was open when the person wrote after the answer", async () => {
    const thread = await conversation();
    await answer(thread, "a-1", { run: await agent("pending_input") });
    await add(thread, "m-1");
    expect(await after(thread)).toBe("free");
  });

  it("does not let an older look put its card in the place of a newer one", async () => {
    const thread = await conversation();
    await answer(thread, "a-1", { run: await agent("pending_input") });
    await add(thread, "m-1", { behind: "a-1" });
    expect(await after(thread)).toBe("card m-1");
    // Two servers look at the same state, and the slower one still has the old rights.
    const { version, rows } = await lane(thread);
    const where = { threadId: thread, place: PLACE };
    expect(await store.holdLane(where, version, "card", { card: "newer", rows })).toBe(true);
    expect(await store.holdLane(where, version, "card", { card: "older", rows })).toBe(false);
    expect((await lane(thread)).heldBy).toBe("newer");
  });

  it("takes them along when the person goes on after an error, with the card still there", async () => {
    const thread = await conversation();
    await answer(thread, "a-1", { run: await agent("pending_input") });
    await add(thread, "m-1", { behind: "a-1" });
    const { version } = await lane(thread);
    expect(await store.holdLane({ threadId: thread, place: PLACE }, version, "error")).toBe(true);
    await add(thread, "m-2");
    expect(await after(thread)).toBe("free");
    expect(asked.get(thread)).toEqual(["text of m-2"]);
  });

  it("holds the message behind one that nobody may send, when its card came after it", async () => {
    const thread = await conversation();
    await add(thread, "m-1", { user: "u-2" });
    await db.query(`DELETE FROM member WHERE "userId" = 'u-2'`);
    try {
      expect(await after(thread)).toBe("free m-1 refused");
      await answer(thread, "a-1", { run: await agent("pending_input") });
      await answer(thread, "a-2", { run: await agent("pending_input", { ago: 1 }) }, 5);
      await add(thread, "m-2", { behind: "a-2" });
      expect(await after(thread)).toBe("card m-1 refused m-2");
      expect((await lane(thread)).knownCards).toHaveLength(1);
    } finally {
      await db.query(`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ('m-2', 'org-1', 'u-2', 'member', now())`);
    }
  });

  it("holds the messages of the person who may answer the card, and not those of another one", async () => {
    const thread = await conversation();
    await answer(thread, "a-1", { run: await agent("pending_approval") });
    await add(thread, "m-1", { behind: "a-1", user: "u-2" });
    await add(thread, "m-2", { behind: "a-1" });
    // The first ones are of B, who waits for nobody. Then those of A meet the card.
    expect(await after(thread)).toBe("free m-2");
    expect(await after(thread)).toBe("card m-2");
    expect(asked.get(thread)).toEqual(["text of m-1"]);
  });

  describe("looks at everything again, and not only at the card that holds,", () => {
    /** The card of A holds a message of A and then one of `user`. */
    async function held(user = "u-1") {
      const thread = await conversation();
      const run = await agent("pending_approval");
      await answer(thread, "a-1", { run });
      await add(thread, "m-1", { behind: "a-1" });
      await add(thread, "m-2", { behind: "a-1", user });
      expect(await after(thread)).toBe("card m-1 m-2");
      return { thread, run };
    }

    it("when the message of the person who may answer it is gone", async () => {
      const { thread } = await held("u-2");
      await store.changeWaitingMessage({ threadId: thread, place: PLACE, id: "m-1", page: "page-a", change: { kind: "delete" } });
      expect(await after(thread)).toBe("free");
      expect(asked.get(thread)).toEqual(["text of m-2"]);
    });

    it("when the question behind the card was asked again", async () => {
      const { thread } = await held();
      await db.query(`UPDATE cinatra."assistant_turns" SET superseded_at = now() WHERE thread_id = $1`, [thread]);
      await answer(thread, "a-2", { content: "Something else." }, 5);
      expect(await after(thread)).toBe("free");
    });

    it("when the answer with the card was taken out, and nothing came for it", async () => {
      const { thread } = await held();
      await answer(thread, "a-2", { content: "Something else." }, 5);
      expect(await after(thread)).toBe("card m-1 m-2");
      await db.query(`UPDATE cinatra."assistant_turns" SET superseded_at = now() WHERE thread_id = $1 AND message_id = 'a-1'`, [thread]);
      expect(await after(thread)).toBe("free");
    });

    it("after five minutes, because the person can have lost the right to answer it", async () => {
      const { thread, run } = await held();
      await db.query(`UPDATE cinatra."agent_runs" SET run_by = 'u-2' WHERE id = $1`, [run]);
      expect(await after(thread)).toBe("card m-1 m-2");
      const later = (minutes: number) => db.query(
        `UPDATE cinatra."assistant_waiting_lanes" SET held_by = jsonb_set(held_by, '{until}', to_jsonb((held_by->>'until')::timestamptz - $2 * interval '1 minute'))
          WHERE thread_id = $1`, [thread, minutes]);
      await later(4);
      expect(await after(thread)).toBe("card m-1 m-2");
      await later(1);
      expect(await after(thread)).toBe("free");
    });
  });

  it("never answers a card with a message, whatever the message says", async () => {
    const thread = await conversation();
    const { ref, id } = await review(await agent("completed"));
    await answer(thread, "a-1", { views: [{ viewType: "artifact_review_gate", ref }] });
    await add(thread, "yes, approve it", { behind: "a-1" });
    expect(await after(thread)).toBe("card yes, approve it");
    await sendNow(thread, "yes, approve it");
    expect(await after(thread)).toBe("free");
    const { rows } = await db.query(`SELECT status, disposition FROM cinatra."artifact_review_gates" WHERE id = $1`, [id]);
    expect(rows).toEqual([{ status: "pending", disposition: null }]);
  });

  it("goes on holding the others after \"Send now\"", async () => {
    const thread = await conversation();
    const run = await agent("pending_input");
    await answer(thread, "a-1", { run });
    for (const id of ["m-1", "m-2", "m-3"]) await add(thread, id, { behind: "a-1" });
    expect(await after(thread)).toBe("card m-1 m-2 m-3");
    await sendNow(thread, "m-2");
    expect(await after(thread)).toBe("free m-1 m-3");
    expect(await after(thread)).toBe("card m-1 m-3");
    expect(asked.get(thread)).toEqual(["text of m-2"]);
    await moves(run, "running");
    expect(await after(thread)).toBe("free");
  });

  describe("a form in the text", () => {
    it.each([
      ["a step of the form", `[widget:new-offer:${FORM_ID}]`],
      ["a form of the extension", `[widget:offers.price:${FORM_ID}]`],
      ["its last step", `Is it right? [confirm-offer:${FORM_ID}]`],
    ])("holds them until the person has sent it, and its next step holds them again: %s", async (_what, content) => {
      const thread = await conversation();
      await answer(thread, "a-1", { content }, 60);
      await add(thread, "m-1", { behind: "a-1" });
      expect(await after(thread)).toBe("card m-1");
      sync.reads = 0;
      expect(await after(thread)).toBe("card m-1");
      expect(sync.reads).toBe(0);
      await answer(thread, "a-2", { content }, 0);
      expect(await after(thread)).toBe("card m-1");
      await answer(thread, "a-3", { content: "Thank you." }, -1);
      expect(await after(thread)).toBe("free");
      expect(asked.get(thread)).toEqual(["text of m-1"]);
    });

    it.each([
      ["an extension that is not there", `[widget:invoices.new:${FORM_ID}]`],
      ["another last step", `[confirm-invoice:${FORM_ID}]`],
      ["words that only look like one", "[widget:new-offer] and [confirm-offer:soon]"],
    ])("holds nothing for %s", async (_what, content) => {
      const thread = await conversation();
      await answer(thread, "a-1", { content });
      await add(thread, "m-1", { behind: "a-1" });
      expect(await after(thread)).toBe("free");
    });

    it("holds nothing when it stood there before the person wrote", async () => {
      const thread = await conversation();
      await answer(thread, "a-1", { content: `[widget:new-offer:${FORM_ID}]` });
      await add(thread, "m-1");
      expect(await after(thread)).toBe("free");
      expect(asked.get(thread)).toEqual(["text of m-1"]);
    });

    it("holds nothing when a word of the person already stands behind it", async () => {
      const messages = [
        { id: "a-1", role: "assistant", content: `[widget:new-offer:${FORM_ID}]` },
        { id: "q-2", role: "user", content: "Something else" },
      ];
      const waits = (shown: typeof messages) =>
        cards.cardWaitsFor({ threadId: "t-form", messages: shown, known: [], userId: "u-1", orgId: "org-1" }).then((card) => card !== null);
      expect(await waits(messages.slice(0, 1))).toBe(true);
      expect(await waits(messages)).toBe(false);
    });

    it("holds nothing when the page does not offer it any more", async () => {
      const thread = await conversation();
      const content = `[widget:new-offer:${FORM_ID}]`;
      await answer(thread, "a-1", { content });
      await add(thread, "m-1", { behind: "a-1" });
      await add(thread, "m-2", { behind: "a-1" });
      await sendNow(thread, "m-2");
      expect(await after(thread)).toBe("free m-1");
      expect(await after(thread)).toBe("free");
      expect(asked.get(thread)).toEqual(["text of m-2", "text of m-1"]);
    });
  });

  it.each([
    ["the runs", `cinatra."agent_runs"`], ["the persons", `public."member"`], ["the teams", `public."teamMember"`],
  ])("sends nothing and holds nobody when it cannot read %s", async (_what, name) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const thread = await conversation();
    await answer(thread, "a-1", { run: await agent("pending_input") });
    await add(thread, "m-1", { behind: "a-1" });
    const [schema] = name.split(".");
    await db.query(`ALTER TABLE ${name} RENAME TO gone`);
    try {
      expect(await after(thread)).toBe("free m-1");
    } finally {
      await db.query(`ALTER TABLE ${schema}.gone RENAME TO ${name.split(".")[1]}`);
    }
    expect(said).toHaveBeenCalled();
    expect(asked.get(thread)).toBeUndefined();
    expect(await after(thread)).toBe("card m-1");
  });

  it("looks at a card in each round for ten minutes, then once in a minute, and changes nothing for the pages", async () => {
    const thread = await conversation();
    const run = await agent("pending_input");
    await answer(thread, "a-1", { run });
    await add(thread, "m-1", { behind: "a-1" });
    const isDue = async () => (await store.lanesToLookAt()).some(({ threadId }) => threadId === thread);
    const before = await lane(thread);
    expect(await after(thread)).toBe("card m-1");
    const { version } = await lane(thread);
    // The pages show the hold, so they hear of it once.
    expect(BigInt(version)).toBe(BigInt(before.version) + BigInt(1));
    expect(await isDue()).toBe(true);
    await look(thread);
    expect(await isDue()).toBe(true);
    await db.query(`UPDATE cinatra."assistant_waiting_lanes" SET held_at = held_at - interval '11 minutes' WHERE thread_id = $1`, [thread]);
    await look(thread);
    expect(await isDue()).toBe(false);
    expect((await lane(thread)).version).toBe(version);
    const { rows } = await db.query(
      `SELECT EXTRACT(EPOCH FROM look_after - now())::int BETWEEN 50 AND 60 AS soon FROM cinatra."assistant_waiting_lanes" WHERE thread_id = $1`, [thread]);
    expect(rows).toEqual([{ soon: true }]);
    await db.query(`UPDATE cinatra."assistant_waiting_lanes" SET look_after = now() WHERE thread_id = $1`, [thread]);
    expect(await isDue()).toBe(true);
    await look(thread);
    expect(await isDue()).toBe(false);
    await moves(run, "running");
    expect(await after(thread)).toBe("free");
  });
});
