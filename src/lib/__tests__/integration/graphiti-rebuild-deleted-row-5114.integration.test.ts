/**
 * cinatra#5114: a rebuild of the knowledge graph settles the open jobs of the rows that
 * it replays. It replays no deleted row, so it leaves every job of one open. The rows are
 * written by the real writer, and the real driver runs against a real Postgres; only the
 * graph is a stand-in.
 *
 *   SUPABASE_DB_URL=<live> pnpm test:lifecycle-c-w4-object-backed
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Client } from "pg";
import { connect, createTestSchema, dropSchema } from "./_fixture";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const database = vi.hoisted(() => ({ schema: "" }));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
  get postgresSchema() {
    return database.schema;
  },
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/objects/graphiti-client", async (original) => ({
  ...(await original<object>()),
  clearGraph: async () => undefined,
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const ORG = "org-5114";
const LANE = `cinatra-org-${ORG}`;

describe.skipIf(!HAS_REAL_DB)("a rebuild and the jobs of deleted rows (real DB)", () => {
  let client: Client;

  beforeAll(async () => {
    client = await connect();
    database.schema = await createTestSchema(client);
  });

  afterAll(async () => {
    if (database.schema) await dropSchema(client, database.schema);
    await client?.end().catch(() => {});
  });

  const outbox = () => `"${database.schema}"."graphiti_projection_outbox"`;
  const jobsOf = async (id: string) =>
    (
      await client.query(
        `SELECT operation, object_version AS version, status, projection_epoch AS epoch FROM ${outbox()}
          WHERE object_id = $1 ORDER BY object_version, projection_epoch NULLS FIRST`,
        [id],
      )
    ).rows;
  /** The worker has carried out every job of the row so far. */
  const settle = (id: string) => client.query(`UPDATE ${outbox()} SET status = 'done' WHERE object_id = $1`, [id]);

  it("leaves the open jobs of a deleted row, and replays a living row", async () => {
    const { softDeleteObject, upsertObjectAndEnqueue } = await import("@/lib/objects-store");
    const { driveGraphitiRebuild, openRollbackRebuild } = await import("@cinatra-ai/objects/graphiti-rebuild");
    const write = (id: string, text: string) =>
      upsertObjectAndEnqueue({
        upsertInput: { id, type: "@cinatra-ai/test:plain", data: { text }, orgId: ORG, source: "agent" },
        operation: "upsert",
      } as Parameters<typeof upsertObjectAndEnqueue>[0]);

    write("living", "one");
    write("deleted", "one");
    await settle("deleted");
    softDeleteObject("deleted", { orgId: ORG });
    // Its removal is over; then the row is changed and stays deleted.
    write("changed-after", "one");
    softDeleteObject("changed-after", { orgId: ORG });
    await settle("changed-after");
    write("changed-after", "two");
    const row = await client.query(`SELECT version, deleted_at FROM "${database.schema}"."objects" WHERE id = 'changed-after'`);
    expect(row.rows).toEqual([{ version: 3, deleted_at: expect.any(Date) }]);

    const { toEpoch } = openRollbackRebuild({ groupId: LANE });
    const phase = async () =>
      (await client.query(`SELECT phase FROM "${database.schema}"."graphiti_rebuild_journal" WHERE group_id = $1`, [LANE])).rows[0].phase;
    for (let round = 0; round < 5 && (await phase()) !== "verifying"; round++) {
      expect(await driveGraphitiRebuild()).toMatchObject({ errored: 0 });
    }
    expect(await phase()).toBe("verifying");

    expect(await jobsOf("living")).toEqual([
      { operation: "upsert", version: 1, status: "done", epoch: null },
      { operation: "upsert", version: 1, status: "pending", epoch: toEpoch },
    ]);
    expect(await jobsOf("deleted")).toEqual([
      { operation: "upsert", version: 1, status: "done", epoch: null },
      { operation: "delete", version: 2, status: "pending", epoch: null },
    ]);
    expect(await jobsOf("changed-after")).toEqual([
      { operation: "upsert", version: 1, status: "done", epoch: null },
      { operation: "delete", version: 2, status: "done", epoch: null },
      { operation: "upsert", version: 3, status: "pending", epoch: null },
    ]);
  });
});
