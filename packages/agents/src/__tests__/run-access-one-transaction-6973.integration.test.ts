import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { runAllCleanups } from "./__fixtures__/integration-fixture-helpers";
import type { AgentAuthPolicy } from "../auth-policy";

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

vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  postgresSchema: schema,
  getPostgresConnectionString: () => url,
}));

describe.skipIf(!url || isPlaceholderDbUrl(url))("run access in one transaction", () => {
  const client = new Client({ connectionString: url });
  let store: typeof import("../store");
  let permissions: typeof import("@cinatra-ai/extensions/permissions-store");
  let id: string;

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
    vi.unstubAllEnvs();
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
    id = randomUUID();
    await client.query(`INSERT INTO "${schema}".agent_runs
      (id, template_id, org_id, status, input_params, run_by, a2a_task_id)
      VALUES ($1, $2, $3, 'pending_approval', '{}', $4, $5)`, [id, randomUUID(), org, owner, randomUUID()]);
  });

  const add = (user = first) => permissions.addExtensionCoOwner("agent_run", id, user, owner);
  const remove = (user = first) => permissions.removeExtensionCoOwner("agent_run", id, user);

  async function policies() {
    const { rows } = await client.query(`
      SELECT p.policy, p.installed_by_user_id, r.auth_policy::jsonb AS enforced
      FROM "${schema}".extension_access_policy p
      JOIN "${schema}".agent_runs r ON r.id = p.resource_id
      WHERE p.resource_kind = 'agent_run' AND p.resource_id = $1`, [id]);
    return rows;
  }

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

  it("rolls back the shared policy when the run rejects the update", async () => {
    await store.writeAgentRunAccessPolicy(id, policy, schema);
    const before = await policies();
    expect(before).toHaveLength(1);
    await client.query(`ALTER TABLE "${schema}".agent_runs ADD CONSTRAINT reject_change
      CHECK (auth_policy::jsonb->>'allowRunSharing' = 'true')`);
    try {
      await expect(store.writeAgentRunAccessPolicy(id, { ...policy, allowRunSharing: false }, schema))
        .rejects.toThrow();
      expect(await policies()).toEqual(before);
    } finally {
      await client.query(`ALTER TABLE "${schema}".agent_runs DROP CONSTRAINT reject_change`);
    }
  });

  it("saves access, keeps the installer and changes the co-owner list", async () => {
    await client.query(`INSERT INTO "${schema}".extension_access_policy
      (resource_kind, resource_id, policy, installed_by_user_id) VALUES ('agent_run', $1, '{}', $2)`, [id, owner]);
    await store.writeAgentRunAccessPolicy(id, policy, schema);
    expect(await policies()).toEqual([{ policy, installed_by_user_id: owner, enforced: policy }]);
    await add();
    expect(await owners()).toEqual([first]);
    await remove();
    expect(await owners()).toEqual([]);
  });

  it("rolls back the shared policy when the run is gone", async () => {
    await client.query(`DELETE FROM "${schema}".agent_runs WHERE id = $1`, [id]);
    await expect(store.writeAgentRunAccessPolicy(id, policy, schema)).rejects.toThrow();
    const shared = await client.query(`SELECT 1 FROM "${schema}".extension_access_policy
      WHERE resource_kind = 'agent_run' AND resource_id = $1`, [id]);
    expect(shared.rows).toEqual([]);
    expect(await owners()).toEqual([]);
  });

  it("a rejected grant leaves the list empty", async () => {
    await expect(add(randomUUID())).rejects.toThrow();
    expect(await owners()).toEqual([]);
  });

  it("removal immediately ends read access, listing and notifications", async () => {
    await store.writeAgentRunAccessPolicy(id, policy, schema);
    await permissions.addExtensionCoOwner("skill", id, first, owner);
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

  it("startup creates no separate run co-owner table", async () => {
    const result = await client.query(`SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND (table_name = 'extension_co_owners' OR table_name LIKE 'run%co_owners')`, [schema]);
    expect(result.rows).toEqual([{ table_name: "extension_co_owners" }]);
  });
});
