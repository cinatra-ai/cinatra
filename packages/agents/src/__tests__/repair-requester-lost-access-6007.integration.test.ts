/**
 * cinatra#6007 — a repair whose requester lost access ends, and the reviewed run
 * parked behind it does not stay parked for ever: the REAL road, against a real
 * Postgres. Maintainer decision of 2026-12-15: nobody takes the repair over, the
 * repair ends, no notice goes to the removed person, and nothing is resumed on
 * their behalf. The removed person started the reviewed run, and a run cannot go
 * on without the person it runs for, so the reviewed run ends too.
 *
 *   COMPLETION. The repair run produced work, and its requester lost access
 *   before the completer took it: the real completer ends the repair, stops the
 *   parked run, writes no notice and carries no decision.
 *
 *   DISPATCH. The requester lost access before the repair was dispatched: the
 *   real dispatch drain starts no repair run, ends the repair, stops the parked
 *   run, writes no notice and carries no decision.
 *
 * In both, the real resume worker and the real owed-notice pass (with the real
 * host notifier) run afterwards and change nothing: the run stays stopped.
 * Replaced: the membership read (a person this suite removes has none), the
 * Redis and AG-UI publishes, and the worker's install-scope recheck.
 *
 * CI: the job "Agents integration — gated set" (build-image.yml) runs this file.
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   SUPABASE_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration repair-requester-lost-access-6007
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("../../../a2a/src/event-log", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  expireRunStream: vi.fn(async () => undefined),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
}));
// The membership read: a person in `removed` is no longer a member of the organization.
const membership = vi.hoisted(() => ({ removed: new Set<string>() }));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveOrgRoleForUser: vi.fn(async (_orgId: string, userId: string) => (membership.removed.has(userId) ? null : "member")),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  publishAgUiEvent: vi.fn(async () => undefined),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));

const TEST_SCHEMA = "cinatra_test_repair_requester_lost_access_6007";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const T = (table: string) => `"${q(TEST_SCHEMA)}"."${table}"`;
const ORG = "org-6007";

let dispatchStore: typeof import("../lifecycle-repair-dispatch-store");
let completion: typeof import("../lifecycle-repair-producer-completion-store");
let seam: typeof import("../run-wait-notifier");
let dbMod: typeof import("../db");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await admin.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const { setNotificationsHostAdapters } = await import("@cinatra-ai/notifications/server");
  setNotificationsHostAdapters({
    getPostgresConnectionString: () => DB_URL,
    ensurePostgresSchema: () => {},
    postgresSchema: TEST_SCHEMA,
    runPostgresQueriesSync,
    runPostgresQueriesAsync,
    getAuthSession: async () => null,
    buildActorContext: async () => {
      throw new Error("not used in this suite");
    },
  });

  dispatchStore = await import("../lifecycle-repair-dispatch-store");
  completion = await import("../lifecycle-repair-producer-completion-store");
  seam = await import("../run-wait-notifier");
  dbMod = await import("../db");
}, 120_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  membership.removed.clear();
  seam.setRunWaitNotifier(null);
});

afterAll(async () => {
  if (!HAS_DB) return;
  seam?.setRunWaitNotifier(null);
  delete process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV];
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

async function statusOf(runId: string): Promise<string | undefined> {
  const r = await pool(`SELECT status FROM ${T("agent_runs")} WHERE id=$1`, [runId]);
  return (r.rows[0] as { status: string } | undefined)?.status;
}

async function repairRow(repairId: string) {
  const r = await pool(`SELECT status, ended_notice, change_summary FROM ${T("lifecycle_repair")} WHERE id=$1`, [repairId]);
  return r.rows[0] as { status: string; ended_notice: string | null; change_summary: string | null };
}

/** Every resume intent of the run: a carried decision would be one more. */
async function resumeIntents(runId: string): Promise<Array<{ gate_id: string }>> {
  const r = await pool(`SELECT gate_id FROM ${T("artifact_review_resume_outbox")} WHERE run_id=$1 ORDER BY gate_id`, [runId]);
  return r.rows as Array<{ gate_id: string }>;
}

async function noticesFor(userId: string): Promise<number> {
  const r = await pool(`SELECT count(*)::int AS n FROM ${T("notifications")} WHERE user_id = $1`, [userId]);
  return (r.rows[0] as { n: number }).n;
}

/** A run its initiator started, parked on a declared review of two works, the
 *  first approved, a change asked on the second: the repair is `requested`. */
async function parkRunBehindRepair(user: string) {
  const gateStore = await import("../artifact-review-gate-store");
  const { recordReviewSurfaceChangesRequested } = await import("../lifecycle-review-changes-requested-store");
  const { buildReviewApproveEnvelope } = await import("@/lib/artifacts/artifact-review-rejection");

  await pool(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  const templateId = `tmpl-${randomUUID()}`;
  const parkedRunId = `run-${randomUUID()}`;
  const taskId = `task-${randomUUID()}`;
  await pool(
    `INSERT INTO ${T("agent_templates")}
       (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, package_version,
        has_artifact_bindings, lifecycle_config)
     VALUES ($1,$2,'organization',$2,'seed','seed','[]','{}','{}',$3,'1.0.0',false,$4)`,
    [templateId, ORG, `@example-org/seed-${templateId}`, JSON.stringify({ repairCapable: true })],
  );
  await pool(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status, title, package_version, a2a_task_id, a2a_context_id, obo_ceiling)
     VALUES ($1,$2,$3,$4,'{}','pending_approval','The parked run','1.0.0',$5,$6, json_build_array(json_build_object('tier','organization','id',$3::text))::text)`,
    [parkedRunId, templateId, ORG, user, taskId, `ctx-${randomUUID()}`],
  );
  const post = { artifactId: `art-post-${randomUUID()}`, representationRevisionId: `rev-post-${randomUUID()}` };
  const picture = { artifactId: `art-img-${randomUUID()}`, representationRevisionId: `rev-img-${randomUUID()}` };
  for (const [id, type] of [[post.artifactId, "document"], [picture.artifactId, "image"]]) {
    await pool(`INSERT INTO ${T("objects")} (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3)`, [id, type, ORG]);
  }
  const postTask = `wayflow-${taskId}`;
  const pictureTask = `${postTask}#2`;
  await gateStore.emitDeclaredReviewGateFamily({ runId: parkedRunId, orgId: ORG, reviewTaskId: postTask, targets: [post, picture] });

  const asked = await recordReviewSurfaceChangesRequested({
    runId: parkedRunId, reviewTaskId: pictureTask, baseTarget: picture,
    currentBaseRevisionId: picture.representationRevisionId, feedback: "Make the sky darker", origin: "typed",
  });
  if (!asked.ok) throw new Error(`changes_requested refused: ${asked.code}`);
  const postGate = (await gateStore.readReviewGate(parkedRunId, postTask))!;
  await pool(
    `UPDATE ${T("artifact_review_gates")} SET status='resolved', disposition='approve', fingerprint=$2, resolved_at=now() WHERE id=$1`,
    [postGate.id, `fp-${randomUUID()}`],
  );
  await pool(
    `INSERT INTO ${T("artifact_review_resume_outbox")} (gate_id, run_id, review_task_id, kind, response_text) VALUES ($1,$2,$3,'approve',$4)`,
    [postGate.id, parkedRunId, postTask,
      JSON.stringify(buildReviewApproveEnvelope({ reviewTaskId: postTask, comment: null, targets: postGate.pinnedTargets }))],
  );
  return { parkedRunId, templateId, repairId: asked.repairId, picture };
}

/** After the drain: the real resume worker and the real owed-notice pass, with the real notifier. */
async function laterPasses() {
  const { sweepArtifactReviewResumeIntents } = await import("../artifact-review-resume-delivery");
  const { runWaitNotifier } = await import("@/lib/agent-run-wait-notifications");
  seam.setRunWaitNotifier(runWaitNotifier);
  await sweepArtifactReviewResumeIntents();
  await completion.sendOwedRepairEndedNotices();
}

/** The repair's run, made for `requester`, finished; `produced` adds a write it answered with. */
async function finishedRepairRun(args: {
  repairId: string; templateId: string; picture: { artifactId: string; representationRevisionId: string };
  requester: string; produced: boolean;
}) {
  const repairRunId = dispatchStore.repairRunId(args.repairId);
  const request = {
    kind: "lifecycle_repair_request", repairId: args.repairId, gateId: "unused", lineageId: args.repairId, attempt: 1,
    baseTarget: args.picture, expectedBaseRevisionId: args.picture.representationRevisionId, findings: [],
    continuationMode: "async_effects_gated", continuationAddress: null, originatingRunBy: args.requester,
  };
  await pool(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status, execution_attempt_id, execution_leg,
       execution_leg_ended_at, obo_ceiling)
     VALUES ($1,$2,$3,$4,$5,'completed','att-1',1,now(), json_build_array(json_build_object('tier','organization','id',$3::text))::text)`,
    [repairRunId, args.templateId, ORG, args.requester, JSON.stringify({ lifecycleRepairRequest: request })],
  );
  if (args.produced) {
    await pool(
      `INSERT INTO ${T("artifact_produced_outbox")}
         (event_id, org_id, artifact_id, representation_revision_id, emitter, producer_run_id, origin_kind, destination_class,
          continuation_mode, status)
       VALUES ($1,$2,$3,$4,'createSemanticArtifact',$5,'agent_produced','none','async_effects_gated','processed')`,
      [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, repairRunId],
    );
  }
}

/** The parked run is stopped, no decision was carried, no notice written, and the repair ended for lost access. */
async function expectEnded(parkedRunId: string, repairId: string, intentsBefore: unknown, people: string[]) {
  expect(await resumeIntents(parkedRunId), "a decision was carried for a removed person").toEqual(intentsBefore);
  expect(await statusOf(parkedRunId)).toBe("stopped");
  for (const person of people) expect(await noticesFor(person)).toBe(0);
  expect(await repairRow(repairId)).toMatchObject({ status: "escalated", ended_notice: "none" });
  expect(dispatchStore.dispatchEscalationReason({
    status: "escalated", changeSummary: (await repairRow(repairId)).change_summary,
  })).toBe("its requester lost access");
}

describe.skipIf(!HAS_DB)("cinatra#6007 — a repair whose requester lost access ends, and so does the run parked behind it", () => {
  it("completion: the repair run produced work and its requester lost access; the repair ends, the parked run is stopped, no notice, no resume", async () => {
    const repairStore = await import("../lifecycle-repair-store");
    const user = `user-${randomUUID()}`;
    const { parkedRunId, templateId, repairId, picture } = await parkRunBehindRepair(user);

    // The repair is dispatched; its run, made for the requester, finished with work.
    expect(await repairStore.markRepairDispatched(repairId)).toBe(true);
    const repairRunId = dispatchStore.repairRunId(repairId);
    const request = {
      kind: "lifecycle_repair_request", repairId, gateId: "unused", lineageId: repairId, attempt: 1,
      baseTarget: picture, expectedBaseRevisionId: picture.representationRevisionId, findings: [],
      continuationMode: "async_effects_gated", continuationAddress: null, originatingRunBy: user,
    };
    await pool(
      `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status, execution_attempt_id, execution_leg,
         execution_leg_ended_at, obo_ceiling)
       VALUES ($1,$2,$3,$4,$5,'completed','att-1',1,now(), json_build_array(json_build_object('tier','organization','id',$3::text))::text)`,
      [repairRunId, templateId, ORG, user, JSON.stringify({ lifecycleRepairRequest: request })],
    );
    await pool(
      `INSERT INTO ${T("artifact_produced_outbox")}
         (event_id, org_id, artifact_id, representation_revision_id, emitter, producer_run_id, origin_kind, destination_class,
          continuation_mode, status)
       VALUES ($1,$2,$3,$4,'createSemanticArtifact',$5,'agent_produced','none','async_effects_gated','processed')`,
      [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, repairRunId],
    );
    const intentsBefore = await resumeIntents(parkedRunId);

    // The requester, who started the reviewed run, is removed from the organization.
    membership.removed.add(user);
    const summary = await completion.completeDispatchedProducerRepairs();
    expect(summary).toMatchObject({ escalated: 1, completed: 0, failed: 0 });
    await laterPasses();

    expect(await repairRow(repairId)).toMatchObject({ status: "escalated", ended_notice: "none" });
    expect(dispatchStore.dispatchEscalationReason({
      status: "escalated", changeSummary: (await repairRow(repairId)).change_summary,
    })).toBe("its requester lost access");
    expect(await resumeIntents(parkedRunId)).toEqual(intentsBefore);
    expect(await noticesFor(user)).toBe(0);
    expect(await statusOf(parkedRunId)).toBe("stopped");
  }, 60_000);

  it("dispatch: the requester lost access before the dispatch; no repair run starts, the repair ends, the parked run is stopped, no notice, no resume", async () => {
    const user = `user-${randomUUID()}`;
    const { parkedRunId, repairId } = await parkRunBehindRepair(user);
    const intentsBefore = await resumeIntents(parkedRunId);

    membership.removed.add(user);
    const summary = await dispatchStore.dispatchPendingProducerRepairs();
    expect(summary).toMatchObject({ escalated: 1, dispatched: 0, failed: 0 });
    await laterPasses();

    expect(await resumeIntents(parkedRunId), "a decision was carried for the removed person").toEqual(intentsBefore);
    expect(await statusOf(parkedRunId)).toBe("stopped");
    expect(await noticesFor(user)).toBe(0);
    expect(await statusOf(dispatchStore.repairRunId(repairId))).toBeUndefined();
    expect(await repairRow(repairId)).toMatchObject({ status: "escalated", ended_notice: "none" });
    expect(dispatchStore.dispatchEscalationReason({
      status: "escalated", changeSummary: (await repairRow(repairId)).change_summary,
    })).toBe("its requester lost access");
  }, 60_000);

  it("dispatch retried after a crash before the dispatch mark: the repair run already made for the removed person is stopped", async () => {
    const user = `user-${randomUUID()}`;
    const { parkedRunId, templateId, repairId } = await parkRunBehindRepair(user);
    const repairRunId = dispatchStore.repairRunId(repairId);
    // An earlier pass created and enqueued the run, then stopped before it marked the repair dispatched.
    await pool(
      `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status, obo_ceiling) VALUES ($1,$2,$3,$4,'{}','queued', json_build_array(json_build_object('tier','organization','id',$3::text))::text)`,
      [repairRunId, templateId, ORG, user],
    );
    const intentsBefore = await resumeIntents(parkedRunId);

    membership.removed.add(user);
    expect(await dispatchStore.dispatchPendingProducerRepairs()).toMatchObject({ escalated: 1, dispatched: 0, failed: 0 });
    await laterPasses();

    expect(await statusOf(repairRunId)).toBe("stopped");
    await expectEnded(parkedRunId, repairId, intentsBefore, [user]);
  }, 60_000);

  it("completion with nothing produced: a requester who lost access ends the repair before the ended-run escalation could carry a decision", async () => {
    const repairStore = await import("../lifecycle-repair-store");
    const user = `user-${randomUUID()}`;
    const { parkedRunId, templateId, repairId, picture } = await parkRunBehindRepair(user);
    expect(await repairStore.markRepairDispatched(repairId)).toBe(true);
    await finishedRepairRun({ repairId, templateId, picture, requester: user, produced: false });
    const intentsBefore = await resumeIntents(parkedRunId);

    membership.removed.add(user);
    expect(await completion.completeDispatchedProducerRepairs()).toMatchObject({ escalated: 1, failed: 0 });
    await laterPasses();

    await expectEnded(parkedRunId, repairId, intentsBefore, [user]);
  }, 60_000);

  it("completion: the requester and the reviewed run's initiator are two people and both lost access; the run is stopped and nothing is carried", async () => {
    const repairStore = await import("../lifecycle-repair-store");
    const initiator = `user-${randomUUID()}`;
    const requester = `user-${randomUUID()}`;
    const { parkedRunId, templateId, repairId, picture } = await parkRunBehindRepair(initiator);
    expect(await repairStore.markRepairDispatched(repairId)).toBe(true);
    await finishedRepairRun({ repairId, templateId, picture, requester, produced: true });
    const intentsBefore = await resumeIntents(parkedRunId);

    membership.removed.add(initiator);
    membership.removed.add(requester);
    expect(await completion.completeDispatchedProducerRepairs()).toMatchObject({ escalated: 1, failed: 0 });
    await laterPasses();

    await expectEnded(parkedRunId, repairId, intentsBefore, [initiator, requester]);
  }, 60_000);

  it("completion of a later attempt whose gate is a successor gate of another run: the run of the lineage root is the one stopped", async () => {
    const user = `user-${randomUUID()}`;
    const { parkedRunId, templateId, repairId: firstId, picture } = await parkRunBehindRepair(user);
    const { rows: [first] } = await pool(`SELECT lineage_id FROM ${T("lifecycle_repair")} WHERE id=$1`, [firstId]);
    const lineageId = (first as { lineage_id: string }).lineage_id;

    // Attempt 1 was answered on a successor gate of the producing run; a change was asked again there (attempt 2).
    const producerRunId = `run-${randomUUID()}`;
    const successorGateId = `gate-${randomUUID()}`;
    await pool(
      `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status, obo_ceiling) VALUES ($1,$2,$3,$4,'{}','completed', json_build_array(json_build_object('tier','organization','id',$3::text))::text)`,
      [producerRunId, templateId, ORG, user],
    );
    await pool(
      `INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets, disposition, fingerprint,
         resolved_at)
       VALUES ($1,$2,$3,$4,'resolved','[]'::jsonb,'changes_requested',$5,now())`,
      [successorGateId, producerRunId, ORG, `lifecycle-review:${randomUUID()}`, `fp-${randomUUID()}`],
    );
    await pool(`UPDATE ${T("lifecycle_repair")} SET status='repaired', successor_gate_id=$2 WHERE id=$1`, [firstId, successorGateId]);
    const repairId = randomUUID();
    await pool(
      `INSERT INTO ${T("lifecycle_repair")} (id, lineage_id, gate_id, org_id, producer_run_id, base_artifact_id,
         base_representation_revision_id, expected_base_revision_id, findings, continuation_mode, attempt, route, status,
         idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'[]'::jsonb,'async_effects_gated',2,'producer_repair','dispatched',$8)`,
      [repairId, lineageId, successorGateId, ORG, producerRunId, picture.artifactId, picture.representationRevisionId, `pw:${randomUUID()}`],
    );
    await finishedRepairRun({ repairId, templateId, picture, requester: user, produced: true });
    const intentsBefore = await resumeIntents(parkedRunId);

    membership.removed.add(user);
    expect(await completion.completeDispatchedProducerRepairs()).toMatchObject({ escalated: 1, failed: 0 });
    await laterPasses();

    await expectEnded(parkedRunId, repairId, intentsBefore, [user]);
  }, 60_000);
});
