/**
 * cinatra#6846 — a flow that pauses for a review of several artifacts receives the
 * decision on EACH of them, whatever the order and the speed of the decisions.
 *
 * Real store, real decision core, real change request and repair, real resume worker
 * (`sweepArtifactReviewResumeIntents`). Replaced: the WayFlow side (its `sendTask` is
 * the answer the paused flow receives), the task-state handler, and the worker's
 * install-scope recheck. The made-up flow's extract step is run as the runtime runs
 * it, one jq program on the answer it received.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://… \
 *     pnpm --filter @cinatra-ai/agents test:integration review-decision-per-artifact-6846
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import {
  ARTIFACT_REVIEW_DECISION_API_VERSION,
  submitReviewDecisionCore,
  type SubmitDecisionPorts,
} from "@/lib/artifacts/artifact-review-decision";
import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const { sendTaskSpy, handleWayflowTaskStateSpy } = vi.hoisted(() => ({
  sendTaskSpy: vi.fn(async (_req: unknown) => ({ id: "wf-task", status: { state: "completed" } })),
  handleWayflowTaskStateSpy: vi.fn(async (_args: unknown) => undefined),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskSpy })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
  expireRunStream: vi.fn(async () => undefined),
}));
vi.mock("../execution", () => ({ handleWayflowTaskState: handleWayflowTaskStateSpy }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));

const TEST_SCHEMA = "cinatra_test_review_per_artifact_6846";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-6846";
const PERSON = "user-6846";

let gateStore: typeof import("../artifact-review-gate-store");
let declared: typeof import("../lifecycle-declared-review-store");
let policy: typeof import("../lifecycle-policy-store");
let repairStore: typeof import("../lifecycle-repair-store");
let crStore: typeof import("../lifecycle-review-changes-requested-store");
let resumeDelivery: typeof import("../artifact-review-resume-delivery");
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
  gateStore = await import("../artifact-review-gate-store");
  declared = await import("../lifecycle-declared-review-store");
  policy = await import("../lifecycle-policy-store");
  repairStore = await import("../lifecycle-repair-store");
  crStore = await import("../lifecycle-review-changes-requested-store");
  resumeDelivery = await import("../artifact-review-resume-delivery");
  dbMod = await import("../db");
  await pool(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
}, 90_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  sendTaskSpy.mockClear();
  // The flow goes on to its end, as the real handler lands a completed task.
  handleWayflowTaskStateSpy.mockReset();
  handleWayflowTaskStateSpy.mockImplementation(async (args: unknown) => {
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."agent_runs"
          SET status='completed', pause_claim_token = NULL, pause_claim_phase = NULL, pause_claim_expires_at = NULL
        WHERE id=$1 AND status='running'`,
      [(args as { runId: string }).runId],
    );
  });
  await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET status='failed' WHERE status='pending_approval'`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  delete process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV];
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

type Pin = { artifactId: string; representationRevisionId: string };
type Paused = { runId: string; contextId: string; first: { task: string; pin: Pin }; second: { task: string; pin: Pin } };

// What takes the review of a mail away: a rule of the organization for its type, or a
// person's waiver of its type for their own runs, or the agent's own skip where no rule says otherwise.
type Setting = "reviewed" | "organization" | "person" | "skipped";
const TYPE_OF: Record<Setting, string> = { reviewed: "document", organization: "made-up-forbidden", person: "made-up-waived", skipped: "made-up-skipped" };

/** The step's artifacts put through the real review decision, and its reviews opened as it says. */
async function openReviews(runId: string, step: string, templateId: string, targets: Pin[]) {
  const decision = await declared.decideDeclaredReviewForGate({ orgId: ORG, templateId, packageVersion: null, waivableRunId: runId, targets });
  if (!decision.review) throw new Error(`no review: ${decision.why}`);
  // As the run executor hands them on.
  const { targets: pinned, answerOrder } = decision;
  await gateStore.emitDeclaredReviewGateFamily({ runId, orgId: ORG, reviewTaskId: step, targets: pinned, answerOrder });
}

/** A made-up agent's run, paused at a review step that names two mails, and `waivedAt` more at the places it says. */
async function pausedOnTwo(repairCapable: boolean, waivedAt: Record<number, Exclude<Setting, "reviewed">> = {}, lifecycle: object = {}): Promise<Paused & { named: Pin[] }> {
  const id = randomUUID();
  const [runId, templateId, taskId, contextId] = [`run-${id}`, `tmpl-${id}`, `task-${id}`, `ctx-${id}`];
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates"
       (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, lifecycle_config)
     VALUES ($1,$2,'organization',$2,'seed','seed','[]','{}','{}',$3,$4)`,
    [templateId, ORG, `@made-up/${templateId}`, JSON.stringify({ repairCapable, ...lifecycle })],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs"
       (id, template_id, org_id, input_params, status, a2a_task_id, a2a_context_id, run_by)
     VALUES ($1,$2,$3,'{}','pending_approval',$4,$5,$6)`,
    [runId, templateId, ORG, taskId, contextId, PERSON],
  );
  // The ids sort against the order the step names them, so the order in the answer is the step's.
  const pins = ["z", "a"].map((n) => ({ artifactId: `mail-${n}-${id}`, representationRevisionId: `rev-${n}-${id}` }));
  const settings: Setting[] = ["reviewed", "reviewed"];
  const named = [...pins];
  for (const [place, setting] of Object.entries(waivedAt)) {
    settings.splice(Number(place), 0, setting);
    named.splice(Number(place), 0, { artifactId: `mail-m${place}-${id}`, representationRevisionId: `rev-m${place}-${id}` });
  }
  for (const [at, pin] of named.entries()) {
    await pool(`INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3)`, [pin.artifactId, TYPE_OF[settings[at]], ORG]);
  }
  const step = `wayflow-${taskId}`;
  await openReviews(runId, step, templateId, named);
  return { runId, contextId, named, first: { task: step, pin: pins[0] }, second: { task: `${step}#2`, pin: pins[1] } };
}

/** A person continues, through the real decision core and the real commit. */
async function continueWith(runId: string, reviewTaskId: string, pin: Pin, note: string | null = null) {
  const ports: SubmitDecisionPorts = {
    verifyRunAccess: async () => ({ ok: true }),
    readGateState: gateStore.readReviewGateState,
    readSurfacedSuggestions: async () => null,
    revisionMember: async () => true,
    deriveProvenance: async () => ({ kind: "floor", packageName: null, digest: null }),
    actingActorId: () => PERSON,
    commit: gateStore.commitReviewDecision,
  } as unknown as SubmitDecisionPorts;
  const result = await submitReviewDecisionCore({
    decisionApiVersion: ARTIFACT_REVIEW_DECISION_API_VERSION, runId, reviewTaskId,
    disposition: "approve", comment: note, reviewedTargets: [pin], suggestionDecisions: null,
  }, ports);
  expect(result).toMatchObject({ ok: true });
}

/** A person's typed words on the second mail, through the real change request road. */
async function typeOnSecond(p: Paused, words: string, prompt?: string) {
  const cr = await crStore.recordReviewSurfaceChangesRequested({
    runId: p.runId, reviewTaskId: p.second.task, baseTarget: p.second.pin,
    currentBaseRevisionId: p.second.pin.representationRevisionId, feedback: words, decidedBy: PERSON, ...(prompt ? { prompt } : {}),
  });
  if (!cr.ok) throw new Error(`change request refused: ${cr.code}`);
  return cr;
}

/** The producer answers with the mail made again; its review opens. */
async function remakeSecond(p: Paused, repairId: string): Promise<{ task: string; pin: Pin }> {
  const pin = { artifactId: p.second.pin.artifactId, representationRevisionId: `rev-again-${randomUUID()}` };
  const gate = await gateStore.readReviewGate(p.runId, p.second.task);
  const rr = await repairStore.submitRepairResponse({
    repairId, currentBaseRevisionId: p.second.pin.representationRevisionId, reauthorized: true,
    response: {
      gateId: gate!.id, baseTarget: p.second.pin, successorTarget: pin,
      findingOutcomes: [{ findingId: "prompt-window", applied: true }],
      changeSummary: "shorter", producerProvenance: { runId: p.runId, agentId: null },
    },
  });
  if (!rr.ok) throw new Error(`repair refused: ${rr.code}`);
  return { task: rr.successorTaskId, pin };
}

/** The organization's rule that forbids the review of one made-up type. */
const forbidReview = () => policy.upsertLifecyclePolicyRule({
  orgId: ORG, checkpoint: "review", artifactType: TYPE_OF.organization, destinationClass: "none", originKind: "agent_produced", bound: "forbidden",
});

const sweep = () => resumeDelivery.sweepArtifactReviewResumeIntents({ limit: 50 });

/** The one answer the paused flow received: byte for byte the stored answer of the
 * decision that was sent, with `artifacts` added at the end of `review`. */
async function expectAnswer(p: Paused, artifacts: unknown[]): Promise<string> {
  const sent = sendTaskSpy.mock.calls
    .map((c) => c[0] as { message: { contextId: string; messageId: string; parts: { text: string }[] } })
    .filter((req) => req.message.contextId === p.contextId);
  expect(sent).toHaveLength(1);
  const stored = (await gateStore.readResumeIntent(sent[0].message.messageId.replace("artifact-review-resume-", "")))!.responseText;
  expect(stored.endsWith("}}")).toBe(true);
  expect(sent[0].message.parts[0].text).toBe(`${stored.slice(0, -2)},"artifacts":${JSON.stringify(artifacts)}}}`);
  return sent[0].message.parts[0].text;
}

/** The made-up flow's extract step: hand on only what a person approved. */
const handedOn = (answer: string): unknown => JSON.parse(execFileSync("jq", ["-c",
  '.answer | fromjson | [.review.artifacts[] | select(.decision == "approved") | {artifactId, representationRevisionId}]',
], { input: JSON.stringify({ answer }), encoding: "utf8" }));

// The first mail decided first or last, and the worker's pass after each decision or once at the end.
const WAYS = [
  { firstDecided: "first", pace: "far apart" },
  { firstDecided: "first", pace: "in quick succession" },
  { firstDecided: "last", pace: "far apart" },
  { firstDecided: "last", pace: "in quick succession" },
] as const;

describe.skipIf(!HAS_DB)("cinatra#6846 — the flow receives the decision on each reviewed artifact", () => {
  it.each(WAYS)("no remake possible, first mail decided $firstDecided, $pace: approved with its revision and note, not approved with the words", async (way) => {
    const p = await pausedOnTwo(false);
    const between = async () => { if (way.pace === "far apart") await sweep(); };
    const first = () => continueWith(p.runId, p.first.task, p.first.pin, "Fine as it is");
    const second = async () => { expect(await typeOnSecond(p, "Do not send this one")).toMatchObject({ status: "escalated" }); };
    const steps = way.firstDecided === "first" ? [first, second] : [second, first];
    await steps[0]();
    await between();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    await steps[1]();
    await sweep();

    const answer = await expectAnswer(p, [
      { ...p.first.pin, decision: "approved", comment: "Fine as it is" },
      { ...p.second.pin, decision: "not_approved", comment: "Do not send this one" },
    ]);
    expect(handedOn(answer)).toEqual([p.first.pin]);
  });

  it.each(WAYS)("the second mail made again and continued, first mail decided $firstDecided, $pace: the flow receives the new revision", async (way) => {
    const p = await pausedOnTwo(true);
    const between = async () => { if (way.pace === "far apart") await sweep(); };
    const cr = await typeOnSecond(p, "Shorter, please");
    expect(cr.route.kind).toBe("producer_repair");
    const again = await remakeSecond(p, cr.repairId);
    const first = () => continueWith(p.runId, p.first.task, p.first.pin);
    const second = () => continueWith(p.runId, again.task, again.pin, "Better");
    const steps = way.firstDecided === "first" ? [first, second] : [second, first];
    await steps[0]();
    await between();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    await steps[1]();
    await sweep();

    const answer = await expectAnswer(p, [
      { ...p.first.pin, decision: "approved", comment: null },
      { ...again.pin, decision: "approved", comment: "Better" },
    ]);
    expect(handedOn(answer)).toEqual([p.first.pin, again.pin]);
  });

  it.each(WAYS)("one of three waived, first mail decided $firstDecided, $pace: waived, approved with its revision, not approved with the words", async (way) => {
    await forbidReview();
    const p = await pausedOnTwo(false, { 1: "organization" });
    const between = async () => { if (way.pace === "far apart") await sweep(); };
    const first = () => continueWith(p.runId, p.first.task, p.first.pin, "Fine as it is");
    const second = async () => { expect(await typeOnSecond(p, "Do not send this one")).toMatchObject({ status: "escalated" }); };
    const steps = way.firstDecided === "first" ? [first, second] : [second, first];
    await steps[0]();
    await between();
    expect(sendTaskSpy).not.toHaveBeenCalled();
    await steps[1]();
    await sweep();

    const answer = await expectAnswer(p, [
      { ...p.first.pin, decision: "approved", comment: "Fine as it is" },
      { ...p.named[1], decision: "waived", comment: null },
      { ...p.second.pin, decision: "not_approved", comment: "Do not send this one" },
    ]);
    expect(handedOn(answer)).toEqual([p.first.pin]);
  });

  it("waived by an organization rule and by a person, both taken back while the review was open: each is stated as waived at its place", async () => {
    await forbidReview();
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_waivers" (id, org_id, scope_kind, scope_id, artifact_type, given_by, given_run_id)
       VALUES ('waiver-6846', $1, 'user', $2, $3, $2, 'run-made-up')`,
      [ORG, PERSON, TYPE_OF.person],
    );
    const p = await pausedOnTwo(true, { 0: "person", 3: "organization" });
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."artifact_review_waivers" SET taken_back_by=$1, taken_back_at=now()`, [PERSON]);
    await pool(`DELETE FROM "${q(TEST_SCHEMA)}"."lifecycle_policy_rules"`);
    const cr = await typeOnSecond(p, "Shorter, please");
    const again = await remakeSecond(p, cr.repairId);
    await continueWith(p.runId, again.task, again.pin);
    await continueWith(p.runId, p.first.task, p.first.pin);
    await sweep();

    await expectAnswer(p, [
      { ...p.named[0], decision: "waived", comment: null },
      { ...p.first.pin, decision: "approved", comment: null },
      { ...again.pin, decision: "approved", comment: null },
      { ...p.named[3], decision: "waived", comment: null },
    ]);
  });

  it("the agent skips the first mail's review, the organization waives the second and requires the others: the answer starts with the waived one", async () => {
    await forbidReview();
    await policy.upsertLifecyclePolicyRule({
      orgId: ORG, checkpoint: "review", artifactType: TYPE_OF.reviewed, destinationClass: "none", originKind: "agent_produced", bound: "required",
    });
    const p = await pausedOnTwo(false, { 0: "skipped", 1: "organization" }, { requestedSkips: ["review"] });
    await pool(`DELETE FROM "${q(TEST_SCHEMA)}"."lifecycle_policy_rules"`);
    await continueWith(p.runId, p.first.task, p.first.pin);
    expect(await typeOnSecond(p, "Do not send this one")).toMatchObject({ status: "escalated" });
    await sweep();

    await expectAnswer(p, [
      { ...p.named[1], decision: "waived", comment: null },
      { ...p.first.pin, decision: "approved", comment: null },
      { ...p.second.pin, decision: "not_approved", comment: "Do not send this one" },
    ]);
  });

  it("a picture's prompt sent beside the note and no remake: the flow receives the note alone", async () => {
    const p = await pausedOnTwo(false);
    const { artifactId, representationRevisionId } = p.second.pin;
    // The finalized ledger row that records the prompt the reviewed picture was made from.
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_materializations"
         (id, org_id, run_id, output_id, node_id, path, extension, content_hash,
          artifact_id, representation_revision_id, phase, verified_step_id, image_prompt)
       VALUES ($1, $2, $3, 'draw', 'draw', 'materialize_tool', '@made-up/ledger', $4, $5, $4, 'finalized', 'draw', $6)`,
      [`mat-${randomUUID()}`, ORG, p.runId, representationRevisionId, artifactId, "A harbour at dawn"],
    );
    await continueWith(p.runId, p.first.task, p.first.pin);
    const cr = await typeOnSecond(p, "Do not send this one", "A harbour at night");
    expect(cr).toMatchObject({ status: "escalated" });
    // The request recorded both, so the answer has to tell them apart.
    const [repair] = await repairStore.readRepairLineage((await gateStore.readReviewGate(p.runId, p.second.task))!.id);
    expect(repair.findings.map((f) => f.message)).toEqual(["Do not send this one", "A harbour at night"]);
    await sweep();

    expect(await expectAnswer(p, [
      { ...p.first.pin, decision: "approved", comment: null },
      { ...p.second.pin, decision: "not_approved", comment: "Do not send this one" },
    ])).not.toContain("harbour");
  });

  it("a gate whose stored answer is another review's: that review's note is not this artifact's", async () => {
    const { readReviewedArtifacts } = await import("../declared-review-decisions");
    const p = await pausedOnTwo(false);
    await continueWith(p.runId, p.first.task, p.first.pin, "About the first");
    await continueWith(p.runId, p.second.task, p.second.pin, "About the second");
    const gateOf = async (task: string) => (await gateStore.readReviewGate(p.runId, task))!.id;
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_resume_outbox" SET response_text=$2 WHERE gate_id=$1`,
      [await gateOf(p.second.task), (await gateStore.readResumeIntent(await gateOf(p.first.task)))!.responseText],
    );
    expect(await readReviewedArtifacts({ runId: p.runId, reviewTaskId: p.first.task })).toEqual([
      { ...p.first.pin, decision: "approved", comment: "About the first" },
      { ...p.second.pin, decision: "approved", comment: null },
    ]);
  });
});
