/**
 * cinatra#7341: the key of a list member in its ledger column, against a real
 * Postgres. The ledger table is built by its own schema leaf (the fresh
 * install) and takes a claim with a key. core__0160 is then taken down, a row
 * is written without the column, and core__0160 is taken up again (the
 * upgrade): that row keeps its data and reads NULL, and the next claim with a
 * key is stored as on the fresh install.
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

  const claimOf = (runId: string) => ({
    orgId: "org-7341",
    runId,
    outputId: "file_list[0]",
    nodeId: "file_list",
    path: "materialize_tool" as const,
    extension: "@scope/pack",
    contentHash: "one-member",
  });
  const nullableText = [{ data_type: "text", is_nullable: "YES" }];

  const storedKeys = async (runId: string) =>
    (
      await client.query(`SELECT member_key FROM "${SCHEMA}"."artifact_materializations" WHERE run_id = $1`, [runId])
    ).rows;

  /** The first claim stores the key; a repeat, before and after the row is finalized, must name the same one. */
  async function claimsWithItsKey(runId: string) {
    const { claimMaterialization, buildFinalizeMaterializationQuery } = await import(
      "@/lib/artifacts/materialization-ledger"
    );
    const unkeyed = claimOf(runId);
    const keyed = { ...unkeyed, memberKey: "first" };
    const claim = await claimMaterialization(keyed);
    if (claim.kind !== "claimed") throw new Error(`the first claim of ${runId} is ${claim.kind}`);
    expect(await storedKeys(runId)).toEqual([{ member_key: "first" }]);

    await expect(claimMaterialization(keyed)).resolves.toMatchObject({ kind: "claimed", ledgerId: claim.ledgerId });
    await expect(claimMaterialization(unkeyed)).rejects.toThrow("different member key");
    await expect(claimMaterialization({ ...keyed, memberKey: "second" })).rejects.toThrow("different member key");

    const finalize = buildFinalizeMaterializationQuery({
      ledgerId: claim.ledgerId,
      orgId: "org-7341",
      artifactId: `art-${runId}`,
      representationRevisionId: `rev-${runId}`,
    });
    await client.query(finalize.text, finalize.values);
    await expect(claimMaterialization(keyed)).resolves.toMatchObject({ kind: "finalized", artifactId: `art-${runId}` });
    await expect(claimMaterialization(unkeyed)).rejects.toThrow("different member key");
    await expect(claimMaterialization({ ...keyed, memberKey: "second" })).rejects.toThrow("different member key");
    expect(await storedKeys(runId)).toEqual([{ member_key: "first" }]);
  }

  it("keeps the key of the claim on a fresh install", async () => {
    expect(await column()).toEqual(nullableText);
    await claimsWithItsKey("run-fresh");
  });

  it("the upgrade keeps an older row, which reads no key, and then keeps the key of the claim", async () => {
    await migrate(migration.down);
    expect(await column()).toEqual([]);

    const older = claimOf("run-older");
    await client.query(
      `INSERT INTO "${SCHEMA}"."artifact_materializations"
         (id, org_id, run_id, output_id, node_id, path, extension, content_hash, phase)
       VALUES ('older-row', $1, $2, $3, $4, $5, $6, $7, 'claimed')`,
      [older.orgId, older.runId, older.outputId, older.nodeId, older.path, older.extension, older.contentHash],
    );
    const readOlder = async () =>
      (await client.query(`SELECT * FROM "${SCHEMA}"."artifact_materializations" WHERE id = 'older-row'`)).rows;
    const [before] = await readOlder();

    await migrate(migration.up);
    await migrate(migration.up);
    expect(await column()).toEqual(nullableText);
    expect(await readOlder()).toEqual([{ ...before, member_key: null }]);

    const { claimMaterialization } = await import("@/lib/artifacts/materialization-ledger");
    await expect(claimMaterialization(older)).resolves.toMatchObject({ kind: "claimed", ledgerId: "older-row" });
    await expect(claimMaterialization({ ...older, memberKey: "first" })).rejects.toThrow("different member key");

    await claimsWithItsKey("run-upgraded");
  });
});
