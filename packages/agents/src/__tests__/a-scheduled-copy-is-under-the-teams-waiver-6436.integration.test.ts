// cinatra#6436 — only the queue and its Redis flag stay in memory.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/background-jobs")>(),
  enqueueBackgroundJob: enqueue,
  getRedisConnection: async () => ({ set: async () => "OK" }),
}));

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = "cinatra_test_scheduled_waiver_6436";
const suffix = `scheduled-6436-${randomUUID().slice(0, 8)}`;
const orgId = `org-${suffix}`;
const userId = `user-${suffix}`;
const teamId = `team-${suffix}`;
const templateId = `template-${suffix}`;
const waiverId = `waiver-${suffix}`;
const artifactType = "scheduled-note-6436";
const team = { v: 1, kind: "team", id: teamId };
const personal = { v: 1, kind: "user", id: userId };
let admin: Client;
let store: typeof import("../store");
let dbMod: typeof import("../db");

async function createRun(launchScopeAnchor: typeof team) {
  const id = randomUUID();
  await store.createAgentRun(
    { id, templateId, orgId, runBy: userId, inputParams: {}, launchScopeAnchor },
    { orgId, can: () => true },
  );
  return id;
}

describe.skipIf(!url || isPlaceholderDbUrl(url))("cinatra#6436 scheduled reviews", () => {
  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema));
    vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    dbMod = await import("../db");
    store = await import("../store");

    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES ($1, $1, $1, now())`, [orgId]);
    await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ($1, $1, $2, false, now(), now())`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
      VALUES ($1, $2, $3, 'member', now())`, [`member-${suffix}`, orgId, userId]);
    await admin.query(`INSERT INTO public."team" (id, name, slug, "organizationId", "createdAt")
      VALUES ($1, $1, $1, $2, now())`, [teamId, orgId]);
    await store.createAgentTemplate({
      id: templateId, orgId, name: "Scheduled notes", sourceNl: "Write a note",
      compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
      packageName: "@test/scheduled-notes-6436",
    });
  }, 90_000);

  beforeEach(async () => {
    enqueue.mockClear();
    await admin.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt")
      VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`, [`tm-${suffix}`, teamId, userId]);
    await admin.query(`DELETE FROM "${schema}".artifact_review_waivers WHERE id = $1`, [waiverId]);
    await admin.query(`INSERT INTO "${schema}".artifact_review_waivers
      (id, org_id, scope_kind, scope_id, artifact_type, given_by, given_run_id)
      VALUES ($1, $2, 'team', $3, $4, $5, $6)`,
      [waiverId, orgId, teamId, artifactType, userId, await createRun(team)]);
  });

  afterAll(async () => {
    await dbMod?.agentBuilderPool.end();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1`, [teamId]);
      await admin.query(`DELETE FROM public."team" WHERE id = $1`, [teamId]);
      await admin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [userId]);
      await admin.query(`DELETE FROM public."user" WHERE id = $1`, [userId]);
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
    } finally {
      await admin.end();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  async function tick(anchor: typeof team, leaveTeam?: "before" | "while waiting") {
    const { createOrUpdateRunTrigger } = await import("../trigger-store");
    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    const { readReviewWaiverDecision } = await import("../review-waiver-store");
    const runId = await createRun(anchor);
    const jobSchedulerId = `trigger-release-${runId}`;
    await createOrUpdateRunTrigger({
      runId, triggerType: "recurring", cronExpression: "0 9 * * MON",
      timezone: "UTC", enabled: true, jobSchedulerId,
    });
    const leave = () =>
      admin.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1 AND "userId" = $2`, [teamId, userId]);
    const fire = () => runAgentRunTriggerReleaseJob({ runId }, `repeat:${jobSchedulerId}:1000`);
    if (leaveTeam === "while waiting") {
      const { withTriggerClaim, TRIGGER_CLAIM_NAMESPACE } = await import("../trigger-claim");
      let pending: Promise<void> | undefined;
      try {
        await withTriggerClaim(runId, async () => {
          pending = fire();
          await vi.waitFor(async () => {
            const waiters = await admin.query(
              `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                 AND classid = hashtext($1)::oid AND objid = hashtext($2)::oid AND objsubid = 2`,
              [TRIGGER_CLAIM_NAMESPACE, runId],
            );
            expect(waiters.rowCount).toBe(1);
          }, { timeout: 5_000 });
          await leave();
        });
      } finally {
        await pending;
      }
    } else {
      if (leaveTeam === "before") await leave();
      await fire();
    }
    const jobs = enqueue.mock.calls.filter(([name]) => name === "agent-builder-execution");
    expect(jobs).toHaveLength(1);
    const copyId = jobs[0][1].runId;
    expect(copyId).not.toBe(runId);
    expect(await store.readAgentRunById(copyId)).toMatchObject({
      templateId, runBy: userId, launchScopeAnchor: leaveTeam ? null : anchor,
    });
    const artifactId = randomUUID();
    await admin.query(`INSERT INTO "${schema}".objects (id, type, data, org_id)
      VALUES ($1, $2, '{}', $3)`, [artifactId, artifactType, orgId]);
    return readReviewWaiverDecision({
      orgId, runId: copyId, artifactId, artifactType, representationRevisionId: randomUUID(),
    });
  }

  it("the team's waiver covers the scheduled copy -6436", async () => {
    expect((await tick(team))?.waiver).toEqual({ waiverId });
  });

  it("review is asked when the owner leaves the team before the tick -6436", async () => {
    expect(await tick(team, "before")).toBeNull();
  });

  it("the copy drops the team anchor when the owner leaves while the tick waits for the claim -6436", async () => {
    expect(await tick(team, "while waiting")).toBeNull();
  }, 15_000);

  it("review is asked for the same owner's personal copy -6436", async () => {
    expect(await tick(personal)).toBeNull();
  });
});
