import { Client } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
import { agentBuilderPool } from "@cinatra-ai/agents/db";
import { saveExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-actions";
import { writeExtensionInstallAccessAtomic } from "@cinatra-ai/extensions/permissions-store";

// Exercise the action, including the kind hooks and both real persistence paths.
// Substitute the session, existence precheck and unrelated application boot graph.
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/database", () => import("@/lib/postgres-config"));
vi.mock("@/lib/better-auth-db", () => ({}));
vi.mock("../../../packages/extensions/src/enforce-extension-access", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getActorContext: async () => ({
    principalType: "HumanUser", principalId: "editor", platformRole: "platform_admin",
  }),
}));
vi.mock("@cinatra-ai/agents/auth-policy", () => import("@cinatra-ai/agents/auth-policy-types"));
vi.mock("@cinatra-ai/agents/store", async () => ({
  ...await import("../../../packages/agents/src/store-agent-template-policy"),
  readAgentTemplateById: async (id: string) => ({ id }),
}));

const schema = process.env.SUPABASE_SCHEMA;
if (!schema || !/^policy_[a-f0-9]{32}$/.test(schema) || !process.env.SUPABASE_DB_URL) {
  throw new Error("Run pnpm test:agent-template-policy with SUPABASE_DB_URL pointing to scratch Postgres");
}
const control = new Client({ connectionString: process.env.SUPABASE_DB_URL });
const policy = (scope: "org" | "owner"): AgentAuthPolicy => ({
  runListVisibility: [scope],
  runDataVisibility: [scope],
  runExecuteVisibility: [scope],
  allowRunSharing: false,
});
const save = (scope: "org" | "owner") =>
  saveExtensionAccessPolicy("agent_template", "tpl", policy(scope));

async function records() {
  const { rows } = await control.query(`
    SELECT policy AS page, agent_auth_policy::jsonb AS template, installed_by_user_id AS installer
    FROM extension_access_policy JOIN agent_templates ON resource_id = id
    WHERE resource_kind = 'agent_template' AND id = 'tpl'`);
  return rows[0];
}

beforeAll(async () => {
  await control.connect();
  await control.query(`
    CREATE SCHEMA ${schema};
    SET search_path TO ${schema};
    CREATE TABLE agent_templates (id text PRIMARY KEY, agent_auth_policy text, updated_at timestamptz);
    CREATE TABLE extension_access_policy (
      resource_kind text, resource_id text, policy jsonb, installed_by_user_id text,
      updated_at timestamptz, PRIMARY KEY (resource_kind, resource_id)
    );
    CREATE TABLE extension_co_owners (
      resource_kind text, resource_id text, user_id text, granted_by text,
      PRIMARY KEY (resource_kind, resource_id, user_id)
    );
    INSERT INTO agent_templates (id) VALUES ('tpl')`);
});

afterAll(async () => {
  try {
    await control.query(`DROP SCHEMA ${schema} CASCADE`);
  } finally {
    await control.end();
    await agentBuilderPool.end();
  }
});

it("serializes overlapping saves of one template", async () => {
  const pid = (await control.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  // A statement trigger runs BEFORE the UPDATE acquires its own tuple lock.
  // Only A takes the first advisory lock. Without the explicit SELECT lock,
  // B can therefore finish both writes while A waits for the controller.
  await control.query(`
    CREATE FUNCTION pause_first() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF pg_try_advisory_xact_lock(${pid}, 1) THEN
        PERFORM pg_advisory_xact_lock(${pid}, 2);
      END IF;
      RETURN NULL;
    END; $$;
    CREATE TRIGGER pause BEFORE UPDATE ON agent_templates
      FOR EACH STATEMENT EXECUTE FUNCTION pause_first();
    SELECT pg_advisory_lock(${pid}, 2)`);
  const first = save("org");
  let second: ReturnType<typeof save> | undefined;
  let finished = false;
  let waitingQuery: string | undefined;
  try {
    const blocker = await vi.waitFor(async () => {
      const { rows } = await control.query(
        "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid],
      );
      if (!rows.length) throw new Error("First save has not reached the trigger");
      return rows[0].pid;
    }, { timeout: 8000 });
    second = save("owner").finally(() => { finished = true; });
    await vi.waitFor(async () => {
      const { rows } = await control.query(
        "SELECT query FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [blocker],
      );
      waitingQuery = rows[0]?.query;
      expect(finished || waitingQuery !== undefined).toBe(true);
    }, { timeout: 8000 });
  } finally {
    await control.query("SELECT pg_advisory_unlock_all()");
    await Promise.allSettled([first, second]);
    await control.query("DROP TRIGGER pause ON agent_templates");
  }
  expect(await first).toEqual({ ok: true });
  expect(await second).toEqual({ ok: true });
  const result = await records();
  expect(result.page).toEqual(policy("owner"));
  expect(result.template).toEqual(result.page);
  expect(waitingQuery).toMatch(/select [\s\S]*agent_templates[\s\S]*for update/i);
});

it("leaves no policy if the template disappears after the existence check", async () => {
  const result = await saveExtensionAccessPolicy("agent_template", "gone", policy("owner"));
  expect(result.ok).toBe(false);
  const { rows } = await control.query("SELECT 1 FROM extension_access_policy WHERE resource_id = 'gone'");
  expect(rows).toEqual([]);
});

it("installs both policies and co-owners and preserves the installer on edit", async () => {
  await writeExtensionInstallAccessAtomic({
    resourceKind: "agent_template", resourceId: "tpl", policy: policy("org"),
    installedByUserId: "editor", coOwners: [{ userId: "other", grantedBy: "editor" }],
  });
  expect(await records()).toEqual({ page: policy("org"), template: policy("org"), installer: "editor" });
  expect((await control.query("SELECT user_id FROM extension_co_owners")).rows).toEqual([{ user_id: "other" }]);
  expect(await save("owner")).toEqual({ ok: true });
  expect((await records()).installer).toBe("editor");
});

it("rolls back the policy when the template rejects the update", async () => {
  expect(await save("org")).toEqual({ ok: true });
  const before = await records();
  expect(before.template).toEqual(policy("org"));
  await control.query(`ALTER TABLE agent_templates ADD CONSTRAINT reject_owner CHECK
    (agent_auth_policy::jsonb -> 'runExecuteVisibility' <> '["owner"]'::jsonb)`);
  try {
    expect((await save("owner")).ok).toBe(false);
    expect(await records()).toEqual(before);
  } finally {
    await control.query("ALTER TABLE agent_templates DROP CONSTRAINT reject_owner");
  }
});
