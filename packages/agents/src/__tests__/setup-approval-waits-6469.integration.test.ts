/**
 * cinatra#6469: a setup approval answers only a run that waits at its setup, and a run that ends when its lease expires
 * takes no mark of a review into its next attempt. Against a real Postgres.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration setup-approval-waits-6469
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "org_owner"),
}));

const TEST_SCHEMA = "cinatra_test_setup_waits_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const USER = "user-6469";

let hold: typeof import("../run-produced-review-hold");
let decisions: typeof import("../publish-decision-store");
let transition: typeof import("../run-transition");
let approvals: typeof import("../review-task-actions");
let session: typeof import("@/lib/auth-session");
let claims: typeof import("../run-pause-claim");
let jobs: typeof import("@/lib/background-jobs");
let dbMod: typeof import("../db");
let admin: Client;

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
  hold = await import("../run-produced-review-hold");
  decisions = await import("../publish-decision-store");
  transition = await import("../run-transition");
  approvals = await import("../review-task-actions");
  session = await import("@/lib/auth-session");
  claims = await import("../run-pause-claim");
  jobs = await import("@/lib/background-jobs");
  dbMod = await import("../db");
}, 120_000);
beforeEach(async () => {
  if (!HAS_DB) return;
  vi.spyOn(jobs, "enqueueBackgroundJob").mockResolvedValue(undefined as never);
  // Who may start the agent is no part of the question.
  vi.spyOn(await import("../agent-run-serde"), "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  if (!HAS_DB) return;
  await admin.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [orgs]);
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

/** The organizations of the runs below: they stand in the shared schema, so the suite removes them itself. */
const orgs: string[] = [];
type Run = { runId: string; org: string; authority: never };
/** A run in an organization of its own, whose agent asks for one text, `topic`. */
async function seedRun(status: string, input: Record<string, unknown> = { topic: "made up" }): Promise<Run> {
  const [runId, org, template] = [`run-${randomUUID()}`, `org-6469-${randomUUID()}`, `tpl-${randomUUID()}`];
  orgs.push(org);
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [org]);
  await admin.query(`INSERT INTO ${T("agent_templates")} (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
    VALUES ($1, $2, 'organization', $2, 'seed', 'seed', '[]', $3, '{}', '@acme/' || $1)`, [template, org, JSON.stringify({ type: "object", properties: { topic: { type: "string" } }, required: ["topic"] })]);
  await admin.query(`INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, execution_leg)
    VALUES ($1, $2, $3, $4, $5, $6, 'attempt-1', 1)`, [runId, template, org, status, JSON.stringify(input), USER]);
  return { runId, org, authority: { orgId: org, can: () => true } as never };
}
/** The run produced something, and its review is open. */
async function produced({ runId, org }: Run) {
  await admin.query(
    `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status, continuation_address)
     VALUES ('ev-' || $1, $2, 'art-' || $1, 'rev-' || $1, 'artifact_produced', 'createSemanticArtifact', $1, 'agent_produced', 'none', 'async_effects_gated', 'processed', 'gate-' || $1)`, [runId, org]);
  await admin.query(`INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets)
    VALUES ('gate-' || $1, $1, $2, 'review-' || $1, 'pending', jsonb_build_array(jsonb_build_object('artifactId', 'art-' || $1, 'representationRevisionId', 'rev-' || $1)))`, [runId, org]);
}
const decide = ({ runId }: Run) => admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = 'approve', fingerprint = 'made-up', resolved_by = $2, resolved_at = now() WHERE run_id = $1`, [runId, USER]);
/** The run owes its end to that review, and waits for it. */
const waitsForReview = async (run: Run, fromStatus: "running" | "pending_approval" = "running") => {
  await produced(run);
  expect(await hold.holdRunForProducedReview({ runId: run.runId, orgId: run.org, fromStatus, stepResults: [], withheld: { status: "completed" }, attemptGeneration: fromStatus === "running" ? 0 : undefined, drain: async () => {} }, run.authority)).toMatchObject({ held: true });
};
/** The run waits for the answer to a publish decision. */
const openDecision = (run: Run) => decisions.insertParkedDecision({ orgId: run.org, runId: run.runId, nodeId: "publish_step", gateTaskId: `task-${run.runId}`, a2aContextId: null, surfacedValues: {}, attemptGeneration: 0 });
const waitsAtDecision = async (run: Run) => {
  await openDecision(run);
  await transition.transitionRunStatus(run.runId, "running", "pending_approval", { attemptGeneration: 0 }, run.authority);
};
/** That decision is released, and the resume of the run did not come: the run waits there still. */
const waitsAfterRelease = async (run: Run) => {
  await waitsAtDecision(run);
  await release(run);
};
const release = async (run: Run, namesItsTask = true) => {
  if (namesItsTask) await admin.query(`UPDATE ${T("agent_runs")} SET a2a_task_id = 'task-' || id WHERE id = $1`, [run.runId]);
  const open = await decisions.readOpenDecisionForRun(run.runId);
  expect(await decisions.decide(open!.id, { from: "parked", to: "released", actor: USER, pauseGeneration: await waitNumber(run) })).toMatchObject({ outcome: "won" });
};
const waitNumber = async ({ runId }: Run) => Number((await admin.query(`SELECT pause_generation AS n FROM ${T("agent_runs")} WHERE id = $1`, [runId])).rows[0].n);
/** A run that came to wait at its setup. */
const waitsAtSetup = async (input?: Record<string, unknown>) => {
  const run = await seedRun("running", input);
  await transition.transitionRunStatus(run.runId, "running", "pending_approval", {}, run.authority);
  expect(await waitNumber(run)).toBeGreaterThan(0);
  return run;
};
/** The run and its decisions, whole. */
const all = async ({ runId }: Run) => (await admin.query(`SELECT to_jsonb(r) AS run, (SELECT jsonb_agg(to_jsonb(d)) FROM ${T("agent_run_publish_decisions")} d WHERE d.run_id = r.id) AS decisions
  FROM ${T("agent_runs")} r WHERE r.id = $1`, [runId])).rows[0] as { run: Record<string, unknown>; decisions: unknown[] | null };
const approve = (run: Run, answer?: { value: unknown }) => answer
  ? approvals.approveReviewTaskInternal(`setup-${run.runId}`, USER, answer.value, "topic")
  : approvals.approveReviewTaskInternal(`setup-${run.runId}`, USER);

describe.skipIf(!HAS_DB)("a setup approval", () => {
  const ANSWERS: Array<[string, { value: unknown } | undefined]> = [["without a value", undefined], ["with a value", { value: { topic: "another topic" } }]];
  const ELSEWHERE: Array<[string, (run: Run) => Promise<unknown>]> = [
    ["the review of its output, which is open", waitsForReview],
    ["the review of its output, which is decided", async (run) => { await waitsForReview(run); await decide(run); }],
    ["the answer to a publish decision", waitsAtDecision],
    ["its end after a publish decision was declined", async (run) => {
      await waitsAtDecision(run);
      const open = await decisions.readOpenDecisionForRun(run.runId);
      expect(await decisions.decide(open!.id, { from: "parked", to: "declined", actor: USER })).toMatchObject({ outcome: "won" });
    }],
    ["its resume after a publish decision was released", waitsAfterRelease],
    ["its resume after a publish decision was released, on a row that names no task", async (run) => { await waitsAtDecision(run); await release(run, false); }],
  ];
  it.each(ELSEWHERE.flatMap(([wait, reach]) => ANSWERS.map(([answer, value]) => [wait, answer, reach, value] as const)))(
    "changes nothing on a run that waits for %s: %s", async (_wait, _answer, reach, value) => {
      const run = await seedRun("running");
      await reach(run);
      const stood = await all(run);
      expect(stood.run.status).toBe("pending_approval");
      await expect(approve(run, value)).rejects.toMatchObject({ name: "GateNotPendingError", code: "gate_not_pending", currentStatus: "pending_approval" });
      expect(await all(run)).toEqual(stood);
      expect(jobs.enqueueBackgroundJob).not.toHaveBeenCalled();
    });

  it.each(ANSWERS)("lets a run that waits at its setup go on: %s", async (_answer, value) => {
    const run = await waitsAtSetup(value ? {} : { topic: "made up" });
    await approve(run, value);
    const { run: row } = await all(run);
    expect([row.status, JSON.parse(row.input_params as string)]).toEqual(["queued", { topic: value ? "another topic" : "made up" }]);
    expect(jobs.enqueueBackgroundJob).toHaveBeenCalledTimes(1);
  });

  it("lets a run go on that waits again after a publish decision was released and the run went on from it", async () => {
    const run = await seedRun("running");
    await waitsAfterRelease(run);
    const claim = await claims.claimPause({ runId: run.runId, orgId: run.org, generation: await waitNumber(run) }, run.authority);
    if (claim.kind !== "claimed") throw new Error(`the pause is not claimed: ${claim.reason}`);
    await transition.transitionRunStatus(run.runId, "pending_approval", "running", { pauseFence: { token: claim.token, generation: claim.generation } }, run.authority);
    await transition.transitionRunStatus(run.runId, "running", "pending_approval", {}, run.authority);
    await approve(run);
    expect((await all(run)).run.status).toBe("queued");
    expect(jobs.enqueueBackgroundJob).toHaveBeenCalledTimes(1);
  });

  it.each([["before the approval is written", 0], ["again, as the approval is written", 1]])("changes nothing when the publish decisions of the run cannot be read %s", async (_when, readsBefore) => {
    const run = await waitsAtSetup();
    const stood = await all(run);
    const read = vi.spyOn(decisions, "readLatestDecisionForRun");
    if (readsBefore) read.mockResolvedValueOnce(null);
    read.mockRejectedValueOnce(new Error("made-up fault"));
    await expect(approve(run)).rejects.toMatchObject({ code: "publish_decision_unavailable", message: "Resume failed: the publish hold could not be checked." });
    expect(read).toHaveBeenCalledTimes(readsBefore + 1);
    // The second read is one of the transaction that holds the lock.
    if (readsBefore) expect(read.mock.calls[1]![2]).toEqual(expect.objectContaining({ rollback: expect.any(Function) }));
    expect(await all(run)).toEqual(stood);
    expect(jobs.enqueueBackgroundJob).not.toHaveBeenCalled();
  });

  it("changes nothing when the number of the wait is too large to be read exactly", async () => {
    const run = await waitsAtSetup();
    await admin.query(`UPDATE ${T("agent_runs")} SET pause_generation = 9007199254740992 WHERE id = $1`, [run.runId]);
    const stood = await all(run);
    await expect(approve(run)).rejects.toMatchObject({ code: "stale_from_status" });
    expect(await all(run)).toEqual(stood);
    expect(jobs.enqueueBackgroundJob).not.toHaveBeenCalled();
  });

  it("waits for a publish decision that is being stored, and changes nothing once it is stored", async () => {
    const [run, other] = [await waitsAtSetup(), await seedRun("running")];
    await waitsAtDecision(other);
    const writer = new Client({ connectionString: DB_URL });
    await writer.connect();
    try {
      // The insert of the store: the run row's share lock, then the row, in one transaction.
      await writer.query("BEGIN");
      await writer.query(`SELECT id FROM ${T("agent_runs")} WHERE id = $1 FOR SHARE`, [run.runId]);
      await writer.query(`INSERT INTO ${T("agent_run_publish_decisions")} SELECT (jsonb_populate_record(d, jsonb_build_object('id', $1::text, 'run_id', $1::text, 'org_id', $2::text))).*
        FROM ${T("agent_run_publish_decisions")} d WHERE d.run_id = $3`, [run.runId, run.org, other.runId]);
      const answer = approve(run).then(() => "accepted", (err: { code?: string }) => err.code);
      await vi.waitFor(async () => {
        const { rows } = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [`%"${TEST_SCHEMA}"."agent_runs"%`]);
        expect(rows).toHaveLength(1);
      }, { timeout: 10_000, interval: 50 });
      await writer.query("COMMIT");
      expect(await answer).toBe("stale_from_status");
    } finally { await writer.end(); }
    const { run: row, decisions: stored } = await all(run);
    expect([row.status, stored]).toEqual(["pending_approval", [expect.objectContaining({ status: "parked" })]]);
    expect(jobs.enqueueBackgroundJob).not.toHaveBeenCalled();
  });

  /** Another approval answers the setup of the run; the run goes on and waits again. */
  const goesOn = async (run: Run) => {
    await approve(run);
    await transition.transitionRunStatus(run.runId, "queued", "running", { dispatch: { attemptId: "attempt-2" } }, run.authority);
  };
  /** What happens leaves the number of the wait as it is, so another part of the write has to refuse. */
  const atTheSameWait = async (run: Run, act: () => Promise<unknown>) => {
    const before = await waitNumber(run);
    await act();
    expect(await waitNumber(run)).toBe(before);
  };
  it.each<[string, (run: Run) => Promise<unknown>]>([
    ["comes to wait for the review of its output", (run) => atTheSameWait(run, () => waitsForReview(run, "pending_approval"))],
    ["comes to wait for that review by the mark in its step results alone", (run) => atTheSameWait(run, async () => {
      await waitsForReview(run, "pending_approval");
      await admin.query(`UPDATE ${T("agent_runs")} SET produced_review_park = NULL WHERE id = $1`, [run.runId]);
    })],
    ["meets a publish decision", (run) => atTheSameWait(run, () => openDecision(run))],
    ["meets a publish decision that is released at once", (run) => atTheSameWait(run, async () => { await openDecision(run); await release(run); })],
    ["has gone on and waits at a publish decision", async (run) => { await goesOn(run); await waitsAtDecision(run); }],
    ["has gone on and waits at another pause", async (run) => { await goesOn(run); await transition.transitionRunStatus(run.runId, "running", "pending_approval", {}, run.authority); }],
  ])("changes nothing when, right before the approval is written, the run %s", async (_name, act) => {
    const run = await waitsAtSetup();
    let stood: unknown;
    vi.mocked(session.resolveOrgRoleForUser).mockImplementationOnce(async () => {
      await act(run);
      stood = await all(run);
      vi.mocked(jobs.enqueueBackgroundJob).mockClear();
      return "org_owner";
    });
    await expect(approve(run)).rejects.toMatchObject({ code: "stale_from_status" });
    expect(stood).toMatchObject({ run: { status: "pending_approval" } });
    expect(await all(run)).toEqual(stood);
    expect(jobs.enqueueBackgroundJob).not.toHaveBeenCalled();
  });
});

describe.skipIf(!HAS_DB)("a run that ends because its lease expired", () => {
  it("takes no mark of its review into its next attempt: a later, ordinary wait is not ended by it", async () => {
    const run = await seedRun("running");
    await waitsForReview(run);
    await decide(run);
    await admin.query(`UPDATE public."organization" SET "archivedAt" = now(), "archiveEpoch" = 1 WHERE id = $1`, [run.org]);
    await admin.query(`INSERT INTO ${T("org_archive_lease")} (org_id, archive_epoch, run_id, execution_attempt_id, acquired_at, expires_at)
      VALUES ($1, 1, $2, 'attempt-1', now(), now() - interval '1 minute')`, [run.org, run.runId]);
    expect(await transition.finalizeExpiredLeaseRun(run.org, run.runId)).toMatchObject({ mode: "run-and-lease", from: "pending_approval", won: true });
    const { run: ended } = await all(run);
    expect(ended).toMatchObject({ status: "failed", error: expect.stringContaining("lease expired") });
    // The organization is used again, and a person starts the run again.
    await admin.query(`UPDATE public."organization" SET "archivedAt" = NULL, "archiveEpoch" = 2 WHERE id = $1`, [run.org]);
    await transition.transitionRunStatus(run.runId, "failed", "pending_input", { resetGeneration: 0 }, run.authority);
    await transition.transitionRunStatus(run.runId, "pending_input", "queued", {}, run.authority);
    await transition.transitionRunStatus(run.runId, "queued", "running", { dispatch: { attemptId: "attempt-2" } }, run.authority);
    await transition.transitionRunStatus(run.runId, "running", "pending_approval", { attemptGeneration: 1 }, run.authority);
    const stood = await all(run);
    expect(await hold.releaseHeldRun(run.runId, run.authority)).toMatchObject({ released: false });
    expect(await all(run)).toEqual(stood);
    expect(hold.readRunPark({ producedReviewPark: ended.produced_review_park, stepResults: ended.step_results })).toBeNull();
  });
});
