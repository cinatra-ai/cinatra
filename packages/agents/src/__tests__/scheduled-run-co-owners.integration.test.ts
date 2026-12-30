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
const assistant = `${tag}-assistant`;
const people = [owner, grantor, member, billingOwner, billingAdmin, spacedMember, retained, unknownRole, outsider, assistant];
const ROLES: Record<string, string> = {
  [member]: "billing, member",
  [billingOwner]: "billing, owner",
  [billingAdmin]: "billing,admin",
  [spacedMember]: "billing,\u00a0member",
  [unknownRole]: "guest,nonmember",
};
const own = `"${schema}".run_co_owners`;
const shared = `"${schema}".extension_co_owners`;
const templates = `"${schema}".agent_templates`;
const policies = `"${schema}".extension_access_policy`;

/** A policy as the product stores it. The other two lists say the opposite of the list of runs. */
function policy(list: unknown, others: string[]) {
  return { runListVisibility: list, runDataVisibility: others, runExecuteVisibility: others, allowRunSharing: false };
}
const OPEN = JSON.stringify(policy(["workspace"], ["owner"]));
const OWNER_ONLY = JSON.stringify(policy(["owner"], ["workspace"]));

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
    // A person is stored with no type or as 'human'; any other type is an account that is none.
    await c.query(`UPDATE public."user" SET "userType" = 'bot' WHERE id = $1`, [assistant]);
    await c.query(`UPDATE public."user" SET "userType" = NULL WHERE id = $1`, [retained]);
    await c.query(`UPDATE public."user" SET "userType" = 'human' WHERE id = $1`, [member]);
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

  /**
   * An agent with the two places its policy stands in: the row the run's page reads
   * (`row`) and the column on the template (`column`), which the copy does not ask.
   */
  async function seedTemplate(id: string, row: string | null, column: string | null = row) {
    await c.query(
      `INSERT INTO ${templates} (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, agent_auth_policy)
       VALUES ($1, $2, $1, '', '[]', '{}', '{}', $1, $3)`, [id, orgId, column],
    );
    if (row !== null) {
      await c.query(
        `INSERT INTO ${policies} (resource_kind, resource_id, policy) VALUES ('agent_template', $1, $2::jsonb)`, [id, row],
      );
    }
    return id;
  }

  const narrow = (templateId: string) =>
    [`UPDATE ${policies} SET policy = $2::jsonb WHERE resource_kind = 'agent_template' AND resource_id = $1`,
      [templateId, OWNER_ONLY]] as const;

  /** The backends that wait for the lock of `pid`. */
  async function waitsFor(watcher: Client, pid: number) {
    return (await watcher.query(`SELECT pid FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))`, [pid])).rows;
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

  it("commits the run and its co-owners together, through the real creation", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const { createAgentRunPendingInput } = await import("../store");
    const { mintTriggerReleaseAuthority } = await import("@/lib/org-write/agent-run-authority-mint");
    // The creation asks the agent's scope, so this one is the organization's.
    const templateId = await seedTemplate(`${tag}-owned`, OPEN);
    await c.query(`UPDATE ${templates} SET owner_level = 'organization', owner_id = $2 WHERE id = $1`, [templateId, orgId]);
    const scheduleRunId = await seedRun(templateId);
    await grant(scheduleRunId, member, owner);
    const runs = async (id: string) =>
      (await c.query(`SELECT 1 FROM "${schema}".agent_runs WHERE id = $1`, [id])).rows.length;
    let seenBeforeCommit: number | undefined;
    const created = await createAgentRunPendingInput({
      templateId, runBy: owner, orgId, inputParams: {},
      withinCreateTx: async (tx, { id }) => {
        await carryCoOwnersToScheduledRun(
          { scheduleRunId, runId: id, orgId },
          tx as unknown as Parameters<typeof carryCoOwnersToScheduledRun>[1],
        );
        seenBeforeCommit = await runs(id);
      },
    }, mintTriggerReleaseAuthority(orgId));
    expect(seenBeforeCommit).toBe(0);
    expect(await runs(created.id)).toBe(1);
    const expected = [{ user_id: member, granted_by: owner }];
    expect(await lists(created.id)).toEqual([expected, expected]);
  });

  it("leaves the transaction that creates the run usable when the copy fails", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const { db } = await import("../db");
    const { sql } = await import("drizzle-orm");
    const run = await scheduleAndRun(`${tag}-template`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await c.query("BEGIN");
    await c.query(`LOCK TABLE ${shared} IN ACCESS EXCLUSIVE MODE`);
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
        await carryCoOwnersToScheduledRun(run, tx);
        // What the creating transaction wrote or writes still commits.
        await tx.execute(sql`UPDATE ${sql.raw(`"${schema}".agent_runs`)} SET input_params = '{"kept":true}' WHERE id = ${run.runId}`);
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      await c.query("ROLLBACK");
      warn.mockRestore();
    }
    const { rows } = await c.query(`SELECT input_params::text AS kept FROM "${schema}".agent_runs WHERE id = $1`, [run.runId]);
    expect(rows[0].kept).toContain("kept");
    expect(await lists(run.runId)).toEqual([[], []]);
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
    const warn = vi.spyOn(console, "warn");
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    expect(await lists(runId)).toEqual([[], []]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  const GRANT = [{ user_id: member, granted_by: owner }];

  it.each([
    ["the workspace", JSON.stringify(policy(["workspace"], ["owner"]))],
    ["one organization", JSON.stringify(policy([`org:${orgId}`], ["owner"]))],
    ["the owner and the workspace", JSON.stringify(policy(["owner", "workspace"], ["owner"]))],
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
    ["the list of runs names an audience the product does not know", JSON.stringify(policy(["unknown"], ["owner"]))],
    ["the list of runs is an empty word", JSON.stringify(policy("", ["owner"]))],
    ["the policy names no list of runs", JSON.stringify({ allowRunSharing: true })],
    ["the parser refuses the policy for another field", JSON.stringify({ ...policy(["workspace"], ["owner"]), allowRunSharing: "no" })],
  ])("carries nobody when %s", async (_name, stored) => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const run = await scheduleAndRun(await seedTemplate(randomUUID(), stored, OPEN));
    const warn = vi.spyOn(console, "warn");
    try {
      await carryCoOwnersToScheduledRun(run);
      expect(await lists(run.runId)).toEqual([[], []]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["nobody: the row is for the owner only and the column is open", OWNER_ONLY, OPEN, false],
    ["nobody: there is no row and the column is open", null, OPEN, false],
    ["the co-owner: the row is open and the column is for the owner only", OPEN, OWNER_ONLY, true],
    ["the co-owner: the row is open and there is no column", OPEN, null, true],
    ["the co-owner: the row is a JSON string of an open policy", JSON.stringify(OPEN), OWNER_ONLY, true],
    ["nobody: the row is a JSON string of a closed policy", JSON.stringify(OWNER_ONLY), OPEN, false],
    ["nobody: the row is a string that is no JSON", JSON.stringify("workspace"), OPEN, false],
  ])("asks the row the run's page reads, so it carries %s", async (_name, row, column, carried) => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const run = await scheduleAndRun(await seedTemplate(randomUUID(), row, column));
    const warn = vi.spyOn(console, "warn");
    try {
      await carryCoOwnersToScheduledRun(run);
      expect(await lists(run.runId)).toEqual(carried ? [GRANT, GRANT] : [[], []]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("carries nobody when the agent of the new run is gone and its open policy is left", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const gone = randomUUID();
    await c.query(
      `INSERT INTO ${policies} (resource_kind, resource_id, policy) VALUES ('agent_template', $1, $2::jsonb)`, [gone, OPEN],
    );
    const run = await scheduleAndRun(gone);
    const warn = vi.spyOn(console, "warn");
    try {
      await carryCoOwnersToScheduledRun(run);
      expect(await lists(run.runId)).toEqual([[], []]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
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

  it.each(["bot", "assistant"])("carries a person only, not an account of type %s on both lists", async (type) => {
    await c.query('UPDATE public."user" SET "userType" = $2 WHERE id = $1', [assistant, type]);
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, assistant, owner);
    await grant(scheduleRunId, retained, owner);
    await grant(scheduleRunId, member, owner);
    await carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    const expected = [{ user_id: member, granted_by: owner }, { user_id: retained, granted_by: owner }];
    expect(await lists(runId)).toEqual([expected, expected]);
  });

  // The writer of a policy takes the agent's row first and the policy row second.
  it("waits behind a writer that holds the agent, and then carries nobody", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const templateId = await seedTemplate(randomUUID(), OPEN);
    const run = await scheduleAndRun(templateId);
    const watcher = new Client({ connectionString: url });
    await watcher.connect();
    const { rows } = await c.query(`SELECT pg_backend_pid() AS pid`);
    await c.query("BEGIN");
    await c.query(`SELECT id FROM ${templates} WHERE id = $1 FOR UPDATE`, [templateId]);
    const warn = vi.spyOn(console, "warn");
    const copy = carryCoOwnersToScheduledRun(run);
    try {
      await vi.waitFor(async () => expect((await waitsFor(watcher, rows[0].pid)).length).toBeGreaterThan(0), 10_000);
      await c.query(...narrow(templateId));
    } finally {
      await c.query("COMMIT");
      await copy;
      await watcher.end();
    }
    expect(await lists(run.runId)).toEqual([[], []]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // The schedule is never without a co-owner: the second one is added before the first goes.
  it.each([
    ["the second list", shared],
    ["the first list", own],
  ])("carries the co-owner who replaced another while the copy waited for %s", async (_name, closed) => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, member, owner);
    const watcher = new Client({ connectionString: url });
    await watcher.connect();
    const { rows } = await c.query(`SELECT pg_backend_pid() AS pid`);
    await c.query("BEGIN");
    // One list is closed to readers, so the copy waits. A copy that had already read the
    // other list by then would carry nobody.
    await c.query(`LOCK TABLE ${closed} IN ACCESS EXCLUSIVE MODE`);
    const warn = vi.spyOn(console, "warn");
    const copy = carryCoOwnersToScheduledRun({ scheduleRunId, runId, orgId });
    try {
      await vi.waitFor(async () => expect((await waitsFor(watcher, rows[0].pid)).length).toBeGreaterThan(0), 10_000);
      await grant(scheduleRunId, retained, owner);
      await c.query(`DELETE FROM ${own} WHERE run_id = $1 AND user_id = $2`, [scheduleRunId, member]);
      await c.query(`DELETE FROM ${shared} WHERE resource_id = $1 AND user_id = $2`, [scheduleRunId, member]);
    } finally {
      await c.query("COMMIT");
      await copy;
      await watcher.end();
    }
    const expected = [{ user_id: retained, granted_by: owner }];
    expect(await lists(runId)).toEqual([expected, expected]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // Two connections: `c` stands for the other writer.
  it("waits for a narrowing that is under way, and then carries nobody", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const templateId = await seedTemplate(randomUUID(), OPEN);
    const run = await scheduleAndRun(templateId);
    const watcher = new Client({ connectionString: url });
    await watcher.connect();
    const { rows } = await c.query(`SELECT pg_backend_pid() AS pid`);
    await c.query("BEGIN");
    await c.query(...narrow(templateId));
    const warn = vi.spyOn(console, "warn");
    const copy = carryCoOwnersToScheduledRun(run);
    try {
      await vi.waitFor(async () => expect((await waitsFor(watcher, rows[0].pid)).length).toBeGreaterThan(0), 10_000);
    } finally {
      await c.query("COMMIT");
      await copy;
      await watcher.end();
    }
    expect(await lists(run.runId)).toEqual([[], []]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("holds a narrowing back until the copy is committed", async () => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const templateId = await seedTemplate(randomUUID(), OPEN);
    const run = await scheduleAndRun(templateId);
    const writer = new Client({ connectionString: url });
    await writer.connect();
    // An open write of the same new row holds the copy between its read and its end.
    await c.query("BEGIN");
    await c.query(`INSERT INTO ${own} (run_id, user_id, granted_by) VALUES ($1, $2, $3)`, [run.runId, member, owner]);
    const copy = carryCoOwnersToScheduledRun(run);
    try {
      const { rows } = await c.query(`SELECT pg_backend_pid() AS pid`);
      await vi.waitFor(async () => expect((await waitsFor(writer, rows[0].pid)).length).toBeGreaterThan(0), 10_000);
      await writer.query(`SET lock_timeout = '1s'`);
      await expect(writer.query(...narrow(templateId))).rejects.toThrow(/lock timeout/);
    } finally {
      await c.query("ROLLBACK");
      await copy;
      await writer.end();
    }
    expect(await lists(run.runId)).toEqual([GRANT, GRANT]);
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

  it.each([
    ["the first list", false],
    ["the second list", true],
  ])("lets a person be removed from the schedule's lists while the copy is writing %s", async (_name, second) => {
    const { carryCoOwnersToScheduledRun } = await import("../run-co-owners-store");
    const scheduleRunId = await seedRun();
    const runId = await seedRun();
    await grant(scheduleRunId, member, owner);
    const remover = new Client({ connectionString: url });
    await remover.connect();
    // An open write of the same new row holds the copy in the middle of its work.
    await c.query("BEGIN");
    await c.query(
      second
        ? `INSERT INTO ${shared} (resource_kind, resource_id, user_id, granted_by) VALUES ('agent_run', $1, $2, $3)`
        : `INSERT INTO ${own} (run_id, user_id, granted_by) VALUES ($1, $2, $3)`,
      [runId, member, owner],
    );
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
