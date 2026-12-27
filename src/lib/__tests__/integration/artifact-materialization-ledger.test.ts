/**
 * cinatra#923 — artifact-materialization idempotency ledger, REAL-SURFACE
 * integration test (no mocks on the DB path).
 *
 * Guarded by `describe.skipIf(!HAS_REAL_DB)` like
 * `artifact-blob-store-content-addressed.test.ts`: CI without a reachable
 * Postgres emits zero failures and zero noise. With a real
 * `SUPABASE_DB_URL` it drives:
 *
 *   1. the drizzle-store DDL against a fresh per-test schema (including the
 *      new `artifact_materializations` table + its 4-part unique index);
 *   2. claim → createSemanticArtifact with the tx-composed FINALIZE op →
 *      the finalize commits ATOMICALLY with the artifact write;
 *   3. a re-drive (duplicate claim on the same identity) returns the
 *      finalized refs instead of a fresh claim — never a second artifact;
 *   4. a crash-before-write drive (claim never finalized) is RE-USED by the
 *      next claim (same ledger id);
 *   5. the advisory WARN-phase lookup finds ONLY finalized
 *      `end_node_binding` rows (an `llm_emit` provenance row of the same
 *      run/extension/hash does not suppress);
 *   6. (cinatra#925) the `materialize_tool` path's node-id identity dedupes
 *      a retry to the finalized refs — the passthrough tool never
 *      double-writes.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/database", () => ({
  readChatThreadForClassifier: () => null,
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
  // producer-assertions resolves its DB surface through @/lib/database —
  // point it at the same real test DB/schema (its agent_runs lookup then
  // finds nothing for the fake run id and degrades fail-soft, which is the
  // posture this suite wants).
  ensurePostgresSchema: () => {},
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL ?? "",
  get postgresSchema() {
    return process.env.SUPABASE_SCHEMA ?? "public";
  },
}));

const TEST_SCHEMA = "cinatra_test_artifact_matln_923";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

const ORG = "org-int-923";
const RUN = "run-int-923";
const EXT = "@cinatra-ai/blog-post-artifact";
// Fixture artifact type (namespaced under EXT so the writer's definer/write-
// eligibility check passes) the REQUIRED-objectType writer validates against
// (epic #1785 wave A3).
const FIXTURE_OBJECT_TYPE = `${EXT}:body`;

async function* bytes(s: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(s);
}
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe.skipIf(!HAS_REAL_DB)("cinatra#923 materialization ledger (real DB)", () => {
  let client: Client;
  let artifactRoot: string;
  let priorSchemaEnv: string | undefined;
  let priorRootEnv: string | undefined;

  beforeAll(async () => {
    priorSchemaEnv = process.env.SUPABASE_SCHEMA;
    priorRootEnv = process.env.CINATRA_ARTIFACT_DATA_ROOT;
    process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
    artifactRoot = mkdtempSync(path.join(tmpdir(), "cin-923-int-"));
    process.env.CINATRA_ARTIFACT_DATA_ROOT = artifactRoot;

    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);

    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(TEST_SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    // Register the fixture artifact type the writer requires (epic #1785 wave A3).
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const { z: zfix } = await import("zod");
    objectTypeRegistry.register({
      type: FIXTURE_OBJECT_TYPE,
      category: "report",
      schema: zfix.record(zfix.string(), zfix.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["text/plain"] } } },
      dispositions: { projection: "artifact-safe" },
    });
  });

  afterAll(async () => {
    await client?.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
    await client?.end().catch(() => {});
    rmSync(artifactRoot, { recursive: true, force: true });
    delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
    if (priorSchemaEnv === undefined) delete process.env.SUPABASE_SCHEMA;
    else process.env.SUPABASE_SCHEMA = priorSchemaEnv;
    if (priorRootEnv === undefined) delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
    else process.env.CINATRA_ARTIFACT_DATA_ROOT = priorRootEnv;
  });

  const content = "cinatra#923 declarative payload";
  const contentHash = sha(content);
  let firstArtifactId = "";
  let firstRepresentationId = "";

  it("provisions artifact_materializations with the 4-part unique identity index", async () => {
    const res = await client.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'artifact_materializations'`,
      [TEST_SCHEMA],
    );
    const names = res.rows.map((r: { indexname: string }) => r.indexname);
    expect(names).toContain("artifact_materializations_identity_idx");
  });

  it("claim → write-with-finalize commits the artifact AND the finalized row atomically", async () => {
    const { claimMaterialization, buildFinalizeMaterializationQuery } = await import(
      "@/lib/artifacts/materialization-ledger"
    );
    const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");

    const claim = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "draft",
      nodeId: "endNode",
      path: "end_node_binding",
      extension: EXT,
      contentHash,
    });
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") return;

    const created = await createSemanticArtifact({
      orgId: ORG,
      createdBy: null,
      ownerLevel: "organization",
      ownerId: ORG,
      title: "923 declarative one",
      objectType: FIXTURE_OBJECT_TYPE,
      declaredMime: "text/plain",
      originKind: "agent_generated",
      skipFallbackClassification: true,
      // A run id with NO agent_runs row: the producer plan degrades to no
      // assertion (fail-soft) — the atomic-finalize path is what this test
      // pins, not producer resolution.
      createdByRunId: RUN,
      producerAssertionExtension: EXT,
      stream: bytes(content),
      additionalTx2Queries: (ids) => [
        buildFinalizeMaterializationQuery({
          ledgerId: claim.ledgerId,
          orgId: ORG,
          artifactId: ids.artifactId,
          representationRevisionId: ids.representationRevisionId,
        }),
      ],
    });
    firstArtifactId = created.artifactId;
    firstRepresentationId = created.representationRevisionId;

    const row = await client.query(
      `SELECT phase, artifact_id, representation_revision_id
         FROM "${TEST_SCHEMA}"."artifact_materializations" WHERE id = $1`,
      [claim.ledgerId],
    );
    expect(row.rows[0]).toEqual({
      phase: "finalized",
      artifact_id: created.artifactId,
      representation_revision_id: created.representationRevisionId,
    });
  });

  it("a re-drive on the same identity returns the finalized refs (no second artifact)", async () => {
    const { claimMaterialization } = await import("@/lib/artifacts/materialization-ledger");
    const again = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "draft",
      nodeId: "endNode",
      path: "end_node_binding",
      extension: EXT,
      contentHash,
    });
    expect(again).toEqual({
      kind: "finalized",
      artifactId: firstArtifactId,
      representationRevisionId: firstRepresentationId,
      // cinatra#1893: the finalized claim now surfaces the winning row's `path`
      // (the Q3 alias guard consumes it).
      path: "end_node_binding",
    });
  });

  it("the materialize_tool path (cinatra#925) prevents double-writes on the node-id identity", async () => {
    const { claimMaterialization, buildFinalizeMaterializationQuery } = await import(
      "@/lib/artifacts/materialization-ledger"
    );
    const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");

    const toolContent = "cinatra#925 mid-flow payload";
    const toolHash = sha(toolContent);
    // Ledger identity for the passthrough tool: output_id = the calling
    // ApiNode's id (path 'materialize_tool') — exactly what
    // materializeToolArtifact claims.
    const claim = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "persist_draft",
      nodeId: "persist_draft",
      path: "materialize_tool",
      extension: EXT,
      contentHash: toolHash,
    });
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") return;

    const created = await createSemanticArtifact({
      orgId: ORG,
      createdBy: null,
      ownerLevel: "organization",
      ownerId: ORG,
      title: "925 mid-flow one",
      objectType: FIXTURE_OBJECT_TYPE,
      declaredMime: "text/plain",
      originKind: "agent_generated",
      skipFallbackClassification: true,
      createdByRunId: RUN,
      producerAssertionExtension: EXT,
      stream: bytes(toolContent),
      additionalTx2Queries: (ids) => [
        buildFinalizeMaterializationQuery({
          ledgerId: claim.ledgerId,
          orgId: ORG,
          artifactId: ids.artifactId,
          representationRevisionId: ids.representationRevisionId,
        }),
      ],
    });

    // A run retry re-hitting the SAME node with the SAME bytes dedupes to
    // the finalized refs — no second artifact.
    const retry = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "persist_draft",
      nodeId: "persist_draft",
      path: "materialize_tool",
      extension: EXT,
      contentHash: toolHash,
    });
    expect(retry).toEqual({
      kind: "finalized",
      artifactId: created.artifactId,
      representationRevisionId: created.representationRevisionId,
      // cinatra#1893: the finalized claim now surfaces the winning row's `path`.
      path: "materialize_tool",
    });

    // The tool path's provenance column is recorded.
    const row = await client.query(
      `SELECT path, phase FROM "${TEST_SCHEMA}"."artifact_materializations" WHERE id = $1`,
      [claim.ledgerId],
    );
    expect(row.rows[0]).toEqual({ path: "materialize_tool", phase: "finalized" });
  });

  it("an unfinalized (crashed) claim is re-used by the next drive", async () => {
    const { claimMaterialization } = await import("@/lib/artifacts/materialization-ledger");
    const crashHash = sha("crashed drive");
    const first = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "other",
      nodeId: "endNode",
      path: "end_node_binding",
      extension: EXT,
      contentHash: crashHash,
    });
    expect(first.kind).toBe("claimed");
    const second = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "other",
      nodeId: "endNode",
      path: "end_node_binding",
      extension: EXT,
      contentHash: crashHash,
    });
    // Same ledger id — the claim is re-used. cinatra#1893: a RE-USED claim now
    // also carries the existing row's `path` (the fresh insert `first` carries
    // none — its path is this write's own), so compare the identity explicitly.
    expect(second.kind).toBe("claimed");
    if (second.kind !== "claimed" || first.kind !== "claimed") throw new Error("expected claimed");
    expect(second.ledgerId).toBe(first.ledgerId);
    expect(second.path).toBe("end_node_binding"); // the re-used row's path
  });

  it("the finalize guard ABORTS the loser's whole Tx2 (no second artifact) and the winner's refs are recoverable", async () => {
    const {
      claimMaterialization,
      buildFinalizeMaterializationQuery,
      isMaterializationFinalizeConflict,
      readFinalizedMaterialization,
    } = await import("@/lib/artifacts/materialization-ledger");
    const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");

    const raceHash = sha("concurrent double-drive bytes");
    const claim = await claimMaterialization({
      orgId: ORG,
      runId: RUN,
      outputId: "raced",
      nodeId: "endNode",
      path: "end_node_binding",
      extension: EXT,
      contentHash: raceHash,
    });
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") return;

    // Simulate the WINNER: finalize the claim out-of-band (as a concurrent
    // drive's committed Tx2 would).
    await client.query(
      `UPDATE "${TEST_SCHEMA}"."artifact_materializations"
          SET phase='finalized', artifact_id='art-winner', representation_revision_id='rep-winner'
        WHERE id = $1`,
      [claim.ledgerId],
    );

    const before = await client.query(
      `SELECT count(*)::int AS n FROM "${TEST_SCHEMA}"."objects" WHERE org_id = $1`,
      [ORG],
    );

    // The LOSER drives the write with the same (now-finalized) claim: the
    // guard must abort the WHOLE Tx2 — artifact rows included.
    let thrown: unknown = null;
    try {
      await createSemanticArtifact({
        orgId: ORG,
        createdBy: null,
        ownerLevel: "organization",
        ownerId: ORG,
        title: "923 loser drive",
        objectType: FIXTURE_OBJECT_TYPE,
        declaredMime: "text/plain",
        originKind: "agent_generated",
        skipFallbackClassification: true,
        stream: bytes("concurrent double-drive bytes"),
        additionalTx2Queries: (ids) => [
          buildFinalizeMaterializationQuery({
            ledgerId: claim.ledgerId,
            orgId: ORG,
            artifactId: ids.artifactId,
            representationRevisionId: ids.representationRevisionId,
          }),
        ],
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).not.toBeNull();
    expect(isMaterializationFinalizeConflict(thrown)).toBe(true);

    // No second artifact committed (objects count unchanged).
    const after = await client.query(
      `SELECT count(*)::int AS n FROM "${TEST_SCHEMA}"."objects" WHERE org_id = $1`,
      [ORG],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);

    // The winner's refs are recoverable through the loser's recovery read.
    expect(
      await readFinalizedMaterialization({ orgId: ORG, ledgerId: claim.ledgerId }),
    ).toEqual({ artifactId: "art-winner", representationRevisionId: "rep-winner" });

    // And the guard did NOT constant-fold: a still-claimed row finalizes
    // fine through the same query shape (the happy path in the first test
    // above already proved this; assert the raced row kept the winner's refs).
    const row = await client.query(
      `SELECT artifact_id FROM "${TEST_SCHEMA}"."artifact_materializations" WHERE id = $1`,
      [claim.ledgerId],
    );
    expect(row.rows[0].artifact_id).toBe("art-winner");
  });

  it("advisory lookup finds ONLY finalized end_node_binding rows", async () => {
    const {
      findFinalizedDeclarativeMaterialization,
      recordLlmEmitMaterialization,
    } = await import("@/lib/artifacts/materialization-ledger");

    const hit = await findFinalizedDeclarativeMaterialization({
      orgId: ORG,
      runId: RUN,
      extension: EXT,
      contentHash,
    });
    expect(hit).toEqual({
      artifactId: firstArtifactId,
      representationRevisionId: firstRepresentationId,
    });

    // Wrong org / other run / other hash → null.
    expect(
      await findFinalizedDeclarativeMaterialization({
        orgId: "org-other",
        runId: RUN,
        extension: EXT,
        contentHash,
      }),
    ).toBeNull();
    expect(
      await findFinalizedDeclarativeMaterialization({
        orgId: ORG,
        runId: RUN,
        extension: EXT,
        contentHash: sha("different bytes"),
      }),
    ).toBeNull();

    // An llm_emit provenance row of a DIFFERENT run/hash never suppresses:
    // record one and prove the declarative lookup ignores llm_emit paths.
    const emitHash = sha("emit-only bytes");
    await recordLlmEmitMaterialization({
      orgId: ORG,
      runId: RUN,
      authoringStepId: "step-1",
      extension: EXT,
      contentHash: emitHash,
      artifactId: "art-emit",
      representationRevisionId: "rep-emit",
    });
    expect(
      await findFinalizedDeclarativeMaterialization({
        orgId: ORG,
        runId: RUN,
        extension: EXT,
        contentHash: emitHash,
      }),
    ).toBeNull();
  });

  it("keeps the member key of a list filing in its column, after the upgrade and on a fresh install (cinatra#7341)", async () => {
    const { claimMaterialization, buildFinalizeMaterializationQuery } = await import(
      "@/lib/artifacts/materialization-ledger"
    );
    const migration = await import("../../../../migrations/core/core__0160_artifact-materialization-member-key.mjs");
    const column = async () =>
      (
        await client.query(
          `SELECT data_type, is_nullable FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = 'artifact_materializations' AND column_name = 'member_key'`,
          [TEST_SCHEMA],
        )
      ).rows;
    const migrate = async (step: typeof migration.up) => {
      const statements: string[] = [];
      step({ sql: (text: string) => { statements.push(text); } } as unknown as Parameters<typeof migration.up>[0]);
      await client.query(`SET search_path TO "${TEST_SCHEMA}"`);
      for (const text of statements) await client.query(text);
      await client.query("RESET search_path");
    };
    const nullableText = [{ data_type: "text", is_nullable: "YES" }];
    // The fresh install, then the upgrade path: down, up, and up again.
    expect(await column()).toEqual(nullableText);
    await migrate(migration.down);
    expect(await column()).toEqual([]);
    await migrate(migration.up);
    await migrate(migration.up);
    expect(await column()).toEqual(nullableText);

    const unkeyed = {
      orgId: ORG,
      runId: RUN,
      outputId: "file_list[0]",
      nodeId: "file_list",
      path: "materialize_tool" as const,
      extension: EXT,
      contentHash: sha("one member"),
    };
    const keyed = { ...unkeyed, memberKey: "first" };
    const claim = await claimMaterialization(keyed);
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") return;
    const stored = await client.query(
      `SELECT member_key FROM "${TEST_SCHEMA}"."artifact_materializations" WHERE id = $1`,
      [claim.ledgerId],
    );
    expect(stored.rows).toEqual([{ member_key: "first" }]);

    await expect(claimMaterialization(keyed)).resolves.toMatchObject({ kind: "claimed", ledgerId: claim.ledgerId });
    await expect(claimMaterialization(unkeyed)).rejects.toThrow("different member key");
    await expect(claimMaterialization({ ...keyed, memberKey: "second" })).rejects.toThrow("different member key");

    const finalize = buildFinalizeMaterializationQuery({
      ledgerId: claim.ledgerId,
      orgId: ORG,
      artifactId: "art-member",
      representationRevisionId: "rev-member",
    });
    await client.query(finalize.text, finalize.values);
    await expect(claimMaterialization(keyed)).resolves.toMatchObject({ kind: "finalized", artifactId: "art-member" });
    await expect(claimMaterialization(unkeyed)).rejects.toThrow("different member key");
  });
});
