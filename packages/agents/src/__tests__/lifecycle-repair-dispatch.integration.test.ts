/**
 * cinatra#2047 defect D-1 — REAL-store proof that a merged producer can complete
 * a repair round-trip. The ACCEPTANCE REPRO, INVERTED.
 *
 * The S8 acceptance run found: "open a lifecycle auto-gate on any produced
 * artifact, submit a typed changes-request on the run-embedded review surface …
 * `cinatra.lifecycle_repair` gets a row with `route=human_escalation,
 * status=escalated, successor_gate_id=NULL, successor_artifact_id=NULL`. No
 * successor gate is pinned; `triggerVerificationForLandedRepair` never fires."
 * Root cause: `BLOG_POST_LIFECYCLE_CONFIG` was exported but never seeded onto any
 * `agent_templates.lifecycle_config` row, so `resolveRepairCapable` (fail-soft)
 * always read false.
 *
 * These cases drive the SHIPPED entry points against a real Postgres:
 *
 *   CORE CAP  — an artifact whose type CORE implements the repair for routes to
 *               the producer with no row declaration at all (the capability is
 *               keyed on the produced ROLE, never on a package).
 *   REPRO-1   — the acceptance repro with the declaration in place: the SAME
 *               `recordReviewSurfaceChangesRequested` call now yields
 *               `route=producer_repair, status=requested` (not human_escalation).
 *   DELIVER   — the dispatch drain delivers the typed request on a deterministic
 *               repair run and CASes the repair to `dispatched`; idempotent.
 *   CHAIN     — the producer answers on that repair run: a successor gate pins the
 *               repaired revision AND a verification record is written; the
 *               successor's OWN produced event does not open a second auto-gate;
 *               approving the successor releases the held effect.
 *   ESCALATE  — a repair with no resolvable producer is escalated with a recorded
 *               reason (nothing silently drops), never left pending forever.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import {
  producedEventId,
  type ArtifactProducedEvent,
} from "@/lib/lifecycle/lifecycle-produced-event";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The role core repairs for is claimed by an optional extension, so the generated
// map has no claimant when only the required extensions are present. A made-up
// claimant takes its place in every tree; the resolver and the routing stay real.
// The real claimant is checked in src/lib/__tests__/extension-roles.test.ts.
vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/generated/agent-bindings")>();
  return {
    ...original,
    GENERATED_AGENT_ROLE_BINDINGS: {
      ...original.GENERATED_AGENT_ROLE_BINDINGS,
      "artifact-blog-post-body": "@example-org/repairable-artifact",
    },
  };
});

const TEST_SCHEMA = "cinatra_test_lifecycle_2047_d1";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-2047-d1";
/** cinatra#2286 S10 PR2 — the principal fix. A dispatched repair now requires
 * the ORIGINATING producing run's `runBy` to resolve a LIVE org membership
 * (`resolveOrgRoleForUser`, re-verified at dispatch time), so this suite seeds
 * a real `public."organization"` / `public."user"` / `public."member"` row for
 * a producing-run principal — mirrors the `a2a-internal-dispatch-actor`
 * integration suite's pattern (better-auth's `member` table lives in `public`,
 * UNAFFECTED by this suite's `TEST_SCHEMA` swap for the lifecycle tables). */
const MEMBER_USER = "user-2047-d1-member";
const OUTSIDER_USER = "user-2047-d1-outsider";
/** The MANIFEST-declared form of the capability (an extension that implements its
 * own repair) — the shape `installAgentFromPackage` now compiles onto the row. */
const MANIFEST_REPAIR_CAPABLE = JSON.stringify({ repairCapable: true });

let outboxStore: typeof import("../lifecycle-produced-outbox-store");
let gateStore: typeof import("../artifact-review-gate-store");
let orch: typeof import("../lifecycle-review-orchestration-store");
let repairStore: typeof import("../lifecycle-repair-store");
let crStore: typeof import("../lifecycle-review-changes-requested-store");
let dispatchStore: typeof import("../lifecycle-repair-dispatch-store");
let verifStore: typeof import("../lifecycle-verification-store");
let dbMod: typeof import("../db");
/** The object type of an artifact CORE implements the repair for — derived from
 * the core-repairable ROLE through the generated role bindings, never a hardcoded
 * package (mirrors what `resolveCoreRepairCapable` does at runtime). */
let coreRepairableObjectType: string;

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

async function insertObject(id: string, type: string, orgId = ORG) {
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3)
     ON CONFLICT (id) DO NOTHING`,
    [id, type, orgId],
  );
}

/** Seed a template row for `packageName` with the given lifecycle_config text. */
async function seedTemplate(packageName: string, lifecycleConfig: string | null): Promise<string> {
  const templateId = `tmpl-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates"
       (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, lifecycle_config)
     VALUES ($1,$2,'organization',$2,'seed','seed','[]','{}','{}',$3,$4)`,
    [templateId, ORG, packageName, lifecycleConfig],
  );
  return templateId;
}

/** `runBy` defaults to the seeded real member (cinatra#2286 S10 PR2 — the
 * dispatch-time principal gate needs a live-resolvable org role); pass
 * `runBy: null` explicitly for the no-human-principal cases. */
async function seedRun(
  templateId: string,
  runBy: string | null = MEMBER_USER,
  startPlace: object | null = null,
): Promise<string> {
  const runId = `run-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, run_by, input_params, launch_scope_anchor)
     VALUES ($1,$2,$3,$4,'{}',$5)`,
    [runId, templateId, ORG, runBy, startPlace && JSON.stringify(startPlace)],
  );
  return runId;
}

async function produce(
  over: Partial<ArtifactProducedEvent> = {},
  objectType = "document",
): Promise<ArtifactProducedEvent> {
  const artifactId = over.artifactId ?? `art-${randomUUID()}`;
  const representationRevisionId = over.representationRevisionId ?? `rev-${randomUUID()}`;
  const ev: ArtifactProducedEvent = {
    eventId: producedEventId(artifactId, representationRevisionId),
    orgId: ORG,
    artifactId,
    representationRevisionId,
    eventKind: "artifact_produced",
    emitter: "createSemanticArtifact",
    producerRunId: over.producerRunId ?? `run-${randomUUID()}`,
    producerAgentId: null,
    originKind: "agent_produced",
    destinationClass: "external_publish",
    continuationMode: "async_effects_gated",
    continuationAddress: null,
    ...over,
  };
  await insertObject(ev.artifactId, objectType, ev.orgId);
  await outboxStore.emitArtifactProduced(ev, dbMod.db);
  return ev;
}

async function repairRow(repairId: string) {
  const r = await pool(
    `SELECT route, status, successor_gate_id, successor_artifact_id, change_summary
     FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE id=$1`,
    [repairId],
  );
  return r.rows[0] as
    | {
        route: string;
        status: string;
        successor_gate_id: string | null;
        successor_artifact_id: string | null;
        change_summary: string | null;
      }
    | undefined;
}

async function templateLifecycleConfig(templateId: string): Promise<string | null> {
  const r = await pool(
    `SELECT lifecycle_config FROM "${q(TEST_SCHEMA)}"."agent_templates" WHERE id=$1`,
    [templateId],
  );
  return (r.rows[0] as { lifecycle_config: string | null } | undefined)?.lifecycle_config ?? null;
}

async function resolveGateApprove(gateId: string) {
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
     SET status='resolved', disposition='approve', fingerprint=$2, resolved_at=now()
     WHERE id=$1 AND status='pending'`,
    [gateId, `fp-${randomUUID()}`],
  );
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

  // cinatra#2286 S10 PR2 — seed a REAL better-auth org/user/member row so the
  // dispatch-time principal gate (`resolveOrgRoleForUser`) resolves a live
  // role for the producing run's `runBy`. `public."member"` is NOT part of
  // `TEST_SCHEMA` (better-auth tables are unqualified, always `public`), so
  // this rides a separate connection against the shared `public` schema —
  // mirrors `a2a-internal-dispatch-actor.integration.test.ts` exactly.
  const authAdmin = new Client({ connectionString: DB_URL });
  await authAdmin.connect();
  await authAdmin.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG, ORG, ORG],
  );
  for (const userId of [MEMBER_USER, OUTSIDER_USER]) {
    await authAdmin.query(
      `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, false, now(), now()) ON CONFLICT (id) DO NOTHING`,
      [userId, userId, `${userId}@2047-d1.test`],
    );
  }
  // MEMBER_USER is a real member of ORG. OUTSIDER_USER exists but has NO
  // membership row anywhere — the "runBy no longer resolves a live role" case.
  await authAdmin.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now()) ON CONFLICT (id) DO NOTHING`,
    [`m-2047-d1-${ORG}`, ORG, MEMBER_USER],
  );
  await authAdmin.end();

  outboxStore = await import("../lifecycle-produced-outbox-store");
  gateStore = await import("../artifact-review-gate-store");
  orch = await import("../lifecycle-review-orchestration-store");
  repairStore = await import("../lifecycle-repair-store");
  crStore = await import("../lifecycle-review-changes-requested-store");
  dispatchStore = await import("../lifecycle-repair-dispatch-store");
  verifStore = await import("../lifecycle-verification-store");
  dbMod = await import("../db");

  const { resolveExtensionRole } = await import("@/lib/extension-roles");
  const claimant = resolveExtensionRole("artifact-blog-post-body");
  if (!claimant) throw new Error("fixture: the role core repairs for has no claimant");
  coreRepairableObjectType = `${claimant}:post`;
}, 90_000);

beforeEach(() => {
  if (!HAS_DB) return;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
});

afterAll(async () => {
  if (!HAS_DB) return;
  delete process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV];
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  const authAdmin = new Client({ connectionString: DB_URL });
  await authAdmin.connect();
  await authAdmin
    .query(`DELETE FROM public."member" WHERE "userId" = ANY($1)`, [[MEMBER_USER, OUTSIDER_USER]])
    .catch(() => {});
  await authAdmin
    .query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[MEMBER_USER, OUTSIDER_USER]])
    .catch(() => {});
  await authAdmin.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]).catch(() => {});
  await authAdmin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#2047 D-1 — the repair round-trip is reachable for a merged producer", () => {
  it("CORE CAPABILITY: an artifact whose type core implements the repair for routes to the producer with NO row declaration", async () => {
    // The blog pipeline's repair implementation lives in CORE, so no package
    // manifest can declare it. Core declares the capability against the produced
    // artifact ROLE, resolved to its claimant through the generated bindings — so
    // a template carrying NO `lifecycle_config` at all still routes to the
    // producer when the artifact under review is one core can repair.
    const templateId = await seedTemplate(`@cinatra-ai/core-repairable-${randomUUID()}-agent`, null);
    expect(await templateLifecycleConfig(templateId)).toBeNull();
    const producerRunId = await seedRun(templateId);
    const ev = await produce({ producerRunId }, coreRepairableObjectType);
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);

    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      baseTarget: {
        artifactId: ev.artifactId,
        representationRevisionId: ev.representationRevisionId,
      },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline",
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;
    expect(cr.route.kind).toBe("producer_repair");
    expect((await repairRow(cr.repairId))!.route).toBe("producer_repair");
  });

  it("REPRO (unseeded): a producer with NO lifecycle declaration still escalates — exactly the acceptance row", async () => {
    // The control case. A template whose row carries no `lifecycle_config` is the
    // state EVERY merged producer was in before D-1: `resolveRepairCapable` is
    // fail-soft to false, so the route is `human_escalation` and no successor
    // gate is ever pinned. This is the behaviour the acceptance run recorded
    // (`route=human_escalation, status=escalated, successor_gate_id=NULL`); the
    // next case is the SAME call on a declared producer.
    const templateId = await seedTemplate(`@cinatra-ai/undeclared-${randomUUID()}-agent`, null);
    const producerRunId = await seedRun(templateId);
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);

    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      baseTarget: {
        artifactId: ev.artifactId,
        representationRevisionId: ev.representationRevisionId,
      },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline",
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;
    expect(cr.route.kind).toBe("human_escalation");
    expect(cr.status).toBe("escalated");
    const row = await repairRow(cr.repairId);
    expect(row!.route).toBe("human_escalation");
    expect(row!.successor_gate_id).toBeNull();
    expect(row!.successor_artifact_id).toBeNull();
    // And the dispatch drain never touches a human_escalation row: after a pass,
    // this repair is untouched (no repair run minted for it).
    await dispatchStore.dispatchPendingProducerRepairs();
    expect((await repairRow(cr.repairId))!.status).toBe("escalated");
    const runs = await pool(`SELECT id FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [
      dispatchStore.repairRunId(cr.repairId),
    ]);
    expect(runs.rows.length).toBe(0);
  });

  it.each([
    ["the start place of the run it repairs", { v: 1, kind: "team", id: "team-7660" }],
    ["no start place when that run has none", null],
  ])("the repair run stores %s (cinatra#7660)", async (_what, startPlace) => {
    const templateId = await seedTemplate(`@cinatra-ai/declared-${randomUUID()}-agent`, MANIFEST_REPAIR_CAPABLE);
    const producerRunId = await seedRun(templateId, MEMBER_USER, startPlace);
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: autoReviewTaskId(ev.eventId),
      baseTarget: { artifactId: ev.artifactId, representationRevisionId: ev.representationRevisionId },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline",
    });
    if (!cr.ok) throw new Error("the change request was not taken");
    expect((await dispatchStore.dispatchPendingProducerRepairs()).dispatched).toBe(1);
    const { rows } = await pool(
      `SELECT parent_run_id, launch_producer, launch_scope_anchor FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`,
      [dispatchStore.repairRunId(cr.repairId)],
    );
    expect(rows).toEqual([
      { parent_run_id: producerRunId, launch_producer: "lifecycle_repair", launch_scope_anchor: startPlace },
    ]);
  });

  it("the repair of a personal run of a team's agent stores both places (cinatra#7659)", async () => {
    const team = `team-7659-${randomUUID()}`;
    await pool(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt") VALUES ($1, $1, $1, $2, now())`, [team, ORG]);
    await pool(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt", role) VALUES ($1, $1, $2, now(), 'member')`, [team, MEMBER_USER]);
    try {
      await import("@/lib/authz/owner-containment-resolver");
      const templateId = await seedTemplate(`@cinatra-ai/declared-${randomUUID()}-agent`, MANIFEST_REPAIR_CAPABLE);
      await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_templates" SET owner_level = 'team', owner_id = $2 WHERE id = $1`, [templateId, team]);
      const producerRunId = await seedRun(templateId);
      const organization = { tier: "organization", id: ORG };
      const ofThePerson = [organization, { tier: "user", id: MEMBER_USER }];
      await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET obo_ceiling = $2 WHERE id = $1`, [producerRunId, JSON.stringify(ofThePerson)]);
      const ev = await produce({ producerRunId });
      await orch.sweepReviewOrchestration({ limit: 50 });
      const cr = await crStore.recordReviewSurfaceChangesRequested({
        runId: producerRunId,
        reviewTaskId: autoReviewTaskId(ev.eventId),
        baseTarget: { artifactId: ev.artifactId, representationRevisionId: ev.representationRevisionId },
        currentBaseRevisionId: ev.representationRevisionId,
        feedback: "tighten the headline",
      });
      if (!cr.ok) throw new Error("the change request was not taken");
      expect((await dispatchStore.dispatchPendingProducerRepairs()).dispatched).toBe(1);
      const { rows } = await pool(`SELECT obo_ceiling::json AS place FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id = $1`, [dispatchStore.repairRunId(cr.repairId)]);
      expect(rows[0].place).toHaveLength(2);
      expect(rows[0].place).toEqual(expect.arrayContaining([organization, { tier: "user", id: MEMBER_USER, within: [{ tier: "team", id: team }] }]));
    } finally {
      await pool(`DELETE FROM public."teamMember" WHERE "teamId" = $1`, [team]);
      await pool(`DELETE FROM public."team" WHERE id = $1`, [team]);
    }
  });

  it.each<[string, (person: object, organization: object) => string]>([
    ["no text of a chain", () => "not json"],
    ["an empty text", () => ""],
    ["no chain at all", (person) => JSON.stringify(person)],
    ["an empty chain", () => "[]"],
    ["an unknown kind of place", (_person, organization) => JSON.stringify([{ tier: "galaxy", id: "g" }, organization])],
    ["a place within one that is not wider", (person, organization) => JSON.stringify([{ ...person, within: [{ tier: "project", id: "p" }] }, organization])],
    ["a wider place that names a further one", (person, organization) =>
      JSON.stringify([{ ...person, within: [{ tier: "team", id: "t", within: [{ tier: "workspace", id: "w" }] }] }, organization])],
  ])("a producing run whose stored place is %s starts no repair; with a valid one the same repair starts (cinatra#7659)", async (_what, stored) => {
    const templateId = await seedTemplate(`@cinatra-ai/declared-${randomUUID()}-agent`, MANIFEST_REPAIR_CAPABLE);
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_templates" SET owner_level = 'user', owner_id = $2 WHERE id = $1`, [templateId, MEMBER_USER]);
    const producerRunId = await seedRun(templateId);
    const person = { tier: "user", id: MEMBER_USER };
    const organization = { tier: "organization", id: ORG };
    const store = (place: string) => pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET obo_ceiling = $2 WHERE id = $1`, [producerRunId, place]);
    await store(stored(person, organization));
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: autoReviewTaskId(ev.eventId),
      baseTarget: { artifactId: ev.artifactId, representationRevisionId: ev.representationRevisionId },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline",
    });
    if (!cr.ok) throw new Error("the change request was not taken");
    const repairRuns = async () =>
      (await pool(`SELECT obo_ceiling::json AS place FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id = $1`, [dispatchStore.repairRunId(cr.repairId)])).rows;

    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await dispatchStore.dispatchPendingProducerRepairs();
      expect(await repairRuns()).toEqual([]);
      const ofThisRepair = said.mock.calls.map((call) => String(call[0])).filter((text) => text.includes(cr.repairId));
      expect(ofThisRepair).toEqual([expect.stringContaining("stored scope ceiling is not a valid chain")]);
    } finally {
      said.mockRestore();
    }
    expect((await repairRow(cr.repairId))!.status).toBe("requested");

    await store(JSON.stringify([person, organization]));
    await dispatchStore.dispatchPendingProducerRepairs();
    expect(await repairRuns()).toEqual([{ place: [person, organization] }]);
    expect((await repairRow(cr.repairId))!.status).toBe("dispatched");
  });

  it("REPRO INVERTED + DELIVER + CHAIN: changes_requested to repair to successor gate to verification record", async () => {
    // A producer whose MANIFEST declares the capability — the ingestion path this
    // PR opens (`installAgentFromPackage` compiles `cinatra.lifecycle` onto the
    // row). The artifact type is deliberately NOT one core repairs, so this case
    // exercises the manifest half in isolation.
    const templateId = await seedTemplate(
      `@cinatra-ai/declared-${randomUUID()}-agent`,
      MANIFEST_REPAIR_CAPABLE,
    );
    const producerRunId = await seedRun(templateId);

    // 1. Produce + auto-gate (the shipped emitters/sweeper).
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);
    const baseGate = await gateStore.readReviewGate(producerRunId, baseTaskId);
    expect(baseGate).not.toBeNull();
    expect(
      (
        await orch.isArtifactEffectHeld({
          artifactId: ev.artifactId,
          representationRevisionId: ev.representationRevisionId,
        })
      ).held,
    ).toBe(true);

    // 2. The EXACT acceptance repro: a typed changes-request through the review
    //    surface composer. Before D-1 this produced route=human_escalation.
    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      baseTarget: {
        artifactId: ev.artifactId,
        representationRevisionId: ev.representationRevisionId,
      },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline and add a CTA",
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;
    expect(cr.route.kind).toBe("producer_repair");
    expect(cr.status).toBe("requested");
    expect((await repairRow(cr.repairId))!.route).toBe("producer_repair");

    // 3. DELIVERY: the dispatch drain hands the typed request to the producer.
    const dispatched = await dispatchStore.dispatchPendingProducerRepairs();
    expect(dispatched.dispatched).toBe(1);
    expect((await repairRow(cr.repairId))!.status).toBe("dispatched");

    const repairRunId = dispatchStore.repairRunId(cr.repairId);
    const delivered = await dispatchStore.readDeliveredRepairRequest(repairRunId);
    expect(delivered).not.toBeNull();
    expect(delivered!.gateId).toBe(baseGate!.id);
    expect(delivered!.baseTarget).toEqual({
      artifactId: ev.artifactId,
      representationRevisionId: ev.representationRevisionId,
    });
    expect(delivered!.findings.length).toBeGreaterThan(0);
    // cinatra#2286 S10 PR2 — the principal fix: the delivered request carries
    // the LIVE-VERIFIED originating human, and the repair run's own `run_by`
    // is attributed to that SAME human (never the system dispatch authority).
    expect(delivered!.originatingRunBy).toBe(MEMBER_USER);
    // The repair run rides the producing template (the agent that must repair).
    const runRow = await pool(
      `SELECT template_id, source_type, run_by FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`,
      [repairRunId],
    );
    expect((runRow.rows[0] as { template_id: string }).template_id).toBe(templateId);
    expect((runRow.rows[0] as { run_by: string | null }).run_by).toBe(MEMBER_USER);

    // Idempotent re-drain: nothing pending, no second run.
    expect((await dispatchStore.dispatchPendingProducerRepairs()).dispatched).toBe(0);

    // 4. The producer answers ON the dispatched repair run: it produces the
    //    successor revision through the normal choke point and submits the typed
    //    response. The successor's OWN produced event must NOT open a second
    //    auto-gate — its gate is the repair successor gate.
    const successorRev = `rev-repaired-${randomUUID()}`;
    await produce({
      artifactId: ev.artifactId,
      representationRevisionId: successorRev,
      producerRunId: repairRunId,
    });
    const successorEventId = producedEventId(ev.artifactId, successorRev);
    const sweep = await orch.sweepReviewOrchestration({ limit: 50 });
    expect(sweep.gatesCreated).toBe(0);
    expect(await gateStore.readReviewGate(repairRunId, autoReviewTaskId(successorEventId))).toBeNull();
    // FAIL-SAFE: while the repair has not answered, the successor's event stays
    // PENDING (never silently marked done) so a crash between the production and
    // the response converges instead of leaving the revision ungated.
    const beforeResponse = await pool(
      `SELECT status FROM "${q(TEST_SCHEMA)}"."artifact_produced_outbox" WHERE event_id=$1`,
      [successorEventId],
    );
    expect((beforeResponse.rows[0] as { status: string }).status).toBe("pending");

    const rr = await repairStore.submitRepairResponse({
      repairId: cr.repairId,
      currentBaseRevisionId: ev.representationRevisionId,
      reauthorized: true,
      response: {
        gateId: baseGate!.id,
        baseTarget: {
          artifactId: ev.artifactId,
          representationRevisionId: ev.representationRevisionId,
        },
        successorTarget: { artifactId: ev.artifactId, representationRevisionId: successorRev },
        findingOutcomes: (delivered!.findings ?? []).map((f) => ({ findingId: f.id, applied: true })),
        changeSummary: "headline tightened, CTA added",
        producerProvenance: { runId: repairRunId, agentId: null },
      },
    });
    expect(rr.ok).toBe(true);
    if (!rr.ok) return;

    // 5. The successor gate pins the repaired revision and is DECIDABLE.
    const persisted = await repairRow(cr.repairId);
    expect(persisted!.status).toBe("repaired");
    expect(persisted!.successor_gate_id).toBe(rr.successorGateId);
    expect(persisted!.successor_artifact_id).toBe(ev.artifactId);
    const successorGate = await pool(
      `SELECT status, pinned_targets FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE id=$1`,
      [rr.successorGateId],
    );
    expect((successorGate.rows[0] as { status: string }).status).toBe("pending");

    // 6. The verification record landed (triggerVerificationForLandedRepair fired
    //    inside the submit) — the last rung the acceptance run could never reach.
    const verification = await verifStore.readVerificationRecordForGate(rr.successorGateId);
    expect(verification).not.toBeNull();
    expect(verification!.gateId).toBe(rr.successorGateId);

    // Once the repair landed, the successor's own event settles (its gate is the
    // repair successor gate) instead of opening a second one.
    await orch.sweepReviewOrchestration({ limit: 50 });
    const afterResponse = await pool(
      `SELECT status FROM "${q(TEST_SCHEMA)}"."artifact_produced_outbox" WHERE event_id=$1`,
      [successorEventId],
    );
    expect((afterResponse.rows[0] as { status: string }).status).toBe("processed");
    expect(await gateStore.readReviewGate(repairRunId, autoReviewTaskId(successorEventId))).toBeNull();

    // 7. Approving the successor releases the held effect.
    await resolveGateApprove(rr.successorGateId);
    expect(
      (
        await orch.isArtifactEffectHeld({
          artifactId: ev.artifactId,
          representationRevisionId: ev.representationRevisionId,
        })
      ).held,
    ).toBe(false);
  });

  it("ESCALATE: a producer_repair with no resolvable producing run is escalated with a recorded reason (nothing silently drops)", async () => {
    const templateId = await seedTemplate(
      `@cinatra-ai/declared-${randomUUID()}-agent`,
      MANIFEST_REPAIR_CAPABLE,
    );
    const producerRunId = await seedRun(templateId);
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);
    const baseGate = await gateStore.readReviewGate(producerRunId, baseTaskId);

    const cr = await repairStore.recordChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      orgId: ORG,
      request: {
        gateId: baseGate!.id,
        decisionId: `dec-${randomUUID()}`,
        idempotencyKey: `idem-${randomUUID()}`,
        baseTarget: {
          artifactId: ev.artifactId,
          representationRevisionId: ev.representationRevisionId,
        },
        expectedBaseRevisionId: ev.representationRevisionId,
        findings: [{ id: "f1", message: "fix it" }],
        continuationMode: "async_effects_gated",
        continuationAddress: null,
      },
      repairCapable: true,
      // A producing run that does not exist — there is no producer to deliver to.
      producerRunId: `run-vanished-${randomUUID()}`,
      currentBaseRevisionId: ev.representationRevisionId,
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;

    const summary = await dispatchStore.dispatchPendingProducerRepairs();
    expect(summary.escalated).toBeGreaterThanOrEqual(1);
    const row = await repairRow(cr.repairId);
    expect(row!.status).toBe("escalated");
    expect(row!.change_summary).toContain(dispatchStore.DISPATCH_ESCALATION_PREFIX.trim());
  });

  it("CHECKPOINTED: the delivery is a resume, which this drain does not implement — escalated, never mis-delivered", async () => {
    const templateId = await seedTemplate(
      `@cinatra-ai/declared-${randomUUID()}-agent`,
      MANIFEST_REPAIR_CAPABLE,
    );
    const producerRunId = await seedRun(templateId);
    const ev = await produce({ producerRunId, continuationMode: "checkpointed" });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);
    const baseGate = await gateStore.readReviewGate(producerRunId, baseTaskId);

    const cr = await repairStore.recordChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      orgId: ORG,
      request: {
        gateId: baseGate!.id,
        decisionId: `dec-${randomUUID()}`,
        idempotencyKey: `idem-${randomUUID()}`,
        baseTarget: {
          artifactId: ev.artifactId,
          representationRevisionId: ev.representationRevisionId,
        },
        expectedBaseRevisionId: ev.representationRevisionId,
        findings: [{ id: "f1", message: "fix it" }],
        continuationMode: "checkpointed",
        continuationAddress: baseGate!.id,
      },
      repairCapable: true,
      producerRunId,
      currentBaseRevisionId: ev.representationRevisionId,
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;
    expect(cr.route.kind).toBe("producer_repair");

    const summary = await dispatchStore.dispatchPendingProducerRepairs();
    expect(summary.escalated).toBeGreaterThanOrEqual(1);
    const row = await repairRow(cr.repairId);
    expect(row!.status).toBe("escalated");
    expect(
      dispatchStore.dispatchEscalationReason({
        status: row!.status,
        changeSummary: row!.change_summary,
      }),
    ).toContain("resume");
    // No repair run was created for a checkpointed repair.
    const runs = await pool(`SELECT id FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [
      dispatchStore.repairRunId(cr.repairId),
    ]);
    expect(runs.rows.length).toBe(0);
  });

  it("PRINCIPAL (no runBy): a producing run with NO human runBy is escalated, never dispatched (cinatra#2286 S10 PR2)", async () => {
    // The confused-deputy hazard, closed: a producing run with no delegating
    // human must never dispatch a repair that runs (and could write) under a
    // generic worker identity.
    const templateId = await seedTemplate(
      `@cinatra-ai/declared-${randomUUID()}-agent`,
      MANIFEST_REPAIR_CAPABLE,
    );
    const producerRunId = await seedRun(templateId, null);
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);

    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      baseTarget: { artifactId: ev.artifactId, representationRevisionId: ev.representationRevisionId },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline",
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;
    expect(cr.route.kind).toBe("producer_repair");

    const summary = await dispatchStore.dispatchPendingProducerRepairs();
    expect(summary.escalated).toBeGreaterThanOrEqual(1);
    expect(summary.dispatched).toBe(0);
    const row = await repairRow(cr.repairId);
    expect(row!.status).toBe("escalated");
    expect(
      dispatchStore.dispatchEscalationReason({ status: row!.status, changeSummary: row!.change_summary }),
    ).toContain("no human runBy");
    // No repair run was ever minted — the gate runs BEFORE any dispatch.
    const runs = await pool(`SELECT id FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [
      dispatchStore.repairRunId(cr.repairId),
    ]);
    expect(runs.rows.length).toBe(0);
  });

  it("PRINCIPAL (stale runBy): a runBy that no longer resolves a live org membership is escalated, never dispatched (cinatra#2286 S10 PR2)", async () => {
    // The LIVE re-verify, exercised: OUTSIDER_USER is a real user with NO
    // membership row in ORG (revoked, or never a member) — the dispatch-time
    // check must never trust whatever the producing run carried at produce time.
    const templateId = await seedTemplate(
      `@cinatra-ai/declared-${randomUUID()}-agent`,
      MANIFEST_REPAIR_CAPABLE,
    );
    const producerRunId = await seedRun(templateId, OUTSIDER_USER);
    const ev = await produce({ producerRunId });
    await orch.sweepReviewOrchestration({ limit: 50 });
    const baseTaskId = autoReviewTaskId(ev.eventId);

    const cr = await crStore.recordReviewSurfaceChangesRequested({
      runId: producerRunId,
      reviewTaskId: baseTaskId,
      baseTarget: { artifactId: ev.artifactId, representationRevisionId: ev.representationRevisionId },
      currentBaseRevisionId: ev.representationRevisionId,
      feedback: "tighten the headline",
    });
    expect(cr.ok).toBe(true);
    if (!cr.ok) return;

    const summary = await dispatchStore.dispatchPendingProducerRepairs();
    expect(summary.escalated).toBeGreaterThanOrEqual(1);
    expect(summary.dispatched).toBe(0);
    const row = await repairRow(cr.repairId);
    expect(row!.status).toBe("escalated");
    expect(
      dispatchStore.dispatchEscalationReason({ status: row!.status, changeSummary: row!.change_summary }),
    ).toContain("its requester lost access");
    const runs = await pool(`SELECT id FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [
      dispatchStore.repairRunId(cr.repairId),
    ]);
    expect(runs.rows.length).toBe(0);
  });

  it("SENTINEL: the escalation reason is read through the STATUS, never the prefix alone", async () => {
    // A legitimate change summary that happens to start with the sentinel text is
    // NOT an escalation reason on a repaired row.
    expect(
      dispatchStore.dispatchEscalationReason({
        status: "repaired",
        changeSummary: `${dispatchStore.DISPATCH_ESCALATION_PREFIX}not an escalation`,
      }),
    ).toBeNull();
    expect(dispatchStore.dispatchEscalationReason({ status: "escalated", changeSummary: null })).toBeNull();
  });

  it("OPT-OUT: with the activation switch explicitly `off` the maintenance drain dispatches nothing", async () => {
    // #2047 activation flip: the switch is DEFAULT-ON, so proving the inert
    // posture requires the EXPLICIT opt-out — deleting the var now means ACTIVE.
    process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "off";
    const summary = await orch.sweepLifecycleGateMaintenance();
    expect(summary.repairsDispatched).toBe(0);
    expect(summary.repairsEscalated).toBe(0);
    process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  });
});
