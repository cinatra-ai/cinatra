/**
 * cinatra#6437 — against a real database: a run that waits for a decision tells its
 * starter and every co-owner who may open it at the moment the row is written, once
 * each. A run that waits for anything else tells its starter alone.
 *
 * The production host writer, the real co-owner reads and the real status
 * transition run. The contended cases drive two sessions and assert that the
 * writer really stands at the other one's lock.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID } from "../agent-builder-ids";
import { GATE_OF_REVIEW_STEP } from "../gate-keys-not-from-run-inputs";
import { setRunWaitNotifier } from "../run-wait-notifier";

const TEST_SCHEMA = "cinatra_test_run_owners_told_6437";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const TAG = `t6437-${randomUUID().slice(0, 8)}`;
const ORG = `${TAG}-org`;
const STARTER = `${TAG}-starter`;
const CO_1 = `${TAG}-co1`;
const CO_2 = `${TAG}-co2`;
/** Has an account, but no membership of the organization. */
const OUTSIDER = `${TAG}-outsider`;
const PEOPLE = [STARTER, CO_1, CO_2, OUTSIDER];
const RUNS = `"${TEST_SCHEMA}"."agent_runs"`;
const OWN_LIST = `"${TEST_SCHEMA}"."run_co_owners"`;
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

const join = (userId: string) =>
  c.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now()) ON CONFLICT DO NOTHING`,
    [`m-${userId}`, ORG, userId],
  );

describe.skipIf(!HAS_DB)("cinatra#6437 — every owner of a waiting run is told, on a real database", () => {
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
    host = await import("@/lib/agent-run-wait-notifications");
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
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  });

  beforeEach(async () => {
    for (const id of [STARTER, CO_1, CO_2]) await join(id);
    setRunWaitNotifier(host.runWaitNotifier);
  });
  afterEach(() => setRunWaitNotifier(null));

  /** A run at a review with these co-owners, as an add by hand leaves them: on both lists. */
  async function seedRun(runBy: string | null, coOwners: string[], status = "pending_approval") {
    const runId = `${TAG}-run-${randomUUID()}`;
    await c.query(
      `INSERT INTO ${RUNS} (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
       VALUES ($1, $2, $3, $4, '{}', $5, $6)`,
      [runId, `${TAG}-tpl`, ORG, status, runBy, `task-${runId}`],
    );
    frames.set(runId, REVIEW);
    for (const userId of coOwners) {
      await c.query(
        `INSERT INTO ${SHARED_LIST} (resource_kind, resource_id, user_id, granted_by) VALUES ('agent_run', $1, $2, $3)`,
        [runId, userId, STARTER],
      );
      await store.addRunCoOwner(runId, userId, STARTER);
    }
    return runId;
  }

  const told = async (runId: string, key = "run-awaiting-human") =>
    (
      await c.query(
        `SELECT user_id FROM "${TEST_SCHEMA}"."notifications" WHERE dedupe_key = $1 ORDER BY user_id`,
        [`${key}:${runId}`],
      )
    ).rows.map((row: { user_id: string }) => row.user_id);
  const enter = async (runId: string) =>
    host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });

  /**
   * Run `work` while another session holds the run's row. The work must come to a
   * stop there; `meanwhile` then runs, and only then is the row let go.
   */
  async function whileRunIsHeld(
    runId: string,
    work: () => Promise<void>,
    meanwhile: (holder: Client) => Promise<unknown>,
  ) {
    const holder = new Client({ connectionString: DB_URL });
    await holder.connect();
    try {
      const { pid } = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number };
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM ${RUNS} WHERE id = $1 FOR UPDATE`, [runId]);
      let finished = false;
      const working = work().finally(() => {
        finished = true;
      });
      working.catch(() => {});
      let held = false;
      for (let i = 0; i < 400 && !finished && !held; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        held =
          (await c.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid])).rows.length > 0;
      }
      expect({ held, finished }).toEqual({ held: true, finished: false });
      await meanwhile(holder);
      await holder.query("COMMIT");
      await working;
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end().catch(() => {});
    }
  }

  it("the starter and two co-owners hold one row each, a person who is both holds one, and a repeat adds none", async () => {
    // STARTER stands on the list of co-owners too.
    const runId = await seedRun(STARTER, [STARTER, CO_1, CO_2], "running");

    await store.transitionRunStatus(runId, "running", "pending_approval", {}, { orgId: ORG, can: () => true });
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());

    await enter(runId);
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());
  });

  /** Raise a pause and stop the run at it, as the park does. */
  async function pauseAt(runId: string, pause: Record<string, unknown>) {
    frames.set(runId, { xRenderer: "a-form", schema: {}, values: {}, ...pause });
    await store.transitionRunStatus(runId, "running", "pending_approval", {}, { orgId: ORG, can: () => true });
  }
  const CHOICE = { reviewTaskId: "wayflow-pick", values: { stepNumber: 2, rows: [{ id: "a", title: "A" }] } };

  it.each<[string, Record<string, unknown>]>([
    ["a field of its setup", { reviewTaskId: "setup-question", fieldName: "idea" }],
    ["several fields of its setup", { reviewTaskId: "setup-question" }],
    [
      "what to work from",
      {
        reviewTaskId: "wayflow-context",
        values: { slotMeta: { slotId: "s", resolutionMode: "ask" }, candidates: [], selectedRefs: [] },
      },
    ],
    ["a pick from a list", CHOICE],
    ["a typed answer", { reviewTaskId: "wayflow-text", values: { stepNumber: 3 } }],
    ["something of a kind it does not know", { reviewTaskId: "a-new-kind", xRenderer: "a-new-screen" }],
    ["a setup field whose schema claims the mark", { reviewTaskId: "setup-question", fieldName: "idea", schema: { [GATE_OF_REVIEW_STEP]: true } }],
  ])("a run that asks for %s tells its starter alone", async (_what, pause) => {
    const runId = await seedRun(STARTER, [CO_1, CO_2], "running");
    await pauseAt(runId, pause);
    expect(await told(runId)).toEqual([STARTER]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["what to work from", { slotMeta: { slotId: "s", resolutionMode: "ask" }, candidates: [], selectedRefs: [] }],
    ["a typed answer", {}],
  ])("a run that asks for %s tells its starter alone, whatever its inputs are named", async (_what, values) => {
    const runId = await seedRun(STARTER, [CO_1, CO_2], "running");
    // The step with this number is marked as a review; the pause was placed at no step.
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_run_outward_action_policies" (run_id, org_id, execution_attempt_id, policy)
       VALUES ($1, $2, 'attempt', $3)`,
      [runId, ORG, { pauseSteps: { version: 1, approvalPolicy: { steps: [{ stepNumber: 2, artifactReviewTargetsInput: "drafts" }] } } }],
    );
    const inputs = {
      stepNumber: 2,
      xRenderer: REVIEW.xRenderer,
      reviewTaskId: REVIEW.reviewTaskId,
      inputSchema: { [GATE_OF_REVIEW_STEP]: true },
      [GATE_OF_REVIEW_STEP]: true,
    };
    await c.query(`UPDATE ${RUNS} SET input_params = $2 WHERE id = $1`, [runId, JSON.stringify(inputs)]);
    // The host lays the run's inputs under the values of the pause it raises.
    await pauseAt(runId, { reviewTaskId: "wayflow-ask", values: { ...inputs, ...values } });
    expect(await told(runId)).toEqual([STARTER]);
  });

  it("a pause that cannot be read tells the starter alone", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2]);
    frames.delete(runId);
    await enter(runId);
    expect(await told(runId)).toEqual([STARTER]);
  });

  it("a review tells every owner, also when the run's row still names the question before it", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2], "running");
    await c.query(`UPDATE ${RUNS} SET lifecycle_moment = 'hitl' WHERE id = $1`, [runId]);
    await pauseAt(runId, REVIEW);
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());
  });

  it("the approval gate of a step marked as a review tells every owner", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2], "running");
    await pauseAt(runId, { reviewTaskId: "wayflow-drafts", schema: { [GATE_OF_REVIEW_STEP]: true } });
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());
  });

  it("a run held on the review of what it produced tells every owner, whatever it asked last", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2], "running");
    frames.set(runId, CHOICE);
    const { encodeProducedReviewPark } = await import("../run-produced-review-hold");
    await store.transitionRunStatus(
      runId,
      "running",
      "pending_approval",
      { producedReviewPark: encodeProducedReviewPark({ status: "completed" }) },
      { orgId: ORG, can: () => true },
    );
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());
  });

  it("a confirmation card tells every owner, also behind an answered choice", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2], "running");
    const { insertParkedDecision } = await import("../publish-decision-store");
    await insertParkedDecision({
      orgId: ORG,
      runId,
      nodeId: "publish",
      gateTaskId: "publish-task",
      a2aContextId: null,
      surfacedValues: {},
    });
    await pauseAt(runId, CHOICE);
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());
  });

  it("a run with no recorded starter tells its co-owners", async () => {
    const runId = await seedRun(null, [CO_1, CO_2]);
    await enter(runId);
    expect(await told(runId)).toEqual([CO_1, CO_2]);
  });

  it("a co-owner and a starter without a membership of the organization are not told", async () => {
    const byMember = await seedRun(STARTER, [OUTSIDER, CO_1]);
    await enter(byMember);
    expect(await told(byMember)).toEqual([CO_1, STARTER].sort());

    const byOutsider = await seedRun(OUTSIDER, [CO_1]);
    await enter(byOutsider);
    expect(await told(byOutsider)).toEqual([CO_1]);
  });

  it("only co-owners with a recognized role get the wait notice and carry over to the scheduled copy", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../scheduled-run-co-owners");
    const scheduleRunId = await seedRun(STARTER, [CO_1, CO_2]);
    const runId = await seedRun(STARTER, []);
    const setRole = (userId: string, role: string) =>
      c.query(`UPDATE public."member" SET role = $3 WHERE "organizationId" = $1 AND "userId" = $2`, [ORG, userId, role]);
    try {
      await setRole(CO_1, "guest, admin ,viewer");
      await setRole(CO_2, "guest,nonmember");
      await enter(scheduleRunId);
      expect(await told(scheduleRunId)).toEqual([CO_1, STARTER].sort());

      await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId: ORG });
      const own = await c.query(`SELECT user_id FROM ${OWN_LIST} WHERE run_id = $1`, [runId]);
      const shared = await c.query(
        `SELECT user_id FROM ${SHARED_LIST} WHERE resource_kind = 'agent_run' AND resource_id = $1`,
        [runId],
      );
      expect(own.rows).toEqual([{ user_id: CO_1 }]);
      expect(shared.rows).toEqual([{ user_id: CO_1 }]);
    } finally {
      await setRole(CO_1, "member");
      await setRole(CO_2, "member");
    }
  });

  const REMOVALS: Array<[string, string]> = [
    ["is removed from the shared list", `DELETE FROM ${SHARED_LIST} WHERE resource_id = $1 AND user_id = '${CO_1}'`],
    ["is removed from the run's own list", `DELETE FROM ${OWN_LIST} WHERE run_id = $1 AND user_id = '${CO_1}'`],
    ["leaves the organization", `DELETE FROM public."member" WHERE "userId" = '${CO_1}' AND $1::text IS NOT NULL`],
  ];

  it.each(REMOVALS)("a co-owner who %s while the starter's insert waits is not told", async (_what, removal) => {
    const runId = await seedRun(STARTER, [CO_1, CO_2]);
    await whileRunIsHeld(runId, () => enter(runId), () => c.query(removal, [runId]));
    expect(await told(runId)).toEqual([CO_2, STARTER].sort());
  });

  it.each(REMOVALS)("a co-owner who %s while that person's own insert waits is not told", async (_what, removal) => {
    const runId = await seedRun(null, [CO_1]);
    await whileRunIsHeld(runId, () => enter(runId), () => c.query(removal, [runId]));
    expect(await told(runId)).toEqual([]);
  });

  it.each(REMOVALS)("a co-owner who %s in a transaction still open is not told, and the write does not wait for it", async (_what, removal) => {
    const runId = await seedRun(STARTER, [CO_1, CO_2]);
    const remover = new Client({ connectionString: DB_URL });
    await remover.connect();
    try {
      await remover.query("BEGIN");
      await remover.query(removal, [runId]);
      await enter(runId);
      expect(await told(runId)).toEqual([CO_2, STARTER].sort());
      await remover.query("COMMIT");
    } finally {
      await remover.query("ROLLBACK").catch(() => {});
      await remover.end().catch(() => {});
    }
  });

  it("a starter who is taken off the run while their insert waits is not told", async () => {
    const runId = await seedRun(STARTER, [CO_1]);
    await whileRunIsHeld(runId, () => enter(runId), (holder) =>
      holder.query(`UPDATE ${RUNS} SET run_by = NULL WHERE id = $1`, [runId]));
    expect(await told(runId)).toEqual([CO_1]);
  });

  it.each([
    ["the starter's", STARTER, []],
    ["a co-owner's", null, [CO_1]],
  ])("a run that leaves its wait while %s insert waits leaves no row behind", async (_whose, runBy, coOwners) => {
    const runId = await seedRun(runBy, coOwners);
    await whileRunIsHeld(runId, () => enter(runId), (holder) =>
      holder.query(`UPDATE ${RUNS} SET status = 'running' WHERE id = $1`, [runId]));
    expect(await told(runId)).toEqual([]);
  });

  it("the end of the wait clears everyone's row, that of a person removed since too", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2]);
    await enter(runId);
    expect(await told(runId)).toHaveLength(3);
    await store.removeRunCoOwner(runId, CO_1);

    await store.transitionRunStatus(runId, "pending_approval", "stopped", {}, { orgId: ORG, can: () => true });
    expect(await told(runId)).toEqual([]);
    expect(await told(runId, "run-failed")).toEqual([]);
  });

  it("a wait that ends in a failure tells those who had been told and are still owners", async () => {
    const runId = await seedRun(STARTER, [CO_1, CO_2]);
    await enter(runId);
    await store.removeRunCoOwner(runId, CO_1);

    await store.transitionRunStatus(
      runId,
      "pending_approval",
      "failed",
      { error: "the step broke" },
      { orgId: ORG, can: () => true },
    );
    expect(await told(runId)).toEqual([]);
    expect(await told(runId, "run-failed")).toEqual([CO_2, STARTER].sort());
  });
});
