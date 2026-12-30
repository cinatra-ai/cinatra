import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const tag = `scheduled_${randomUUID().slice(0, 8)}`;
const schema = `cinatra_test_${tag}`;
const orgId = `${tag}-org`;
const otherOrgId = `${tag}-other-org`;
const owner = `${tag}-owner`;
const grantor = `${tag}-grantor`;
const member = `${tag}-member`;
const billingOwner = `${tag}-billing-owner`;
const billingAdmin = `${tag}-billing-admin`;
const spacedMember = `${tag}-spaced-member`;
const retained = `${tag}-retained`;
const unknownRole = `${tag}-unknown-role`;
const outsider = `${tag}-outsider`;
const people = [owner, grantor, member, billingOwner, billingAdmin, spacedMember, retained, unknownRole, outsider];
const ROLES: Record<string, string> = {
  [member]: "billing, member",
  [billingOwner]: "billing, owner",
  [billingAdmin]: "billing,admin",
  [spacedMember]: "billing,\u00a0member",
  [unknownRole]: "guest,nonmember",
};
const own = `"${schema}".run_co_owners`;
const templates = `"${schema}".agent_templates`;
const OPEN = JSON.stringify(policy(["workspace"], ["owner"]));
const OWNER_ONLY = JSON.stringify(policy(["owner"], ["workspace"]));

/** A policy as the product stores it. The other two lists say the opposite of the list of runs. */
function policy(list: unknown, others: string[]) {
  return { runListVisibility: list, runDataVisibility: others, runExecuteVisibility: others, allowRunSharing: false };
}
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
    await c.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [otherOrgId]);
    for (const id of people) {
      await c.query(
        `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $1, $2, true, now(), now())`, [id, `${id}@example.test`],
      );
      // The outsider is a member of another organization only.
      await c.query(
        `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ($1, $2, $3, $4, now())`, [`m-${id}`, id === outsider ? otherOrgId : orgId, id, ROLES[id] ?? "member"],
      );
    }
    await seedTemplate(`${tag}-template`, OPEN);
  }, 90_000);

  afterAll(async () => {
    try {
      await dbMod?.agentBuilderPool.end();
      await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await c.query(`DELETE FROM public."member" WHERE "organizationId" = ANY($1)`, [[orgId, otherOrgId]]);
      await c.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [people]);
      await c.query(`DELETE FROM public."organization" WHERE id = ANY($1)`, [[orgId, otherOrgId]]);
    } finally {
      host.__cinatraPostgresSchemaInitialized = initialized;
      vi.unstubAllEnvs();
      await c.end();
    }
  });

  async function seedTemplate(id: string, stored: string | null) {
    await c.query(
      `INSERT INTO ${templates} (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, agent_auth_policy)
       VALUES ($1, $2, $1, '', '[]', '{}', '{}', $1, $3)`, [id, orgId, stored],
    );
    return id;
  }

  /** A schedule's run with one co-owner, and a new run of the agent `templateId`. */
  async function scheduleAndRun(templateId: string, scheduleTemplateId = `${tag}-template`) {
    const scheduleRunId = await seedRun(scheduleTemplateId);
    const runId = await seedRun(templateId);
    await grant(scheduleRunId, member, owner);
    return { scheduleRunId, runId, orgId };
  }

  async function seedRun(templateId = `${tag}-template`) {
    const id = randomUUID();
    await c.query(
      `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
       VALUES ($1, $2, $3, 'pending_input', '{}', $4, $5)`,
      [id, templateId, orgId, owner, `task-${id}`],
    );
    return id;
  }

  async function grant(id: string, user: string, by: string, sharedBy = by) {
    await c.query(`INSERT INTO ${own} (run_id, user_id, granted_by) VALUES ($1, $2, $3)`, [id, user, by]);
    await c.query(
      `INSERT INTO ${shared} (resource_kind, resource_id, user_id, granted_by)
       VALUES ('agent_run', $1, $2, $3)`, [id, user, sharedBy],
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
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, grantor, owner);
    await grant(scheduleRunId, member, grantor, owner);
    await grant(scheduleRunId, billingOwner, grantor);
    await grant(scheduleRunId, billingAdmin, grantor);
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

  it("carries a member after a no-break space in the role list", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, spacedMember, owner);
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    expect(await lists(runId)).toEqual(await lists(scheduleRunId));
  });

  it("omits a grant removed from either list, a user outside the organization and one without a known role", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    for (const user of [grantor, member, unknownRole, outsider, retained]) await grant(scheduleRunId, user, owner);
    await c.query(`DELETE FROM ${own} WHERE run_id = $1 AND user_id = $2`, [scheduleRunId, grantor]);
    await c.query(`DELETE FROM ${shared} WHERE resource_id = $1 AND user_id = $2`, [scheduleRunId, member]);
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    const expected = [{ user_id: retained, granted_by: owner }];
    expect(await lists(runId)).toEqual([expected, expected]);
  });

  it("leaves both lists empty when the schedule has no co-owners", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    expect(await lists(runId)).toEqual([[], []]);
  });

  const GRANT = [{ user_id: member, granted_by: owner }];

  it.each([
    ["the workspace", JSON.stringify(policy(["workspace"], ["owner"]))],
    ["one organization", JSON.stringify(policy([`org:${orgId}`], ["owner"]))],
    ["the workspace, stored as one word", JSON.stringify(policy("workspace", ["owner"]))],
  ])("carries when the list of runs is opened to %s", async (_name, stored) => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const run = await scheduleAndRun(await seedTemplate(randomUUID(), stored));
    await carryCoOwnersToScheduledRun(run);
    expect(await lists(run.runId)).toEqual([GRANT, GRANT]);
  });

  it.each([
    ["the list of runs is for the owner only", OWNER_ONLY],
    ["that rule is stored as one word", JSON.stringify(policy("owner", ["workspace"]))],
    ["the list of runs names no audience", JSON.stringify(policy([], ["workspace"]))],
    ["the agent has no policy", null],
    ["the policy names no list of runs", JSON.stringify({ allowRunSharing: true })],
  ])("carries nobody when %s", async (_name, stored) => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const run = await scheduleAndRun(await seedTemplate(randomUUID(), stored));
    const warn = vi.spyOn(console, "warn");
    try {
      await carryCoOwnersToScheduledRun(run);
      expect(await lists(run.runId)).toEqual([[], []]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("carries nobody when the agent of the new run is gone", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const run = await scheduleAndRun(randomUUID());
    await carryCoOwnersToScheduledRun(run);
    expect(await lists(run.runId)).toEqual([[], []]);
  });

  it("asks the rule of the agent of the new run, not of the schedule's run", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const closed = await seedTemplate(randomUUID(), OWNER_ONLY);
    const narrowed = await scheduleAndRun(closed);
    await carryCoOwnersToScheduledRun(narrowed);
    expect(await lists(narrowed.runId)).toEqual([[], []]);
    const opened = await scheduleAndRun(`${tag}-template`, closed);
    await carryCoOwnersToScheduledRun(opened);
    expect(await lists(opened.runId)).toEqual([GRANT, GRANT]);
  });

  it("carries although the stored policy of another agent cannot be read", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const other = await seedTemplate(randomUUID(), "not json");
    const run = await scheduleAndRun(`${tag}-template`);
    await carryCoOwnersToScheduledRun(run);
    expect(await lists(run.runId)).toEqual([GRANT, GRANT]);
    await c.query(`DELETE FROM ${templates} WHERE id = $1`, [other]);
  });

  // Two connections: `c` stands for the other writer.
  it("carries nobody once another writer has narrowed the list of runs", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const templateId = await seedTemplate(randomUUID(), OPEN);
    const before = await scheduleAndRun(templateId);
    const after = await scheduleAndRun(templateId);
    await carryCoOwnersToScheduledRun(before);
    expect(await lists(before.runId)).toEqual([GRANT, GRANT]);
    await c.query("BEGIN");
    await c.query(`UPDATE ${templates} SET agent_auth_policy = $2 WHERE id = $1`, [templateId, OWNER_ONLY]);
    await c.query("COMMIT");
    await carryCoOwnersToScheduledRun(after);
    expect(await lists(after.runId)).toEqual([[], []]);
  });

  it("does not carry a person whose membership is ending while the copy runs", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, member, owner);
    await grant(scheduleRunId, retained, owner);
    await c.query("BEGIN");
    try {
      await c.query(`DELETE FROM public."member" WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, member]);
      await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
      const expected = [{ user_id: retained, granted_by: owner }];
      expect(await lists(runId)).toEqual([expected, expected]);
    } finally {
      await c.query("ROLLBACK");
    }
  });

  it("lets a person be removed from the schedule's lists while the copy is under way", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, member, owner);
    const remover = new Client({ connectionString: url });
    await remover.connect();
    // An open write of the same new row holds the copy in the middle of its work.
    await c.query("BEGIN");
    await c.query(`INSERT INTO ${own} (run_id, user_id, granted_by) VALUES ($1, $2, $3)`, [runId, member, owner]);
    const copy = carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    try {
      const { rows } = await c.query(`SELECT pg_backend_pid() AS pid`);
      await vi.waitFor(async () => {
        const waiting = await remover.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))`, [rows[0].pid]);
        expect(waiting.rows.length).toBeGreaterThan(0);
      }, 10_000);
      await remover.query(`SET lock_timeout = '1s'`);
      const removal = async (text: string) =>
        remover.query(text, [scheduleRunId, member]).then((done) => done.rowCount, () => "had to wait");
      expect(await removal(`DELETE FROM ${own} WHERE run_id = $1 AND user_id = $2`)).toBe(1);
      expect(await removal(`DELETE FROM ${shared} WHERE resource_id = $1 AND user_id = $2`)).toBe(1);
    } finally {
      await c.query("ROLLBACK");
      await copy;
      await remover.end();
    }
    expect(await lists(scheduleRunId)).toEqual([[], []]);
    // The copy keeps the grant as it stood when the copy began.
    const kept = [{ user_id: member, granted_by: owner }];
    expect(await lists(runId)).toEqual([kept, kept]);
  });
});
