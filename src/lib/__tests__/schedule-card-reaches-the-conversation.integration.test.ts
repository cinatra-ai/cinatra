/**
 * THE SCHEDULE CARD REACHES THE CONVERSATION, ON A REAL DATABASE (cinatra#3044).
 *
 * Plan (B) §6, verbatim: "a run a person starts from a conversation reaches the
 * schedule moment with its card in that conversation, never a silent wait".
 *
 * The two fixtures that covered this road before drove the OUTBOX directly and
 * handed it a reference they had invented — `"sched-ref-1"`, `sched-${uuid}` —
 * so both stayed green while the surface was empty: nothing in them asked where
 * a reference comes from, and the answer on the real road was "nowhere". This
 * suite drives the COORDINATOR instead, against a real Postgres, with the real
 * host writer wired into the real seam, and reads back both places the card has
 * to be: the run's own row, and the turn the run is playing out in.
 *
 * THE FOUR LEGS:
 *
 *   1. The moment opened the way the executor opens it — with the run-scoped
 *      reference minted on the run path — lands `lifecycle_card_ref` on the row,
 *      and the `trigger_schedule_proposal` part in the run's own turn, at the
 *      `agent_run` call that dispatched it. No tool call is involved.
 *   2. THE DEFECT, PINNED. A moment opened with NO reference — which is exactly
 *      what the executor did before this change — states the moment and writes
 *      NOTHING into the turn. This is the host's own rule ("nothing here invents
 *      a reference it was not given"), and it is why the missing mint was a
 *      complete account of the empty conversation.
 *   3. A run that is not playing out in a conversation gets no part anywhere —
 *      the ordinary case for a schedule firing, another agent, an outside system.
 *   4. Stating the moment again does not give the person a second card.
 *
 * DB-gated exactly as its sibling in this tier is. Run with:
 *   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Client } from "pg";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { findChatConversationPathForAgentRun } from "@/lib/agent-run-conversation-path";
import { IMPLICIT_DEFAULT_ASSISTANT_PACKAGE, reconstructThreadPayload } from "@/lib/assistant-thread-store";
import { readUserIsPlatformAdminStrict } from "@/lib/better-auth-db";
import {
  DEFAULT_CHAT_ROUTE_RESOLVER_DEPS,
  resolveChatRoute,
  resolveChatRouteForCurrentActor,
} from "@/lib/chat-route-resolver";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { mintTriggerScheduleProposalToken } from "@/lib/trigger-schedule-proposal-token";
import { db } from "@cinatra-ai/agents/db";
import { spendProposalWithinTx } from "../../../packages/agents/src/trigger-schedule-proposal-store";
import { encodeScheduleRunRef, decodeScheduleRunRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { lifecycleRunOutbox } from "@/lib/lifecycle/lifecycle-run-outbox";
import { setLifecyclePartOutbox } from "@cinatra-ai/agents/lifecycle-part-outbox";
import { stateRunScheduleMoment } from "@cinatra-ai/agents/lifecycle-coordinator";

// Who is signed in. Nobody is, while the link is made: a worker makes it too.
const signedIn = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAuthSession: async () => signedIn.session,
}));

// The real reader; one case lets it fail.
vi.mock("@/lib/better-auth-db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/better-auth-db")>();
  return { ...real, readUserIsPlatformAdminStrict: vi.fn(real.readUserIsPlatformAdminStrict) };
});

// The real registry; one case adds an installed assistant that serves websites.
const installed = vi.hoisted(() => ({ more: [] as unknown[] }));
vi.mock("@/lib/assistant-registry-reader", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/assistant-registry-reader")>();
  return {
    ...real,
    readAssistantRegistryForActor: async (...asked: Parameters<typeof real.readAssistantRegistryForActor>) =>
      [...(await real.readAssistantRegistryForActor(...asked)), ...installed.more],
  };
});

// The real store, watched: some cases ask which chats a lookup rebuilds.
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return { ...real, runPostgresQueriesSync: vi.fn(real.runPostgresQueriesSync as typeof runPostgresQueriesSync) };
});

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
// The CI placeholder DSN names `unused` in every field, so a connection string
// carrying it is "no database" rather than one to try. Same reading as the
// sibling suite in this tier, expressed without repeating the literal.
const HAS_DB = DB_URL !== "" && !DB_URL.includes("unused");
const describeDb = HAS_DB ? describe : describe.skip;

const IN_DEDICATED_LANE = process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1";
const ALLOW_SKIP = process.env.X2928_ALLOW_SKIP === "1";

if (IN_DEDICATED_LANE && !ALLOW_SKIP && !HAS_DB) {
  throw new Error(
    "the cinatra#3044 leg of the lifecycle-moment lane needs a live Postgres: set " +
      "SUPABASE_DB_URL to a real connection string. Refusing to skip — a skipped " +
      "proof that a card reaches a conversation proves nothing.",
  );
}

const TEST_SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x2928";
const q = (s: string) => s.replaceAll('"', '""');
const RUNS = `"${q(TEST_SCHEMA)}"."agent_runs"`;
const THREADS = `"${q(TEST_SCHEMA)}"."assistant_threads"`;
const TURNS = `"${q(TEST_SCHEMA)}"."assistant_turns"`;

const TEMPLATE_ID = "tpl-x3044";
const ORG_ID = "org-x3044";

let admin: Client;

/** The write authority the coordinator's record carries — built, never minted:
 *  the mint helpers are named consumers behind the org-write boundary gate, and
 *  the kernel checks the interface and then re-reads the organization itself. */
function writeAuthority() {
  return {
    orgId: ORG_ID,
    can: (capability: string) => capability === "run.execute",
  } as unknown as Parameters<typeof stateRunScheduleMoment>[0]["authority"];
}

async function seedOrganization(): Promise<void> {
  await admin.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt")
     VALUES ($1, 'x3044', $1, now())
     ON CONFLICT (id) DO NOTHING`,
    [ORG_ID],
  );
}

async function seedTemplate(): Promise<void> {
  await admin.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates"
       (id, name, description, source_nl, compiled_plan, input_schema, approval_policy, status, package_name, org_id)
     VALUES ($1, 'x3044', 'schedule card fixture', '', '[]', '{}', '{"steps":[]}', 'published', '@cinatra/x3044', $2)
     ON CONFLICT (id) DO NOTHING`,
    [TEMPLATE_ID, ORG_ID],
  );
}

/** A run as the setup hand-off leaves it: parked, waiting for its schedule. */
async function seedWaitingRun(id: string): Promise<void> {
  await admin.query(
    `INSERT INTO ${RUNS} (id, template_id, input_params, status, org_id)
     VALUES ($1, $2, '{}', 'pending_trigger', $3)
     ON CONFLICT (id) DO NOTHING`,
    [id, TEMPLATE_ID, ORG_ID],
  );
}

/**
 * The turn as the STREAM ROUTE persists it: the run's own dispatch pointer, and
 * nothing the model asked for. This is the shape the outbox has to find and
 * inject into — the server's own record, not the client's copy of it.
 */
async function seedConversationTurn(runId: string): Promise<{
  turnId: string;
  dispatchCall: string;
}> {
  const threadId = `thread-${runId}`;
  const turnId = `turn-${runId}`;
  const dispatchCall = `call-${runId}`;
  await admin.query(
    `INSERT INTO ${THREADS} (id, org_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
    [threadId, ORG_ID],
  );
  await admin.query(
    `INSERT INTO ${TURNS} (id, thread_id, role, status, content)
     VALUES ($1, $2, 'assistant', 'completed', $3::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [
      turnId,
      threadId,
      JSON.stringify({
        format: "assistant-turn-v1",
        role: "assistant",
        content: "",
        parts: [{ type: "tool_call", id: dispatchCall, name: "agent_run" }],
        dataParts: [{ kind: "agent_run", toolCallId: dispatchCall, runId }],
        dataPartSlots: [dispatchCall],
      }),
    ],
  );
  return { turnId, dispatchCall };
}

type Triple = {
  lifecycle_moment: string | null;
  lifecycle_card_kind: string | null;
  lifecycle_card_ref: string | null;
};

async function readTriple(id: string): Promise<Triple | null> {
  const res = await admin.query(
    `SELECT lifecycle_moment, lifecycle_card_kind, lifecycle_card_ref FROM ${RUNS} WHERE id = $1`,
    [id],
  );
  return (res.rows[0] ?? null) as Triple | null;
}

type InjectedPart = { viewType?: string; schemaVersion?: number; ref?: string };

async function readTurnContent(turnId: string): Promise<Record<string, unknown>> {
  const res = await admin.query(`SELECT content FROM ${TURNS} WHERE id = $1`, [turnId]);
  return (res.rows[0]?.content ?? {}) as Record<string, unknown>;
}

/** Every schedule card this turn carries, in order. */
function scheduleParts(content: Record<string, unknown>): InjectedPart[] {
  const parts = Array.isArray(content.dataParts) ? (content.dataParts as InjectedPart[]) : [];
  return parts.filter((p) => p.viewType === "trigger_schedule_proposal");
}

beforeAll(async () => {
  if (!HAS_DB) return;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
  for (const stmt of buildCreateStoreSchemaQueries(TEST_SCHEMA)) {
    await admin.query(stmt.text);
  }
  await seedOrganization();
  await seedTemplate();
  // THE REAL SEAM, WIRED TO THE REAL WRITER — the same injection production does
  // through `src/lib/register-lifecycle-part-outbox.ts`.
  setLifecyclePartOutbox(lifecycleRunOutbox);
}, 300_000);

afterAll(async () => {
  if (!HAS_DB) return;
  setLifecyclePartOutbox(null);
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
  await admin.end();
});

// THE CALL SITE THAT OPENS THE MOMENT IS THE ONE THAT MINTS (cinatra#3044).
//
// Every case below drives the COORDINATOR, which is the right seam for the store
// half — but the coordinator has always accepted a reference, so on its own this
// file would pass against the reverted executor (a convergence finding). The
// behaviour of the executor's call is proven in
// `packages/agents/src/__tests__/schedule-moment-carries-its-ref-3044.test.ts`;
// what is pinned HERE is that the one call site the store half depends on is
// still that call. It is a source read for the same reason
// `schedule-card-host-mounts.test.ts` takes one: the fact is a WIRING fact, and
// this tier cannot boot the whole worker to observe it.
describe("the executor is what mints the reference the store half depends on", () => {
  it("opens the schedule moment with the run-scoped schedule reference", () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const source = readFileSync(
      path.join(repoRoot, "packages/agents/src/execution.ts"),
      "utf8",
    );
    // AND IT RECORDS WHERE IT WAS MINTED (cinatra#3044, the eighth graded set).
    // This is the ONE site where the card in a conversation IS the run's own
    // schedule step, and the resolver reads that stamp to keep drawing the card
    // once a one-off has fired instead of withdrawing it. The window is wide
    // because the reason for the stamp is written where it is stated.
    expect(source).toMatch(
      /await stateRunScheduleMoment\(\{[\s\S]{0,1200}cardRef: encodeScheduleRunRef\(\{ runId, fromScheduleStep: true \}\)/,
    );
  });
});

describeDb("a run a person started from a conversation reaches its schedule moment THERE", () => {
  it("lands the reference on the run and the card in the run's own turn", async () => {
    const runId = "run-x3044-in-a-conversation";
    await seedWaitingRun(runId);
    const { turnId, dispatchCall } = await seedConversationTurn(runId);

    // Opened exactly as the executor opens it: the run-scoped schedule reference,
    // minted on the run path.
    await stateRunScheduleMoment({
      run: { id: runId, orgId: ORG_ID },
      cardRef: encodeScheduleRunRef({ runId, fromScheduleStep: true }),
      authority: writeAuthority(),
    });

    // 1. THE RUN SAYS WHAT IT IS WAITING AT, and what addresses the card.
    const triple = await readTriple(runId);
    expect(triple?.lifecycle_moment).toBe("schedule");
    expect(triple?.lifecycle_card_kind).toBe("trigger_schedule_proposal");
    expect(
      triple?.lifecycle_card_ref,
      "the run row carries no card reference, so the outbox has nothing to write",
    ).not.toBeNull();
    expect(decodeScheduleRunRef(triple!.lifecycle_card_ref!)).toEqual({
      runId,
      fromScheduleStep: true,
    });

    // 2. THE CONVERSATION CARRIES THE CARD, durably, at the dispatch it belongs to.
    const content = await readTurnContent(turnId);
    const cards = scheduleParts(content);
    expect(
      cards,
      "no trigger_schedule_proposal part reached the run's turn — the conversation still shows nothing",
    ).toHaveLength(1);
    expect(cards[0].ref).toBe(triple!.lifecycle_card_ref);
    const slots = content.dataPartSlots as unknown[];
    const provenance = content.dataPartProvenance as unknown[];
    const at = (content.dataParts as InjectedPart[]).findIndex(
      (p) => p.viewType === "trigger_schedule_proposal",
    );
    expect(slots[at]).toBe(dispatchCall);
    expect(provenance[at]).toBe("platform_injected");

    // 3. NO ASSISTANT TOOL CALL. The turn still holds the run's own dispatch and
    //    nothing the model asked for — the card arrived without one.
    const toolNames = (content.parts as Array<{ name?: string }>).map((p) => p.name);
    expect(toolNames).toEqual(["agent_run"]);
    expect(content.content).toBe("");
  });

  it("writes NOTHING for a moment opened with no reference — the defect this closes", async () => {
    const runId = "run-x3044-no-reference";
    await seedWaitingRun(runId);
    const { turnId } = await seedConversationTurn(runId);

    // The shape the executor used to open the moment in: no `cardRef` at all.
    await stateRunScheduleMoment({
      run: { id: runId, orgId: ORG_ID },
      authority: writeAuthority(),
    });

    const triple = await readTriple(runId);
    // The run's own record is never withheld — it states the moment either way.
    expect(triple?.lifecycle_moment).toBe("schedule");
    expect(triple?.lifecycle_card_ref).toBeNull();
    // …and the conversation gets nothing, because nothing invents a reference it
    // was not given.
    expect(scheduleParts(await readTurnContent(turnId))).toHaveLength(0);

    // The outbox swallows a failure, so show that the reference alone was missing.
    await stateRunScheduleMoment({
      run: { id: runId, orgId: ORG_ID },
      cardRef: encodeScheduleRunRef({ runId, fromScheduleStep: true }),
      authority: writeAuthority(),
    });
    expect(scheduleParts(await readTurnContent(turnId))).toHaveLength(1);
  });

  it("writes nothing for a run that is not playing out in a conversation", async () => {
    const runId = "run-x3044-no-conversation";
    await seedWaitingRun(runId);
    // No thread, no turn — a schedule firing, another agent, an outside system.
    // Another run's conversation is there: no card may land in it either.
    await seedConversationTurn("run-x3044-of-somebody-else");
    const turns = async () => (await admin.query(`SELECT * FROM ${TURNS} ORDER BY id`)).rows;
    const before = await turns();
    expect(before.map((turn) => turn.id)).toContain("turn-run-x3044-of-somebody-else");

    const store = vi.mocked(runPostgresQueriesSync);
    store.mockClear();
    await stateRunScheduleMoment({
      run: { id: runId, orgId: ORG_ID },
      cardRef: encodeScheduleRunRef({ runId, fromScheduleStep: true }),
      authority: writeAuthority(),
    });
    // The outbox never throws, so say that it asked for the turn and got an answer.
    const asked = store.mock.calls.findIndex(([call]) => JSON.stringify(call.queries[0]!.values).includes(runId));
    expect(store.mock.results[asked]).toMatchObject({ type: "return", value: [{ rows: [] }] });

    const triple = await readTriple(runId);
    expect(triple?.lifecycle_card_ref).toEqual(expect.any(String));
    // A card is known by its reference; the run's id is not readable in it.
    const after = await turns();
    expect(JSON.stringify(after)).not.toContain(triple!.lifecycle_card_ref!);
    expect(after).toEqual(before);
  });

  it("does not give the person a second card when the moment is stated again", async () => {
    const runId = "run-x3044-stated-twice";
    await seedWaitingRun(runId);
    const { turnId } = await seedConversationTurn(runId);
    const input = {
      run: { id: runId, orgId: ORG_ID },
      cardRef: encodeScheduleRunRef({ runId, fromScheduleStep: true }),
      authority: writeAuthority(),
    };

    await stateRunScheduleMoment(input);
    const store = vi.mocked(runPostgresQueriesSync);
    store.mockClear();
    await stateRunScheduleMoment(input);

    // The second time the outbox read the turn too, and no read failed in between.
    expect(store.mock.results.map((read) => read.type)).toEqual(store.mock.calls.map(() => "return"));
    expect(JSON.stringify(store.mock.results.map((read) => read.value))).toContain(turnId);
    expect(scheduleParts(await readTurnContent(turnId))).toHaveLength(1);
  });
});

describeDb("a run confirmed on a schedule card returns to the chat that shows the card", () => {
  const userId = "reader-x7650";
  const RUN = "run-x7650";
  const DEFAULT_PACKAGE = IMPLICIT_DEFAULT_ASSISTANT_PACKAGE;
  const SITE_PACKAGE = "@sample/site-assistant";

  /** The id of a named chat: a real one, as the route takes no other. */
  const id = (name: string) =>
    createHash("sha256").update(name).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");

  /**
   * The chat that opens when the person follows the link, or null when the run
   * keeps its own page. The /chat page's own resolver answers, with the person
   * signed in and the organization of Confirm active. A link that the page would
   * refuse fails here, and so does a lookup that fails: it throws.
   */
  async function openedChat(): Promise<string | null> {
    const link = await findChatConversationPathForAgentRun(RUN);
    if (link === null) return null;
    signedIn.session = { user: { id: userId, role: "user" }, session: { activeOrganizationId: ORG_ID } };
    const opened = await resolveChatRouteForCurrentActor(link.split("/").slice(2)).finally(() => { signedIn.session = null; });
    expect(opened.kind, `the page opens ${link}`).toBe("resolved");
    return opened.kind === "resolved" ? opened.threadId : null;
  }

  beforeAll(async () => {
    // The built-in assistant, as the first start of the product stores it.
    await admin.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates"
         (id, name, description, source_nl, compiled_plan, input_schema, approval_policy, status, package_name, org_id, agent_kind, assistant_config, assistant_user_id)
       VALUES ('tpl-x7650-assistant', 'Cinatra', '', '', '[]', '{}', '{"steps":[]}', 'published', $1, $2, 'assistant', '{}', 'assistant-x7650')`,
      [DEFAULT_PACKAGE, ORG_ID],
    );
    await admin.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."assistant_handles" (assistant_user_id, handle, package_name)
       VALUES ('assistant-x7650', 'cinatra', $1)`,
      [DEFAULT_PACKAGE],
    );
  });

  beforeEach(async () => {
    await admin.query(`DELETE FROM ${TURNS}`);
    await admin.query(`DELETE FROM ${THREADS}`);
    await admin.query(`DELETE FROM "${q(TEST_SCHEMA)}"."trigger_schedule_proposal_consumes"`);
    await admin.query(`DELETE FROM "${q(TEST_SCHEMA)}"."trigger_schedule_install_outbox"`);
  });

  type MintOptions = { expired?: boolean; original?: boolean; userId?: string; orgId?: string };
  function mint(nonce: string, opts: MintOptions = {}) {
    return mintTriggerScheduleProposalToken({
      templateId: TEMPLATE_ID,
      orgId: opts.orgId ?? ORG_ID,
      userId: opts.userId ?? userId,
      schedule: opts.original
        ? { kind: "scheduled", runAt: "2035-01-01T09:00", timezone: "UTC" }
        : { kind: "immediate" },
    }, { nonce, nowSeconds: opts.expired ? 1 : undefined })!;
  }

  const view = (ref: string) => ({ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref });

  /** A chat with what the person wrote; `minutesOld` says when it last changed, `pack` is the assistant it belongs to. */
  async function chat(threadId: string, {
    org = ORG_ID, owner = userId, minutesOld = 0, saved = true,
    pack = DEFAULT_PACKAGE as string | null, site = null as string | null, slug = null as string | null,
  } = {}) {
    await admin.query(
      `INSERT INTO ${THREADS} (id, org_id, owner_user_id, updated_at, assistant_package, instance_id, title_slug)
       VALUES ($1, $2, $3, now() - make_interval(mins => $4), $5, $6, $7)`,
      [threadId, org, owner, minutesOld, pack, site, slug],
    );
    if (saved) await savedMessage(threadId, 0, { id: "asked", role: "user", content: "Plan it." });
    return threadId;
  }

  /** A message as the chat page saves it. */
  async function savedMessage(threadId: string, ordinal: number, message: Record<string, unknown>) {
    await admin.query(
      `INSERT INTO ${TURNS} (id, thread_id, role, status, content, ordinal)
       VALUES ('legacy:' || $1 || ':' || $3::int, $1, $2, 'completed', $4::jsonb, $3::int)`,
      [threadId, message.role, ordinal, JSON.stringify(message)],
    );
  }

  /** The page's save of an answer with a card: at the call that made it, and in no other place. */
  const savedCard = (threadId: string, ref: string, ordinal = 1) =>
    savedMessage(threadId, ordinal, {
      id: "answered",
      role: "assistant",
      content: "",
      parts: [{ kind: "tool_call", id: "call-1", name: "schedule_proposal_render", views: [view(ref)] }],
    });

  /** The server's own record of an answer with a card. */
  async function serverCard(threadId: string, ref: string, n = 1) {
    const call = `call-${n}`;
    await admin.query(
      `INSERT INTO ${TURNS} (id, thread_id, run_id, role, status, content)
       VALUES ($1 || '-' || $2, $1, 'stream-' || $1 || '-' || $2, 'assistant', 'completed', $3::jsonb)`,
      [threadId, call, JSON.stringify({
        format: "assistant-turn-v1",
        role: "assistant",
        content: "",
        parts: [{ type: "tool_call", id: call, name: "schedule_proposal_render" }],
        dataParts: [view(ref)],
        dataPartSlots: [call],
      })],
    );
  }

  /** What Confirm stores, with the write Confirm itself uses. */
  async function confirm(card: ReturnType<typeof mint>) {
    await seedWaitingRun(RUN);
    await db.transaction((tx) => spendProposalWithinTx(tx, {
      consumeKey: card.consumeKey,
      runId: RUN,
      orgId: ORG_ID,
      templateId: TEMPLATE_ID,
      consumedBy: userId,
      install: { triggerType: "immediate", scheduledAt: null, cronExpression: null, timezone: "UTC" },
    }));
  }

  /** The cards of the chat, rebuilt from the store: beside an answer, and at the call that made them. */
  function cardsOf(threadId: string): unknown[] {
    type Message = { dataParts?: unknown[]; parts?: Array<{ kind: string; views?: unknown[] }> };
    const messages = (reconstructThreadPayload(threadId)?.messages ?? []) as Message[];
    return messages.flatMap((message) => [
      ...(message.dataParts ?? []),
      ...(message.parts ?? []).flatMap((part) => (part.kind === "tool_call" ? part.views ?? [] : [])),
    ]);
  }

  /** The chats that were rebuilt since the last clear, in order; one whose read failed counts too. */
  const rebuilt = () => vi.mocked(runPostgresQueriesSync).mock.calls
    .map(([call]) => call)
    .filter((call) => call.queries[1]?.text.includes(`"assistant_threads" WHERE id = $1`))
    .map((call) => call.queries[1]!.values![0]);

  it.each([
    ["the server recorded", serverCard],
    ["only the page saved, at the call that made it", savedCard],
    ["only the page saved, beside the answer", (threadId: string, ref: string) =>
      savedMessage(threadId, 1, { id: "answered", role: "assistant", content: "", dataParts: [view(ref)] })],
  ])("finds the chat by a card that %s", async (_name, put) => {
    const card = mint("shown");
    await chat(id("chat-shown"));
    await put(id("chat-shown"), card.token);
    await confirm(card);
    expect(cardsOf(id("chat-shown"))).toEqual([view(card.token)]);
    expect(await openedChat()).toBe(id("chat-shown"));
  });

  it.each([
    ["changed in a later answer", { original: true }, true],
    ["changed on the card itself", { original: true }, false],
    ["expired since", { expired: true }, false],
  ])("finds the chat of a proposal that has %s", async (_name, first, again) => {
    const shown = mint("same-proposal", first);
    const confirmed = mint("same-proposal");
    await chat(id("chat-changed"));
    await serverCard(id("chat-changed"), shown.token);
    if (again) await serverCard(id("chat-changed"), confirmed.token, 2);
    await confirm(confirmed);
    expect(await openedChat()).toBe(id("chat-changed"));
  });

  it.each([["before", true], ["after", false]])("finds the chat by the confirmed card %s a card of another proposal", async (_name, first) => {
    const card = mint("one-of-two");
    const other = mint("other-of-two");
    const shown = first ? [card, other] : [other, card];
    await chat(id("chat-two-cards"));
    await serverCard(id("chat-two-cards"), shown[0]!.token, 1);
    await serverCard(id("chat-two-cards"), shown[1]!.token, 2);
    await confirm(card);
    expect(cardsOf(id("chat-two-cards"))).toEqual(shown.map((one) => view(one.token)));
    expect(await openedChat()).toBe(id("chat-two-cards"));
  });

  // What the /chat page opens for the person decides, in the organization of Confirm.
  it.each([
    ["finds a chat that was started in another organization", { org: "org-first" }, true],
    ["finds a chat by its title", { slug: "plan-the-report" }, true],
    ["finds a chat that no assistant was recorded for", { pack: null }, true],
    ["finds such a chat by its title", { pack: null, slug: "plan-the-report" }, true],
    ["keeps the run page for such a chat of another organization", { pack: null, org: "org-first" }, false],
    ["keeps the run page for such a chat of another organization, by its title", { pack: null, org: "org-first", slug: "plan-the-report" }, false],
    ["keeps the run page for a chat of an assistant that is not installed", { pack: "@sample/removed-assistant" }, false],
    ["keeps the run page for a chat at a website that its assistant does not serve", { site: "site-1" }, false],
  ])("%s", async (_name, place, opens) => {
    const card = mint("place");
    await chat(id("chat-place"), place);
    await serverCard(id("chat-place"), card.token);
    await confirm(card);
    expect(cardsOf(id("chat-place"))).toEqual([view(card.token)]);
    expect(await openedChat()).toBe(opens ? id("chat-place") : null);
    if (opens) expect(await findChatConversationPathForAgentRun(RUN)).toBe(`/chat/${DEFAULT_PACKAGE.slice(1)}/${"slug" in place ? place.slug : id("chat-place")}`);
  });

  it("keeps the run page for a chat at a website, also where the right to the website is all that is missing", async () => {
    installed.more = [{
      packageName: SITE_PACKAGE, templateId: "tpl-x7650-site", assistantUserId: "site-x7650", handle: "site", displayName: "Site",
      origin: "extension", aliases: [], isBuiltin: false, delivery: "host-runtime", launch: { kind: "remote", targetProvider: "wordpress" },
    }];
    onTestFinished(() => { installed.more = []; });
    const card = mint("website");
    await chat(id("chat-website"), { pack: SITE_PACKAGE, site: "site-1" });
    await savedCard(id("chat-website"), card.token);
    await confirm(card);
    expect(cardsOf(id("chat-website"))).toEqual([view(card.token)]);
    signedIn.session = { user: { id: userId, role: "user" }, session: { activeOrganizationId: ORG_ID } };
    const withTheRight = await resolveChatRoute(["sample", "site-assistant", "site-1", id("chat-website")], {
      ...DEFAULT_CHAT_ROUTE_RESOLVER_DEPS,
      authorizeInstance: async () => true,
    }).finally(() => { signedIn.session = null; });
    expect(withTheRight).toMatchObject({ kind: "resolved", threadId: id("chat-website") });
    expect(await openedChat()).toBeNull();
  });

  it("passes over a newer chat that the page does not open", async () => {
    const card = mint("two-chats");
    await chat(id("chat-opens"), { minutesOld: 1 });
    await savedCard(id("chat-opens"), card.token);
    await chat(id("chat-does-not-open"), { pack: null, org: "org-first" });
    await savedCard(id("chat-does-not-open"), card.token);
    await confirm(card);
    expect(cardsOf(id("chat-does-not-open"))).toEqual([view(card.token)]);
    expect(await openedChat()).toBe(id("chat-opens"));
  });

  it("keeps the run page when the title leads to another chat", async () => {
    const card = mint("same-title");
    await chat(id("chat-with-card"), { pack: null, slug: "plan-the-report" });
    await savedCard(id("chat-with-card"), card.token);
    await chat(id("chat-same-title"), { slug: "plan-the-report" });
    await confirm(card);
    expect(cardsOf(id("chat-with-card"))).toEqual([view(card.token)]);
    expect(await openedChat()).toBeNull();
  });

  it("throws when a chat cannot be read, and does not go on to an older one", async () => {
    const card = mint("read-fails");
    await chat(id("chat-older"), { minutesOld: 1 });
    await savedCard(id("chat-older"), card.token);
    await chat(id("chat-read-fails"));
    await savedCard(id("chat-read-fails"), card.token);
    await confirm(card);
    const store = vi.mocked(runPostgresQueriesSync);
    const real = store.getMockImplementation()!;
    store.mockImplementation((call) => {
      if (call.queries.some((query) => query.values?.[0] === id("chat-read-fails"))) throw new Error("read fails");
      return real(call);
    });
    store.mockClear();
    try {
      await expect(findChatConversationPathForAgentRun(RUN)).rejects.toThrow("read fails");
      expect(rebuilt()).toEqual([id("chat-read-fails")]);
    } finally {
      store.mockImplementation(real);
    }
    expect(await openedChat()).toBe(id("chat-read-fails"));
  });

  it("throws when the page's own check cannot be asked, and does not go on to an older chat", async () => {
    const card = mint("check-fails");
    await chat(id("chat-older"), { minutesOld: 1 });
    await savedCard(id("chat-older"), card.token);
    await chat(id("chat-check-fails"));
    await savedCard(id("chat-check-fails"), card.token);
    await confirm(card);
    vi.mocked(runPostgresQueriesSync).mockClear();
    vi.mocked(readUserIsPlatformAdminStrict).mockRejectedValueOnce(new Error("check fails"));
    await expect(findChatConversationPathForAgentRun(RUN)).rejects.toThrow("check fails");
    expect(rebuilt()).toEqual([id("chat-check-fails")]);
    expect(await openedChat()).toBe(id("chat-check-fails"));
  });

  it("changes nothing in the chat it names", async () => {
    const card = mint("only-reads");
    await chat(id("chat-only-read"), { pack: null });
    await savedCard(id("chat-only-read"), card.token);
    await confirm(card);
    const row = async () => [
      (await admin.query(`SELECT * FROM ${THREADS}`)).rows,
      (await admin.query(`SELECT * FROM ${TURNS} ORDER BY id`)).rows,
    ];
    const before = await row();
    expect(await findChatConversationPathForAgentRun(RUN)).toContain(id("chat-only-read"));
    expect(await row()).toEqual(before);
  });

  it("names no chat that was never saved", async () => {
    const card = mint("not-saved");
    await chat(id("chat-not-saved"), { saved: false });
    await serverCard(id("chat-not-saved"), card.token);
    await confirm(card);
    expect(reconstructThreadPayload(id("chat-not-saved"))).toBeNull();
    expect(await openedChat()).toBeNull();
  });

  it("names no chat whose card was replaced by an edit or a new answer", async () => {
    const card = mint("replaced");
    await chat(id("chat-replaced"));
    await serverCard(id("chat-replaced"), card.token);
    await confirm(card);
    expect(await openedChat()).toBe(id("chat-replaced"));
    await admin.query(`UPDATE ${TURNS} SET superseded_at = now() WHERE run_id IS NOT NULL`);
    expect(cardsOf(id("chat-replaced"))).toEqual([]);
    expect(await openedChat()).toBeNull();
  });

  it("passes over a newer chat whose card has a version that the chat cannot show", async () => {
    const card = mint("other-version");
    await chat(id("chat-shows-it"), { minutesOld: 1 });
    await savedCard(id("chat-shows-it"), card.token);
    await chat(id("chat-cannot-show-it"));
    await savedMessage(id("chat-cannot-show-it"), 1, {
      id: "answered", role: "assistant", content: "", dataParts: [{ ...view(card.token), schemaVersion: 99 }],
    });
    await confirm(card);
    expect(cardsOf(id("chat-cannot-show-it"))).toEqual([{ ...view(card.token), schemaVersion: 99 }]);
    expect(await openedChat()).toBe(id("chat-shows-it"));
  });

  it.each([
    ["beside the text", (ref: string) => ({ dataParts: [view(ref)] })],
    ["at a call", (ref: string) => ({ parts: [{ kind: "tool_call", id: "call-1", name: "schedule_proposal_render", views: [view(ref)] }] })],
  ])("passes over a newer chat that has the card only in the person's own message, %s", async (_name, place) => {
    const card = mint("own-message");
    await chat(id("chat-shows-it"), { minutesOld: 1 });
    await savedCard(id("chat-shows-it"), card.token);
    await chat(id("chat-own-message"));
    await savedMessage(id("chat-own-message"), 1, { id: "asked-again", role: "user", content: "Again.", ...place(card.token) });
    await savedCard(id("chat-own-message"), mint("another-card").token, 2);
    await confirm(card);
    expect(cardsOf(id("chat-own-message"))).toContainEqual(view(card.token));
    expect(await openedChat()).toBe(id("chat-shows-it"));
  });

  it.each([
    ["beside it is found", true],
    ["at its call is not found", false],
  ])("an answer that ended in an error: the card %s", async (_name, beside) => {
    const card = mint("failed-answer");
    const call = { kind: "tool_call", id: "call-1", name: "schedule_proposal_render" };
    await chat(id("chat-failed-answer"));
    await savedMessage(id("chat-failed-answer"), 1, {
      id: "answered", role: "assistant", content: "", error: "The answer stopped.",
      ...(beside ? { parts: [call], dataParts: [view(card.token)] } : { parts: [{ ...call, views: [view(card.token)] }] }),
    });
    await confirm(card);
    expect(cardsOf(id("chat-failed-answer"))).toEqual([view(card.token)]);
    expect(await openedChat()).toBe(beside ? id("chat-failed-answer") : null);
  });

  it.each([
    ["person", { userId: "somebody-else" }],
    ["organization", { orgId: "org-other" }],
  ])("names no chat whose card was made for another %s", async (_name, other) => {
    const card = mint("made-for");
    const foreign = mint("made-for", other);
    expect(foreign.consumeKey).toBe(card.consumeKey);
    await chat(id("chat-foreign-card"));
    await savedCard(id("chat-foreign-card"), foreign.token);
    await confirm(card);
    expect(cardsOf(id("chat-foreign-card"))).toEqual([view(foreign.token)]);
    expect(await openedChat()).toBeNull();
  });

  it("names no chat of another person", async () => {
    const card = mint("shared");
    await chat(id("chat-shared"), { owner: "somebody-else" });
    await serverCard(id("chat-shared"), card.token);
    await confirm(card);
    expect(cardsOf(id("chat-shared"))).toEqual([view(card.token)]);
    expect(await openedChat()).toBeNull();
  });

  it("rebuilds only the person's chats with a schedule card, newest first, up to the first hit", async () => {
    const card = mint("among-many");
    await chat(id("chat-hit"), { minutesOld: 10 });
    await savedCard(id("chat-hit"), card.token);
    for (const n of [1, 2, 3]) {
      await chat(id(`chat-newer-${n}`), { minutesOld: n });
      await serverCard(id(`chat-newer-${n}`), mint(`other-${n}`).token);
      await chat(id(`chat-older-${n}`), { minutesOld: 10 + n });
      await savedCard(id(`chat-older-${n}`), card.token);
      await chat(id(`chat-without-card-${n}`));
      await savedMessage(id(`chat-without-card-${n}`), 1, {
        id: "answered", role: "assistant", content: "A trigger schedule proposal, or trigger_schedule_proposal.",
      });
      await chat(id(`chat-of-another-${n}`), { owner: "somebody-else" });
      await serverCard(id(`chat-of-another-${n}`), card.token);
    }
    await confirm(card);

    vi.mocked(runPostgresQueriesSync).mockClear();
    expect(await openedChat()).toBe(id("chat-hit"));
    expect(rebuilt()).toEqual([id("chat-newer-1"), id("chat-newer-2"), id("chat-newer-3"), id("chat-hit")]);
  });
});
