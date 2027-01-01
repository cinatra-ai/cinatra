/**
 * cinatra#5983, DB tier: the durable writes that handle a sender's reply are fenced by the sender's claim token.
 *
 * A sender that holds a pause claim (the publish card's Allow) moves the run to `running` with the claim in phase
 * `sending` and waits for the flow runtime's reply. Every write of that reply's handling lands only while the run still
 * holds the sender's token in phase `sending`, in the same statement or under the run row's share lock in the same
 * transaction:
 *   - the normal reply still writes everything (context id, step snapshot, gate row, final transcript message, publish
 *     decision, an artifact transaction's guard, the run's own terminal move);
 *   - a reply arriving after the run was stopped writes nothing;
 *   - a reply for an older claim after a newer send fenced the run again writes nothing, and its terminal move does
 *     not land on the newer send's running row;
 *   - the share lock holds off a stop while a fenced write is in its transaction (no read-then-write race);
 *   - the sender's own stop (a publish gate reached with no approved review) lands under its live lease, and a stop of
 *     anyone else is still refused there.
 * The artifacts and the run folder of a reply: reply-artifact-fence-5983.integration.test.ts.
 *
 * Red at the base commit: ../run-send-fence does not exist and the writers take no fence.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. With X5983_SEND_FENCE_REALDB=1 a missing database
 * throws instead of skipping.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = await orig<typeof import("@cinatra-ai/a2a")>();
  return { ...actual, expireRunStream: vi.fn(async () => undefined) };
});
vi.mock("../run-wait-notifier", async (orig) => {
  const actual = await orig<typeof import("../run-wait-notifier")>();
  return { ...actual, dispatchRunWaitTransition: vi.fn(async () => undefined) };
});

const TEST_SCHEMA = `cinatra_test_send_fence_5983_${process.pid}`;
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.X5983_SEND_FENCE_REALDB === "1" && !HAS_DB) {
  throw new Error("the #5983 send fence DB tier needs a live Postgres in SUPABASE_DB_URL; refusing to skip");
}
const q = (s: string) => s.replaceAll('"', '""');
const T = (table: string) => `"${q(TEST_SCHEMA)}"."${table}"`;
const ORG = "org-5983-fence";
const USER = "user-5983-fence";
const SESSION = { orgId: ORG, can: () => true };

let dbMod: typeof import("../db");
let store: typeof import("../store");
let fence: typeof import("../run-send-fence");
let snapshots: typeof import("../step-snapshots");
let receipt: typeof import("../run-final-response-receipt");
let decisions: typeof import("../publish-decision-store");
let gate: typeof import("../publish-decision-actions");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

/** A run whose sender holds `token` in phase `sending` (the state the fence of an Allow leaves). */
async function seedSendingRun(token: string, secondsLeft = 86_400): Promise<string> {
  const id = `run-${randomUUID()}`;
  await pool(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, pause_generation,
       pause_claim_token, pause_claim_phase, pause_claim_expires_at, dispatch_publish_rows)
     VALUES ($1, $2, $3, 'running', '{}', $4, 1, $5, 'sending', now() + make_interval(secs => $6::float8), '{}')`,
    [id, `tpl-${randomUUID()}`, ORG, USER, token, secondsLeft],
  );
  return id;
}

async function runRow(id: string) {
  const { rows } = await pool(
    `SELECT status, pause_claim_token AS token, pause_claim_phase AS phase, a2a_context_id AS context
       FROM ${T("agent_runs")} WHERE id = $1`,
    [id],
  );
  return rows[0] as { status: string; token: string | null; phase: string | null; context: string | null };
}

async function count(table: string, runId: string): Promise<number> {
  const { rows } = await pool(`SELECT count(*)::int AS n FROM ${T(table)} WHERE run_id = $1`, [runId]);
  return (rows[0] as { n: number }).n;
}

const snapshotRow = (runId: string) => ({
  orgId: ORG,
  runId,
  nodeId: "node-a",
  inputsJson: "{}",
  inputsSha256: "a".repeat(64),
  flowSha256: "b".repeat(64),
});

const gateRow = (runId: string) => ({
  runId,
  reviewTaskId: "wayflow-task-a",
  xRenderer: "renderer-a",
  inputSchema: {},
  values: {},
});

const decisionInput = (runId: string) => ({
  orgId: ORG,
  runId,
  nodeId: "publish-node",
  gateTaskId: `task-${randomUUID()}`,
  a2aContextId: null,
  surfacedValues: {}, declaredRows: [],
  attemptGeneration: 0,
});

/** Runs the artifact transaction's guard as an artifact writer composes it, in its own transaction. */
async function runTx2Guard(runId: string, token: string): Promise<void> {
  const client = await dbMod.agentBuilderPool.connect();
  try {
    await client.query("BEGIN");
    const guard = fence.sendFenceTx2Guard(runId, { token });
    await client.query(guard.text, guard.values);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
    const { agentRunPauseClaimSchemaQueries } = await import("@/lib/agent-run-created-at-schema");
    for (const s of agentRunPauseClaimSchemaQueries(TEST_SCHEMA)) await admin.query(s.text);
    await admin.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
      [ORG],
    );
  } finally {
    await admin.end().catch(() => {});
  }
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  dbMod = await import("../db");
  store = await import("../store");
  fence = await import("../run-send-fence");
  snapshots = await import("../step-snapshots");
  receipt = await import("../run-final-response-receipt");
  decisions = await import("../publish-decision-store");
  gate = await import("../publish-decision-actions");
  // The publish gate reads the reviews of the run through the seam the boot binds; here the real one, on this schema.
  (await import("../artifact-review-gate-seam")).bindArtifactReviewGateSeam();
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  delete (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam;
});

describe.skipIf(!HAS_DB)("cinatra#5983 the reply's writes are fenced by the sender's token (real database)", () => {
  it("the normal reply still writes everything, and its own terminal move clears the token", async () => {
    const id = await seedSendingRun("tok-a");
    const sendFence = { token: "tok-a" };
    await fence.writeFencedContextId(id, "ctx-new", sendFence);
    expect(await snapshots.writeStepSnapshotRow(snapshotRow(id), { sendFence })).toBe("inserted");
    await fence.writeFencedHitlGateArtifact(gateRow(id), sendFence);
    expect(await receipt.recordRunFinalResponseMessage({ runId: id, text: "the answer", sendFence })).not.toBeNull();
    expect((await decisions.insertParkedDecision({ ...decisionInput(id), sendFence })).inserted).toBe(true);
    await expect(runTx2Guard(id, "tok-a")).resolves.toBeUndefined();

    expect((await runRow(id)).context).toBe("ctx-new");
    expect(await count("agent_run_step_snapshots", id)).toBe(1);
    expect(await count("agent_run_hitl_gates", id)).toBe(1);
    expect(await count("agent_run_messages", id)).toBe(1);
    expect(await count("agent_run_publish_decisions", id)).toBe(1);

    await store.transitionRunStatus(id, "running", "completed", { completedAt: new Date(), sendFence }, SESSION);
    expect(await runRow(id)).toMatchObject({ status: "completed", token: null, phase: null });
  });

  it("a reply arriving after the run was stopped writes nothing", async () => {
    // The send lease ran out, so a stop lands (the status seam's rule 4) and clears the token (rule 1).
    const id = await seedSendingRun("tok-a", -1);
    await store.transitionRunStatus(id, "running", "stopped", { completedAt: new Date() }, SESSION);
    expect(await runRow(id)).toMatchObject({ status: "stopped", token: null });

    const lost = vi.fn();
    const sendFence = { token: "tok-a", onLost: lost };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await fence.writeFencedContextId(id, "ctx-late", sendFence);
      await expect(snapshots.writeStepSnapshotRow(snapshotRow(id), { sendFence })).rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(fence.writeFencedHitlGateArtifact(gateRow(id), sendFence)).rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(receipt.recordRunFinalResponseMessage({ runId: id, text: "late", sendFence })).rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(decisions.insertParkedDecision({ ...decisionInput(id), sendFence })).rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(runTx2Guard(id, "tok-a")).rejects.toThrow(fence.SEND_FENCE_LOST_MARKER);
      await expect(
        store.transitionRunStatus(id, "running", "completed", { completedAt: new Date(), sendFence }, SESSION),
      ).rejects.toMatchObject({ code: "stale_from_status" });
      // Each skipped write is logged with the run and what it was, never with the token.
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[send-fence]"));
      expect(lines.length).toBeGreaterThanOrEqual(6);
      expect(lines.every((l) => l.includes(id) && !l.includes("tok-a"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(lost).toHaveBeenCalled();
    expect(await runRow(id)).toMatchObject({ status: "stopped", context: null });
    expect(await count("agent_run_step_snapshots", id)).toBe(0);
    expect(await count("agent_run_hitl_gates", id)).toBe(0);
    expect(await count("agent_run_messages", id)).toBe(0);
    expect(await count("agent_run_publish_decisions", id)).toBe(0);
  });

  it("a reply for an older claim after a newer send fenced the run again writes nothing", async () => {
    // The run is running again under a newer sender's token: the older sender's reply arrives late.
    const id = await seedSendingRun("tok-new");
    const sendFence = { token: "tok-old" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await fence.writeFencedContextId(id, "ctx-old", sendFence);
      await expect(snapshots.writeStepSnapshotRow(snapshotRow(id), { sendFence })).rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(receipt.recordRunFinalResponseMessage({ runId: id, text: "old", sendFence })).rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(runTx2Guard(id, "tok-old")).rejects.toThrow(fence.SEND_FENCE_LOST_MARKER);
      // Without the fence this move would land: the row is `running`.
      await expect(
        store.transitionRunStatus(id, "running", "completed", { completedAt: new Date(), sendFence }, SESSION),
      ).rejects.toMatchObject({ code: "stale_from_status" });
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "running", token: "tok-new", phase: "sending", context: null });
    expect(await count("agent_run_step_snapshots", id)).toBe(0);
    expect(await count("agent_run_messages", id)).toBe(0);
  });

  /** The reply of `token`'s sender reaches a publish gate of a run that has no approved review. */
  async function reachPublishGate(id: string, token: string): Promise<boolean> {
    const node = `${gate.PUBLISH_GATE_NODE_PREFIX}publish-node`;
    const key = "attest-key-5983";
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", key);
    try {
      return await gate.holdRunAtPublishGate({
        run: { id, orgId: ORG, templateId: "tpl-5983", resetGeneration: 0, a2aContextId: "ctx-5983" } as never,
        fromStatus: "running",
        task: { id: "task-5983", contextId: "ctx-5983" } as never,
        claim: { node, attestation: `g1:${createHmac("sha256", key).update(`g1\nctx-5983\ntask-5983\n${node}`).digest("hex")}` },
        authority: SESSION,
        sendFence: { token },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it("the sender's own reply stops the run at a publish gate with no review, under its live lease", async () => {
    const id = await seedSendingRun("tok-a");
    await expect(reachPublishGate(id, "tok-a")).resolves.toBe(true);
    expect(await runRow(id)).toMatchObject({ status: "stopped", token: null, phase: null });
    const { rows } = await pool(`SELECT error FROM ${T("agent_runs")} WHERE id = $1`, [id]);
    expect((rows[0] as { error: string }).error).toBe(gate.PUBLISH_REVIEW_MISSING_REASON);
    expect(await count("agent_run_publish_decisions", id)).toBe(0);
  });

  it("a stop of anyone else, or of an older sender's reply, is refused while a live send runs", async () => {
    const id = await seedSendingRun("tok-new");
    await expect(
      store.transitionRunStatus(id, "running", "stopped", { completedAt: new Date() }, SESSION),
    ).rejects.toMatchObject({ code: "pause_resume_in_flight" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(reachPublishGate(id, "tok-old")).resolves.toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "running", token: "tok-new", phase: "sending" });
  });

  it("while a fenced write holds its transaction, a stop of the run waits for it", async () => {
    const id = await seedSendingRun("tok-a", -1);
    const holder = await dbMod.agentBuilderPool.connect();
    const stopper = await dbMod.agentBuilderPool.connect();
    try {
      await holder.query("BEGIN");
      const guard = fence.sendFenceTx2Guard(id, { token: "tok-a" });
      await holder.query(guard.text, guard.values);
      await stopper.query("SET lock_timeout = '300ms'");
      await expect(
        stopper.query(`UPDATE ${T("agent_runs")} SET status = 'stopped', pause_claim_token = NULL, pause_claim_phase = NULL,
           pause_claim_expires_at = NULL WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: "55P03" });
      await holder.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await stopper.query("RESET lock_timeout").catch(() => {});
      holder.release();
      stopper.release();
    }
    expect(await runRow(id)).toMatchObject({ status: "running", token: "tok-a" });
  });
});

describe.skipIf(!HAS_DB)("review field order", () => {
  it.each([false, true])("keeps declared order through binding, gate and answer (fenced=%s)", async (fenced) => {
    const serde = await import("../agent-run-serde");
    const prompts = await import("../agent-run-hitl-prompts");
    const { pausedStepSchema, readSchemaFieldGateForm } = await import("../hitl-gate-submit");
    const runId = await seedSendingRun("order");
    const executionAttemptId = randomUUID();
    const contextId = randomUUID();
    await pool(`UPDATE ${T("agent_runs")} SET execution_attempt_id=$2, a2a_context_id=$3 WHERE id=$1`,
      [runId, executionAttemptId, contextId]);

    const fact = { type: "string", readOnly: true };
    const schema = {
      type: "object",
      properties: {
        name: fact, whatItDoes: fact, uses: fact, steps: fact, explanation: { type: "string" },
        decision: { type: "string", "x-required": true, oneOf: [
          { const: "yes", title: "Yes" }, { const: "no", title: "No" },
        ] },
        suggestion: { type: "string" }, note: { type: "string" },
      },
      required: ["decision", "explanation"],
    };
    const names = Object.keys(schema.properties);
    function checkOrder(value: Record<string, unknown>) {
      expect(Object.keys(value.properties as object)).toEqual(names);
      expect(value).toEqual(schema);
    }
    const approvalPolicy = { steps: [{ inputMessageSchema: schema }, { schema }] };
    await serde.bindRunStepToolPolicy({
      orgId: ORG, runId, executionAttemptId, authority: SESSION,
      policy: serde.createRunStepToolPolicy({ contextId, rawSource: '{"flow":{"id":"review"}}' }),
      pauseSteps: { approvalPolicy },
    });
    const binding = await serde.readRunPauseSteps(runId, ORG);
    const { steps } = binding!.approvalPolicy as typeof approvalPolicy;
    for (const step of steps) checkOrder(pausedStepSchema(step)!);

    const artifact = {
      ...gateRow(runId), inputSchema: pausedStepSchema(steps[0])!,
      values: { name: "Example", whatItDoes: "Sorts", uses: "Text", steps: "Read", slotMeta: { slotId: "slot" } },
    };
    if (fenced) await fence.writeFencedHitlGateArtifact(artifact, { token: "order" });
    else await store.writeDurableHitlGateArtifact(artifact);
    const latest = (await store.readLatestDurableHitlGateArtifact(runId))!;
    checkOrder(latest.inputSchema);
    const form = readSchemaFieldGateForm({ ...latest, schema: latest.inputSchema });
    expect(form?.fields.map(field => field.name)).toEqual(names);

    const { reviewTaskId } = artifact;
    const gate = (await prompts.readDurableHitlGateForContinue(runId, reviewTaskId))!;
    checkOrder(gate.inputSchema);
    const agentId = "example";
    const submittedValues = { explanation: "Fits", decision: "yes", slotId: "slot", resolutionMode: "override", selectedRefs: [] };
    const promptId = await prompts.captureHitlPromptForContinue({
      answeredBy: "person",
      runId, agentId, stepKey: "task-a", message: "Yes", submittedValues, schemaSnapshot: gate.inputSchema,
    });
    for (const read of [prompts.readHitlPromptsForRun, prompts.readAllHitlPromptsForRun]) {
      const [answer] = await read(runId, agentId);
      checkOrder(answer.schemaSnapshot!);
    }
    await prompts.recordSuccessfulContinue({
      promptId, gate, submittedValues,
      receipt: {
        version: 1, runId, orgId: ORG, agentId, contextId, reviewTaskId, materializedAt: gate.materializedAt,
        returnedTaskId: "done", returnedState: "completed", acknowledgedAt: new Date().toISOString(),
        schemaDigest: prompts.continueGateDigest(gate), answerDigest: prompts.continueBindingDigest(submittedValues),
      },
    });
    const [confirmed] = await prompts.readConfirmedContextGates(runId, ORG, agentId);
    checkOrder(confirmed.schema);
  });

  it("a step whose stored field list is incomplete still gets its receipt and its place in the history", async () => {
    const prompts = await import("../agent-run-hitl-prompts");
    const runId = await seedSendingRun("short-list");
    const contextId = randomUUID();
    await pool(`UPDATE ${T("agent_runs")} SET a2a_context_id=$2 WHERE id=$1`, [runId, contextId]);
    const artifact = {
      ...gateRow(runId), values: { slotMeta: { slotId: "slot" } },
      inputSchema: { type: "object", properties: { bb: { type: "string" }, a: { type: "string" } } },
    };
    await store.writeDurableHitlGateArtifact(artifact);
    await pool(`UPDATE ${T("agent_run_hitl_gates")}
      SET input_schema = jsonb_set(input_schema, '{x-declared-field-order}', '["bb"]') WHERE run_id=$1`, [runId]);

    const gate = (await prompts.readDurableHitlGateForContinue(runId, artifact.reviewTaskId))!;
    expect(Object.keys(gate.inputSchema.properties as object)).toEqual(["a", "bb"]);
    const agentId = "example";
    const submittedValues = { a: "Yes", slotId: "slot", resolutionMode: "override", selectedRefs: [] };
    const promptId = await prompts.captureHitlPromptForContinue({
      answeredBy: "person",
      runId, agentId, stepKey: "task-a", message: "Yes", submittedValues, schemaSnapshot: gate.inputSchema,
    });
    await prompts.recordSuccessfulContinue({
      promptId, gate, submittedValues,
      receipt: {
        version: 1, runId, orgId: ORG, agentId, contextId, reviewTaskId: artifact.reviewTaskId, materializedAt: gate.materializedAt,
        returnedTaskId: "done", returnedState: "completed", acknowledgedAt: new Date().toISOString(),
        schemaDigest: prompts.continueGateDigest(gate), answerDigest: prompts.continueBindingDigest(submittedValues),
      },
    });
    const { rows } = await pool(`SELECT dispatch_receipt FROM ${T("agent_run_hitl_prompts")} WHERE id=$1`, [promptId]);
    expect(rows[0].dispatch_receipt).toMatchObject({ runId, returnedState: "completed" });
    expect(await prompts.readConfirmedContextGates(runId, ORG, agentId)).toMatchObject([
      { reviewTaskId: artifact.reviewTaskId, submittedValues },
    ]);
  });
});
