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

describe.skipIf(!url || isPlaceholderDbUrl(url))("run access in one transaction", () => {
  const client = new Client({ connectionString: url });
  let store: typeof import("../store");
  let id: string;

  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    await client.connect();
    await client.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
    await client.query(`INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES ($1, $1, $1, now())`, [org]);
    for (const user of [owner, first, second]) {
      await client.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES ($1, $1, $2, true, now(), now())`, [user, `${user}@example.test`]);
    }
    store = await import("../store");
  }, 90_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    const pool = globalThis.__cinatraAgentBuilderPool;
    globalThis.__cinatraAgentBuilderPool = undefined;
    await runAllCleanups([
      () => pool?.end(),
      () => client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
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

  const add = (user = first) => store.addAgentRunCoOwner(id, user, owner, schema);
  const remove = (user = first) => store.removeAgentRunCoOwner(id, user, schema);

  async function policies() {
    const { rows } = await client.query(`
      SELECT p.policy, p.installed_by_user_id, r.auth_policy::jsonb AS enforced
      FROM "${schema}".extension_access_policy p
      JOIN "${schema}".agent_runs r ON r.id = p.resource_id
      WHERE p.resource_kind = 'agent_run' AND p.resource_id = $1`, [id]);
    return rows;
  }

  async function lists() {
    const { rows } = await client.query(`
      SELECT ARRAY(SELECT user_id FROM "${schema}".extension_co_owners
                   WHERE resource_kind = 'agent_run' AND resource_id = $1 ORDER BY user_id) AS shared,
             ARRAY(SELECT user_id FROM "${schema}".run_co_owners
                   WHERE run_id = $1 ORDER BY user_id) AS enforced`, [id]);
    return rows[0];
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

  it("saves access, keeps the installer and changes both co-owner lists", async () => {
    await client.query(`INSERT INTO "${schema}".extension_access_policy
      (resource_kind, resource_id, policy, installed_by_user_id) VALUES ('agent_run', $1, '{}', $2)`, [id, owner]);
    await store.writeAgentRunAccessPolicy(id, policy, schema);
    expect(await policies()).toEqual([{ policy, installed_by_user_id: owner, enforced: policy }]);
    await add();
    expect(await lists()).toEqual({ shared: [first], enforced: [first] });
    await remove();
    expect(await lists()).toEqual({ shared: [], enforced: [] });
  });

  it("leaves no shared rows when the run is gone", async () => {
    await client.query(`DELETE FROM "${schema}".agent_runs WHERE id = $1`, [id]);
    await expect(store.writeAgentRunAccessPolicy(id, policy, schema)).rejects.toThrow();
    await expect(add()).rejects.toThrow();
    const shared = await client.query(`SELECT 1 FROM "${schema}".extension_access_policy
      WHERE resource_kind = 'agent_run' AND resource_id = $1`, [id]);
    expect(shared.rows).toEqual([]);
    expect(await lists()).toEqual({ shared: [], enforced: [] });
  });

  it("keeps both lists together during concurrent changes for one person", async () => {
    for (let round = 0; round < 12; round++) {
      if (round % 2) await add();
      else await remove();
      await Promise.all([add(), remove()]);
      const { shared, enforced } = await lists();
      expect(shared).toEqual(enforced);
    }
  });

  it("applies a concurrent removal and addition for different people", async () => {
    await add();
    await Promise.all([remove(), add(second)]);
    expect(await lists()).toEqual({ shared: [second], enforced: [second] });
  });
});
