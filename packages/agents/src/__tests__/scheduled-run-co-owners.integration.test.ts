import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const tag = `scheduled_${randomUUID().slice(0, 8)}`;
const schema = `cinatra_test_${tag}`;
const orgId = `${tag}-org`;
const owner = `${tag}-owner`;
const grantor = `${tag}-grantor`;
const member = `${tag}-member`;
const retained = `${tag}-retained`;
const outsider = `${tag}-outsider`;
const people = [owner, grantor, member, retained, outsider];
const own = `"${schema}".run_co_owners`;
const shared = `"${schema}".extension_co_owners`;

describe.skipIf(!url || isPlaceholderDbUrl(url))("scheduled run co-owners", () => {
  let c: Client;
  let dbMod: typeof import("../db");
  const host = globalThis as { __cinatraPostgresSchemaInitialized?: boolean };
  const initialized = host.__cinatraPostgresSchemaInitialized;

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    c = new Client({ connectionString: url });
    await c.connect();
    await c.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(c, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
    host.__cinatraPostgresSchemaInitialized = true;
    dbMod = await import("../db");
    await c.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [orgId]);
    for (const id of people) {
      await c.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $1, $2, true, now(), now())`, [id, `${id}@example.test`],
      );
      if (id !== outsider) {
        await c.query(
          `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
           VALUES ($1, $2, $3, 'member', now())`, [`m-${id}`, orgId, id],
        );
      }
    }
  }, 90_000);

  afterAll(async () => {
    try {
      await dbMod?.agentBuilderPool.end();
      await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await c.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [orgId]);
      await c.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [people]);
      await c.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
    } finally {
      host.__cinatraPostgresSchemaInitialized = initialized;
      vi.unstubAllEnvs();
      await c.end();
    }
  });

  async function seedRun() {
    const id = randomUUID();
    await c.query(
      `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
       VALUES ($1, $2, $3, 'pending_input', '{}', $4, $5)`,
      [id, `${tag}-template`, orgId, owner, `task-${id}`],
    );
    return id;
  }

  async function grant(id: string, user: string, by: string) {
    await c.query(`INSERT INTO ${own} (run_id, user_id, granted_by) VALUES ($1, $2, $3)`, [id, user, by]);
    await c.query(
      `INSERT INTO ${shared} (resource_kind, resource_id, user_id, granted_by)
       VALUES ('agent_run', $1, $2, $3)`, [id, user, by],
    );
  }

  async function lists(id: string) {
    return [
      (await c.query(`SELECT user_id, granted_by FROM ${own} WHERE run_id = $1 ORDER BY user_id`, [id])).rows,
      (await c.query(
        `SELECT user_id, granted_by FROM ${shared}
         WHERE resource_kind = 'agent_run' AND resource_id = $1 ORDER BY user_id`, [id],
      )).rows,
    ];
  }

  it("preserves each grantor in both lists and adds nothing on a second call", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../scheduled-run-co-owners");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, grantor, owner);
    await grant(scheduleRunId, member, grantor);
    const expected = await lists(scheduleRunId);
    const warn = vi.spyOn(console, "warn");
    try {
      await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
      expect(await lists(runId)).toEqual(expected);
      await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
      expect(await lists(runId)).toEqual(expected);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("omits a grant removed from either list and a user outside the organization", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../scheduled-run-co-owners");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    for (const user of [grantor, member, outsider, retained]) await grant(scheduleRunId, user, owner);
    await c.query(`DELETE FROM ${own} WHERE run_id = $1 AND user_id = $2`, [scheduleRunId, grantor]);
    await c.query(`DELETE FROM ${shared} WHERE resource_id = $1 AND user_id = $2`, [scheduleRunId, member]);
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    const expected = [{ user_id: retained, granted_by: owner }];
    expect(await lists(runId)).toEqual([expected, expected]);
  });

  it("leaves both lists empty when the schedule has no co-owners", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../scheduled-run-co-owners");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    expect(await lists(runId)).toEqual([[], []]);
  });
});
