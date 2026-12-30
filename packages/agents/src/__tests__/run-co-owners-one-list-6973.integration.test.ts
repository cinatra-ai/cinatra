import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { runAllCleanups } from "./__fixtures__/integration-fixture-helpers";
import type { AgentAuthPolicy } from "../auth-policy";

vi.hoisted(() => {
  vi.stubEnv("POSTGRES_SYNC_TIMEOUT_MS", "5000");
});

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `test_run_access_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const owner = randomUUID();
const first = randomUUID();
const second = randomUUID();
const policy: AgentAuthPolicy = {
  runListVisibility: ["owner"],
  runDataVisibility: ["owner"],
  runExecuteVisibility: ["owner"],
  allowRunSharing: true,
};

/** Who is signed in. */
const session = vi.hoisted(() => ({ user: "" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/auth-session")>()),
  getActorContext: async () => ({ principalType: "HumanUser", principalId: session.user, platformRole: "member" }),
  requireAuthSession: async () => ({ user: { id: session.user } }),
}));

vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  postgresSchema: schema,
  getPostgresConnectionString: () => url,
}));

afterAll(() => { vi.unstubAllEnvs(); });

describe.skipIf(!url || isPlaceholderDbUrl(url))("one list of run co-owners", () => {
  const client = new Client({ connectionString: url });
  let store: typeof import("../store");
  let permissions: typeof import("@cinatra-ai/extensions/permissions-store");
  let id: string;
  let templateId: string;

  async function startStore() {
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    const statements = buildCreateStoreSchemaQueries(schema);
    await replayStoreSchema(client, statements, { additionalHeads: ["DO $$ "] });
    // The default replay skips the multiline constraint block and the grant inserts.
    for (const { text } of statements) {
      if (text.includes("extension_co_owners_user_id_fkey") ||
          text.startsWith(`INSERT INTO "${schema}"."extension_co_owners"`)) {
        await client.query(text);
      }
    }
  }

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    await startStore();
    // For a session that holds a run: waits up to 10 seconds until a grant or a removal
    // waits for it, keeps the run for some more seconds, and answers the sessions
    // that wait for it at the end. Only the database can see this, because the
    // caller is blocked until its answer or its timeout.
    await client.query(`CREATE FUNCTION "${schema}".hold_for_grants(more_seconds int) RETURNS int[] LANGUAGE plpgsql AS $$
      DECLARE
        waiting int[];
        ends timestamptz;
        gives_up timestamptz := clock_timestamp() + interval '10 seconds';
      BEGIN
        LOOP
          PERFORM pg_sleep(0.05);
          PERFORM pg_stat_clear_snapshot();
          SELECT coalesce(array_agg(pid), '{}') INTO waiting FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))
              AND query ILIKE '%for no key update%';
          IF ends IS NULL AND cardinality(waiting) > 0 THEN
            ends := clock_timestamp() + make_interval(secs => more_seconds);
          END IF;
          EXIT WHEN clock_timestamp() >= coalesce(ends, gives_up);
        END LOOP;
        RETURN waiting;
      END $$`);
    await client.query(`INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES ($1, $1, $1, now())`, [org]);
    for (const user of [owner, first, second]) {
      await client.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES ($1, $1, $2, true, now(), now())`, [user, `${user}@example.test`]);
    }
    await client.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
      VALUES ($1, $2, $3, 'member', now())`, [randomUUID(), org, first]);
    store = await import("../store");
    permissions = await import("@cinatra-ai/extensions/permissions-store");
  }, 90_000);

  afterAll(async () => {
    const pool = globalThis.__cinatraAgentBuilderPool;
    globalThis.__cinatraAgentBuilderPool = undefined;
    await runAllCleanups([
      () => pool?.end(),
      () => client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
      () => client.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [org]),
      () => client.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[owner, first, second]]),
      () => client.query(`DELETE FROM public."organization" WHERE id = $1`, [org]),
      () => client.end(),
    ]);
  });

  beforeEach(async () => {
    session.user = owner;
    id = randomUUID();
    templateId = randomUUID();
    await insertRun(id, templateId);
  });

  const packageOf = (template: string) => `@example/test-${template}`;

  async function insertRun(runId: string, template: string) {
    await client.query(`INSERT INTO "${schema}".agent_templates
      (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
      VALUES ($1, $2, 'organization', $2, 'test', 'test', '[]', '{}', '{}', $3)`, [template, org, packageOf(template)]);
    await client.query(`INSERT INTO "${schema}".agent_runs
      (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
      VALUES ($1, $2, $3, 'pending_approval', '{}', $4, $5)`, [runId, template, org, owner, randomUUID()]);
  }

  const admin = { userId: owner, isAdmin: true };
  const add = (user = first) => permissions.addExtensionCoOwner("agent_run", id, user, admin);
  const remove = (user = first) => permissions.removeExtensionCoOwner("agent_run", id, user, admin);

  const removeStarter = async () => {
    const { removeRunOwner } = await import("../run-sharing-actions");
    return removeRunOwner(id);
  };
  const starter = async () => (await store.readAgentRunById(id))?.runBy ?? null;

  async function owners() {
    const shared = await permissions.readExtensionCoOwners("agent_run", id);
    const rows = await store.readRunCoOwners(id);
    expect(rows).toEqual(shared.map(({ resourceId, userId, grantedBy, grantedAt }) => ({
      runId: resourceId, userId, grantedBy, grantedAt,
    })));
    return rows.map(({ userId }) => userId);
  }

  async function expectAccess(allowed: boolean) {
    const { withRunAccess } = await import("../run-access");
    const { enforceRunAccess } = await import("../auth-policy");
    const { AuthzError } = await import("@/lib/authz");
    const { readReadableRuns } = await import("../readable-run-ids");
    const { buildRunOwnerNotificationFence } = await import("../run-wait-notifier");
    const actor = { actorType: "human", source: "ui", userId: first } as const;
    const roles = { actorOrganizationId: org, orgRole: "member" } as const;
    const run = await store.readAgentRunById(id);
    if (!run) throw new Error("Missing test run");
    const access = enforceRunAccess(await withRunAccess(run), actor, "read", roles);
    if (allowed) await expect(access).resolves.toBeUndefined();
    else await expect(access).rejects.toBeInstanceOf(AuthzError);

    const list = await readReadableRuns(
      { templateId: run.templateId, organizationId: org }, { actor, roles, op: "list" }, { offset: 0 },
    );
    expect(list.items.map((item) => item.id)).toEqual(allowed ? [id] : []);
    expect(list.total).toBe(allowed ? 1 : 0);

    const fence = buildRunOwnerNotificationFence({
      schema, runId: id, userId: first, asStarter: false, status: "pending_approval",
    });
    expect((await client.query(fence.guard, fence.values)).rows).toEqual(allowed ? [{ id }] : []);
  }

  async function withConnection(work: (other: Client) => Promise<void>) {
    const other = new Client({ connectionString: url });
    await other.connect();
    try {
      await work(other);
    } finally {
      await other.end();
    }
  }

  /** Holds the run with a statement, and answers the grants that still waited when it was given back. */
  async function holdRun(statement: string, moreSeconds: number, whileHeld: () => Promise<void>) {
    let waiting: number[] = [];
    await withConnection(async (other) => {
      const held = other.query(`BEGIN; ${statement}; SELECT "${schema}".hold_for_grants(${moreSeconds}) AS waiting; COMMIT`);
      try {
        await waitForActivity("hold_for_grants", "PgSleep");
        await whileHeld();
      } finally {
        // One result per statement; the last but one is the answer of the function.
        const results = (await held) as unknown as Array<{ rows: Array<{ waiting: number[] }> }>;
        waiting = results.at(-2)!.rows[0]!.waiting;
      }
    });
    return waiting;
  }

  async function waitForActivity(query: string, event: "Lock" | "PgSleep") {
    await vi.waitFor(async () => {
      const { rows } = await client.query(`SELECT 1 FROM pg_stat_activity
        WHERE pid <> pg_backend_pid() AND state = 'active'
          AND strpos(query, $1) > 0 AND query ILIKE $2
          AND (wait_event_type = $3 OR wait_event = $3)`,
        [schema, `%${query}%`, event]);
      expect(rows.length).toBeGreaterThan(0);
    }, { timeout: 5000, interval: 20 });
  }

  async function expectRunGone() {
    const { rows } = await client.query(`
      SELECT id FROM "${schema}".agent_runs WHERE id = $1
      UNION ALL SELECT resource_id FROM "${schema}".extension_co_owners
        WHERE resource_kind = 'agent_run' AND resource_id = $1
      UNION ALL SELECT resource_id FROM "${schema}".extension_access_policy
        WHERE resource_kind = 'agent_run' AND resource_id = $1`, [id]);
    expect(rows).toEqual([]);
  }

  it("accepts an existing grant and keeps one row", async () => {
    expect(await add()).toEqual({ ok: true });
    expect(await add()).toEqual({ ok: true });
    expect(await owners()).toEqual([first]);
  });

  for (const mode of ["force delete", "purge"]) {
    it(`${mode} clears a grant that commits while the run is being deleted`, async () => {
      const { removeReferencingRunRows } = await import("../store-force-delete-runs");
      await permissions.writeExtensionAccessPolicy("agent_run", id, policy);
      const kept = randomUUID();
      await insertRun(kept, randomUUID());
      await permissions.addExtensionCoOwner("agent_run", kept, second, admin);

      await withConnection(async (other) => {
        await other.query("BEGIN");
        const grant = await other.query(`WITH run AS (
            SELECT id FROM "${schema}".agent_runs WHERE id = $2::text FOR NO KEY UPDATE
          ), added AS (
            INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
            SELECT $1::text, run.id, $3::text, $4::text FROM run
            ON CONFLICT (resource_kind, resource_id, user_id) DO NOTHING
          ) SELECT id FROM run`, ["agent_run", id, first, owner]);
        expect(grant.rows).toEqual([{ id }]);
        const deletion = mode === "purge"
          ? store.purgeAgentTemplateAtomic(packageOf(templateId))
          : removeReferencingRunRows(templateId);
        try {
          await waitForActivity("delete from%agent_runs", "Lock");
        } finally {
          await other.query("COMMIT");
        }
        const result = await deletion;
        expect(result.runIds).toEqual([id]);
        expect(("removed" in result ? result.removed : result).agent_runs).toBe(1);
      });

      await expectRunGone();
      expect(await permissions.readExtensionCoOwners("agent_run", kept)).toMatchObject([{ userId: second }]);
    }, 15_000);
  }

  it("refuses a grant when deletion holds the run first", async () => {
    const waiting = await holdRun(`DELETE FROM "${schema}".agent_runs WHERE id = '${id}'`, 0, async () => {
      expect(await add()).toEqual({ ok: false, error: "not_found" });
    });
    expect(waiting).toHaveLength(1);
    await expectRunGone();
  }, 20_000);

  it("a grant that times out does not arrive after the lock is released", async () => {
    // The caller gives up after one second; the run is held for 3 from the moment the grant waits.
    const waiting = await holdRun(`SELECT id FROM "${schema}".agent_runs WHERE id = '${id}' FOR UPDATE`, 3, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await add()).toEqual({ ok: false, error: "access_not_saved" });
      expect(vi.mocked(console.error).mock.calls.flat()).toContainEqual(expect.stringContaining("lock timeout"));
      vi.mocked(console.error).mockRestore();
    });
    expect(waiting).toEqual([]);
    expect(await owners()).toEqual([]);
  }, 30_000);

  it("an addition, a removal and the removal of the starter give up when a change in this process holds the run", async () => {
    const actions = await import("@cinatra-ai/extensions/permissions-actions");
    const { db } = await import("../db");
    const { agentRuns } = await import("../schema");
    await permissions.writeExtensionAccessPolicy("agent_template", templateId, {
      ...policy, runListVisibility: ["workspace"],
    });
    await add(second);
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await db.transaction(async (tx) => {
        await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, id)).for("update");
        const notSaved = { ok: false, error: "access_not_saved" };
        expect(await actions.addExtensionCoOwner("agent_run", id, first)).toEqual(notSaved);
        expect(await actions.removeExtensionCoOwner("agent_run", id, second)).toEqual(notSaved);
        expect(await removeStarter()).toEqual(notSaved);
      });
    } finally {
      vi.mocked(console.error).mockRestore();
    }
    expect(await owners()).toEqual([second]);
    expect(await starter()).toBe(owner);
    expect(await removeStarter()).toEqual({ ok: true });
    expect(await starter()).toBeNull();
  }, 20_000);

  it("an addition or removal whose answer comes too late has an unknown outcome", async () => {
    const actions = await import("@cinatra-ai/extensions/permissions-actions");
    await permissions.writeExtensionAccessPolicy("agent_template", templateId, {
      ...policy, runListVisibility: ["workspace"],
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A deferred trigger runs inside COMMIT, so the commit takes longer than the 5 seconds.
    await client.query(`CREATE FUNCTION "${schema}".slow_commit() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_sleep(7); RETURN NULL; END $$`);
    await client.query(`CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT OR DELETE
      ON "${schema}".extension_co_owners DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION "${schema}".slow_commit()`);
    const unknown = { ok: false, error: "access_outcome_unknown" };
    try {
      expect(await actions.addExtensionCoOwner("agent_run", id, first)).toEqual(unknown);
      expect(await owners()).toEqual([]);
      await vi.waitFor(async () => expect(await owners()).toEqual([first]), { timeout: 8000, interval: 200 });
      expect(await actions.removeExtensionCoOwner("agent_run", id, first)).toEqual(unknown);
      expect(await owners()).toEqual([first]);
      await vi.waitFor(async () => expect(await owners()).toEqual([]), { timeout: 8000, interval: 200 });
    } finally {
      vi.mocked(console.error).mockRestore();
      await client.query(`DROP FUNCTION "${schema}".slow_commit() CASCADE`);
    }
  }, 40_000);

  it("only a write that certainly stored nothing is marked as not stored", async () => {
    const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
    const failureOf = (text: string) => {
      try {
        runPostgresQueriesSync({ connectionString: url, transaction: true, queries: [{ text }] });
      } catch (error) {
        return error;
      }
    };
    expect(failureOf("SELECT 1 / 0")).toMatchObject({ nothingStored: true });
    // The deferred check fails inside COMMIT.
    await client.query(`CREATE TABLE "${schema}".late (n int UNIQUE DEFERRABLE INITIALLY DEFERRED)`);
    const late = failureOf(`INSERT INTO "${schema}".late VALUES (1), (1)`);
    expect(late).toMatchObject({ message: expect.stringContaining("duplicate key") });
    expect(late).not.toHaveProperty("nothingStored");
  });

  it("adds and removes a run co-owner", async () => {
    await add();
    expect(await owners()).toEqual([first]);
    await remove();
    expect(await owners()).toEqual([]);
  });

  describe("a run keeps an owner", () => {
    const withoutStarter = () => client.query(`UPDATE "${schema}".agent_runs SET run_by = NULL WHERE id = $1`, [id]);
    // Two statements, so that the run is locked also when there is nobody to remove.
    const removal = (user: string) => `SELECT id FROM "${schema}".agent_runs WHERE id = '${id}' FOR NO KEY UPDATE;
      DELETE FROM "${schema}".extension_co_owners
      WHERE resource_kind = 'agent_run' AND resource_id = '${id}' AND user_id = '${user}'`;

    it("an addition waits for a removal that found nothing to remove", async () => {
      const waiting = await holdRun(removal(first), 0, async () => {
        expect(await add()).toEqual({ ok: true });
      });
      expect(waiting).toHaveLength(1);
      expect(await owners()).toEqual([first]);
    }, 20_000);

    it("a removal finds a co-owner who was about to be stored", async () => {
      const addition = `WITH run AS (
        SELECT id FROM "${schema}".agent_runs WHERE id = '${id}' FOR NO KEY UPDATE
      ) INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
        SELECT 'agent_run', run.id, '${first}', '${owner}' FROM run`;
      const waiting = await holdRun(addition, 0, async () => {
        expect(await remove()).toEqual({ ok: true });
      });
      expect(waiting).toHaveLength(1);
      expect(await owners()).toEqual([]);
    }, 20_000);

    it("the last co-owner of a run without its starter stays", async () => {
      await add(first);
      await add(second);
      await withoutStarter();
      expect(await remove(first)).toEqual({ ok: true });
      expect(await remove(first)).toEqual({ ok: true });
      expect(await remove(second)).toEqual({ ok: false, error: "last_owner" });
      expect(await owners()).toEqual([second]);
    });

    it("the starter goes only when a co-owner remains", async () => {
      expect(await removeStarter()).toEqual({ ok: false, error: "last_owner" });
      expect(await starter()).toBe(owner);
      await add();
      expect(await removeStarter()).toEqual({ ok: true });
      expect(await starter()).toBeNull();
    });

    it("of two last co-owners who go at once, one stays", async () => {
      await add(first);
      await add(second);
      await withoutStarter();
      const waiting = await holdRun(removal(second), 0, async () => {
        expect(await remove(first)).toEqual({ ok: false, error: "last_owner" });
      });
      expect(waiting).toHaveLength(1);
      expect(await owners()).toEqual([first]);
    }, 20_000);

    describe("who may change the owners is asked when the change is made", () => {
      type Actions = typeof import("@cinatra-ai/extensions/permissions-actions");
      const changes: [string, (actions: Actions) => Promise<unknown>][] = [
        ["adding a person", (actions) => actions.addExtensionCoOwner("agent_run", id, owner)],
        ["removing a co-owner", (actions) => actions.removeExtensionCoOwner("agent_run", id, second)],
        ["removing the starter", removeStarter],
      ];

      beforeEach(async () => {
        await permissions.writeExtensionAccessPolicy("agent_template", templateId, { ...policy, runListVisibility: ["workspace"] });
        await add(first);
        await add(second);
        session.user = first;
      });

      it.each(changes)("%s is refused when the person who asks is removed at once", async (_what, change) => {
        const actions = await import("@cinatra-ai/extensions/permissions-actions");
        const waiting = await holdRun(removal(first), 0, async () => {
          expect(await change(actions)).toEqual({ ok: false, error: "forbidden" });
        });
        expect(waiting).toHaveLength(1);
        expect(await owners()).toEqual([second]);
        expect(await starter()).toBe(owner);
      }, 20_000);

      it.each(changes)("%s is saved when another person is removed at once", async (_what, change) => {
        const actions = await import("@cinatra-ai/extensions/permissions-actions");
        const waiting = await holdRun(removal(randomUUID()), 0, async () => {
          expect(await change(actions)).toEqual({ ok: true });
        });
        expect(waiting).toHaveLength(1);
      }, 20_000);

      it("a starter who is removed at once changes nothing more", async () => {
        session.user = owner;
        const actions = await import("@cinatra-ai/extensions/permissions-actions");
        const leaves = `UPDATE "${schema}".agent_runs SET run_by = NULL WHERE id = '${id}'`;
        const waiting = await holdRun(leaves, 0, async () => {
          expect(await actions.removeExtensionCoOwner("agent_run", id, first)).toEqual({ ok: false, error: "forbidden" });
        });
        expect(waiting).toHaveLength(1);
        expect(await owners()).toEqual([first, second]);
      }, 20_000);

      it("a co-owner may remove themselves", async () => {
        const actions = await import("@cinatra-ai/extensions/permissions-actions");
        expect(await actions.removeExtensionCoOwner("agent_run", id, first)).toEqual({ ok: true });
        expect(await owners()).toEqual([second]);
      });
    });

    it("the last co-owner stays when the starter goes at once", async () => {
      await add();
      const leaves = `UPDATE "${schema}".agent_runs SET run_by = NULL WHERE id = '${id}'`;
      const waiting = await holdRun(leaves, 0, async () => {
        expect(await remove()).toEqual({ ok: false, error: "last_owner" });
      });
      expect(waiting).toHaveLength(1);
      expect(await owners()).toEqual([first]);
    }, 20_000);

    it("the starter stays when the last co-owner goes at once", async () => {
      await add();
      const waiting = await holdRun(removal(first), 0, async () => {
        expect(await removeStarter()).toEqual({ ok: false, error: "last_owner" });
      });
      expect(waiting).toHaveLength(1);
      expect(await starter()).toBe(owner);
      expect(await owners()).toEqual([]);
    }, 20_000);
  });

  it("a rejected grant leaves the list empty", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await add(randomUUID())).toEqual({ ok: false, error: "access_not_saved" });
    vi.mocked(console.error).mockRestore();
    expect(await owners()).toEqual([]);
  });

  it("removal immediately ends read access, listing and notifications", async () => {
    await store.updateAgentRunAuthPolicy(id, policy);
    await permissions.addExtensionCoOwner("skill", id, first, admin);
    await add();
    await expectAccess(true);
    await remove();
    await expectAccess(false);
    expect(await owners()).toEqual([]);
    expect(await permissions.readExtensionCoOwners("skill", id)).toHaveLength(1);
  });

  it("a removed co-owner stays removed after startup", async () => {
    await add();
    expect(await owners()).toEqual([first]);
    await remove();
    expect(await owners()).toEqual([]);
    await startStore();
    expect(await owners()).toEqual([]);
    await expectAccess(false);
  }, 90_000);

  it("going back makes the old table with the co-owners of the runs that exist", async () => {
    const { up, down } = (await import("../../../../migrations/core/core__0162_drop-run-co-owners.mjs")) as unknown as
      Record<"up" | "down", (pgm: { sql: (text: string) => void }) => void>;
    const goneRun = randomUUID();
    await add();
    await permissions.addExtensionCoOwner("skill", id, second, admin);
    await client.query(`INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
      VALUES ('agent_run', $1, $2, $3)`, [goneRun, first, owner]);
    const [grant] = await permissions.readExtensionCoOwners("agent_run", id);
    await withConnection(async (other) => {
      await other.query(`SET search_path TO "${schema}", public`);
      const run = async (step: typeof up) => {
        const texts: string[] = [];
        step({ sql: (text) => void texts.push(text) });
        for (const text of texts) await other.query(text);
      };
      await run(down);
      const { rows } = await other.query("SELECT * FROM run_co_owners WHERE run_id = ANY($1)", [[id, goneRun]]);
      expect(rows).toEqual([{ run_id: id, user_id: first, granted_by: owner, granted_at: grant!.grantedAt }]);
      await run(up);
    });
    await client.query(`DELETE FROM "${schema}".extension_co_owners WHERE resource_id = $1`, [goneRun]);
    expect(await owners()).toEqual([first]);
  });

  it("startup creates no separate run co-owner table", async () => {
    const result = await client.query(`SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND (table_name = 'extension_co_owners' OR table_name LIKE 'run%co_owners')`, [schema]);
    expect(result.rows).toEqual([{ table_name: "extension_co_owners" }]);
  });
});
