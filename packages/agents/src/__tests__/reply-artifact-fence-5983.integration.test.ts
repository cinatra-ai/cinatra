/**
 * cinatra#5983, DB tier: the artifacts and the run folder of a sender's reply, through the product's own writers.
 *
 * A reply whose run no longer holds the sender's token stores NOTHING of an artifact (no ledger row, no resource, no
 * blob row, no artifact, no bytes on disk), and its default-road pickup leaves no receipt, so the source folder keeps
 * its ordinary retention. The run row's share lock is held for the whole write, so a stop cannot land between the
 * transaction that stores the bytes and the one that commits the artifact. The normal reply still writes everything,
 * and a file that failed on its own still leaves the receipt.
 *
 * DB-gated like reply-send-fence-5983.integration.test.ts: X5983_SEND_FENCE_REALDB=1 turns a missing database into an
 * error instead of a skip.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { z } from "zod";
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/database", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  const cfg = await import("@/lib/postgres-config");
  return {
    ...actual,
    readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
    writeMetadataValueToDatabase: () => {},
    getPostgresConnectionString: cfg.getPostgresConnectionString,
    postgresSchema: cfg.postgresSchema,
    ensurePostgresSchema: () => {},
  };
});
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: vi.fn(async () => undefined) }));

const TEST_SCHEMA = `cinatra_test_artifact_fence_5983_${process.pid}`;
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.X5983_SEND_FENCE_REALDB === "1" && !HAS_DB) {
  throw new Error("the #5983 artifact fence DB tier needs a live Postgres in SUPABASE_DB_URL; refusing to skip");
}
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-5983-artifact-fence";
const EXT = "@cinatra-ai/note-artifact";
const TYPE = "@cinatra-ai/note-artifact:note";
const TOKEN = "tok-a";

let admin: Client;
let blobRoot = "";
let runRoot = "";
let fence: typeof import("../run-send-fence");
let materializer: typeof import("@/lib/artifacts/run-artifact-materializer");
let pickup: typeof import("@/lib/artifacts/default-road-pickup");
let pickupRun: typeof import("@/lib/artifacts/default-road-pickup-run");
let folder: typeof import("@/lib/artifacts/run-folder");
let retention: typeof import("@/lib/artifacts/run-folder-retention");
let runPostgresQueriesSync: typeof import("@/lib/postgres-sync").runPostgresQueriesSync;

async function seedSendingRun(): Promise<string> {
  const id = `run-${randomUUID()}`;
  const template = `tpl-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${T("agent_templates")} (id, name, package_name, source_nl, compiled_plan, input_schema, approval_policy)
     VALUES ($1, $1, $1, '', '[]', '{}', '{}')`,
    [template],
  );
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, pause_generation,
       pause_claim_token, pause_claim_phase, pause_claim_expires_at, obo_ceiling)
     VALUES ($1, $2, $3, 'running', '{}', 'user-5983', 1, $4, 'sending', now() + interval '1 day', $5)`,
    [id, template, ORG, TOKEN, JSON.stringify([{ tier: "organization", id: ORG }])],
  );
  return id;
}

const STOP = `UPDATE ${T("agent_runs")} SET status = 'stopped', pause_claim_token = NULL, pause_claim_phase = NULL,
  pause_claim_expires_at = NULL WHERE id = $1`;

const STORED = ["artifact_materializations", "resource", "artifact_blobs", "representation", "objects"] as const;
async function stored(): Promise<Record<(typeof STORED)[number] | "files", number>> {
  const out = { files: filesUnder(blobRoot) } as Record<(typeof STORED)[number] | "files", number>;
  for (const table of STORED) {
    out[table] = Number((await admin.query(`SELECT count(*)::int AS n FROM ${T(table)}`)).rows[0].n);
  }
  return out;
}
const filesUnder = (root: string): number =>
  readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;

const doc = (seed: string) => `# ${seed}\n\n${`- a line about ${seed}\n`.repeat(120)}`;

const artifactInput = (runId: string, content: string) => ({
  runId,
  orgId: ORG,
  createdBy: null,
  outputId: "draft",
  nodeId: "end",
  path: "end_node_binding" as const,
  extension: EXT,
  title: "A draft",
  mime: "text/markdown",
  content,
  ownership: { ownerLevel: "organization", ownerId: ORG, visibility: "organization", projectId: null } as never,
  resolvedTarget: { objectTypeId: TYPE, acceptedFileMimeTypes: ["text/markdown"] },
  mimeDescription: "the binding resolved MIME",
  writeGuard: fence.sendFenceTx2Guard(runId, { token: TOKEN }),
});

async function stageFile(runId: string, relPath: string, content: string): Promise<void> {
  await folder.writeRunOutputFile({ orgId: ORG, runId, relPath, bytes: new TextEncoder().encode(content) });
}

/** The default road's file half through its production seams, with the reply's guard. */
async function pickUp(runId: string, over: Partial<import("@/lib/artifacts/default-road-pickup").DefaultRoadPickupDeps> = {}) {
  const files = await folder.listRunOutputFiles({ orgId: ORG, runId });
  return pickup.pickUpDefaultRoadOutputs(
    {
      runId,
      orgId: ORG,
      templateId: "tpl-5983",
      packageVersion: "1.0.0",
      createdBy: null,
      endNodeOutputs: null,
      boundOutputIds: [],
      declaredKindExtension: EXT,
      runFiles: files.map((f) => ({ relPath: f.relPath, byteLength: f.byteLength })),
    },
    {
      ...pickupRun.defaultRoadPickupDeps({
        orgId: ORG,
        runId,
        writeGuard: fence.sendFenceTx2Guard(runId, { token: TOKEN }),
      }),
      ladder: { modelRungEnabled: () => false },
      ...over,
    },
  );
}

/** What the retention sweep decides for this run's folder once the short grace period after a pickup is over. */
async function sweptAfterGrace(runId: string) {
  const { decisions } = await retention.sweepRunFolders({
    root: runRoot,
    now: new Date(Date.now() + retention.RUN_FOLDER_GRACE_MS + 60_000),
  });
  return decisions.find((d) => d.runId === runId);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  blobRoot = mkdtempSync(path.join(tmpdir(), "cin-5983-blobs-"));
  runRoot = mkdtempSync(path.join(tmpdir(), "cin-5983-runs-"));
  process.env.CINATRA_ARTIFACT_DATA_ROOT = blobRoot;
  process.env.CINATRA_RUN_DATA_ROOT = runRoot;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  const { agentRunPauseClaimSchemaQueries } = await import("@/lib/agent-run-created-at-schema");
  for (const s of agentRunPauseClaimSchemaQueries(TEST_SCHEMA)) await admin.query(s.text);
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  fence = await import("../run-send-fence");
  materializer = await import("@/lib/artifacts/run-artifact-materializer");
  pickup = await import("@/lib/artifacts/default-road-pickup");
  pickupRun = await import("@/lib/artifacts/default-road-pickup-run");
  folder = await import("@/lib/artifacts/run-folder");
  retention = await import("@/lib/artifacts/run-folder-retention");
  ({ runPostgresQueriesSync } = await import("@/lib/postgres-sync"));

  objectTypeRegistry._clearForTests();
  objectTypeRegistry.register(
    {
      type: TYPE,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["text/markdown", "text/plain"] } } },
      dispositions: { projection: "artifact-safe" },
    } as never,
    EXT,
  );
  await admin.query(
    `INSERT INTO ${T("artifact_type_claims")}
       (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
     VALUES ($1, $2, $3, 'dedicated', $4, '1.0.0', 'active', 1, '{"projection":"artifact-safe"}'::jsonb)`,
    [randomUUID(), `org:${ORG}`, TYPE, EXT],
  );
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  objectTypeRegistry._clearForTests();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  for (const root of [blobRoot, runRoot]) if (root) rmSync(root, { recursive: true, force: true });
  delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
  delete process.env.CINATRA_RUN_DATA_ROOT;
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#5983 the reply's artifacts and run folder are fenced (real database and disk)", () => {
  let runId = "";
  beforeEach(async () => {
    runId = await seedSendingRun();
  });

  it("the normal reply stores its artifact, and a second drive of it reuses it", async () => {
    const before = await stored();
    const first = await materializer.writeClaimedArtifact(artifactInput(runId, doc("normal")));
    expect(first).toMatchObject({ ok: true, deduped: false });
    const after = await stored();
    for (const key of [...STORED, "files" as const]) expect(after[key], key).toBe(before[key] + 1);
    expect(await materializer.writeClaimedArtifact(artifactInput(runId, doc("normal")))).toMatchObject({
      ok: true,
      deduped: true,
    });
    expect(await stored()).toEqual(after);
  });

  it("a late reply's artifact is refused before anything is stored: no ledger row, resource, blob, artifact or bytes", async () => {
    await admin.query(STOP, [runId]);
    const before = await stored();
    await expect(materializer.writeClaimedArtifact(artifactInput(runId, doc("late")))).rejects.toThrow(
      fence.SEND_FENCE_LOST_MARKER,
    );
    expect(await stored()).toEqual(before);
  });

  it("a stop cannot land between the stored bytes and the artifact: it waits for the whole write", async () => {
    let stopDuringWrite = "not tried";
    const written = await materializer.writeClaimedArtifact({
      ...artifactInput(runId, doc("raced")),
      // Called after the resource and blob are committed, before the artifact's own transaction opens.
      extraTx2Queries: () => {
        try {
          runPostgresQueriesSync({
            connectionString: DB_URL,
            transaction: true,
            queries: [{ text: "SET LOCAL lock_timeout = '300ms'" }, { text: STOP, values: [runId] }],
          });
          stopDuringWrite = "landed";
        } catch (err) {
          stopDuringWrite = String((err as Error).message);
        }
        return [];
      },
    });
    expect(stopDuringWrite).toMatch(/lock timeout/);
    expect(written).toMatchObject({ ok: true, deduped: false });
    // The write is over: the stop lands.
    expect((await admin.query(STOP, [runId])).rowCount).toBe(1);
  });

  it("the normal reply's pickup files the run folder and leaves the receipt", async () => {
    await stageFile(runId, "notes.md", doc("picked up"));
    expect((await pickUp(runId))[0]).toMatchObject({ ok: true, relPath: "notes.md" });
    expect((await folder.readRunFolderPickup(folder.runFolderPath(ORG, runId)))?.files).toBe(1);
    expect(await sweptAfterGrace(runId)).toMatchObject({ deleted: true, reason: "picked_up_past_grace" });
  });

  it("a late reply's pickup stores nothing and leaves no receipt, so the folder keeps its ordinary retention", async () => {
    await stageFile(runId, "notes.md", doc("late pickup"));
    await admin.query(STOP, [runId]);
    const before = await stored();
    expect((await pickUp(runId))[0]).toMatchObject({ ok: false, relPath: "notes.md" });
    expect(await stored()).toEqual(before);
    expect(await folder.readRunFolderPickup(folder.runFolderPath(ORG, runId))).toBeNull();
    expect(await sweptAfterGrace(runId)).toMatchObject({ deleted: false, reason: "not_picked_up" });
    expect(await folder.listRunOutputFiles({ orgId: ORG, runId })).toHaveLength(1);
  });

  it("a file that fails on its own still leaves the receipt", async () => {
    await stageFile(runId, "notes.md", doc("own failure"));
    const [outcome] = await pickUp(runId, { write: async () => { throw new Error("the store is unreachable"); } });
    expect(outcome).toMatchObject({ ok: false, error: "the store is unreachable" });
    expect((await folder.readRunFolderPickup(folder.runFolderPath(ORG, runId)))?.files).toBe(1);
  });
});
