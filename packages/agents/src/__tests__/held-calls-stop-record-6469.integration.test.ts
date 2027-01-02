/**
 * cinatra#6469: the record of a stop for the calls an AI step left for a person, against a real Postgres: what is
 * written, and that no road takes such a decision as leave to publish. Nothing records such a stop yet, so these tests
 * write it through the store.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration held-calls-stop-record-6469
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "org_owner"),
}));
// The real module, with only the access decision replaced.
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<typeof import("../auth-policy")>()),
  enforceRunAccess: vi.fn(async () => undefined),
}));

const TEST_SCHEMA = "cinatra_test_stop_record_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-6469";
const USER = "user-6469";
/** One name for both kinds of decision: an author can give a publishing step any name. */
const STEP = "send_step";

let decisions: typeof import("../publish-decision-store");
let consumption: typeof import("../run-action-decision-consumption");
let gate: typeof import("../publish-decision-actions");
let host: typeof import("@/lib/extension-host-context");
let serde: typeof import("../agent-run-serde");
let dbMod: typeof import("../db");
let admin: Client;

/** A run that waits, with one decision of `STEP`; `leg` makes it the decision of a stop for held calls. */
async function runWith(leg: number | undefined, status: "parked" | "released" = "parked") {
  const runId = `run-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, a2a_context_id, a2a_task_id, execution_leg)
     VALUES ($1, $2, $3, 'pending_approval', '{}', $4, $5, $6, 1)`, [runId, `tpl-${randomUUID()}`, ORG, USER, `ctx-${runId}`, `task-${runId}`]);
  const { decision } = await park(runId, leg);
  if (status === "released") {
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE id = $1`, [decision.id, USER]);
  }
  return { runId, decisionId: decision.id };
}
const park = (runId: string, heldCallsLeg: number | undefined) => decisions.insertParkedDecision({ orgId: ORG, runId, nodeId: STEP,
  gateTaskId: `task-${runId}`, a2aContextId: `ctx-${runId}`, surfacedValues: {}, declaredRows: [], heldCallsLeg });
const stored = async (runId: string) => (await admin.query(`SELECT held_calls_leg FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1`, [runId])).rows;
/** The run and its decisions, whole. */
const all = async (runId: string) => (await admin.query(`SELECT to_jsonb(r) AS run, (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM ${T("agent_run_publish_decisions")} d WHERE d.run_id = r.id) AS decisions
  FROM ${T("agent_runs")} r WHERE r.id = $1`, [runId])).rows;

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
  decisions = await import("../publish-decision-store");
  consumption = await import("../run-action-decision-consumption");
  gate = await import("../publish-decision-actions");
  host = await import("@/lib/extension-host-context");
  serde = await import("../agent-run-serde");
  dbMod = await import("../db");
}, 120_000);

afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("the record of a stop for held calls", () => {
  it.each([0, 1, 2 ** 31 - 1])("keeps the leg %j of the run, and the three reads of a run's decisions name it", async (leg) => {
    const { runId, decisionId } = await runWith(leg);
    expect(await stored(runId)).toEqual([{ held_calls_leg: leg }]);
    for (const read of [await decisions.readDecisionOfRun(runId, decisionId), await decisions.readOpenDecisionForRun(runId), await decisions.readLatestDecisionForRun(runId)]) {
      expect(read).toMatchObject({ id: decisionId, heldCallsLeg: leg });
    }
  });

  it("the decision of a publishing step keeps no leg, and its record names none", async () => {
    const { runId, decisionId } = await runWith(undefined);
    expect(await stored(runId)).toEqual([{ held_calls_leg: null }]);
    expect(await decisions.readDecisionOfRun(runId, decisionId)).not.toHaveProperty("heldCallsLeg");
  });

  it.each([-1, 1.5, "1", null, NaN, 2 ** 31])("refuses %j, which is no number of a leg, and writes nothing", async (leg) => {
    const { runId } = await runWith(undefined);
    await admin.query(`DELETE FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1`, [runId]);
    await expect(park(runId, leg as number)).rejects.toMatchObject({ code: "invalid-input" });
    expect(await stored(runId)).toEqual([]);
  });

  // The roads that take a released decision as leave to publish: the same row, as a publishing step's and as a stop's. The
  // use of the decision by a call is in run-action-decision-consumption-3745.test.ts. The leg is 0, the least there is.
  type Row = Awaited<ReturnType<typeof runWith>>;
  const ROADS: Array<[string, (row: Row) => Promise<unknown>, given: (row: Row) => unknown, refused: unknown]> = [
    ["the decision a publishing call is checked against", async ({ runId }) => (await decisions.readDecisionForRunNode(runId, STEP))?.id ?? null, (row) => row.decisionId, null],
    ["the items a publishing call may use", ({ runId }) => consumption.readRunDecisionItemsUsed({ orgId: ORG, runId, stepId: STEP }).catch((err: { code?: string }) => err.code),
      () => ({ decisionUsedWhole: false, items: [] }), "run_decision_not_released"],
    ["the decision a resume names", ({ runId }) => decisions.readUnusedReleasedDecisionId(runId), (row) => row.decisionId, null],
    ["the outward call of a job that names the decision", ({ runId, decisionId }) => host.assertJobCarriedDecision({ runId, orgId: ORG, publishDecisionId: decisionId })
      .then(() => "admitted", (err: { code?: string }) => err.code), () => "admitted", "job_decision_not_released"],
  ];
  it.each(ROADS)("%s: a released decision of the step is taken, a released stop with the same name is not", async (_name, ask, given, refused) => {
    const [publishing, stop] = [await runWith(undefined, "released"), await runWith(0, "released")];
    expect(await ask(publishing)).toEqual(given(publishing));
    expect(await ask(stop)).toEqual(refused);
  });

  it("a resume from a newer stop names the decision of the publishing step a person allowed before, never the stop", async () => {
    const { runId, decisionId } = await runWith(undefined, "released");
    expect(await decisions.readUnusedReleasedDecisionId(runId)).toBe(decisionId);
    await decisions.insertParkedDecision({ orgId: ORG, runId, nodeId: STEP, gateTaskId: "a-later-task", a2aContextId: null, surfacedValues: {}, heldCallsLeg: 0 });
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1 AND held_calls_leg = 0`, [runId, USER]);
    expect(await decisions.readUnusedReleasedDecisionId(runId)).toBe(decisionId);
    // The call of the publishing step is still the one the person allowed.
    expect((await decisions.readDecisionForRunNode(runId, STEP))?.id).toBe(decisionId);
  });

  it.each(["parked", "released"] as const)("Allow at a stop that is %s answers that its items are not shown, claims no pause and changes nothing", async (status) => {
    const { runId } = await runWith(0, status);
    await admin.query(`INSERT INTO ${T("agent_templates")} (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
      SELECT template_id, $2, 'organization', $2, 'seed', 'seed', '[]', '{}', '{}', '@acme/' || id FROM ${T("agent_runs")} WHERE id = $1`, [runId, ORG]);
    // The agent's install scope and the runtime's address are no part of the question.
    vi.spyOn(serde, "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
    vi.spyOn(await import("../wayflow-url"), "resolveWayflowUrl").mockReturnValue("http://wayflow.test");
    const claims = vi.spyOn(await import("../run-pause-claim"), "claimPause");
    const stood = await all(runId);
    expect(await gate.approvePublishDecision({ runId, actorContext: { actorType: "human", source: "ui", userId: USER } as never }))
      .toMatchObject({ ok: false, code: gate.PUBLISH_DECISION_ITEMS_NOT_SHOWN });
    expect(claims).not.toHaveBeenCalled();
    expect(await all(runId)).toEqual(stood);
  });
});
