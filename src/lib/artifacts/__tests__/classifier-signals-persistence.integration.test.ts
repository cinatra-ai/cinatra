/**
 * cinatra#1890 (epic #1883 A2) — classifier-signals persistence ROUND-TRIP,
 * REAL-DB integration proof. This is the server half of the end-to-end seam the
 * client now drives: a chat-thread handle flowing into an upload composes chat
 * context into `representation.classifier_signals` and persists it.
 *
 * The only stub is the tenant-safe chat reader (`readChatThreadForClassifier`,
 * separately tenant-tested) — every write hits the real DDL + constraints. The
 * harness mirrors the #926 blob-store integration suite: fresh per-file schema
 * from the canonical DDL, temp blob root, dynamic imports after the env is set.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const SEEDED_THREAD = {
  threadId: "thread-a2-1890",
  messages: [
    { role: "user" as const, content: "here is the quarterly revenue export" },
    { role: "assistant" as const, content: "thanks — I'll file it" },
  ],
};

// Stub ONLY the chat reader (returns the seeded thread for the seeded id/actor);
// the metadata helpers fall back to the env-set blob root.
vi.mock("@/lib/database", () => ({
  readChatThreadForClassifier: (args: { threadId: string }) =>
    args.threadId === SEEDED_THREAD.threadId ? SEEDED_THREAD : null,
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
}));

const TEST_SCHEMA = "cinatra_test_classifier_signals_1890";
const FIXTURE_OBJECT_TYPE = "@cinatra-ai/test-fixture-artifact:doc";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const ORG = "org-a2-1890";
const ACTOR = "user-a2-1890";

async function* bytes(s: string): AsyncIterable<Uint8Array> {
  yield new TextEncoder().encode(s);
}

describe.skipIf(!HAS_REAL_DB)("cinatra#1890 classifier-signals persistence (real DB)", () => {
  let client: Client;
  let artifactRoot: string;
  let priorSchemaEnv: string | undefined;
  let priorRootEnv: string | undefined;

  beforeAll(async () => {
    priorSchemaEnv = process.env.SUPABASE_SCHEMA;
    priorRootEnv = process.env.CINATRA_ARTIFACT_DATA_ROOT;
    process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
    artifactRoot = mkdtempSync(path.join(tmpdir(), "cin-1890-int-"));
    process.env.CINATRA_ARTIFACT_DATA_ROOT = artifactRoot;

    client = new Client({ connectionString: DB_URL });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);

    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(client, buildCreateStoreSchemaQueries(TEST_SCHEMA));
    (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

    await client.query(
      `INSERT INTO "${TEST_SCHEMA}"."assistant_threads" (id, owner_user_id, org_id) VALUES ($1, $2, $3)`,
      [SEEDED_THREAD.threadId, ACTOR, ORG],
    );

    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const { z } = await import("zod");
    objectTypeRegistry.register({
      type: FIXTURE_OBJECT_TYPE,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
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

  async function readSignals(representationRevisionId: string): Promise<Record<string, unknown> | null> {
    const row = await client.query(
      `SELECT classifier_signals FROM "${TEST_SCHEMA}"."representation" WHERE id = $1`,
      [representationRevisionId],
    );
    return (row.rows[0]?.classifier_signals as Record<string, unknown> | null) ?? null;
  }

  it("persists chat context + upload signals when a thread handle is supplied", async () => {
    const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");
    const res = await createSemanticArtifact({
      orgId: ORG,
      createdBy: ACTOR,
      ownerLevel: "organization",
      ownerId: ORG,
      title: "quarterly-revenue.txt",
      objectType: FIXTURE_OBJECT_TYPE,
      declaredMime: "text/plain",
      originKind: "upload",
      skipFallbackClassification: true,
      chatContextSource: { threadId: SEEDED_THREAD.threadId },
      stream: bytes("revenue rows"),
    });

    const signals = await readSignals(res.representationRevisionId);
    expect(signals).not.toBeNull();
    // Chat context captured from the seeded thread.
    const chatContext = signals?.chatContext as
      | { threadId: string; messages: Array<{ role: string; content: string }> }
      | undefined;
    expect(chatContext?.threadId).toBe(SEEDED_THREAD.threadId);
    expect(chatContext?.messages).toHaveLength(2);
    expect(chatContext?.messages?.[0]?.content).toContain("quarterly revenue");
    // Upload-side signals composed from authoritative values.
    const upload = signals?.upload as { originKind?: string; declaredMime?: string } | undefined;
    expect(upload?.originKind).toBe("upload");
    expect(upload?.declaredMime).toBe("text/plain");
  });

  async function checkConcurrentChange(
    threadId: string,
    projectId: string | null,
    change: () => Promise<unknown>,
  ) {
    const { withArtifactPlacement } = await import("../upload-place");
    const { buildObjectsWithOutboxQuery } = await import("@/lib/objects-store");
    await client.query(
      `INSERT INTO "${TEST_SCHEMA}"."assistant_threads" (id, owner_user_id, org_id, project_id)
       VALUES ($1, $2, $3, $4)`, [threadId, ACTOR, ORG, projectId],
    );
    await client.query("SET lock_timeout = '1s'");
    try {
      await withArtifactPlacement(
        { orgId: ORG, createdBy: ACTOR, chatContextSource: { threadId } },
        { ownerLevel: "user", ownerId: ACTOR, visibility: "private", projectId: null },
        async (place, writer) => {
          expect(place.owner.projectId).toBe(projectId);
          const insert = (id: string) => writer.query(buildObjectsWithOutboxQuery(TEST_SCHEMA, "insert", {
            id, ...place.owner, type: FIXTURE_OBJECT_TYPE, dataJson: "{}", source: "route",
            createdBy: ACTOR, orgId: ORG,
          }, place.guard));
          await client.query(
            `UPDATE "${TEST_SCHEMA}"."assistant_threads" SET updated_at = now() WHERE id = $1`, [threadId],
          );
          expect((await insert(`before-${threadId}`)).rowCount).toBe(1);
          await change();
          expect((await insert(`after-${threadId}`)).rowCount).toBe(0);
        },
      );
    } finally {
      await client.query("RESET lock_timeout");
    }
  }

  it("allows activity during upload and checks the project at insertion", async () => {
    await checkConcurrentChange("moving-thread", null, () => client.query(
      `UPDATE "${TEST_SCHEMA}"."assistant_threads" SET project_id = 'p' WHERE id = 'moving-thread'`,
    ));
  });

  it("checks project ownership again at insertion", async () => {
    await client.query(
      `INSERT INTO "${TEST_SCHEMA}"."projects" (id, name, slug, owner_level, owner_id, organization_id)
       VALUES ('owned', 'Owned', 'owned', 'user', $1, $2)`, [ACTOR, ORG],
    );
    await checkConcurrentChange("owned-chat", "owned", () => client.query(
      `UPDATE "${TEST_SCHEMA}"."projects" SET owner_id = 'other' WHERE id = 'owned'`,
    ));
  });

  it("uses private ownership for an unavailable team", async () => {
    const { createSemanticArtifact } = await import("../artifact-creation");
    await client.query(
      `INSERT INTO "${TEST_SCHEMA}"."assistant_threads" (id, team_id, project_id)
       VALUES ('other-chat', 'unavailable-team', 'unavailable-project')`,
    );
    for (const threadId of ["other-chat", "absent-chat"]) {
      const result = await createSemanticArtifact({
        orgId: ORG, createdBy: ACTOR, ownerLevel: "user", ownerId: ACTOR, objectType: FIXTURE_OBJECT_TYPE,
        declaredMime: "text/plain", skipFallbackClassification: true, chatContextSource: { threadId },
        stream: bytes("private bytes"),
      });
      const { rows } = await client.query(
        `SELECT owner_level, owner_id, visibility, project_id FROM "${TEST_SCHEMA}"."objects" WHERE id = $1`,
        [result.artifactId],
      );
      expect(rows).toEqual([{ owner_level: "user", owner_id: ACTOR, visibility: "private", project_id: null }]);
      expect((await readSignals(result.representationRevisionId))?.chatContext).toBeUndefined();
    }
  });

  it("persists upload signals but NO chatContext when no thread handle is supplied", async () => {
    const { createSemanticArtifact } = await import("@/lib/artifacts/artifact-creation");
    const res = await createSemanticArtifact({
      orgId: ORG,
      createdBy: ACTOR,
      ownerLevel: "organization",
      ownerId: ORG,
      title: "no-thread.txt",
      objectType: FIXTURE_OBJECT_TYPE,
      declaredMime: "text/plain",
      originKind: "upload",
      skipFallbackClassification: true,
      stream: bytes("orphan bytes"),
    });
    const signals = await readSignals(res.representationRevisionId);
    expect(signals).not.toBeNull();
    expect(signals?.chatContext).toBeUndefined();
    expect((signals?.upload as { originKind?: string })?.originKind).toBe("upload");
    // cinatra#1891 scope 3: a plain upload has NO producing run, so the composed
    // signals carry no `produces` (the producer-plan reorder must not fabricate
    // one). The positive produces path is exercised by the agent-emit
    // materializer + the matcher prompt-render unit test.
    expect(signals?.produces).toBeUndefined();
  });
});
