/**
 * cinatra#6437 — against a real database: every owner of a waiting run holds one
 * notification, a repeat writes no second one, the end of the wait clears them all,
 * and a run a schedule starts tells the co-owners it carried.
 *
 * The production host writer, the real co-owner reads, the real access check and the
 * real membership read run; only the schedule's clock and queue are left out (the
 * release job is covered by `trigger-release-co-owners-6437.test.ts`).
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import type { AgentAuthPolicy } from "../auth-policy-types";
import { setRunWaitNotifier } from "../run-wait-notifier";

const TEST_SCHEMA = "cinatra_test_run_owners_told_6437";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const TAG = `t6437-${randomUUID().slice(0, 8)}`;
const ORG = `${TAG}-org`;
const [STARTER, CO_1, CO_2, LEFT] = ["starter", "co1", "co2", "left"].map((n) => `${TAG}-${n}`) as [
  string,
  string,
  string,
  string,
];
const SHARING_ON = JSON.stringify({
  runListVisibility: ["org"],
  runDataVisibility: ["org"],
  runExecuteVisibility: ["org"],
  allowRunSharing: true,
} satisfies AgentAuthPolicy);

let host: typeof import("@/lib/agent-run-wait-notifications");
let carry: typeof import("../run-co-owners-store");
let store: typeof import("../store");
let dbMod: typeof import("../db");
let c: Client;

describe.skipIf(!HAS_DB)("cinatra#6437 — every owner of a waiting run is told, on a real database", () => {
  beforeAll(async () => {
    process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
    c = new Client({ connectionString: DB_URL });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
    await c.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(c, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    await c.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`,
      [ORG],
    );
    for (const id of [STARTER, CO_1, CO_2, LEFT]) {
      await c.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $1, $2, true, now(), now())`,
        [id, `${id}@example.test`],
      );
      if (id === LEFT) continue;
      await c.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ($1, $2, $3, 'member', now())`,
        [`m-${id}`, ORG, id],
      );
    }
    host = await import("@/lib/agent-run-wait-notifications");
    carry = await import("../run-co-owners-store");
    store = await import("../store");
    dbMod = await import("../db");
  }, 90_000);

  afterAll(async () => {
    await dbMod?.agentBuilderPool?.end().catch(() => {});
    await c.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]).catch(() => {});
    await c.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[STARTER, CO_1, CO_2, LEFT]]).catch(() => {});
    await c.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]).catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
    await c.end().catch(() => {});
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
  });

  beforeEach(() => setRunWaitNotifier(host.runWaitNotifier));
  afterEach(() => setRunWaitNotifier(null));

  /** A run that waits at a gate it reached while running. Without the external task id the pause
   *  reads as the setup question a run asks its starter before it starts. */
  async function seedRun(runBy: string | null, templateId = `${TAG}-tpl-${randomUUID()}`) {
    const runId = `${TAG}-run-${randomUUID()}`;
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_runs" (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
       VALUES ($1, $2, $3, 'pending_approval', '{}', $4, $5)`,
      [runId, templateId, ORG, runBy, `task-${runId}`],
    );
    return runId;
  }
  const addCoOwners = async (runId: string, userIds: string[]) => {
    for (const userId of userIds) await store.addRunCoOwner(runId, userId, STARTER);
  };
  const told = async (runId: string) =>
    (
      await c.query(
        `SELECT user_id FROM "${TEST_SCHEMA}"."notifications" WHERE dedupe_key = $1 ORDER BY user_id`,
        [`run-awaiting-human:${runId}`],
      )
    ).rows.map((row: { user_id: string }) => row.user_id);

  it("each owner holds one row, a repeat adds none, and the end of the wait clears them all", async () => {
    const runId = await seedRun(STARTER);
    await addCoOwners(runId, [STARTER, CO_1, CO_2, LEFT]);

    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    expect(await told(runId)).toEqual([CO_1, CO_2, STARTER].sort());

    await host.runWaitNotifier.onLeaveHumanWait({ runId });
    expect(await told(runId)).toEqual([]);
  });

  it("a run with no recorded starter tells its co-owners", async () => {
    const runId = await seedRun(null);
    await addCoOwners(runId, [CO_1]);
    await host.runWaitNotifier.onEnterHumanWait({ runId, reason: "pending_approval" });
    expect(await told(runId)).toEqual([CO_1]);
  });

  it("a scheduled run carries the defining run's co-owners, and they are told about it", async () => {
    const templateId = `${TAG}-tpl-${randomUUID()}`;
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."agent_templates" (id, name, package_name, source_nl, compiled_plan, input_schema, approval_policy, org_id, agent_auth_policy)
       VALUES ($1, $1, $1, '', '[]', '{}', '{}', $2, $3)`,
      [templateId, ORG, SHARING_ON],
    );
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."extension_access_policy" (resource_kind, resource_id, policy)
       VALUES ('agent_template', $1, $2)`,
      [templateId, SHARING_ON],
    );
    const definingRunId = await seedRun(STARTER, templateId);
    await addCoOwners(definingRunId, [CO_1, LEFT]);
    const newRunId = await seedRun(STARTER, templateId);

    const definingRun = (await store.readAgentRunById(definingRunId))!;
    await carry.carryCoOwnersToRun(newRunId, await carry.readCoOwnersToCarry(definingRun));

    expect((await store.readRunCoOwners(newRunId)).map((row) => row.userId)).toEqual([CO_1]);
    await host.runWaitNotifier.onEnterHumanWait({ runId: newRunId, reason: "pending_approval" });
    expect(await told(newRunId)).toEqual([CO_1, STARTER].sort());
  });
});
