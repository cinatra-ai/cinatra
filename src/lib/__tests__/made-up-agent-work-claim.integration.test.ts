/**
 * #5571. A free item starts due now. The flow keeps state open until
 * completion and repeats the selection predicates in the atomic update.
 * This depends on the host clock and on cooperating flows writing their
 * distinct run ids as holders and checking them on completion. The holder
 * is ordinary data. The host does not authenticate that column.
 * Only the pinned manifest and the audit sink live outside this scratch DB.
 */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL?.trim() ?? "";
const live = Boolean(url) && !isPlaceholderDbUrl(url);
if (!live && process.env.CINATRA_EXTENSION_TABLES_REALDB === "1") {
  throw new Error("The work claim proof needs a live SUPABASE_DB_URL");
}

const packageName = "@example-org/vellith-worker";
const packageVersion = "1.0.0";
const table = "work";
const declaredTables = [{
  name: table,
  organizationColumn: "org_id",
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "org_id", type: "text", notNull: true },
    { name: "state", type: "text", notNull: true },
    { name: "holder", type: "text" },
    { name: "deadline", type: "timestamptz", notNull: true },
  ],
}];

vi.mock("@/lib/extension-run-package", async (original) => ({
  ...(await original<typeof import("@/lib/extension-run-package")>()),
  resolveRunExtensionContext: async () => ({
    packageName, packageVersion, cinatra: { kind: "agent", declaredTables },
  }),
}));
vi.mock("@/lib/authz/audit", async (original) => ({
  ...(await original<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

(live ? describe : describe.skip)("a made-up agent leases work through extension_data", () => {
  const schemaName = "cinatra_x3031";
  let admin: Client;
  let connected = false;
  const clean = async () => {
    await admin.query('DROP SCHEMA IF EXISTS "cinatra_x3031" CASCADE');
    await admin.query('DROP ROLE IF EXISTS "ext_example_org_vellith_worker"');
  };

  beforeAll(async () => {
    const { postgresSchema } = await import("@/lib/postgres-config");
    expect(postgresSchema).toBe(schemaName);
    admin = new Client({ connectionString: url });
    await admin.connect();
    connected = true;
    await clean();
    await admin.query('CREATE SCHEMA "cinatra_x3031"');
    const { planExtensionDeclaredTables, ensureExtensionDatabaseObjects } = await import(
      "@/lib/extension-migration-host"
    );
    const plan = planExtensionDeclaredTables({ packageName, declaredTables });
    if (!plan) throw new Error("Missing work table plan");
    await ensureExtensionDatabaseObjects({ client: admin as never, schemaName, plan });
  });

  afterAll(async () => {
    if (!connected) return;
    const { getPooledDb, __resetPooledDbForTests } = await import("@/lib/db/pooled");
    await getPooledDb({ name: "extension-data-tool", connectionString: () => url }).end();
    __resetPooledDbForTests("extension-data-tool");
    await clean().finally(() => admin.end());
  });

  it("rechecks availability, expires the lease and lets only the new holder finish", async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const call = async (id: string, input: Record<string, unknown>) => {
      const answer = await dispatchExtensionScopedTool({
        tool: "extension_data",
        run: { id, templateId: "vellith-worker", packageVersion, orgId: "org-vellith", runBy: "maker" },
        input: { table, ...input },
      });
      if (!answer.ok) throw new Error(answer.error);
      return answer.result;
    };
    const available = { state: "open", deadline: { beforeOrAtNow: true } };
    const pick = async (run: string) =>
      await call(run, { operation: "select", where: available, limit: 1 }) as {
        rows: Array<{ id: string; holder: string | null }>;
        rowCount: number;
      };
    const claim = (holder: string, id: string) => call(holder, {
      operation: "updateWhere", where: { id }, expect: available,
      set: { holder, deadline: { boundNow: { plusMs: 1000 } } },
    });
    const finish = (holder: string) => call(holder, {
      operation: "updateWhere", where: { id: "leaf" },
      expect: { state: "open", holder, deadline: { afterNow: true } },
      set: { state: "done" },
    });

    const start = Date.UTC(2030, 0, 1);
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      await call("first", {
        operation: "insert", values: { id: "leaf", state: "open", deadline: { boundNow: true } },
      });
      const free = await pick("first");
      expect(free).toMatchObject({ rows: [{ id: "leaf", holder: null }] });
      expect(await claim("first", free.rows[0]!.id)).toEqual({ updated: 1 });

      vi.setSystemTime(start + 999);
      expect(await pick("second")).toMatchObject({ rows: [], rowCount: 0 });
      expect(await claim("second", "leaf")).toEqual({ updated: 0 });

      vi.setSystemTime(start + 1000);
      const expired = await pick("second");
      expect(expired).toMatchObject({ rows: [{ id: "leaf", holder: "first" }] });
      expect(await claim("second", expired.rows[0]!.id)).toEqual({ updated: 1 });
      expect(await finish("first")).toEqual({ updated: 0 });
      expect(await finish("second")).toEqual({ updated: 1 });

      // Once the second deadline has passed, only the done state excludes it.
      vi.setSystemTime(start + 2001);
      expect(await call("first", { operation: "select", where: { id: "leaf" } }))
        .toMatchObject({ rows: [{ state: "done", holder: "second" }] });
      expect(await pick("first")).toMatchObject({ rows: [], rowCount: 0 });
      expect(await claim("first", "leaf")).toEqual({ updated: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});
