/**
 * THE FLOOR AGAINST A REAL STORE (cinatra#3080, acceptance items 3 and 4).
 *
 * The two items that are claims about STATE rather than about drawing, proven
 * where the state actually lives — a real Postgres, the real gate store, the
 * real repair store, a real seeded run:
 *
 *   item 3 — "Comment records the note and changes nothing else: the gate stays
 *            pending, the run stays parked, the frozen revision is unchanged, no
 *            successor gate exists — a real-store test proves all four."
 *   item 4 — Regenerate calls the change road's CANONICAL operation, settles the
 *            earlier gate, opens exactly one successor, refuses an empty note
 *            with a reason, is idempotent on a double press, and refuses a stale
 *            Continue-after-Regenerate (and the reverse) — the first decision
 *            stands. A legacy multi-target gate refuses Regenerate with a stated
 *            reason and still allows Comment and Continue.
 *
 * WHY THE CANONICAL OPERATION IS DRIVEN DIRECTLY. `submitReviewDecisionAction`
 * resolves a session actor and, for a Continue, needs the objects read pool this
 * lane DB deliberately does not wire (the sibling `review-gate-ports`
 * integration states the same limit). What that action DOES — which road each
 * floor action takes, under which access, with which refusal — is proven at the
 * action in `actions.review-floor-3080.test.ts`; what the roads THEMSELVES do to the
 * store is proven here. Between them nothing is asserted only in a mock.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_DB_INTEGRATION_TESTS=1 \
 *   SUPABASE_DB_URL=postgres://…/cinatra_lane_3080 \
 *     pnpm exec vitest run --config vitest.integration.config.ts src/__tests__/review-floor-3080.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// THE STEP ROAD (cinatra#4264) IS THE ONE PORT SET HERE, and it is set openly.
// At this head the step road dispatches a Regenerate (`regenerateStepRoadDispatches`
// is true; its real answer is pinned in the unit file
// regenerate-needs-a-declared-note-input-3080.test.ts). Item 4's record mechanics
// (superseded, one lineage, idempotent, stale, the prompt as its own finding)
// are proven here with the road present, its default. The describe "no step
// road" below turns the switch off and proves, on the real store, that the
// canonical operation then refuses every admitted Regenerate before any write.
// Nothing else is replaced: the declaration read, the ledger read and the store
// are the real ones.
const stepRoad = vi.hoisted(() => ({ dispatches: true }));
vi.mock("../regenerate-step-road", () => ({
  regenerateStepRoadDispatches: () => stepRoad.dispatches,
}));
import { randomUUID } from "node:crypto";
import { Client } from "pg";

// NOTHING HERE STANDS IN FOR THE DECLARATION READ (pre-review 1 of #4571,
// finding 2; pre-review 2 of unit 4571-fwd16-1117). Regenerate is available
// exactly when the producing step declares the input the reviewer's words go
// into (the 2026-10-13 decision). The real, strict-schema declaration of that
// input is the artifact-scoped `cinatra.lifecycle.regenerate` entry
// (cinatra#4264) of the node that filed the reviewed revision. Each run here is
// seeded on a template whose `lifecycle_config` is compiled the way an install
// compiles it (`readManifestLifecycle` then `serializeLifecycleConfig`, as
// `build-agent-template-seed.ts` does) from a manifest whose lifecycle block
// first passed the STRICT `agentLifecycleDeclarationSchema`, and each pressed
// revision has the materialization ledger row that names its verified filing
// node. A run whose manifest declares no regenerate entry is the refusal arm,
// read by the same real read.
import { agentLifecycleDeclarationSchema } from "../verdaccio/package-contract";
import {
  buildRepairFindingsText,
  parseLifecycleConfigText,
  projectRepairFindingsInput,
  readManifestLifecycle,
  serializeLifecycleConfig,
  REPAIR_FINDINGS_TEXT_LEAD,
} from "@/lib/lifecycle/lifecycle-policy";

import type { ReviewDecisionCommitPlan } from "@/lib/artifacts/artifact-review-decision";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

/** The fixture's Regenerate entry: the node that files the reviewed revision,
 *  the step a Regenerate reruns, and that step's Note input. */
const FILING_NODE = "file_image";
const REGENERATE_ENTRY = { artifactNode: FILING_NODE, step: "image_flow", noteInput: "prompt" };
/** A template ROOT findings input (cinatra#4424): never a Regenerate declaration. */
const ROOT_FINDINGS_INPUT = "instructions";

/** The `lifecycle_config` text an install writes for this lifecycle block, after
 *  the strict manifest parse (which throws on any key the contract lacks). */
function compiledLifecycleConfig(block: unknown): string | null {
  const lifecycle = agentLifecycleDeclarationSchema.parse(block);
  return serializeLifecycleConfig(readManifestLifecycle({ cinatra: { lifecycle } }));
}

const TEST_SCHEMA = "cinatra_test_review_floor_3080";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-3080-review-floor";
const OWNER_ID = "user-owner-3080";

let gateStore: typeof import("../artifact-review-gate-store");
let changesRequested: typeof import("../lifecycle-review-changes-requested-store");
let dbMod: { agentBuilderPool?: { end: () => Promise<void> } };
let client: Client;

type Target = { artifactId: string; representationRevisionId: string };

const target = (): Target => ({
  artifactId: `art-${randomUUID()}`,
  representationRevisionId: `rev-${randomUUID()}`,
});

/** Seed a real `agent_runs` row directly, for the same reason the sibling suite
 *  does: the store helper fires a best-effort objects shadow-write whose floating
 *  rejection to an unconfigured mirror host would flake the suite. */
async function seedRun(opts?: {
  repairCapable?: boolean;
  /** Whether the producing step declares the Note input (default: it does). */
  declaresNoteInput?: boolean;
  /** Whether the template also declares a root findings input (default: no). */
  declaresRootFindingsInput?: boolean;
}): Promise<string> {
  const runId = `run-${randomUUID()}`;
  const templateId = `tmpl-${randomUUID()}`;
  // THE PRODUCING STEP IS PART OF THE FIXTURE (item 4). Until this suite seeded
  // one, every run it made had a template id pointing at no row at all, so the
  // change road read "declares no repair capability", routed every Regenerate to
  // a human and minted no successor — and the suite still passed, because it
  // counted repair rows rather than asking whether anything could ever answer
  // them. The template is seeded now, and what it DECLARES is which arm the test
  // is on: a step that can make the work again, or nothing that can.
  // For a Regenerate the arm is set by the STEP'S Note-input declaration (the
  // artifact-scoped `regenerate` entry), not by the agent-level `repairCapable`
  // flag and not by a root `repairFindingsInput`; the flag still sets the typed
  // road's arm.
  const lifecycleConfig = compiledLifecycleConfig({
    repairCapable: opts?.repairCapable ?? true,
    ...((opts?.declaresNoteInput ?? true) ? { regenerate: [REGENERATE_ENTRY] } : {}),
    ...(opts?.declaresRootFindingsInput ? { repairFindingsInput: { input: ROOT_FINDINGS_INPUT } } : {}),
  });
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates"
       (id, package_name, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, lifecycle_config)
     VALUES ($1, $2, $3, 'review-floor fixture', 'fixture', '[]', '{}', '{}', $4)`,
    [templateId, `@cinatra-ai/review-floor-fixture-${templateId}`, ORG, lifecycleConfig],
  );
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, run_by, status, input_params)
     VALUES ($1, $2, $3, $4, 'queued', '{}')`,
    [runId, templateId, ORG, OWNER_ID],
  );
  return runId;
}

/** The template's compiled lifecycle, read back from the row the fixture wrote. */
async function templateLifecycle(runId: string) {
  const { rows } = await client.query(
    `SELECT t.lifecycle_config FROM "${q(TEST_SCHEMA)}"."agent_templates" t
       JOIN "${q(TEST_SCHEMA)}"."agent_runs" r ON r.template_id = t.id
      WHERE r.id = $1`,
    [runId],
  );
  return parseLifecycleConfigText((rows[0] as { lifecycle_config: string | null }).lifecycle_config);
}

/** A LIFECYCLE auto-review gate — the class the change road recognises. */
async function emitLifecycleGate(runId: string, targets: Target[]): Promise<string> {
  const reviewTaskId = `lifecycle-review:${randomUUID()}`;
  await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
  return reviewTaskId;
}

/** A LEGACY gate that pins TWO targets, seeded as the row such a gate has on
 *  the store's own schema (artifact_review_gates: one row per (run, task), status
 *  'pending', pinned_targets the canonical [{artifactId, representationRevisionId}]
 *  set sorted as the store sorts it). The store mints only single-target gates
 *  now, so the row is written DIRECTLY, never through emitArtifactReviewGate. */
async function seedLegacyMultiTargetGate(runId: string, targets: Target[]): Promise<string> {
  const reviewTaskId = `lifecycle-review:${randomUUID()}`;
  const pinned = [...targets]
    .sort((x, y) => (x.artifactId === y.artifactId
      ? x.representationRevisionId.localeCompare(y.representationRevisionId)
      : x.artifactId.localeCompare(y.artifactId)))
    .map((t) => ({ artifactId: t.artifactId, representationRevisionId: t.representationRevisionId }));
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_gates"
       (id, run_id, org_id, review_task_id, status, pinned_targets)
     VALUES ($1, $2, $3, $4, 'pending', $5::jsonb)`,
    [`gate-${randomUUID()}`, runId, ORG, reviewTaskId, JSON.stringify(pinned)],
  );
  return reviewTaskId;
}

/** The COMMENT plan the decision core builds: non-terminal, audit only. */
function commentPlan(runId: string, reviewTaskId: string, targets: Target[]): ReviewDecisionCommitPlan {
  return {
    runId,
    reviewTaskId,
    disposition: "comment",
    terminal: false,
    fingerprint: `comment-${randomUUID()}`,
    comment: "please tighten the opening",
    decidedBy: OWNER_ID,
    auditRows: targets.map((t) => ({
      artifactId: t.artifactId,
      representationRevisionId: t.representationRevisionId,
      disposition: "comment" as const,
      rendererProvenance: { kind: "floor" as const, packageName: null, digest: null },
    })),
    dispositionOps: [],
    resumeIntent: null,
    suggestionPlan: null,
  };
}

/** The CONTINUE plan — the former approve, storing the same disposition. */
function continuePlan(
  runId: string,
  reviewTaskId: string,
  targets: Target[],
): ReviewDecisionCommitPlan {
  return {
    runId,
    reviewTaskId,
    disposition: "approve",
    terminal: true,
    fingerprint: `continue-${randomUUID()}`,
    comment: null,
    decidedBy: OWNER_ID,
    auditRows: targets.map((t) => ({
      artifactId: t.artifactId,
      representationRevisionId: t.representationRevisionId,
      disposition: "approve" as const,
      rendererProvenance: { kind: "floor" as const, packageName: null, digest: null },
    })),
    dispositionOps: [],
    resumeIntent: { kind: "approve", userResponse: "{}" },
    suggestionPlan: null,
  };
}

/** The ledger row of the write that filed `base` on `runId`, naming the filing
 *  node the runtime verified (`verified_step_id`, cinatra#4264), and, for a
 *  picture, the prompt it was made from (`image_prompt`). Idempotent: the
 *  first write of a revision stands. */
async function seedFiling(
  runId: string,
  base: Target,
  node: string | null = FILING_NODE,
  imagePrompt: string | null = null,
): Promise<void> {
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_materializations"
       (id, org_id, run_id, output_id, node_id, path, extension, content_hash,
        artifact_id, representation_revision_id, phase, verified_step_id, image_prompt)
     VALUES ($1, $2, $3, $4, $4, 'materialize_tool', '@cinatra-ai/review-floor-fixture', $5, $6, $5, 'finalized', $7, $8)
     ON CONFLICT DO NOTHING`,
    [`mat-${randomUUID()}`, ORG, runId, node ?? FILING_NODE, base.representationRevisionId, base.artifactId, node, imagePrompt],
  );
}

/** The prompt a reviewed picture records: the store keeps a submitted prompt
 *  only for a revision that records one (cinatra#4264). */
const RECORDED_PROMPT = "the prompt the picture was made from";

async function regenerate(
  runId: string,
  reviewTaskId: string,
  base: Target,
  note: string,
  prompt?: string,
  opts?: { recordsPrompt?: boolean },
) {
  // The reviewed revision was filed by the fixture's filing node, verified. A
  // request that carries a prompt reviews a picture with a recorded prompt,
  // unless the case says the work records none.
  const recordsPrompt = opts?.recordsPrompt ?? prompt !== undefined;
  await seedFiling(runId, base, FILING_NODE, recordsPrompt ? RECORDED_PROMPT : null);
  return changesRequested.recordReviewSurfaceChangesRequested({
    runId,
    reviewTaskId,
    baseTarget: base,
    currentBaseRevisionId: base.representationRevisionId,
    feedback: note,
    ...(prompt === undefined ? {} : { prompt }),
    decidedBy: OWNER_ID,
    // THE FLOOR'S REGENERATE, not the typed change road — the two ask for
    // different things of a run that has nothing left to make the work again.
    origin: "regenerate",
  });
}

async function gateRow(runId: string, reviewTaskId: string) {
  const { rows } = await client.query(
    `SELECT id, status, disposition, pinned_targets FROM "${q(TEST_SCHEMA)}"."artifact_review_gates"
     WHERE run_id = $1 AND review_task_id = $2`,
    [runId, reviewTaskId],
  );
  return rows[0] as
    | { id: string; status: string; disposition: string | null; pinned_targets: unknown }
    | undefined;
}

async function repairRowsFor(gateId: string) {
  const { rows } = await client.query(
    `SELECT id, attempt, findings, idempotency_key, route, status, regenerate_node_id FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE gate_id = $1`,
    [gateId],
  );
  return rows as Array<{
    id: string;
    attempt: number;
    findings: unknown;
    idempotency_key: string;
    route: string;
    status: string;
    regenerate_node_id: string | null;
  }>;
}

/** Every review gate on a run — the count "exactly one successor" is measured
 *  against, before and after. */
async function gateRowsFor(runId: string) {
  const { rows } = await client.query(
    `SELECT id, status, disposition FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE run_id = $1`,
    [runId],
  );
  return rows as Array<{ id: string; status: string; disposition: string | null }>;
}

async function runStatus(runId: string): Promise<string> {
  const { rows } = await client.query(
    `SELECT status FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id = $1`,
    [runId],
  );
  return (rows[0] as { status: string }).status;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;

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
  changesRequested = await import("../lifecycle-review-changes-requested-store");
  dbMod = (await import("../artifact-review-gate-store")) as unknown as {
    agentBuilderPool?: { end: () => Promise<void> };
  };
  client = new Client({ connectionString: DB_URL });
  await client.connect();
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await client?.end().catch(() => {});
  await dbMod?.agentBuilderPool?.end?.().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("item 3 — Comment records the note and changes NOTHING else", () => {
  it("leaves the gate pending, the run parked, the revision frozen and no successor open", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);
    const before = await gateRow(runId, reviewTaskId);
    const runBefore = await runStatus(runId);

    await gateStore.commitReviewDecision(commentPlan(runId, reviewTaskId, [base]));

    const after = await gateRow(runId, reviewTaskId);
    // 1. the gate stays PENDING …
    expect(after?.status).toBe("pending");
    expect(after?.disposition ?? null).toBeNull();
    // 2. … the run stays parked exactly where it was …
    expect(await runStatus(runId)).toBe(runBefore);
    // 3. … the frozen revision is unchanged …
    expect(JSON.stringify(after?.pinned_targets)).toBe(JSON.stringify(before?.pinned_targets));
    // 4. … and no successor is opened: the change road was never entered.
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });

  it("records the note — the WORDS themselves, readable back off the gate", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);
    const plan = commentPlan(runId, reviewTaskId, [base]);
    await gateStore.commitReviewDecision(plan);

    // THAT a comment was filed, with its words (cinatra#7513) …
    const audit = await client.query(
      `SELECT disposition, note FROM "${q(TEST_SCHEMA)}"."artifact_review_audit"
       WHERE decision_fingerprint = $1`,
      [plan.fingerprint],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toEqual({ disposition: "comment", note: "please tighten the opening" });

    // … and on the gate's advisory seam, decision-free.
    const gate = await gateRow(runId, reviewTaskId);
    const notes = await client.query(
      `SELECT body, author_id, idempotency_key FROM "${q(TEST_SCHEMA)}"."gate_advisory_comments"
       WHERE gate_id = $1`,
      [gate!.id],
    );
    expect(notes.rows).toHaveLength(1);
    const note = notes.rows[0] as { body: string; author_id: string; idempotency_key: string };
    expect(note.body).toBe("please tighten the opening");
    expect(note.author_id).toBe(OWNER_ID);
    expect(note.idempotency_key).toBe(plan.fingerprint);
  });

  it("a RESPONSE-LOST retry of the same comment re-files the same note, not a second", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);
    const plan = commentPlan(runId, reviewTaskId, [base]);
    await gateStore.commitReviewDecision(plan);
    await gateStore.commitReviewDecision(plan);
    const gate = await gateRow(runId, reviewTaskId);
    const notes = await client.query(
      `SELECT id FROM "${q(TEST_SCHEMA)}"."gate_advisory_comments" WHERE gate_id = $1`,
      [gate!.id],
    );
    expect(notes.rows).toHaveLength(1);
    expect(gate?.status).toBe("pending");
  });

  it("a SECOND comment still changes nothing — the gate does not drift toward a decision", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);
    await gateStore.commitReviewDecision(commentPlan(runId, reviewTaskId, [base]));
    await gateStore.commitReviewDecision(commentPlan(runId, reviewTaskId, [base]));
    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("pending");
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });
});

// THE STANDING REVIEW OF UNIT 4571-std-1117: a Regenerate recorded with no step
// road was never dispatched (the drain's ordinary road does not run one), so the
// gate settled with no repair dispatched and no successor review. With the step
// road off, a fully
// declared Regenerate on a verified filing node is refused before any write: the
// gate stays pending, no repair row exists, and the drain has nothing to strand.
describe.skipIf(!HAS_DB)("no step road — an admitted Regenerate is refused, and nothing is recorded", () => {
  it("a declared Regenerate on the verified filing node is refused with the step road's reason; the gate stays pending, no repair row", async () => {
    stepRoad.dispatches = false;
    try {
      const runId = await seedRun({ declaresRootFindingsInput: true });
      const base = target();
      const reviewTaskId = await emitLifecycleGate(runId, [base]);
      const runBefore = await runStatus(runId);

      const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
      const { REGENERATE_NO_STEP_ROAD } = await import("@/lib/artifacts/review-surface-model");
      expect(result).toEqual({ ok: false, code: "regenerate-unavailable", error: REGENERATE_NO_STEP_ROAD });
      const after = await gateRow(runId, reviewTaskId);
      expect(after?.status).toBe("pending");
      expect(after?.disposition ?? null).toBeNull();
      expect(await repairRowsFor(after!.id)).toHaveLength(0);
      expect(await gateRowsFor(runId)).toHaveLength(1);
      expect(await runStatus(runId)).toBe(runBefore);
    } finally {
      stepRoad.dispatches = true;
    }
  });
});

describe.skipIf(!HAS_DB)("item 4 — Regenerate rides the change road's canonical operation", () => {
  // WHAT "one successor" MEANS HERE, exactly. The canonical operation opens ONE
  // repair lineage on the change road; the successor review GATE is minted later,
  // when the producing step answers with the next revision — that is the change
  // road's own slice, not this one. So this proves the two things this call is
  // responsible for: one lineage, and no second review gate minted now.
  it("settles the earlier gate as superseded and opens exactly ONE successor lineage", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
    expect(result.ok).toBe(true);

    const after = await gateRow(runId, reviewTaskId);
    // The EARLIER gate is settled in the change road's own representation.
    expect(after?.status).toBe("resolved");
    expect(after?.disposition).toBe("changes_requested");
    // Its audit entry carries the reviewer's words (cinatra#7513).
    expect(await gateStore.readGateAuditRows(after!.id)).toMatchObject([
      { disposition: "changes_requested", note: "make the sky bluer" },
    ]);
    // EXACTLY ONE successor lineage — never two, never none.
    expect(await repairRowsFor(after!.id)).toHaveLength(1);
    // … and no second REVIEW GATE was minted by this call: the run still holds
    // the one (now settled) gate. A Regenerate that quietly opened a parallel
    // pending gate would satisfy the lineage count and still be wrong.
    const gates = await client.query(
      `SELECT id, status FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE run_id = $1`,
      [runId],
    );
    expect(gates.rows).toHaveLength(1);
    expect((gates.rows[0] as { status: string }).status).toBe("resolved");
  });

  // -------------------------------------------------------------------------
  // ARM ONE — a run with NOTHING that can make the work again.
  // -------------------------------------------------------------------------
  // What the first capture found on the real surface: pressing Regenerate on a
  // run that had already finished SETTLED the gate with a change-request
  // disposition and raised no successor — one gate row before, one gate row
  // after, and a review closed for a revision that was never coming. A gate that
  // settles without a successor is worse than a refusal: the run is released
  // from a decision nobody made.
  it("REFUSES when no producing step can regenerate — and the gate stays pending", async () => {
    const runId = await seedRun({ repairCapable: false, declaresNoteInput: false });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);
    const gatesBefore = await gateRowsFor(runId);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");

    // A STATED refusal, not a silent half-fire.
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.code).toBe("regenerate-unavailable");
    // The ONE sentence the floor shows (review-surface-model.ts), verbatim.
    const { REGENERATE_NO_NOTE_INPUT } = await import("@/lib/artifacts/review-surface-model");
    expect(result.error).toBe(REGENERATE_NO_NOTE_INPUT);

    // NOTHING was settled and NOTHING was written.
    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("pending");
    expect(after?.disposition ?? null).toBeNull();
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
    expect(await gateRowsFor(runId)).toHaveLength(gatesBefore.length);
  });

  // THE AGENT-LEVEL FLAG IS NOT THE DECLARATION (the 2026-10-13 decision). An
  // agent that says it can answer a typed repair, on a step that names no Note
  // input, is REFUSED: the Note has no input to go into.
  it("REFUSES a repair-capable agent whose producing step declares no Note input", async () => {
    const runId = await seedRun({ repairCapable: true, declaresNoteInput: false });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.code).toBe("regenerate-unavailable");
    const { REGENERATE_NO_NOTE_INPUT } = await import("@/lib/artifacts/review-surface-model");
    expect(result.error).toBe(REGENERATE_NO_NOTE_INPUT);
    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("pending");
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });

  // THE NARROWING IS THE FLOOR'S ONLY. The change road's own `typed` default (no
  // origin) still answers the same run as it did before cinatra#3080: the gate
  // settles as changes_requested and the repair ESCALATES to the human / org
  // route. Only the floor's Regenerate (`origin: "regenerate"`) is refused.
  it("the TYPED default on the same run still settles the gate and escalates, as before", async () => {
    const runId = await seedRun({ repairCapable: false, declaresNoteInput: false });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await changesRequested.recordReviewSurfaceChangesRequested({
      runId,
      reviewTaskId,
      baseTarget: base,
      currentBaseRevisionId: base.representationRevisionId,
      feedback: "make the sky bluer",
      decidedBy: OWNER_ID,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.status).toBe("escalated");
    expect(result.route.kind).not.toBe("producer_repair");

    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("resolved");
    expect(after?.disposition).toBe("changes_requested");
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.status).toBe("escalated");
  });

  it("a TYPED change request keeps the person's words on its one audit entry, also when sent again (cinatra#7513)", async () => {
    const runId = await seedRun({ repairCapable: true });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);
    const send = () =>
      changesRequested.recordReviewSurfaceChangesRequested({
        runId,
        reviewTaskId,
        baseTarget: base,
        currentBaseRevisionId: base.representationRevisionId,
        feedback: "  make the sky bluer\nand the grass greener ",
        decidedBy: OWNER_ID,
        origin: "typed",
      });
    expect((await send()).ok).toBe(true);
    expect((await send()).ok).toBe(true);
    const after = await gateRow(runId, reviewTaskId);
    expect((await gateStore.readGateAuditRows(after!.id)).map((r) => [r.disposition, r.note])).toEqual([
      ["changes_requested", "make the sky bluer\nand the grass greener"],
    ]);
  });

  // -------------------------------------------------------------------------
  // ARM TWO — a run whose producing step CAN make the work again.
  // -------------------------------------------------------------------------
  it("settles the gate and opens a repair that can actually answer it", async () => {
    const runId = await seedRun({ repairCapable: true });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    // The repair is DISPATCHABLE — a successor can come back. An escalated
    // repair is the shape that left the gate closed with nothing behind it.
    expect(result.status).toBe("requested");
    expect(result.route.kind).toBe("producer_repair");

    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("resolved");
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.route).toBe("producer_repair");
    expect(repair.status).toBe("requested");
  });

  // … and the converse: the step's declaration is what makes Regenerate
  // available, so a declaring step is not refused for lacking the agent flag.
  it("a step that declares the Note input regenerates even without the agent-level flag", async () => {
    const runId = await seedRun({ repairCapable: false, declaresNoteInput: true });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.status).toBe("requested");
    expect(result.route.kind).toBe("producer_repair");
  });

  // WHERE THE REVIEWER'S WORDS GO (pre-review 2 of unit 4571-fwd16-1117). The
  // repair this Regenerate opens names the node whose `regenerate` entry
  // admitted it (`regenerate_node_id`, the Regenerate intent): the step road
  // (cinatra#4264) re-derives that entry and puts the note into the step's
  // `noteInput`, and the ordinary drain never runs it through a root findings
  // input. Read from the stored repair: the node is the verified filing node,
  // and the note text is the #4424 lead line, a blank line, then the note as
  // finding 1.
  it("the repair names the filing node's entry, and the note text is the #4424 lead line plus the note as finding 1", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
    expect(result.ok).toBe(true);
    const after = await gateRow(runId, reviewTaskId);
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.regenerate_node_id).toBe(FILING_NODE);
    expect(buildRepairFindingsText(repair.findings as never)).toBe(
      `${REPAIR_FINDINGS_TEXT_LEAD}\n\n1. make the sky bluer`,
    );
  });

  it("a picture's prompt follows the note as finding 2 in the same note text", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "warmer light", "a red bicycle at golden hour");
    expect(result.ok).toBe(true);
    const after = await gateRow(runId, reviewTaskId);
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.regenerate_node_id).toBe(FILING_NODE);
    expect(buildRepairFindingsText(repair.findings as never)).toBe(
      `${REPAIR_FINDINGS_TEXT_LEAD}\n\n1. warmer light\n2. a red bicycle at golden hour`,
    );
  });

  // THE THREE FAILURES pre-review 2 of unit 4571-fwd16-1117 named, on the real
  // store and the real declaration read.
  it("a template that declares only a root repairFindingsInput is refused, and the gate stays pending", async () => {
    const runId = await seedRun({ declaresNoteInput: false, declaresRootFindingsInput: true });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.code).toBe("regenerate-unavailable");
    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("pending");
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });

  it("a template that declares both regenerates under the entry: the repair names the node, not the root input", async () => {
    const runId = await seedRun({ declaresRootFindingsInput: true });
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "make the sky bluer");
    expect(result.ok).toBe(true);
    const after = await gateRow(runId, reviewTaskId);
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.regenerate_node_id).toBe(FILING_NODE);
    // The root input still exists on the template; the Regenerate does not use it.
    expect(projectRepairFindingsInput(await templateLifecycle(runId), repair.findings)).not.toBeNull();
  });

  it("a revision whose filing node the runtime did not verify, or another node filed, is refused", async () => {
    for (const node of [null, "file_draft"]) {
      const runId = await seedRun({ declaresRootFindingsInput: true });
      const base = target();
      const reviewTaskId = await emitLifecycleGate(runId, [base]);
      await seedFiling(runId, base, node);
      const result = await changesRequested.recordReviewSurfaceChangesRequested({
        runId,
        reviewTaskId,
        baseTarget: base,
        currentBaseRevisionId: base.representationRevisionId,
        feedback: "make the sky bluer",
        decidedBy: OWNER_ID,
        origin: "regenerate",
      });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.code).toBe("regenerate-unavailable");
      const after = await gateRow(runId, reviewTaskId);
      expect(after?.status).toBe("pending");
      expect(await repairRowsFor(after!.id)).toHaveLength(0);
    }
  });

  it("refuses an EMPTY note with a reason, and writes nothing at all", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    for (const note of ["", "   ", "\n\t "]) {
      const result = await regenerate(runId, reviewTaskId, base, note);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.code).toBe("empty-feedback");
      expect(result.error.length).toBeGreaterThan(0);
    }
    const after = await gateRow(runId, reviewTaskId);
    expect(after?.status).toBe("pending");
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });

  it("is IDEMPOTENT on a double press — one revision asked for, one successor", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const first = await regenerate(runId, reviewTaskId, base, "warmer light");
    const second = await regenerate(runId, reviewTaskId, base, "warmer light");
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(second.repairId).toBe(first.repairId);
    expect(second.idempotent).toBe(true);

    const after = await gateRow(runId, reviewTaskId);
    expect(await repairRowsFor(after!.id)).toHaveLength(1);
  });

  it("a CONTINUE that lands after a Regenerate is refused as stale — the first decision stands", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const regenerated = await regenerate(runId, reviewTaskId, base, "again please");
    expect(regenerated.ok).toBe(true);

    // The Continue arrives second. The gate CAS has already moved.
    const outcome = await gateStore.commitReviewDecision(continuePlan(runId, reviewTaskId, [base]));
    expect(outcome.status).toBe("conflict");

    const after = await gateRow(runId, reviewTaskId);
    // The FIRST decision stands, untouched.
    expect(after?.disposition).toBe("changes_requested");
  });

  it("a REGENERATE that lands after a Continue is refused as stale — the reverse holds too", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const outcome = await gateStore.commitReviewDecision(continuePlan(runId, reviewTaskId, [base]));
    expect(outcome.status).toBe("committed");

    const regenerated = await regenerate(runId, reviewTaskId, base, "too late");
    expect(regenerated.ok).toBe(false);
    if (regenerated.ok) throw new Error("unreachable");
    expect(regenerated.code).toBe("gate-not-pending");

    const after = await gateRow(runId, reviewTaskId);
    // The FIRST decision stands: Continue's stored `approve`, unmigrated.
    expect(after?.disposition).toBe("approve");
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });

  it("a LEGACY multi-target gate refuses Regenerate — and Comment and Continue still work", async () => {
    const runId = await seedRun();
    const a = target();
    const b = target();
    const reviewTaskId = await seedLegacyMultiTargetGate(runId, [a, b]);

    const regenerated = await regenerate(runId, reviewTaskId, a, "make it again");
    expect(regenerated.ok).toBe(false);
    if (regenerated.ok) throw new Error("unreachable");
    // A STATED reason, not a silent no-op.
    expect(regenerated.code).toBe("targets-mismatch");
    expect(regenerated.error.length).toBeGreaterThan(0);

    // COMMENT still lands, and still changes nothing.
    await gateStore.commitReviewDecision(commentPlan(runId, reviewTaskId, [a, b]));
    expect((await gateRow(runId, reviewTaskId))?.status).toBe("pending");

    // CONTINUE still resolves it.
    const outcome = await gateStore.commitReviewDecision(continuePlan(runId, reviewTaskId, [a, b]));
    expect(outcome.status).toBe("committed");
    const after = await gateRow(runId, reviewTaskId);
    expect(after?.disposition).toBe("approve");
    expect(await repairRowsFor(after!.id)).toHaveLength(0);
  });
});

describe.skipIf(!HAS_DB)("item 5 — the note and the picture's prompt are two values, in the store", () => {
  it("records the prompt as its OWN finding beside the note, never appended to it", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "warmer light", "a red bicycle at golden hour");
    expect(result.ok).toBe(true);

    const after = await gateRow(runId, reviewTaskId);
    const [repair] = await repairRowsFor(after!.id);
    const findings = repair.findings as Array<{ id: string; message: string }>;
    expect(findings).toHaveLength(2);
    expect(findings.find((f) => f.id === "prompt-window")?.message).toBe("warmer light");
    expect(findings.find((f) => f.id === "picture-prompt")?.message).toBe(
      "a red bicycle at golden hour",
    );
  });

  it("the audit entry of a Regenerate takes the note, not the prompt value sent beside it (cinatra#7513)", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "warmer light", "a red bicycle at golden hour");
    expect(result.ok).toBe(true);

    const after = await gateRow(runId, reviewTaskId);
    expect((await gateStore.readGateAuditRows(after!.id)).map((r) => r.note)).toEqual(["warmer light"]);
  });

  it("keeps no prompt for work that records none: the request is the one without a prompt (cinatra#4264)", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const result = await regenerate(runId, reviewTaskId, base, "warmer light", "a red bicycle", { recordsPrompt: false });
    expect(result.ok).toBe(true);
    const after = await gateRow(runId, reviewTaskId);
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.findings).toEqual([{ id: "prompt-window", message: "warmer light" }]);
  });

  it("records ONE finding when there is no prompt — byte-identical to before the field existed", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    await regenerate(runId, reviewTaskId, base, "warmer light");
    const after = await gateRow(runId, reviewTaskId);
    const [repair] = await repairRowsFor(after!.id);
    expect(repair.findings).toEqual([{ id: "prompt-window", message: "warmer light" }]);
  });

  it("an EDITED prompt is a different request — it cannot silently re-derive the first repair", async () => {
    const runId = await seedRun();
    const base = target();
    const reviewTaskId = await emitLifecycleGate(runId, [base]);

    const first = await regenerate(runId, reviewTaskId, base, "warmer light", "a red bicycle");
    expect(first.ok).toBe(true);
    const second = await regenerate(runId, reviewTaskId, base, "warmer light", "a blue bicycle");
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unreachable");
    // AMENDED for cinatra#3080 (pre-review 1 of #4571, finding 3): a Regenerate
    // reconciles only against its OWN row (the same key). The first request's
    // commit resolved the gate, so a second, DIFFERENT one is answered by the
    // gate-state read: the first decision stands, never a quiet reuse of the
    // first repair.
    expect(second.code).toBe("gate-not-pending");
    // Nothing of the second request was written: one repair, the first prompt.
    const after = await gateRow(runId, reviewTaskId);
    const repairs = await repairRowsFor(after!.id);
    expect(repairs).toHaveLength(1);
    const findings = repairs[0].findings as Array<{ id: string; message: string }>;
    expect(findings.find((f) => f.id === "picture-prompt")?.message).toBe("a red bicycle");
  });
});

// NO STAND-IN FLAG (the 2026-10-13 decision stands). The strict lifecycle block
// refuses any step-level key the contract lacks, so the only way a manifest can
// name the step's Note input is the artifact-scoped `regenerate` entry
// (cinatra#4264). Pure: runs without a database.
describe("finding 2 of #4571: the declaration is the strict contract's own field", () => {
  it("a manifest naming the Note input through a regenerate entry compiles onto lifecycle_config", () => {
    expect(parseLifecycleConfigText(compiledLifecycleConfig({ regenerate: [REGENERATE_ENTRY] }))).toEqual({
      regenerate: [REGENERATE_ENTRY],
    });
  });

  it("the strict schema refuses an invented step-level key", () => {
    expect(() => compiledLifecycleConfig({ repairCapable: true, noteInput: "prompt" })).toThrow();
  });

  it("a manifest that declares no findings input compiles to no declaration", () => {
    expect(parseLifecycleConfigText(compiledLifecycleConfig({ repairCapable: true }))).toEqual({
      repairCapable: true,
    });
  });
});
