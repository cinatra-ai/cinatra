/**
 * cinatra#2571 (epic #2564 S6b) — REAL-store proofs of suggestion decisions
 * inside the gate CAS, against real DDL and real constraints (a fresh schema
 * built from the canonical `buildCreateStoreSchemaQueries` bootstrap, which is
 * the migration-0092 twin).
 *
 * The claims this slice makes are all claims about a DATABASE under concurrency,
 * so none of them can be shown with a mocked commit port:
 *
 *   S1  ATOMIC — a terminal decision that carries a partition resolves the gate,
 *       writes one ledger row per decided suggestion, and writes ONE application
 *       intent, in a SINGLE transaction. A failure inside that transaction
 *       commits none of it (the gate stays pending, the ledger stays empty).
 *   S2  IDENTITY — two submissions that differ ONLY in which suggestions they
 *       accept are DIFFERENT fingerprints, so the second is a conflict, not an
 *       overwrite. An identical resubmission is idempotent and duplicates no row.
 *   S3  PRE-CAS — a forged / replayed / cross-gate suggestion id is refused
 *       BEFORE the CAS: the gate is still pending afterwards and nothing was
 *       written.
 *   S4  RACE — two concurrent decisions on the same gate: exactly one commits,
 *       exactly one intent exists, and the ledger reflects only the winner.
 *   S5  OPS READS — an intent is listed for its own organization, awaiting or
 *       dead-lettered.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   SUPABASE_DB_URL=postgres://postgres:postgres@127.0.0.1:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration suggestion-decision-cas
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import {
  submitReviewDecisionCore,
  ARTIFACT_REVIEW_DECISION_API_VERSION,
  type ArtifactReviewDecision,
  type ReviewDisposition,
  type SubmitDecisionPorts,
  type SuggestionDecisionPartition,
} from "@/lib/artifacts/artifact-review-decision";
import {
  buildGateSuggestions,
  type GateSuggestionSnapshotPayload,
} from "@/lib/lifecycle/lifecycle-suggestion-producer";
import type { CoreAnalysisTarget } from "@/lib/lifecycle/lifecycle-core-analysis";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_suggestion_cas_2571";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-2571";

let gateStore: typeof import("../artifact-review-gate-store");
let decisionStore: typeof import("../suggestion-decision-store");
let dbMod: typeof import("../db");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

// ---------------------------------------------------------------------------
// Fixtures: a pending gate, pinned to one target, carrying a real snapshot
// produced by the S6a producer (never a hand-written payload — the ids the
// partition names have to be the ids the producer actually mints).
// ---------------------------------------------------------------------------

interface GateFixture {
  runId: string;
  reviewTaskId: string;
  gateId: string;
  target: CoreAnalysisTarget;
  snapshotId: string;
  suggestionIds: string[];
}

function producedPayload(
  target: CoreAnalysisTarget,
  variant = "a",
): GateSuggestionSnapshotPayload {
  const built = buildGateSuggestions({
    target,
    // Three dirty fields ⇒ three deterministic `replace` suggestions.
    //
    // `variant` changes the DISCLOSED TEXT, which changes the projection digest,
    // which changes the minted ids. That matters for the cross-gate test below: a
    // suggestion id is derived from (lane, projection digest, op, pointer) and NOT
    // from the gate — so two gates shown the SAME text legitimately mint the same
    // ids. That is not a replay hole (membership is checked against the gate's OWN
    // snapshot, and an equal id there names the same suggestion), but it does mean
    // the cross-gate proof has to use genuinely different content.
    projection: {
      includedFields: {
        title: `  a ${variant} title  `,
        summary: `a ${variant} summary   `,
        body: `  ${variant} body text  `,
      },
      excludedFields: [],
    },
    authzDecision: "authorized",
  });
  if (built.suggestions.length < 3) {
    throw new Error(`fixture produced ${built.suggestions.length} suggestions, expected >= 3`);
  }
  return built.payload;
}

async function gateWithSuggestions(variant = "a"): Promise<GateFixture> {
  const target: CoreAnalysisTarget = {
    artifactId: `art-${randomUUID()}`,
    representationRevisionId: `rev-${randomUUID()}`,
  };
  const runId = `run-${randomUUID()}`;
  const reviewTaskId = `wayflow-${randomUUID()}`;
  const emitted = await gateStore.emitArtifactReviewGate({
    runId,
    orgId: ORG,
    reviewTaskId,
    targets: [target],
  });
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."gate_suggestion_snapshots" (id, gate_id, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [`gsug_${randomUUID()}`, emitted.gateId, JSON.stringify(producedPayload(target, variant))],
  );
  const surfaced = await decisionStore.readSurfacedSuggestionsForGate(runId, reviewTaskId);
  if (!surfaced) throw new Error("snapshot not readable");
  return {
    runId,
    reviewTaskId,
    gateId: emitted.gateId,
    target,
    snapshotId: surfaced.snapshotId,
    suggestionIds: surfaced.suggestionIds,
  };
}

function ports(over: Partial<SubmitDecisionPorts> = {}): SubmitDecisionPorts {
  return {
    verifyRunAccess: async () => ({ ok: true }),
    actingActorId: () => "user-decider-2571",
    readGateState: (runId, reviewTaskId) => gateStore.readReviewGateState(runId, reviewTaskId),
    revisionMember: async () => ({ mime: "text/plain" }),
    deriveProvenance: async () => ({
      kind: "build-map" as const,
      packageName: "@cinatra-ai/default-artifact",
      digest: null,
    }),
    readSurfacedSuggestions: (runId, reviewTaskId) =>
      decisionStore.readSurfacedSuggestionsForGate(runId, reviewTaskId),
    commit: (plan) => gateStore.commitReviewDecision(plan),
    ...over,
  };
}

function decisionFor(
  fixture: GateFixture,
  suggestionDecisions: SuggestionDecisionPartition | null,
  disposition: ReviewDisposition = "approve",
): ArtifactReviewDecision {
  return {
    decisionApiVersion: ARTIFACT_REVIEW_DECISION_API_VERSION,
    runId: fixture.runId,
    reviewTaskId: fixture.reviewTaskId,
    disposition,
    comment: null,
    reviewedTargets: [
      {
        artifactId: fixture.target.artifactId,
        representationRevisionId: fixture.target.representationRevisionId,
      },
    ],
    suggestionDecisions,
  };
}

async function ledgerRows(gateId: string) {
  const r = await pool(
    `SELECT suggestion_id, snapshot_id, decision, decided_by, decision_fingerprint, applied_at
       FROM "${q(TEST_SCHEMA)}"."suggestion_decision_ledger" WHERE gate_id = $1 ORDER BY suggestion_id`,
    [gateId],
  );
  return r.rows as {
    suggestion_id: string;
    snapshot_id: string;
    decision: string;
    decided_by: string;
    decision_fingerprint: string;
    applied_at: Date | null;
  }[];
}

async function intentRows(gateId: string) {
  const r = await pool(
    `SELECT gate_id, snapshot_id, accepted_ids, status, attempts, max_attempts, dead_lettered_at
       FROM "${q(TEST_SCHEMA)}"."suggestion_application_outbox" WHERE gate_id = $1`,
    [gateId],
  );
  return r.rows as {
    gate_id: string;
    snapshot_id: string;
    accepted_ids: string[];
    status: string;
    attempts: number;
    max_attempts: number;
    dead_lettered_at: Date | null;
  }[];
}

async function gateRow(gateId: string) {
  const r = await pool(
    `SELECT status, disposition, fingerprint FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE id = $1`,
    [gateId],
  );
  return r.rows[0] as { status: string; disposition: string | null; fingerprint: string | null };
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
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized =
    true;

  gateStore = await import("../artifact-review-gate-store");
  decisionStore = await import("../suggestion-decision-store");
  dbMod = await import("../db");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean })
    .__cinatraPostgresSchemaInitialized;
});

// ---------------------------------------------------------------------------
// S0 — the bootstrap DDL really is the shape this slice writes against.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S0 — the reshaped ledger + the new outbox exist", () => {
  it("the ledger is keyed per ITEM, not per snapshot", async () => {
    const cols = await pool(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'suggestion_decision_ledger'`,
      [TEST_SCHEMA],
    );
    const names = cols.rows.map((r: { column_name: string }) => r.column_name).sort();
    expect(names).toContain("snapshot_id");
    expect(names).toContain("decision_fingerprint");
    expect(names).toContain("applied_at");

    const idx = await pool(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'suggestion_decision_ledger_uniq'`,
      [TEST_SCHEMA],
    );
    expect(idx.rows).toHaveLength(1);
    // The uniqueness that lets ONE snapshot hold MANY decided suggestions.
    expect(idx.rows[0].indexdef).toContain("snapshot_id");
    expect(idx.rows[0].indexdef).toContain("suggestion_id");
  });

  it("the application outbox exists with the resume-outbox lease shape", async () => {
    const cols = await pool(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'suggestion_application_outbox'`,
      [TEST_SCHEMA],
    );
    const names = cols.rows.map((r: { column_name: string }) => r.column_name);
    for (const col of [
      "gate_id",
      "snapshot_id",
      "accepted_ids",
      "status",
      "attempts",
      "max_attempts",
      "lease_token",
      "lease_expires_at",
      "dead_lettered_at",
      "last_error",
    ]) {
      expect(names).toContain(col);
    }
  });
});

// ---------------------------------------------------------------------------
// S1 — ATOMIC with the gate CAS.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S1 — the partition commits inside the gate CAS", () => {
  it("resolves the gate, writes one ledger row per decided suggestion, and ONE intent", async () => {
    const g = await gateWithSuggestions();
    const [s1, s2, s3] = g.suggestionIds;
    const result = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [s1, s3], dismissed: [s2] }),
      ports(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");

    const gate = await gateRow(g.gateId);
    expect(gate.status).toBe("resolved");
    expect(gate.fingerprint).toBe(result.fingerprint);

    const rows = await ledgerRows(g.gateId);
    expect(rows).toHaveLength(3);
    const byId = new Map(rows.map((r) => [r.suggestion_id, r]));
    expect(byId.get(s1)!.decision).toBe("applied");
    expect(byId.get(s3)!.decision).toBe("applied");
    expect(byId.get(s2)!.decision).toBe("dismissed");
    // Every row is bound to the SAME decision and the SAME snapshot.
    for (const row of rows) {
      expect(row.snapshot_id).toBe(g.snapshotId);
      expect(row.decision_fingerprint).toBe(result.fingerprint);
      expect(row.decided_by).toBe("user-decider-2571");
      expect(row.applied_at).toBeNull();
    }

    const intents = await intentRows(g.gateId);
    expect(intents).toHaveLength(1);
    expect(intents[0].snapshot_id).toBe(g.snapshotId);
    expect([...intents[0].accepted_ids].sort()).toEqual([s1, s3].sort());
    expect(intents[0].status).toBe("pending");
    expect(intents[0].attempts).toBe(0);
  });

  it("a decision that only DISMISSES writes ledger rows and NO intent", async () => {
    const g = await gateWithSuggestions();
    const r = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [], dismissed: [g.suggestionIds[0]] }),
      ports(),
    );
    expect(r.ok).toBe(true);
    expect(await ledgerRows(g.gateId)).toHaveLength(1);
    expect(await intentRows(g.gateId)).toHaveLength(0);
  });

  it("a decision with NO partition writes neither — the pre-#2571 behaviour is untouched", async () => {
    const g = await gateWithSuggestions();
    const r = await submitReviewDecisionCore(decisionFor(g, null), ports());
    expect(r.ok).toBe(true);
    expect(await ledgerRows(g.gateId)).toHaveLength(0);
    expect(await intentRows(g.gateId)).toHaveLength(0);
  });

  it("ZERO PARTIAL COMMIT — a failure inside the transaction rolls the gate back too", async () => {
    const g = await gateWithSuggestions();
    // A plan whose ledger insert cannot land: an accepted id bound to a snapshot
    // row that does not exist trips the snapshot FK inside the transaction.
    await expect(
      gateStore.commitReviewDecision({
        runId: g.runId,
        reviewTaskId: g.reviewTaskId,
        disposition: "approve",
        terminal: true,
        fingerprint: "fp-rollback-2571",
        comment: null,
        auditRows: [],
        dispositionOps: [],
        resumeIntent: { kind: "approve", userResponse: "{}" },
        suggestionPlan: {
          snapshotId: "gsug_does_not_exist",
          accepted: [g.suggestionIds[0]],
          dismissed: [],
        },
        decidedBy: "user-decider-2571",
      }),
    ).rejects.toBeTruthy();

    const gate = await gateRow(g.gateId);
    expect(gate.status).toBe("pending");
    expect(await ledgerRows(g.gateId)).toHaveLength(0);
    expect(await intentRows(g.gateId)).toHaveLength(0);
  });

  it("the store REFUSES a hand-built plan that would apply on a non-terminal decision", async () => {
    const g = await gateWithSuggestions();
    await expect(
      gateStore.commitReviewDecision({
        runId: g.runId,
        reviewTaskId: g.reviewTaskId,
        disposition: "comment",
        terminal: false,
        fingerprint: "fp-comment-2571",
        comment: "note",
        auditRows: [],
        dispositionOps: [],
        resumeIntent: null,
        suggestionPlan: { snapshotId: g.snapshotId, accepted: [g.suggestionIds[0]], dismissed: [] },
        decidedBy: "user-decider-2571",
      }),
    ).rejects.toThrow(/terminal/i);
    expect((await gateRow(g.gateId)).status).toBe("pending");
    expect(await ledgerRows(g.gateId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S2 — the partition IS the decision's identity.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S2 — conflict + idempotency semantics hold on a real gate", () => {
  it("a DIFFERENT partition on the resolved gate CONFLICTS and changes nothing", async () => {
    const g = await gateWithSuggestions();
    const [s1, s2] = g.suggestionIds;
    const first = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [s1], dismissed: [] }),
      ports(),
    );
    expect(first.ok).toBe(true);

    const second = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [s2], dismissed: [] }),
      ports(),
    );
    expect(second).toEqual({ ok: false, error: { kind: "gate-conflict" } });

    const rows = await ledgerRows(g.gateId);
    expect(rows.map((r) => r.suggestion_id)).toEqual([s1]);
    const intents = await intentRows(g.gateId);
    expect(intents).toHaveLength(1);
    expect(intents[0].accepted_ids).toEqual([s1]);
  });

  it("an IDENTICAL resubmission is idempotent and duplicates no row", async () => {
    const g = await gateWithSuggestions();
    const partition = { accepted: [g.suggestionIds[0]], dismissed: [g.suggestionIds[1]] };
    const first = await submitReviewDecisionCore(decisionFor(g, partition), ports());
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");

    const retry = await submitReviewDecisionCore(decisionFor(g, partition), ports());
    expect(retry).toMatchObject({ ok: true, idempotent: true, fingerprint: first.fingerprint });
    expect(await ledgerRows(g.gateId)).toHaveLength(2);
    expect(await intentRows(g.gateId)).toHaveLength(1);
  });

  it("a re-ordered resubmission is the SAME decision (canonical identity)", async () => {
    const g = await gateWithSuggestions();
    const [s1, s2, s3] = g.suggestionIds;
    const first = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [s1, s3], dismissed: [s2] }),
      ports(),
    );
    if (!first.ok) throw new Error("unreachable");
    const retry = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [s3, s1], dismissed: [s2] }),
      ports(),
    );
    expect(retry).toMatchObject({ ok: true, idempotent: true, fingerprint: first.fingerprint });
  });

  it("the SAME disposition with NO partition is a DIFFERENT decision than one WITH", async () => {
    const g = await gateWithSuggestions();
    const first = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [g.suggestionIds[0]], dismissed: [] }),
      ports(),
    );
    expect(first.ok).toBe(true);
    const bare = await submitReviewDecisionCore(decisionFor(g, null), ports());
    expect(bare).toEqual({ ok: false, error: { kind: "gate-conflict" } });
  });
});

// ---------------------------------------------------------------------------
// S3 — forged / replayed ids never reach a write.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S3 — unsurfaced ids are refused PRE-CAS", () => {
  it("a forged id leaves the gate PENDING and writes nothing", async () => {
    const g = await gateWithSuggestions();
    const r = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [g.suggestionIds[0], "sug_forged"], dismissed: [] }),
      ports(),
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.error.kind).toBe("suggestion-not-surfaced");

    expect((await gateRow(g.gateId)).status).toBe("pending");
    expect(await ledgerRows(g.gateId)).toHaveLength(0);
    expect(await intentRows(g.gateId)).toHaveLength(0);
  });

  it("an id belonging to ANOTHER gate's snapshot is refused (no cross-gate replay)", async () => {
    const mine = await gateWithSuggestions();
    const theirs = await gateWithSuggestions("elsewhere");
    // The two snapshots are over different targets, so their ids differ.
    expect(theirs.suggestionIds).not.toEqual(mine.suggestionIds);
    const r = await submitReviewDecisionCore(
      decisionFor(mine, { accepted: [theirs.suggestionIds[0]], dismissed: [] }),
      ports(),
    );
    expect(r.ok).toBe(false);
    expect((await gateRow(mine.gateId)).status).toBe("pending");
    expect(await ledgerRows(mine.gateId)).toHaveLength(0);
  });

  it("a TAMPERED snapshot row surfaces NOTHING, so its own ids stop being decidable", async () => {
    const g = await gateWithSuggestions();
    // Edit the stored payload underneath the store: the hash no longer verifies,
    // so the verified read drops the row and the partition is refused wholesale.
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."gate_suggestion_snapshots"
          SET payload = jsonb_set(payload, '{truncated}', 'true'::jsonb) WHERE gate_id = $1`,
      [g.gateId],
    );
    expect(await decisionStore.readSurfacedSuggestionsForGate(g.runId, g.reviewTaskId)).toBeNull();
    const r = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [g.suggestionIds[0]], dismissed: [] }),
      ports(),
    );
    expect(r.ok).toBe(false);
    expect((await gateRow(g.gateId)).status).toBe("pending");
    expect(await ledgerRows(g.gateId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S4 — concurrency.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S4 — two concurrent partitions, exactly one decision", () => {
  it("exactly one commits; the ledger and the intent reflect only the winner", async () => {
    const g = await gateWithSuggestions();
    const [s1, s2] = g.suggestionIds;
    const [a, b] = await Promise.all([
      submitReviewDecisionCore(decisionFor(g, { accepted: [s1], dismissed: [] }), ports()),
      submitReviewDecisionCore(decisionFor(g, { accepted: [s2], dismissed: [] }), ports()),
    ]);
    const okCount = [a, b].filter((r) => r.ok).length;
    expect(okCount).toBe(1);

    const gate = await gateRow(g.gateId);
    expect(gate.status).toBe("resolved");
    const rows = await ledgerRows(g.gateId);
    expect(rows).toHaveLength(1);
    const winner = [a, b].find((r) => r.ok);
    if (!winner || !winner.ok) throw new Error("unreachable");
    expect(rows[0].decision_fingerprint).toBe(winner.fingerprint);
    expect(gate.fingerprint).toBe(winner.fingerprint);

    const intents = await intentRows(g.gateId);
    expect(intents).toHaveLength(1);
    expect(intents[0].accepted_ids).toEqual([rows[0].suggestion_id]);
  });

  it("two concurrent IDENTICAL submissions both succeed and write ONE set of rows", async () => {
    const g = await gateWithSuggestions();
    const partition = { accepted: [g.suggestionIds[0]], dismissed: [g.suggestionIds[1]] };
    const [a, b] = await Promise.all([
      submitReviewDecisionCore(decisionFor(g, partition), ports()),
      submitReviewDecisionCore(decisionFor(g, partition), ports()),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(await ledgerRows(g.gateId)).toHaveLength(2);
    expect(await intentRows(g.gateId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// S5 — the ops reads.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S5 — the ops reads list an intent for its own organization", () => {
  it("a new intent is awaiting, a dead-lettered one is in the other list", async () => {
    const g = await gateWithSuggestions();
    await submitReviewDecisionCore(
      decisionFor(g, { accepted: [g.suggestionIds[0]], dismissed: [] }),
      ports(),
    );
    const awaiting = await decisionStore.readAwaitingApplicationIntents({ orgId: ORG });
    expect(awaiting.find((w) => w.gateId === g.gateId)).toMatchObject({
      acceptedCount: 1,
      appliedCount: 0,
    });
    const otherAwaiting = await decisionStore.readAwaitingApplicationIntents({ orgId: `${ORG}-b` });
    expect(otherAwaiting.map((o) => o.gateId)).not.toContain(g.gateId);

    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."suggestion_application_outbox"
          SET dead_lettered_at = now(), last_error = 'test exhaustion' WHERE gate_id = $1`,
      [g.gateId],
    );
    const dead = await decisionStore.readDeadLetteredApplicationIntents({ orgId: ORG });
    expect(dead.find((o) => o.gateId === g.gateId)).toMatchObject({
      acceptedCount: 1,
      lastError: "test exhaustion",
    });
    const stillAwaiting = await decisionStore.readAwaitingApplicationIntents({ orgId: ORG });
    expect(stillAwaiting.map((o) => o.gateId)).not.toContain(g.gateId);
    const other = await decisionStore.readDeadLetteredApplicationIntents({ orgId: `${ORG}-b` });
    expect(other.map((o) => o.gateId)).not.toContain(g.gateId);
  });
});

// ---------------------------------------------------------------------------
// S6 — the constraints the decision's rows rest on.
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_DB)("S6 — constraints", () => {
  it("the ledger insert is FAIL-CLOSED — a pre-existing row rolls the decision back", async () => {
    const g = await gateWithSuggestions();
    const [s1] = g.suggestionIds;
    // Plant a row for this (snapshot, suggestion) that no decision wrote.
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."suggestion_decision_ledger"
         (id, suggestion_id, snapshot_id, gate_id, decision, decided_by, decision_fingerprint)
       VALUES ($1, $2, $3, $4, 'dismissed', 'someone-else', 'fp-not-this-decision')`,
      [`sdec_planted_${randomUUID().slice(0, 8)}`, s1, g.snapshotId, g.gateId],
    );
    const r = await submitReviewDecisionCore(
      decisionFor(g, { accepted: [s1], dismissed: [] }),
      ports(),
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.error.kind).toBe("commit-failed");
    // Nothing partially committed: the gate is still pending and the planted row
    // was not overwritten by a decision that did not win.
    expect((await gateRow(g.gateId)).status).toBe("pending");
    const rows = await ledgerRows(g.gateId);
    expect(rows).toHaveLength(1);
    expect(rows[0].decision).toBe("dismissed");
    expect(await intentRows(g.gateId)).toHaveLength(0);
  });

  it("the outbox FKs its snapshot — deleting the snapshot cannot strand an intent", async () => {
    const g = await gateWithSuggestions();
    await submitReviewDecisionCore(
      decisionFor(g, { accepted: [g.suggestionIds[0]], dismissed: [] }),
      ports(),
    );
    expect(await intentRows(g.gateId)).toHaveLength(1);
    await pool(`DELETE FROM "${q(TEST_SCHEMA)}"."gate_suggestion_snapshots" WHERE gate_id = $1`, [
      g.gateId,
    ]);
    expect(await intentRows(g.gateId)).toHaveLength(0);
    expect(await ledgerRows(g.gateId)).toHaveLength(0);
  });

  it("the outbox status vocabulary is CHECK-constrained on a bootstrap-built schema", async () => {
    const g = await gateWithSuggestions();
    await submitReviewDecisionCore(
      decisionFor(g, { accepted: [g.suggestionIds[0]], dismissed: [] }),
      ports(),
    );
    await expect(
      pool(
        `UPDATE "${q(TEST_SCHEMA)}"."suggestion_application_outbox" SET status = 'applied' WHERE gate_id = $1`,
        [g.gateId],
      ),
    ).rejects.toBeTruthy();
  });
});
