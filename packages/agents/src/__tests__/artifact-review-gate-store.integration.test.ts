/**
 * cinatra#1796 (epic #1620 S13) — the generic artifact-review GATE store.
 * REAL-store proof of the persistence half of the #1795/#1807 review surface:
 * the emitting gate PINS immutable targets, and the DECISION core's atomic
 * commit resolves the gate (CAS) transactionally with the audit rows, the
 * legacy reject→tombstone readback, and the exactly-once-persisted resume
 * intent (at-least-once delivery).
 *
 * Proves, against real DDL + constraints (fresh schema per file from the
 * CANONICAL `buildCreateStoreSchemaQueries` bootstrap — the migration-0072 twin):
 *   PIN     — emit pins a pending gate with the canonical frozen target set;
 *             re-emit of the SAME set is idempotent, a DIFFERENT set fail-closed;
 *             readGatePinnedTargets / readReviewGateState reflect pending.
 *   DECIDE  — submitReviewDecisionCore drives the REAL commit end-to-end:
 *   CAS       an approve resolves the gate (status→resolved, fingerprint +
 *             disposition stamped) …
 *   AUDIT     … with one audit row per reviewed revision carrying the reviewed
 *             revision + the (host-supplied) renderer provenance (build-map /
 *             runtime+digest / floor) …
 *   RESUME    … and exactly ONE resume outbox intent (kind-discriminated;
 *   -INTENT   approve-envelope asserts approval, reject-envelope does NOT).
 *   REJECT  — new submissions refuse without changing any store row (§VI);
 *             seeded historical tombstones stay readable (applied_at NULL,
 *             never a hard delete).
 *   IDEMPOTENT — a response-lost retry of the SAME decision is idempotent
 *             (no duplicate audit/outbox rows; plan null).
 *   CONFLICT  — a DIFFERENT decision on a resolved gate fails closed
 *             (gate-conflict; the store is unchanged).
 *   COMMENT — a non-terminal comment annotates without resolving the gate.
 *   ROLLBACK  — a mid-transaction persistence failure rolls back the CAS too
 *             (zero partial commit).
 *   DRAIN   — the resume outbox lease is mutually exclusive (a live-leased row is
 *             not re-claimed; a stale lease cannot mark it delivered).
 *   ACCESS  — enforceReviewRunAccess grants the run owner and denies a foreign
 *             actor against a real seeded run.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_DB_INTEGRATION_TESTS=1 \
 *   SUPABASE_DB_URL=postgres://postgres:postgres@127.0.0.1:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test artifact-review-gate-store
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { buildRunStepRail } from "../run-step-rail";
import { Client } from "pg";
import { runAllCleanups } from "./__fixtures__/integration-fixture-helpers";

// The review DECISION + REJECTION cores are PURE (no env / db at module load), so
// they are statically imported — types AND runtime values. Only the env-dependent
// store / db / schema modules (which read SUPABASE_SCHEMA / SUPABASE_DB_URL at
// module load) are dynamic-imported AFTER SUPABASE_SCHEMA is set in beforeAll.
import {
  submitReviewDecisionCore,
  reviewDecisionFingerprint,
  ARTIFACT_REVIEW_DECISION_API_VERSION,
  type SubmitDecisionPorts,
  type ReviewRendererProvenance,
  type ArtifactReviewDecision,
  type ReviewDisposition,
  type ReviewDecisionCommitPlan,
} from "@/lib/artifacts/artifact-review-decision";
import { buildReviewRejectEnvelope, payloadAssertsApproval } from "@/lib/artifacts/artifact-review-rejection";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_review_gate_1796";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB =
  DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-1796-review-gate";
// cinatra#2485 C — the run-scope gate re-resolves a run's `run_by` LIVE against
// better-auth (`resolveOrgRoleForUser`), so a synthetic run owner with no
// membership row is refused as cross-org. The ACCESS test's run carries a human
// owner, so that human is seeded as a REAL member of ORG (the pattern
// `lifecycle-repair-dispatch.integration.test.ts` documents: "the dispatch-time
// principal gate needs a live-resolvable org role"). `public."user"` /
// `public."member"` are better-auth tables and live UNQUALIFIED in `public` —
// NOT in this suite's TEST_SCHEMA. The FOREIGN actor is deliberately left
// unseeded: it must stay a stranger to the run for the denial half to mean
// anything.
const RUN_OWNER = "user-owner-1796";

let gateStore: typeof import("../artifact-review-gate-store");
let openReviewRead: typeof import("../artifact-open-review-read");
let store: typeof import("../store");
let dbMod: typeof import("../db");
let client: Client;

type Target = { artifactId: string; representationRevisionId: string };

function freshGateIds(): { runId: string; reviewTaskId: string } {
  return { runId: `run-${randomUUID()}`, reviewTaskId: `wayflow-${randomUUID()}` };
}

// The rail's task-key tie order among gates raised at one instant (cinatra#3035):
// the id before `#`, then the member number (an id without `#` is member 1, so
// `#10` follows `#9`), then the whole id; ids compare by code units.
function railTieOrder(a: string, b: string): number {
  const units = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  const split = (id: string) => {
    const cut = id.indexOf("#");
    if (cut === -1) return { base: id, member: 1 };
    const member = Number(id.slice(cut + 1));
    return { base: id.slice(0, cut), member: Number.isInteger(member) && member > 0 ? member : Number.MAX_SAFE_INTEGER };
  };
  const x = split(a), y = split(b);
  if (x.base !== y.base) return units(x.base, y.base);
  if (x.member !== y.member) return x.member - y.member;
  return units(a, b);
}

/** A decision-core port harness over the REAL store commit + gate state. The
 *  artifact-side ports (verifyRunAccess / revisionMember / deriveProvenance) are
 *  faked — this suite proves the STORE (CAS + audit + outbox), not the #1807
 *  artifact resolution the core already tests. */
function makeDecidePorts(opts?: {
  members?: Set<string>; // target keys that are live members (default: all)
  provenance?: Record<string,  ReviewRendererProvenance>;
  actingActorId?: string | null;
}):  SubmitDecisionPorts {
  return {
    verifyRunAccess: async () => ({ ok: true }),
    // cinatra#2047 D-2: the DECIDING actor the store now stamps on `resolved_by`.
    // Overridable so a suite can decide as a named actor.
    actingActorId: () => (opts && "actingActorId" in opts ? opts.actingActorId ?? null : "user-decider"),
    readGateState: (runId, reviewTaskId) => gateStore.readReviewGateState(runId, reviewTaskId),
    revisionMember: async (artifactId, revId) => {
      if (opts?.members && !opts.members.has(`${artifactId}::${revId}`)) return null;
      return { mime: "text/plain" };
    },
    deriveProvenance: async (target) =>
      opts?.provenance?.[target.artifactId] ?? {
        kind: "build-map",
        packageName: "@cinatra-ai/default-artifact",
        digest: null,
      },
    // cinatra#2571 — this suite decides gates that surface no suggestions.
    readSurfacedSuggestions: async () => null,
    commit: (plan) => gateStore.commitReviewDecision(plan),
  };
}

function mkDecision(input: {
  runId: string;
  reviewTaskId: string;
  disposition:  ReviewDisposition;
  targets: Target[];
  comment?: string | null;
}):  ArtifactReviewDecision {
  return {
    decisionApiVersion:  ARTIFACT_REVIEW_DECISION_API_VERSION,
    runId: input.runId,
    reviewTaskId: input.reviewTaskId,
    disposition: input.disposition,
    comment: input.comment ?? null,
    reviewedTargets: input.targets,
  };
}


/** Read every persisted field, not only counts: refused decisions must leave the
 * pin, actor, fingerprint, audit, tombstones and resume intent unchanged. */
async function readDecisionRows(gateId: string) {
  const gate = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE id = $1`,
    [gateId],
  );
  const audit = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."artifact_review_audit" WHERE gate_id = $1 ORDER BY id`,
    [gateId],
  );
  const dispositions = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."artifact_review_dispositions" WHERE gate_id = $1 ORDER BY id`,
    [gateId],
  );
  const outbox = await client.query(
    `SELECT * FROM "${q(TEST_SCHEMA)}"."artifact_review_resume_outbox" WHERE gate_id = $1`,
    [gateId],
  );
  return { gate: gate.rows, audit: audit.rows, dispositions: dispositions.rows, outbox: outbox.rows };
}

/** Already-persisted historical rows, seeded directly into the canonical fixture
 * schema. Never call the retired Reject decision operation to manufacture history. */
async function seedHistoricalReject(input: {
  runId: string;
  reviewTaskId: string;
  target: Target;
  actor: string;
}) {
  const gateId = randomUUID();
  const targets = [input.target];
  const comment = "not good";
  const fingerprint = reviewDecisionFingerprint({
    runId: input.runId, reviewTaskId: input.reviewTaskId,
    disposition: "reject", comment, reviewedTargets: targets,
  });
  const responseText = JSON.stringify(buildReviewRejectEnvelope({
    reviewTaskId: input.reviewTaskId, comment, targets,
  }));
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_gates"
       (id, run_id, org_id, review_task_id, status, pinned_targets, disposition, fingerprint, resolved_by, resolved_at)
     VALUES ($1,$2,$3,$4,'resolved',$5::jsonb,'reject',$6,$7,now())`,
    [gateId, input.runId, ORG, input.reviewTaskId, JSON.stringify(targets), fingerprint, input.actor],
  );
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_audit"
       (id, gate_id, run_id, review_task_id, decision_fingerprint, artifact_id, representation_revision_id,
        disposition, renderer_kind, renderer_package)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'reject','build-map','@cinatra-ai/default-artifact')`,
    [randomUUID(), gateId, input.runId, input.reviewTaskId, fingerprint, input.target.artifactId, input.target.representationRevisionId],
  );
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_dispositions"
       (id, gate_id, org_id, run_id, artifact_id, representation_revision_id, kind, applied_at)
     VALUES ($1,$2,$3,$4,$5,$6,'tombstone',NULL)`,
    [randomUUID(), gateId, ORG, input.runId, input.target.artifactId, input.target.representationRevisionId],
  );
  await client.query(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_resume_outbox"
       (gate_id, run_id, review_task_id, kind, response_text, status)
     VALUES ($1,$2,$3,'reject',$4,'pending')`,
    [gateId, input.runId, input.reviewTaskId, responseText],
  );
  return { gateId, fingerprint, responseText };
}

describe.skipIf(!HAS_DB)("cinatra#1796 — artifact-review gate store (real store)", () => {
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
  openReviewRead = await import("../artifact-open-review-read");
  store = await import("../store");
  dbMod = await import("../db");
  client = new Client({ connectionString: DB_URL });
  await client.connect();
  // cinatra#1939 wave 2 / #1940 P3: createAgentRun (used by the ACCESS test
  // below) runs under guardOrgMutation, which reads the org's lifecycle from
  // public."organization" — seed the ACTIVE row this suite's guarded write needs.
  await client.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG, ORG, ORG],
  );
  // The run-scope gate's LIVE membership probe (see RUN_OWNER above). The replay
  // skips the shared `public` slug-move triggers, which is safe for this seed:
  // they fire AFTER UPDATE, so a plain INSERT never needs them.
  await client.query(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $1, $2, false, now(), now()) ON CONFLICT (id) DO NOTHING`,
    [RUN_OWNER, `${RUN_OWNER}@1796.test`],
  );
  await client.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now()) ON CONFLICT (id) DO NOTHING`,
    [`m-1796-${RUN_OWNER}`, ORG, RUN_OWNER],
  );
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  // These row deletes must NOT be suppressed: a swallowed failure leaves this
  // suite's shared Better Auth fixture rows behind (they live in `public`, NOT
  // in the TEST_SCHEMA dropped below), and the NEXT run inherits them — the
  // run-scope gate then resolves a membership this suite believed it had
  // cleaned up, so an isolation break reads as a pass.
  //
  // The failure is CAPTURED rather than thrown here so the infrastructure
  // teardown underneath it (connections, pool, schema drop) still runs — an
  // early throw would trade a leaked row for a leaked connection. Rethrown last.
  let cleanupError: unknown;
  try {
    await runAllCleanups([
      () => client?.query(`DELETE FROM public."member" WHERE "userId" = $1`, [RUN_OWNER]),
      () => client?.query(`DELETE FROM public."user" WHERE id = $1`, [RUN_OWNER]),
      () => client?.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]),
    ]);
  } catch (err) {
    cleanupError = err;
  }
  await client?.end().catch(() => {});
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  if (cleanupError) throw cleanupError;
});

  // -------------------------------------------------------------------------
  // PIN — the emitting gate.
  // -------------------------------------------------------------------------
  it("PIN: emits a pending singleton gate and deduplicates identical pins", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const a2 = `art-${randomUUID()}`;
    // Repeated identical pins describe one artifact revision, not another target.
    const emit = await gateStore.emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [
        { artifactId: a2, representationRevisionId: "rev-2" },
        { artifactId: a2, representationRevisionId: "rev-2" },
      ],
    });
    expect(emit.idempotent).toBe(false);
    expect(emit.targets).toEqual([{ artifactId: a2, representationRevisionId: "rev-2" }]);

    const pinned = await gateStore.readGatePinnedTargets(runId, reviewTaskId);
    expect(pinned.status).toBe("pending");
    const state = await gateStore.readReviewGateState(runId, reviewTaskId);
    expect(state.status).toBe("pending");
  });

  it("TICKED ROWS: a list of 200 rows is continued without three of them; a key of no row stores nothing (cinatra#7947)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const list: Target = { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-2" };
    const keys = Array.from({ length: 200 }, (_, i) => `row-${i + 1}`);
    const kept = keys.filter((key) => !["row-3", "row-14", "row-15"].includes(key));
    const { gateId } = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets: [list] });
    const go = (rows: string[]) =>
      submitReviewDecisionCore(
        {
          ...mkDecision({ runId, reviewTaskId, disposition: "approve", targets: [list] }),
          tickedRows: { representationRevisionId: "rev-2", rows },
        },
        { ...makeDecidePorts(), readItemRowKeys: async () => keys },
      );

    const before = await readDecisionRows(gateId);
    expect(await go([...kept, "row-201"])).toMatchObject({ ok: false, error: { kind: "row-not-in-item" } });
    expect(await readDecisionRows(gateId)).toEqual(before);

    expect(await go(kept)).toMatchObject({ ok: true, idempotent: false });
    expect(await go([...kept].reverse())).toMatchObject({ ok: true, idempotent: true });
    expect(await go(keys)).toMatchObject({ ok: false, error: { kind: "gate-conflict" } });
    expect(await gateStore.readGateAuditRows(gateId)).toMatchObject([{ ...list, disposition: "approve", tickedRows: kept }]);
    expect(kept).toHaveLength(197);
  });

  it("OPEN READ: an artifact reads as under review only while a gate of its organization is open on it", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const artifactId = `art-${randomUUID()}`;
    const read = (orgId: string, id: string) => openReviewRead.isArtifactUnderOpenReview({ orgId, artifactId: id });
    expect(await read(ORG, artifactId)).toBe(false);
    await gateStore.emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [{ artifactId, representationRevisionId: "rev-1" }],
    });
    expect(await read(ORG, artifactId)).toBe(true);
    expect(await read("org-another", artifactId)).toBe(false);
    expect(await read(ORG, `art-${randomUUID()}`)).toBe(false);
    // An id that is a prefix of the pinned id is another artifact.
    expect(await read(ORG, artifactId.slice(0, -1))).toBe(false);
    await client.query(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET status = 'resolved', disposition = 'approve', fingerprint = 'f', resolved_at = now()
        WHERE run_id = $1 AND review_task_id = $2`,
      [runId, reviewTaskId],
    );
    expect(await read(ORG, artifactId)).toBe(false);
  });

  it("REVISION READ: one revision reads open, then settled with a person's approval time, and only for its own pair and organization (cinatra#3092)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const artifactId = `art-${randomUUID()}`;
    const read = (orgId: string, id: string, revision: string) =>
      openReviewRead.readArtifactRevisionReview({ orgId, artifactId: id, representationRevisionId: revision });
    expect(await read(ORG, artifactId, "rev-1")).toEqual({ status: "none" });
    await gateStore.emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [{ artifactId, representationRevisionId: "rev-1" }],
    });
    expect(await read(ORG, artifactId, "rev-1")).toEqual({ status: "open" });
    expect(await read(ORG, artifactId, "rev-2")).toEqual({ status: "none" });
    expect(await read("org-another", artifactId, "rev-1")).toEqual({ status: "none" });
    const fingerprint = "a".repeat(64);
    await client.query(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET status = 'resolved', disposition = 'approve', fingerprint = $3, resolved_by = 'user-1',
              resolved_at = '2026-11-25T09:20:00.000Z'
        WHERE run_id = $1 AND review_task_id = $2`,
      [runId, reviewTaskId, fingerprint],
    );
    expect(await read(ORG, artifactId, "rev-1")).toEqual({
      status: "settled",
      disposition: "approve",
      decidedAt: "2026-11-25T09:20:00.000Z",
    });
    // A non-human carrier's decision: a decision fingerprint and no person as
    // decider of record (null, or a system principal). Settled, no person's time.
    for (const resolvedBy of [null, "system:a2a"]) {
      await client.query(
        `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates" SET resolved_by = $3
          WHERE run_id = $1 AND review_task_id = $2`,
        [runId, reviewTaskId, resolvedBy],
      );
      expect(await read(ORG, artifactId, "rev-1")).toEqual({
        status: "settled",
        disposition: "approve",
        decidedAt: null,
      });
    }
    // A system settlement (an expiry fingerprint) is settled, with no person's time.
    await client.query(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates" SET fingerprint = 'expiry:g', resolved_by = 'user-1'
        WHERE run_id = $1 AND review_task_id = $2`,
      [runId, reviewTaskId],
    );
    expect(await read(ORG, artifactId, "rev-1")).toEqual({
      status: "settled",
      disposition: "approve",
      decidedAt: null,
    });
  });

  it("PIN: refuses a new combined gate without storing a partial singleton", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    await expect(gateStore.emitArtifactReviewGate({
      runId, orgId: ORG, reviewTaskId,
      targets: [
        { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" },
        { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-2" },
      ],
    })).rejects.toMatchObject({ code: "invalid-targets" });
    expect(await gateStore.readReviewGate(runId, reviewTaskId)).toBeNull();
  });

  it("PIN: re-emit of the SAME set is idempotent; a DIFFERENT set fails closed", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets = [{ artifactId: art, representationRevisionId: "rev-1" }];
    const first = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    const again = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    expect(again.idempotent).toBe(true);
    expect(again.gateId).toBe(first.gateId);

    await expect(
      gateStore.emitArtifactReviewGate({
        runId,
        orgId: ORG,
        reviewTaskId,
        targets: [{ artifactId: art, representationRevisionId: "rev-DIFFERENT" }],
      }),
    ).rejects.toMatchObject({ code: "pin-conflict" });
  });

  it("PIN: a re-emit of the same set for a DIFFERENT org fails closed (never re-tagged)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const targets = [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }];
    await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    await expect(
      gateStore.emitArtifactReviewGate({ runId, orgId: "org-OTHER", reviewTaskId, targets }),
    ).rejects.toMatchObject({ code: "pin-conflict" });
  });

  it("PIN: an unknown gate reads not-found / unavailable (existence not leaked)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    expect((await gateStore.readGatePinnedTargets(runId, reviewTaskId)).status).toBe("not-found");
    expect((await gateStore.readReviewGateState(runId, reviewTaskId)).status).toBe("unavailable");
  });

  // -------------------------------------------------------------------------
  // DECIDE → CAS → AUDIT → RESUME-INTENT (the full path, real commit).
  // -------------------------------------------------------------------------
  it("LEGACY APPROVE: a grandfathered combined gate settles as minted with both audits and one resume intent", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const aBuild = `art-${randomUUID()}`;
    const aRuntime = `art-${randomUUID()}`;
    const targets: Target[] = [
      { artifactId: aBuild, representationRevisionId: "rev-b" },
      { artifactId: aRuntime, representationRevisionId: "rev-r" },
    ];
    // Historical gates remain valid decisions over their original whole set.
    // Seed that already-minted row, rather than creating a new combined review.
    const historicalGateId = randomUUID();
    await client.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_gates"
         (id, run_id, org_id, review_task_id, status, pinned_targets)
       VALUES ($1,$2,$3,$4,'pending',$5::jsonb)`,
      [historicalGateId, runId, ORG, reviewTaskId, JSON.stringify(targets)],
    );
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    expect(emit.idempotent).toBe(true);
    expect(emit.gateId).toBe(historicalGateId);

    const ports = makeDecidePorts({
      provenance: {
        [aBuild]: { kind: "build-map", packageName: "@example/letter-artifacts", digest: null },
        [aRuntime]: { kind: "runtime", packageName: "@example/field-note-artifact", digest: "sha256:deadbeef" },
      },
    });
    const res = await  submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      ports,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.idempotent).toBe(false);

    // CAS: gate resolved, fingerprint + disposition stamped.
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("resolved");
    expect(gate?.disposition).toBe("approve");
    expect(gate?.fingerprint).toBe(res.fingerprint);

    // AUDIT: one row per reviewed revision, revision + provenance captured.
    const audit = await gateStore.readGateAuditRows(emit.gateId);
    expect(audit).toHaveLength(2);
    const buildRow = audit.find((r) => r.artifactId === aBuild)!;
    expect(buildRow.representationRevisionId).toBe("rev-b");
    expect(buildRow.rendererKind).toBe("build-map");
    expect(buildRow.rendererPackage).toBe("@example/letter-artifacts");
    expect(buildRow.rendererDigest).toBeNull();
    const runtimeRow = audit.find((r) => r.artifactId === aRuntime)!;
    expect(runtimeRow.representationRevisionId).toBe("rev-r");
    expect(runtimeRow.rendererKind).toBe("runtime");
    expect(runtimeRow.rendererPackage).toBe("@example/field-note-artifact");
    expect(runtimeRow.rendererDigest).toBe("sha256:deadbeef");

    // RESUME-INTENT: exactly one; approve-discriminated; asserts approval.
    const intent = await gateStore.readResumeIntent(emit.gateId);
    expect(intent?.kind).toBe("approve");
    expect(intent?.status).toBe("pending");
    expect(payloadAssertsApproval(JSON.parse(intent!.responseText))).toBe(true);

    // No dispositions on approve.
    expect(await gateStore.readGateDispositions(emit.gateId)).toHaveLength(0);
  });

  it("§VI REJECT: a new decision refuses with no gate, actor, audit, tombstone or resume writes", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: art, representationRevisionId: "rev-x" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    const before = await readDecisionRows(emit.gateId);

    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "reject", targets, comment: "not good" }),
      makeDecidePorts({ actingActorId: "user-V-reviewer" }),
    );
    expect(res).toEqual({ ok: false, error: {
      kind: "invalid-decision",
      message: "There is no Reject decision. Leave the review open, Comment, or Continue.",
    } });
    expect(await readDecisionRows(emit.gateId)).toEqual(before);
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("pending");
    expect(gate?.pinnedTargets).toEqual(targets);
    expect(gate?.disposition).toBeNull();
    expect(gate?.fingerprint).toBeNull();
    expect(gate?.resolvedBy).toBeNull();
    expect(gate?.resolvedAt).toBeNull();
    expect(await gateStore.readGateAuditRows(emit.gateId)).toHaveLength(0);
    expect(await gateStore.readGateDispositions(emit.gateId)).toHaveLength(0);
    expect(await gateStore.readResumeIntent(emit.gateId)).toBeNull();
  });

  it("LEGACY REJECT: historical tombstones and the non-approval resume intent remain readable", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const target = { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-x" };
    const historical = await seedHistoricalReject({ runId, reviewTaskId, target, actor: "user-decider" });
    const before = await readDecisionRows(historical.gateId);
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("resolved");
    expect(gate?.disposition).toBe("reject");
    expect(gate?.fingerprint).toBe(historical.fingerprint);
    expect(gate?.pinnedTargets).toEqual([target]);
    expect(await gateStore.readReviewGateState(runId, reviewTaskId)).toEqual({
      status: "resolved", fingerprint: historical.fingerprint,
    });
    const audit = await gateStore.readGateAuditRows(historical.gateId);
    expect(audit).toHaveLength(1);
    expect(audit[0].disposition).toBe("reject");
    expect(audit[0].representationRevisionId).toBe(target.representationRevisionId);
    const dispositions = await gateStore.readGateDispositions(historical.gateId);
    expect(dispositions).toHaveLength(1);
    expect(dispositions[0].kind).toBe("tombstone");
    expect(dispositions[0].appliedAt).toBeNull(); // never hard-deleted; pending downstream
    const intent = await gateStore.readResumeIntent(historical.gateId);
    expect(intent?.kind).toBe("reject");
    expect(intent?.responseText).toBe(historical.responseText);
    expect(payloadAssertsApproval(JSON.parse(intent!.responseText))).toBe(false);
    expect(await readDecisionRows(historical.gateId)).toEqual(before);
  });

  it("IDEMPOTENT: a response-lost retry of the SAME decision is idempotent — no duplicate audit / outbox rows", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: art, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    const dec = mkDecision({ runId, reviewTaskId, disposition: "approve", targets });

    const first = await  submitReviewDecisionCore(dec, makeDecidePorts());
    const retry = await  submitReviewDecisionCore(dec, makeDecidePorts());
    expect(first.ok && retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.idempotent).toBe(true);
    expect(retry.plan).toBeNull();

    expect(await gateStore.readGateAuditRows(emit.gateId)).toHaveLength(1); // not doubled
    const outbox = await client.query(
      `SELECT count(*)::int AS n FROM "${q(TEST_SCHEMA)}"."artifact_review_resume_outbox" WHERE gate_id = $1`,
      [emit.gateId],
    );
    expect(outbox.rows[0].n).toBe(1); // exactly-once-persisted (one outbox row)
  });

  it("CONFLICT: a DIFFERENT decision on a resolved gate fails closed (gate-conflict), store unchanged", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: art, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    const first = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      makeDecidePorts(),
    );
    expect(first.ok).toBe(true);
    const before = await readDecisionRows(emit.gateId);
    const conflicting = await  submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets, comment: "a different note" }),
      makeDecidePorts(),
    );
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.error.kind).toBe("gate-conflict");

    expect(await readDecisionRows(emit.gateId)).toEqual(before);

    // Unchanged: still approve, one audit row, no reject disposition.
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.disposition).toBe("approve");
    expect(await gateStore.readGateAuditRows(emit.gateId)).toHaveLength(1);
    expect(await gateStore.readGateDispositions(emit.gateId)).toHaveLength(0);
  });

  it("NOTE: the audit entry of a Continue and of a Comment carries the reviewer's words (cinatra#7513)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const targets: Target[] = [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    const decide = (disposition: "comment" | "approve", comment: string | null) =>
      submitReviewDecisionCore(mkDecision({ runId, reviewTaskId, disposition, targets, comment }), makeDecidePorts());

    expect((await decide("comment", "looks off")).ok).toBe(true);
    expect((await decide("approve", "  Good.\nShip it with the short title. ")).ok).toBe(true);
    // The retry of a decision whose answer was lost adds no entry and changes no note.
    expect(await decide("approve", "  Good.\nShip it with the short title. ")).toMatchObject({ ok: true, idempotent: true });

    const entries = (await gateStore.readGateAuditRows(emit.gateId)).map((r) => [r.disposition, r.note]);
    expect(entries.sort()).toEqual([["approve", "Good.\nShip it with the short title."], ["comment", "looks off"]]);
  });

  it.each([
    ["approve", null],
    ["approve", "   "],
    ["comment", null],
    ["comment", "   "],
  ] as const)("NOTE: a decision %s with no words (%j) leaves no note on its audit entry", async (disposition, comment) => {
    const { runId, reviewTaskId } = freshGateIds();
    const targets: Target[] = [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    await submitReviewDecisionCore(mkDecision({ runId, reviewTaskId, disposition, targets, comment }), makeDecidePorts());
    expect((await gateStore.readGateAuditRows(emit.gateId)).map((r) => r.note)).toEqual([null]);
  });

  it("NOTE: a Continue that keeps ticked rows stores the note on the same audit entry (cinatra#7513)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const list: Target = { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-2" };
    const { gateId } = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets: [list] });
    const decided = await submitReviewDecisionCore(
      {
        ...mkDecision({ runId, reviewTaskId, disposition: "approve", targets: [list], comment: "Without the second one." }),
        tickedRows: { representationRevisionId: "rev-2", rows: ["row-1"] },
      },
      { ...makeDecidePorts(), readItemRowKeys: async () => ["row-1", "row-2"] },
    );
    expect(decided.ok).toBe(true);
    expect(await gateStore.readGateAuditRows(gateId)).toMatchObject([{ tickedRows: ["row-1"], note: "Without the second one." }]);
  });

  it("NOTE: a Continue whose note has a U+0000, which a text column cannot store, still commits (cinatra#7513)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const targets: Target[] = [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    const decided = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets, comment: "before\u0000after" }),
      makeDecidePorts(),
    );
    expect(decided).toMatchObject({ ok: true });
    expect((await gateStore.readGateAuditRows(emit.gateId)).map((r) => r.note)).toEqual(["beforeafter"]);
  });

  it("NOTE: the upgrade adds the column beside existing entries, which read null; a replay changes nothing", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const target: Target = { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" };
    const migration = (await import("../../../../migrations/core/core__0171_review-audit-note.mjs")) as unknown as Record<
      "up" | "down",
      (pgm: { sql: (s: string) => void; noTransaction: () => void }) => void
    >;
    const run = async (step: "up" | "down") => {
      const statements: string[] = [];
      migration[step]({ sql: (s) => statements.push(s), noTransaction: () => {} });
      await client.query(`SET search_path TO "${q(TEST_SCHEMA)}"`);
      try {
        for (const statement of statements) await client.query(statement);
      } finally {
        await client.query("RESET search_path");
      }
    };
    await run("down");
    let gateId: string;
    try {
      ({ gateId } = await seedHistoricalReject({ runId, reviewTaskId, target, actor: "user-decider" }));
    } finally {
      await run("up");
    }
    await run("up");
    expect(await gateStore.readGateAuditRows(gateId)).toMatchObject([{ disposition: "reject", note: null }]);
  });

  it("COMMENT: a non-terminal comment annotates WITHOUT resolving the gate; a terminal approve then resolves it", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: art, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const comment = await  submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "comment", targets, comment: "looks off" }),
      makeDecidePorts(),
    );
    expect(comment.ok).toBe(true);
    expect((await gateStore.readReviewGate(runId, reviewTaskId))?.status).toBe("pending"); // still open
    expect(await gateStore.readResumeIntent(emit.gateId)).toBeNull(); // comment never resumes
    expect(await gateStore.readGateDispositions(emit.gateId)).toHaveLength(0);

    const approve = await  submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      makeDecidePorts(),
    );
    expect(approve.ok).toBe(true);
    expect((await gateStore.readReviewGate(runId, reviewTaskId))?.status).toBe("resolved");
  });

  // cinatra#2931 (epic #2926 W4) — a HISTORICAL provenance stays committable.
  // W4 gave the card the host's own renderer for a declared text form and
  // recorded a target drawn that way as `first-party` rather than as a floor.
  // That rung retired with the core content arms (cinatra#3319): nothing writes
  // this kind now, and the live mapper (`provenanceFromResolvedMount`) cannot
  // return it. The kind stays in the audit table's vocabulary because rows
  // written before the retirement carry it. `renderer_kind` carries a CHECK, and
  // the audit write follows the CAS inside ONE transaction, so a refused kind
  // would roll the whole decision back. This asserts such a row still COMMITS and
  // reads back as first-party, against the real bootstrap DDL. It proves the
  // table's vocabulary, NOT what a markdown draft is recorded as today: that is
  // the next test.
  it("APPROVE: a historical form-rendered row's FIRST-PARTY provenance still commits (never a floor)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const aForm = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: aForm, representationRevisionId: "rev-md" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const ports = makeDecidePorts({
      provenance: {
        // A historical row's shape: no package name (the host rendered it) and
        // no digest. The live mapper no longer returns this kind.
        [aForm]: { kind: "first-party", packageName: null, digest: null },
      },
    });
    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      ports,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // The gate actually resolved — the whole point: no rollback.
    expect((await gateStore.readReviewGate(runId, reviewTaskId))?.status).toBe("resolved");

    const audit = await gateStore.readGateAuditRows(emit.gateId);
    expect(audit).toHaveLength(1);
    expect(audit[0].rendererKind).toBe("first-party");
    expect(audit[0].rendererPackage).toBeNull();
    expect(audit[0].rendererDigest).toBeNull();
    expect(audit[0].representationRevisionId).toBe("rev-md");
  });

  // cinatra#2926 (plan section 6 row 25) — what a markdown draft is recorded as
  // TODAY. A markdown draft resolves to the markdown extension's own display, so
  // the provenance the live mapper (`provenanceFromResolvedMount`) returns for it
  // is `build-map`, naming the package, with no digest: rendered, never a floor.
  // This commits exactly that shape against the real bootstrap DDL and reads the
  // audit row back. That the mapper really returns it for a resolved markdown
  // draft is pinned without a database by
  // src/app/artifacts/[id]/__tests__/review-gate-ports-provenance.test.ts (the
  // mapper) and review-markdown-draft-recorded-as-rendered-2926.test.ts (a real
  // resolution through the decision core).
  it("APPROVE: a markdown draft drawn by its extension commits BUILD-MAP provenance naming the package (recorded as rendered, never a floor)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const aDraft = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: aDraft, representationRevisionId: "rev-md-draft" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const ports = makeDecidePorts({
      provenance: {
        [aDraft]: { kind: "build-map", packageName: "@example/plain-note-artifact", digest: null },
      },
    });
    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      ports,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // The gate resolved: the audit row committed with it, no rollback.
    expect((await gateStore.readReviewGate(runId, reviewTaskId))?.status).toBe("resolved");

    const audit = await gateStore.readGateAuditRows(emit.gateId);
    expect(audit).toHaveLength(1);
    expect(audit[0].rendererKind).toBe("build-map");
    expect(audit[0].rendererPackage).toBe("@example/plain-note-artifact");
    expect(audit[0].rendererDigest).toBeNull();
    expect(audit[0].representationRevisionId).toBe("rev-md-draft");
    // Rendered, never a fallback: the floor gate counts floor rows, and there is none.
    expect(audit.filter((r) => r.rendererKind === "floor")).toHaveLength(0);
  });

  it("ROLLBACK: a mid-transaction persistence failure rolls back the CAS too (zero partial commit)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const emit = await gateStore.emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [{ artifactId: art, representationRevisionId: "rev-1" }],
    });
    // A hand-built plan whose audit row carries an ILLEGAL renderer_kind — the
    // CHECK rejects the audit INSERT, which happens AFTER the gate CAS, so the
    // whole transaction (including the CAS) must roll back.
    const badPlan:  ReviewDecisionCommitPlan = {
      runId,
      reviewTaskId,
      disposition: "approve",
      terminal: true,
      fingerprint: "fp-rollback",
      comment: null,
      decidedBy: "user-decider",
      auditRows: [
        {
          artifactId: art,
          representationRevisionId: "rev-1",
          disposition: "approve",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          rendererProvenance: { kind: "bogus" as any, packageName: null, digest: null },
        },
      ],
      dispositionOps: [],
      resumeIntent: { kind: "approve", userResponse: "{}" },
      suggestionPlan: null,
    };
    await expect(gateStore.commitReviewDecision(badPlan)).rejects.toBeTruthy();

    // Zero partial: the gate is STILL pending, no audit row, no outbox row.
    expect((await gateStore.readReviewGate(runId, reviewTaskId))?.status).toBe("pending");
    expect(await gateStore.readGateAuditRows(emit.gateId)).toHaveLength(0);
    expect(await gateStore.readResumeIntent(emit.gateId)).toBeNull();
  });

  // -------------------------------------------------------------------------
  // DRAIN — the resume-intent lease (mutually exclusive; at-least-once delivery).
  // -------------------------------------------------------------------------
  it("DRAIN: the resume outbox lease is mutually exclusive; a live-leased row is not re-claimed; a stale lease cannot mark it delivered", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets: Target[] = [{ artifactId: art, representationRevisionId: "rev-1" }];
    const emit = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
    await  submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      makeDecidePorts(),
    );

    const claimed = await gateStore.claimPendingResumeIntents({ limit: 100, leaseMs: 60_000 });
    const mine = claimed.find((r) => r.gateId === emit.gateId);
    expect(mine).toBeTruthy();
    expect(mine!.status).toBe("delivering");
    expect(mine!.attempts).toBe(1);
    expect(mine!.leaseToken).toBeTruthy();

    // A second claim (lease not expired) does NOT re-lease this gate.
    const second = await gateStore.claimPendingResumeIntents({ limit: 100, leaseMs: 60_000 });
    expect(second.find((r) => r.gateId === emit.gateId)).toBeUndefined();

    // A stale lease token cannot mark it delivered; the live token can.
    expect(await gateStore.markResumeIntentDelivered(emit.gateId, "stale-token")).toBe(false);
    expect(await gateStore.markResumeIntentDelivered(emit.gateId, mine!.leaseToken!)).toBe(true);
    expect((await gateStore.readResumeIntent(emit.gateId))?.status).toBe("done");
  });

  // -------------------------------------------------------------------------
  // ACCESS — enforceReviewRunAccess against a real seeded run.
  // -------------------------------------------------------------------------
  it("ACCESS: enforceReviewRunAccess grants the run owner and denies a foreign actor", async () => {
    const templateId = `tmpl-${randomUUID()}`;
    await store.createAgentTemplate({
      id: templateId,
      name: `review-${randomUUID().slice(0, 8)}`,
      sourceNl: "test",
      compiledPlan: [],
      inputSchema: {},
      approvalPolicy: { steps: [] },
      packageName: `@test/${templateId}`,
      orgId: ORG,
    });
    const runId = `run-${randomUUID()}`;
    await store.createAgentRun(
      { id: runId, templateId, inputParams: {}, orgId: ORG, runBy: RUN_OWNER },
      { orgId: ORG, can: () => true },
    );

    const owner = { actorType: "human" as const, userId: RUN_OWNER, source: "route" as const };
    const foreign = { actorType: "human" as const, userId: "user-foreign", source: "route" as const };

    expect(await gateStore.enforceReviewRunAccess(runId, owner, "approveHitl")).toEqual({ ok: true });
    const denied = await gateStore.enforceReviewRunAccess(runId, foreign, "approveHitl");
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect([403, 404]).toContain(denied.status);
  });
  // -------------------------------------------------------------------------
  // THE DECIDING ACTOR (cinatra#2047 D-2).
  //
  // A lifecycle review exists so a HUMAN can control what the AGENT produced.
  // What the gate has to carry is therefore the RECORD of who decided —
  // `artifact_review_gates.resolved_by`, a column declared and read since #1796
  // and, until now, never written. Recording is the whole point; the store
  // imposes NO restriction on which member of the run's scope may decide.
  // -------------------------------------------------------------------------

  it("RECORD: a terminal APPROVE stamps the deciding actor on resolved_by", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets = [{ artifactId: art, representationRevisionId: "rev-1" }];
    await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      makeDecidePorts({ actingActorId: "user-V-reviewer" }),
    );
    expect(res.ok).toBe(true);

    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("resolved");
    expect(gate?.disposition).toBe("approve");
    expect(gate?.resolvedBy).toBe("user-V-reviewer");
  });

  it("RECORD: a historical REJECT retains its actor; another Reject cannot alter the resolved rows", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const target = { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" };
    const historical = await seedHistoricalReject({ runId, reviewTaskId, target, actor: "user-V-reviewer" });
    const before = await readDecisionRows(historical.gateId);
    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "reject", targets: [target], comment: "not yet" }),
      makeDecidePorts({ actingActorId: "user-DIFFERENT-reviewer" }),
    );
    expect(res).toEqual({ ok: false, error: {
      kind: "invalid-decision",
      message: "There is no Reject decision. Leave the review open, Comment, or Continue.",
    } });
    expect(await readDecisionRows(historical.gateId)).toEqual(before);
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("resolved");
    expect(gate?.disposition).toBe("reject");
    expect(gate?.fingerprint).toBe(historical.fingerprint);
    expect(gate?.resolvedBy).toBe("user-V-reviewer");
    expect(await gateStore.readGateAuditRows(historical.gateId)).toHaveLength(1);
    expect(await gateStore.readGateDispositions(historical.gateId)).toHaveLength(1);
    expect((await gateStore.readResumeIntent(historical.gateId))?.responseText).toBe(historical.responseText);
  });

  it("RECORD: an unidentifiable decider (a non-human carrier) resolves the gate with a NULL decider, never a fabricated one", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets = [{ artifactId: art, representationRevisionId: "rev-1" }];
    await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
      makeDecidePorts({ actingActorId: null }),
    );
    expect(res.ok).toBe(true);
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("resolved");
    expect(gate?.resolvedBy).toBeNull();
  });

  it("RECORD: a non-terminal COMMENT leaves the gate pending and unresolved-by (only a decision has a decider)", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets = [{ artifactId: art, representationRevisionId: "rev-1" }];
    await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const res = await submitReviewDecisionCore(
      mkDecision({ runId, reviewTaskId, disposition: "comment", targets, comment: "a note" }),
      makeDecidePorts({ actingActorId: "user-V-reviewer" }),
    );
    expect(res.ok).toBe(true);
    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("pending");
    expect(gate?.resolvedBy).toBeNull();
  });

  it("NO RESTRICTION: a DISTINCT reviewer and the RUN INITIATOR can both approve their gate — only the recorded decider differs", async () => {
    // The product decision for lifecycle review: any member of the scope the run
    // belongs to may decide, WITHOUT limitation, explicitly including the person
    // who started the run. This drives BOTH actors through the real store.
    const INITIATOR = "user-U-who-started-the-run";
    const OTHER = "user-V-someone-else";

    async function approveAs(actor: string) {
      const { runId, reviewTaskId } = freshGateIds();
      const targets = [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }];
      await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });
      const res = await submitReviewDecisionCore(
        mkDecision({ runId, reviewTaskId, disposition: "approve", targets }),
        makeDecidePorts({ actingActorId: actor }),
      );
      return { res, gate: await gateStore.readReviewGate(runId, reviewTaskId) };
    }

    const byOther = await approveAs(OTHER);
    const byInitiator = await approveAs(INITIATOR);

    // PINNED CONTRACT — the exact inverse of the old separation-of-duties repro:
    // the run's own initiator approving their own run's gate SUCCEEDS.
    expect(byInitiator.res.ok).toBe(true);
    expect(byInitiator.gate?.status).toBe("resolved");
    expect(byInitiator.gate?.disposition).toBe("approve");
    expect(byInitiator.gate?.resolvedBy).toBe(INITIATOR);

    // ...and it is indistinguishable from a distinct reviewer's approval except
    // for WHO is recorded. No refusal path exists for either.
    expect(byOther.res.ok).toBe(true);
    expect(byOther.gate?.status).toBe(byInitiator.gate?.status);
    expect(byOther.gate?.disposition).toBe(byInitiator.gate?.disposition);
    expect(byOther.gate?.resolvedBy).toBe(OTHER);
  });

  it("GUARD: a self-INCONSISTENT plan is refused — terminal is derived from the disposition, and audit rows must match it", async () => {
    // Enforcement-independent correctness (cinatra#2047 convergence round): a
    // direct store caller could otherwise land an APPROVE audit row on a gate
    // that stays PENDING, leaving the decision trail disagreeing with the gate.
    const { runId, reviewTaskId } = freshGateIds();
    const art = `art-${randomUUID()}`;
    const targets = [{ artifactId: art, representationRevisionId: "rev-1" }];
    const { gateId } = await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId, targets });

    const auditRow = {
      artifactId: art,
      representationRevisionId: "rev-1",
      disposition: "approve" as const,
      rendererProvenance: { kind: "floor" as const, packageName: null, digest: null },
    };

    // (a) approve claiming to be NON-terminal — would skip the gate CAS entirely.
    await expect(
      gateStore.commitReviewDecision({
        runId,
        reviewTaskId,
        disposition: "approve",
        terminal: false,
        fingerprint: `fp-${randomUUID()}`,
        comment: null,
        decidedBy: "user-V-reviewer",
        auditRows: [auditRow],
        dispositionOps: [],
        resumeIntent: null,
        suggestionPlan: null,
      }),
    ).rejects.toThrow(/terminal is derived/);

    // (b) a comment plan smuggling an APPROVE audit row alongside it.
    await expect(
      gateStore.commitReviewDecision({
        runId,
        reviewTaskId,
        disposition: "comment",
        terminal: false,
        fingerprint: `fp-${randomUUID()}`,
        comment: "a note",
        decidedBy: "user-V-reviewer",
        auditRows: [auditRow],
        dispositionOps: [],
        resumeIntent: null,
        suggestionPlan: null,
      }),
    ).rejects.toThrow(/disagrees with the plan disposition/);

    const before = await readDecisionRows(gateId);
    for (const disposition of ["comment", "reject"] as const) {
      await expect(
        gateStore.commitReviewDecision({
          runId,
          reviewTaskId,
          disposition,
          terminal: disposition !== "comment",
          fingerprint: `fp-${randomUUID()}`,
          comment: "a note",
          decidedBy: "user-V-reviewer",
          auditRows: [{ ...auditRow, disposition, tickedRows: ["row-1"] }],
          dispositionOps: [],
          resumeIntent: null,
          suggestionPlan: null,
        }),
      ).rejects.toThrow(/audit row tickedRows require "approve"/);
      expect(await readDecisionRows(gateId)).toEqual(before);
    }

    const gate = await gateStore.readReviewGate(runId, reviewTaskId);
    expect(gate?.status).toBe("pending");
    expect(gate?.resolvedBy).toBeNull();
  });

  // -------------------------------------------------------------------------
  // SLOT — what the run card draws where the review screen goes (cinatra#2997).
  //
  // AND WHETHER THE RUN IS WAITING ON IT (cinatra#3046). None of the runs below
  // has an `agent_runs` row at all, so none of them is parked and every reading
  // here is the unparked one — which is the point: the third fact is a fact about
  // the RUN, and it is false for a run that is not held by a review.
  //
  // The run card is a placeholder for the review screen while the agent works
  // and becomes that screen when the work opens one, so it asks the run's own
  // rows: which gate is this run's, and might one still be opened for what it
  // produced. Read here against the REAL DDL, because both answers are index
  // shapes as much as they are values.
  // -------------------------------------------------------------------------
  it("SLOT: a run with no gate and nothing produced has no review, now or later", async () => {
    const { runId } = freshGateIds();
    await expect(gateStore.readRunReviewSlot(runId)).resolves.toEqual({
      reviewTaskId: null,
      awaiting: false,
      parkedOnProducedReview: false,
    });
  });

  it("SLOT: an unanswered produced output says a review may still open", async () => {
    const { runId } = freshGateIds();
    // `emitter` and `origin_kind` are CLOSED SETS on this table (the DDL's own
    // checks); the produced-artifact path this slot read is about is the first
    // member of each.
    await client!.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_produced_outbox"
         (event_id, org_id, artifact_id, representation_revision_id, emitter,
          producer_run_id, origin_kind, destination_class, continuation_mode, status)
       VALUES ($1, $2, $3, $4, 'createSemanticArtifact', $5, 'agent_produced', 'none', 'async_effects_gated', 'pending')`,
      [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, runId],
    );

    await expect(gateStore.readRunReviewSlot(runId)).resolves.toEqual({
      reviewTaskId: null,
      awaiting: true,
      parkedOnProducedReview: false,
    });
  });

  it("SLOT: the run's own gate is the answer, and it survives being decided", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    await gateStore.emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }],
    });

    await expect(gateStore.readRunReviewSlot(runId)).resolves.toEqual({
      reviewTaskId,
      awaiting: false,
      parkedOnProducedReview: false,
    });

    // A RESOLVED gate is still the answer. The reader who decided in place must
    // keep seeing what they decided — the card's own settled state draws it —
    // so the slot does not drop the gate the moment it stops being pending.
    await client!.query(
      // A RESOLVED gate must carry its terminal disposition, fingerprint and
      // resolution time — the DDL's own `..._resolved_chk`. This is a slot read
      // being exercised against a gate that has been decided, so the row is put
      // in the shape the CAS leaves it in.
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET status = 'resolved', disposition = 'approve',
              fingerprint = 'fp-slot-test', resolved_at = now(), resolved_by = 'user-slot-test'
        WHERE run_id = $1 AND review_task_id = $2`,
      [runId, reviewTaskId],
    );
    await expect(gateStore.readRunReviewSlot(runId)).resolves.toEqual({
      reviewTaskId,
      awaiting: false,
      parkedOnProducedReview: false,
    });
  });

  // cinatra#7954: read against the real tables, a completed run whose last decision was "Allow" says that it ended
  // after its review, and still names the review for the rail.
  it("SLOT: a completed run says that it ended after Allow", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const templateId = `tmpl-${randomUUID()}`;
    await store.createAgentTemplate({
      id: templateId,
      name: "Allow end test",
      sourceNl: "test",
      compiledPlan: [],
      inputSchema: {},
      approvalPolicy: { steps: [] },
      packageName: `@test/${templateId}`,
      orgId: ORG,
    });
    await store.createAgentRun(
      { id: runId, templateId, inputParams: {}, orgId: ORG, runBy: RUN_OWNER },
      { orgId: ORG, can: () => true },
    );
    await client!.query(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET status = 'completed' WHERE id = $1`, [runId]);
    await gateStore.emitArtifactReviewGate({
      runId, orgId: ORG, reviewTaskId,
      targets: [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }],
    });
    await client!.query(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET status = 'resolved', disposition = 'approve', fingerprint = 'fp-end-test',
              resolved_at = now(), resolved_by = 'user-end-test'
        WHERE run_id = $1`,
      [runId],
    );
    const plain = { reviewTaskId, awaiting: false, parkedOnProducedReview: false };
    expect(await gateStore.readRunReviewSlot(runId)).toMatchObject(plain);
    await client!.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."agent_run_publish_decisions"
         (id, run_id, node_id, gate_task_id, status, surfaced_values, decided_by, decided_at, created_at, expires_at)
       SELECT $2, run_id, 'publish', 'publish-gate', 'released', '{}', 'user-end-test', now(),
              created_at + interval '1 second', 'infinity'
         FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE run_id = $1`,
      [runId, randomUUID()],
    );
    expect(await gateStore.readRunReviewSlot(runId)).toMatchObject({ ...plain, endedAfterAllow: true });
  });

  // A RUN CAN OWE A SECOND REVIEW. The first gate is decided, the run produces
  // again, and the new outbox row is pending — so the slot must say BOTH: here is
  // the gate you can still see, AND another review question is open. A reader
  // that stopped at the first gate would sit on the settled card while the next
  // review opened behind it.
  it("SLOT: a decided gate and a NEW unanswered output are reported together", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    await gateStore.emitArtifactReviewGate({
      runId,
      orgId: ORG,
      reviewTaskId,
      targets: [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }],
    });
    await client!.query(
      // A RESOLVED gate must carry its terminal disposition, fingerprint and
      // resolution time — the DDL's own `..._resolved_chk`. This is a slot read
      // being exercised against a gate that has been decided, so the row is put
      // in the shape the CAS leaves it in.
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET status = 'resolved', disposition = 'approve',
              fingerprint = 'fp-slot-test', resolved_at = now(), resolved_by = 'user-slot-test'
        WHERE run_id = $1 AND review_task_id = $2`,
      [runId, reviewTaskId],
    );
    // `emitter` and `origin_kind` are CLOSED SETS on this table (the DDL's own
    // checks); the produced-artifact path this slot read is about is the first
    // member of each.
    await client!.query(
      `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_produced_outbox"
         (event_id, org_id, artifact_id, representation_revision_id, emitter,
          producer_run_id, origin_kind, destination_class, continuation_mode, status)
       VALUES ($1, $2, $3, $4, 'createSemanticArtifact', $5, 'agent_produced', 'none', 'async_effects_gated', 'pending')`,
      [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, runId],
    );

    await expect(gateStore.readRunReviewSlot(runId)).resolves.toEqual({
      reviewTaskId,
      awaiting: true,
      parkedOnProducedReview: false,
    });
  });

  it("cinatra#4893: reads the revisions each review showed and the run that raised it", async () => {
    const first = freshGateIds();
    const second = freshGateIds();
    const a = { artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" };
    const b = { ...a, representationRevisionId: "rev-2" };
    await gateStore.emitArtifactReviewGate({ ...first, orgId: ORG, targets: [a], runGeneration: 1 });
    await gateStore.emitArtifactReviewGate({ ...second, orgId: ORG, targets: [b], runGeneration: 2 });
    for (const [runId, target] of [[first.runId, a], [second.runId, b]] as const) {
      expect(await gateStore.listReviewLineageForRun(runId)).toMatchObject([{ orgId: ORG, pinnedTargets: [target] }]);
    }
    expect(await gateStore.listReviewsOfRevisionsInOrg({ orgId: ORG, targets: [a, b] })).toMatchObject([
      { ...a, reviews: [{ runId: first.runId }] },
      { ...b, reviews: [{ runId: second.runId }] },
    ]);
  });

  it("SLOT: detail and rail advance in raise order through three actual decisions", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const tasks = [reviewTaskId, `${reviewTaskId}-second`, `${reviewTaskId}-third`];
    const targets = tasks.map(task => [{ artifactId: `art-${task}`, representationRevisionId: "rev-1" }]);
    for (let i = 0; i < tasks.length; i++) {
      await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId: tasks[i], targets: targets[i] });
      await client!.query(
        `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
            SET created_at = timestamptz '2026-10-01 00:00:00+00' + $3 * interval '1 second'
          WHERE run_id = $1 AND review_task_id = $2`,
        [runId, tasks[i], i],
      );
    }
    for (let i = 0; i < tasks.length; i++) {
      const gates = await gateStore.listReviewGatesForRun(runId);
      const rail = buildRunStepRail({ gates: gates.map(g => ({ gateId: g.id, reviewTaskId: g.reviewTaskId,
        status: g.status, disposition: g.disposition, createdAt: g.createdAt })) });
      expect(rail.entries.find(entry => entry.ordinal === rail.activeOrdinal)?.gate?.reviewTaskId).toBe(tasks[i]);
      await expect(gateStore.readRunReviewSlot(runId)).resolves.toEqual({
        reviewTaskId: tasks[i], awaiting: false, parkedOnProducedReview: false,
      });
      const decision = await submitReviewDecisionCore(
        mkDecision({ runId, reviewTaskId: tasks[i], disposition: "approve", targets: targets[i] }), makeDecidePorts(),
      );
      expect(decision.ok).toBe(true);
    }
    // All decided: retain the latest settled review rather than a completion flash.
    expect((await gateStore.readRunReviewSlot(runId)).reviewTaskId).toBe(tasks[2]);
  });

  it("SLOT: simultaneous pending gates use the rail's task-key tie order", async () => {
    const { runId, reviewTaskId } = freshGateIds();
    const tasks = [`${reviewTaskId}-Z`, `${reviewTaskId}-a`, `${reviewTaskId}-A`, `${reviewTaskId}_2`, `${reviewTaskId}#2`];
    for (const task of tasks) {
      await gateStore.emitArtifactReviewGate({ runId, orgId: ORG, reviewTaskId: task,
        targets: [{ artifactId: `art-${task}`, representationRevisionId: "rev-1" }] });
    }
    await client!.query(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET created_at = timestamptz '2026-10-01 00:00:00+00' WHERE run_id = $1`, [runId],
    );
    expect((await gateStore.readRunReviewSlot(runId)).reviewTaskId).toBe([...tasks].sort(railTieOrder)[0]);
  });

  it("SLOT: another run's gate is never this run's answer", async () => {
    const mine = freshGateIds();
    const theirs = freshGateIds();
    await gateStore.emitArtifactReviewGate({
      runId: theirs.runId,
      orgId: ORG,
      reviewTaskId: theirs.reviewTaskId,
      targets: [{ artifactId: `art-${randomUUID()}`, representationRevisionId: "rev-1" }],
    });

    await expect(gateStore.readRunReviewSlot(mine.runId)).resolves.toEqual({
      reviewTaskId: null,
      awaiting: false,
      parkedOnProducedReview: false,
    });
  });
});

// #3978 native projection only. SQL fixtures and their hooks are separately scoped.
describe("3978 fake-executor decision projection (no database)", () => {
  const targets = [{ artifactId: "artifact-1", representationRevisionId: "reviewed-rev" }];
  const time = new Date("2026-10-07T09:35:30.000Z");
  const row = { id: "gate-1", orgId: "org-1", runId: "run-1", reviewTaskId: "task-1",
    status: "resolved", pinnedTargets: targets, disposition: "approve", fingerprint: "a".repeat(64),
    resolvedBy: "reviewer-1", resolvedAt: time, createdAt: new Date("2026-10-07T00:00:00.000Z") };
  async function read(over: Record<string, unknown> = {}, orgId: string | null = "org-1") {
    const store = await import("../artifact-review-gate-store");
    const executor = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ ...row, ...over }] }) }) }) };
    return store.readGatePinnedTargets("run-1", "task-1", {
      executor: executor as unknown as NonNullable<Parameters<typeof store.readGatePinnedTargets>[2]>["executor"],
      ...(orgId === null ? {} : { decisionFactsForOrgId: orgId }),
    });
  }
  it("reads canonical continued time and the exact frozen targets without a database", async () => {
    expect(await read()).toEqual({ status: "resolved", targets, decision: { gateId: "gate-1", orgId: "org-1",
      runId: "run-1", reviewTaskId: "task-1", fingerprint: "a".repeat(64), disposition: "approve", decidedAt: time.toISOString() } });
  });
  it("keeps the legacy two-field outcome exact when facts were not requested", async () => {
    expect(await read({}, null)).toEqual({ status: "resolved", targets });
  });
  it.each([
    { orgId: "foreign-org" }, { runId: "foreign-run" }, { reviewTaskId: "foreign-task" },
    { id: "" }, { disposition: "reject" }, { disposition: "comment" },
    { fingerprint: null }, { fingerprint: "malformed" }, { resolvedAt: null }, { resolvedAt: new Date(NaN) },
  ])("suppresses a refused or invalid canonical decision %j", async (over) => {
    expect(await read(over)).toEqual({ status: "resolved", targets });
  });
  it("does not manufacture a decision from a still-pending gate", async () => {
    expect(await read({ status: "pending" })).toEqual({ status: "pending", targets });
  });
});
