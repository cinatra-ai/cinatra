/**
 * cinatra#7341: the key of a list member in its ledger column, against a real
 * Postgres. The ledger table is built by its own schema leaf (the fresh
 * install), core__0160 is taken down and up again (the upgrade), and the claim
 * writes and reads the column.
 *
 *   CINATRA_DB_INTEGRATION_TESTS=1 SUPABASE_DB_URL=<live> pnpm exec vitest run <this file>
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { artifactMaterializationLedgerSchemaQueries } from "@/lib/artifact-claim-schema";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import * as migration from "../../../../migrations/core/core__0160_artifact-materialization-member-key.mjs";

const { SCHEMA } = vi.hoisted(() => ({ SCHEMA: `x7341_key_${process.pid}_${Date.now()}` }));

vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
  postgresSchema: SCHEMA,
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

describe.skipIf(!HAS_REAL_DB)("artifact_materializations.member_key (real DB)", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query(`CREATE SCHEMA "${SCHEMA}"`);
    // The leaf's step-snapshot table hangs on agent_runs.
    await client.query(`CREATE TABLE "${SCHEMA}"."agent_runs" (id text PRIMARY KEY)`);
    for (const query of artifactMaterializationLedgerSchemaQueries(SCHEMA)) await client.query(query.text);
  });

  afterAll(async () => {
    await client?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => {});
    await client?.end().catch(() => {});
  });

  const column = async () =>
    (
      await client.query(
        `SELECT data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'artifact_materializations' AND column_name = 'member_key'`,
        [SCHEMA],
      )
    ).rows;

  async function migrate(step: typeof migration.up) {
    const statements: string[] = [];
    step({ sql: (text: string) => { statements.push(text); } } as unknown as Parameters<typeof migration.up>[0]);
    await client.query(`SET search_path TO "${SCHEMA}"`);
    for (const text of statements) await client.query(text);
    await client.query("RESET search_path");
  }

  it("keeps the key of the claim, on a fresh install and after the upgrade", async () => {
    const nullableText = [{ data_type: "text", is_nullable: "YES" }];
    expect(await column()).toEqual(nullableText);
    await migrate(migration.down);
    expect(await column()).toEqual([]);
    await migrate(migration.up);
    await migrate(migration.up);
    expect(await column()).toEqual(nullableText);

    const { claimMaterialization, buildFinalizeMaterializationQuery } = await import(
      "@/lib/artifacts/materialization-ledger"
    );
    const unkeyed = {
      orgId: "org-7341",
      runId: "run-7341",
      outputId: "file_list[0]",
      nodeId: "file_list",
      path: "materialize_tool" as const,
      extension: "@scope/pack",
      contentHash: "one-member",
    };
    const keyed = { ...unkeyed, memberKey: "first" };
    const claim = await claimMaterialization(keyed);
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") return;
    const stored = await client.query(
      `SELECT member_key FROM "${SCHEMA}"."artifact_materializations" WHERE id = $1`,
      [claim.ledgerId],
    );
    expect(stored.rows).toEqual([{ member_key: "first" }]);

    await expect(claimMaterialization(keyed)).resolves.toMatchObject({ kind: "claimed", ledgerId: claim.ledgerId });
    await expect(claimMaterialization(unkeyed)).rejects.toThrow("different member key");
    await expect(claimMaterialization({ ...keyed, memberKey: "second" })).rejects.toThrow("different member key");

    const finalize = buildFinalizeMaterializationQuery({
      ledgerId: claim.ledgerId,
      orgId: "org-7341",
      artifactId: "art-member",
      representationRevisionId: "rev-member",
    });
    await client.query(finalize.text, finalize.values);
    await expect(claimMaterialization(keyed)).resolves.toMatchObject({ kind: "finalized", artifactId: "art-member" });
    await expect(claimMaterialization(unkeyed)).rejects.toThrow("different member key");
  });
});
