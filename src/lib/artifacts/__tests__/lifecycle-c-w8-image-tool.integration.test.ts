/**
 * cinatra#3032 (epic #3023, lifecycle-c W8) — THE IMAGE TOOL, against a REAL
 * Postgres and a REAL disk.
 *
 * These are acceptance items 1, 2 and 6, and only a database and a filesystem
 * together can prove them:
 *
 *   1. "A fixture agent makes a picture filed under its declared extension with
 *      its data." — a real objects row of the extension's OWN declared type,
 *      carrying the data the caller named, validated against that type's real
 *      schema; real bytes on disk that are the bytes the provider produced; a
 *      real finalized ledger row carrying the prompt, the provider and the
 *      model of that write.
 *   2. "A regeneration appends a revision to the same picture." — against the
 *      REAL unique index on (organisation, artifact, revision): the same
 *      artifact id gains revision 2, the projection follows it, the second
 *      write's own ledger row carries the SECOND prompt, and a base another
 *      write has already built on is refused.
 *   6. "Every mutation above is proved on the real surface, never on a stub."
 *
 * NOT A STUB ANYWHERE THAT MATTERS. The write, the ledger, the compare-and-set,
 * the type resolution, the schema validation, the ownership derivation and the
 * blob store are all the production ones. TWO seams are supplied, for the same
 * reasons the sibling suites supply them: the run package's registry read (a
 * Verdaccio round trip is not what these items are about), and the image
 * provider itself — a real provider call would prove a provider, not this road,
 * and this host holds no provider credential by design.
 *
 * ISOLATION (the #1868 / #3026 / #3030 pattern): a fresh schema per file from
 * the CANONICAL `buildCreateStoreSchemaQueries` DDL; the artifact blob root is a
 * temp dir; every app module is dynamically imported in `beforeAll` after the
 * env is set, because `postgresSchema` is a module-load const.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolve as resolvePath } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { z } from "zod";
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { registerArtifactExtensionDir } from "@cinatra-ai/objects/register-artifact-extensions";
import { serializeArtifactBindingDeclaration } from "@cinatra-ai/agents/artifact-binding";
import { materializeSuppliedPackageToStore } from "@/lib/extension-package-store";
import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

import { vi } from "vitest";

// PARTIAL mock, the #3030 posture: only the schema/connection the throwaway
// schema needs and the metadata reads the data root consults are substituted;
// everything else in the write path stays real.
vi.mock("@/lib/database", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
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
// This suite registers the exact types it needs directly; the app-boot registrar
// must not clobber them.
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
// The meaning matcher is a post-commit best-effort enqueue onto a queue this
// tier does not run; a filed picture must not depend on it either way.
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({
  enqueueArtifactMatchRun: async () => {},
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

// THE LOUD FAILURE AT MODULE SCOPE (the #3030 rule): a tier whose only failure
// mode is "skipped" reports success by doing nothing.
if (process.env.CINATRA_LIFECYCLE_C_W8_REALDB === "1" && !HAS_REAL_DB) {
  throw new Error(
    "this tier exists to run against a real Postgres, and it was asked to run: " +
      "set SUPABASE_DB_URL to a scratch database. It builds and drops its own " +
      "schema, so any throwaway database will do.",
  );
}

const TEST_SCHEMA = "cinatra_test_w8_image_tool_3032";
const ORG = "org-3032";
const TEMPLATE = "tpl-3032";

/** The fixture agent's declared picture kind, and its own declared type. */
const PICTURE_EXT = "@cinatra-ai/picture-artifact";
const PICTURE_TYPE = "@cinatra-ai/picture-artifact:picture";
/** A SECOND declared kind, so "its declared extension" is a choice the call
 *  makes and not the only option available. */
const NOTE_EXT = "@cinatra-ai/note-artifact";
const NOTE_TYPE = "@cinatra-ai/note-artifact:note";

/**
 * THE REAL IMAGE TYPE (cinatra#3033, closing reading): the required-lock pin
 * image-artifact 52d9265c (cinatra-required-extensions.lock.json) declares
 * `@cinatra-ai/image-artifact:image`. The suite registers it from the pinned
 * pack's own manifest on disk, through the same bridge the app boots with, so
 * the schema, the accepted forms and the dispositions are the pack's, not a
 * copy written here.
 */
const IMAGE_EXT = "@cinatra-ai/image-artifact";
const IMAGE_TYPE = "@cinatra-ai/image-artifact:image";
const REPO_ROOT = resolvePath(__dirname, "..", "..", "..", "..");

/** Two real 1x1 PNGs — different bytes, so a regeneration is a different
 *  picture and not a de-duplicated re-drive of the first. */
const PNG_RED =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const PNG_BLUE =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";

let uniq = 0;
const nextId = (p: string) => `${p}-${Date.now()}-${uniq++}`;

let BLOB_ROOT = "";

let runPostgresQueriesAsync: typeof import("@/lib/postgres-async").runPostgresQueriesAsync;
let getPostgresConnectionString: typeof import("@/lib/postgres-config").getPostgresConnectionString;
let tool: typeof import("@/lib/artifact-image-tool");

const S = () => TEST_SCHEMA;

async function sql(text: string, values: unknown[] = []) {
  const [res] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text, values }],
  });
  return res;
}

/** An ACTIVE dedicated claim over `type` for the org — what makes the
 *  extension's declared type an artifact-safe target for this organisation. */
async function seedClaim(type: string, ext: string) {
  await sql(
    `INSERT INTO "${S()}"."artifact_type_claims"
       (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
     VALUES ($1, $2, $3, 'dedicated', $4, '1.0.0', 'active', 1, $5::jsonb)`,
    [nextId("claim"), `org:${ORG}`, type, ext, JSON.stringify({ projection: "artifact-safe" })],
  );
}

/**
 * The picture type's REAL schema: it declares fields of its own — the post the
 * picture belongs to and its placement on that post — so "with its data" is a
 * fact the type enforces, not a field this suite asserts about itself. The note
 * type declares none, so the two together prove the typed data is checked
 * against the type the call resolves to.
 */
function registerPictureType() {
  objectTypeRegistry.register(
    {
      type: PICTURE_TYPE,
      category: "report",
      schema: z.object({
        post: z.string().min(1),
        placement: z.enum(["featured", "body"]),
      }),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["image/png"] } } },
      dispositions: { projection: "artifact-safe" },
    } as never,
    PICTURE_EXT,
  );
}

function registerNoteType() {
  objectTypeRegistry.register(
    {
      type: NOTE_TYPE,
      category: "report",
      schema: z.record(z.string(), z.unknown()),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
      dispositions: { projection: "artifact-safe" },
    } as never,
    NOTE_EXT,
  );
}

/** The provider seam: a named provider that answers with the picture asked of
 *  it, and records every prompt it was given. */
function providerServing(images: string[]) {
  const prompts: string[] = [];
  let n = 0;
  return {
    prompts,
    deps: (over: Partial<import("@/lib/artifact-image-tool").ArtifactImageToolDeps> = {}) => ({
      ...tool.artifactImageToolDeps(),
      resolveImageProvider: async () => ({
        provider: "test-image-provider",
        generateImage: async (call: { prompt: string }) => {
          prompts.push(call.prompt);
          const data = images[Math.min(n, images.length - 1)];
          n += 1;
          return { imageData: data, mimeType: "image/png", model: "test-image-model-1" };
        },
      }),
      // The run package's declared production, in the shape the registry loader
      // returns it.
      // One reading supplies both write facts (cinatra#3035): the fixture
      // package marks no review gate, so no registry is read for it.
      loadWriteFacts: async () => ({
        producesRefs: [
          { extension: PICTURE_EXT, objectTypeId: PICTURE_TYPE },
          { extension: NOTE_EXT, objectTypeId: NOTE_TYPE },
        ],
        reviewed: false,
      }),
      ...over,
    }),
  };
}

async function seedRun(runId: string) {
  await sql(
    `INSERT INTO "${S()}"."agent_runs" (id, template_id, org_id, run_by, status, input_params, obo_ceiling)
       VALUES ($1, $2, $3, $4, 'running', '{}', $5)`,
    [runId, TEMPLATE, ORG, "user-3032", JSON.stringify([{ tier: "organization", id: ORG }])],
  );
}

async function ledgerRow(runId: string, outputId: string) {
  const res = await sql(
    `SELECT path, extension, phase, artifact_id, representation_revision_id,
            image_prompt, image_provider, image_model
       FROM "${S()}"."artifact_materializations" WHERE run_id=$1 AND output_id=$2`,
    [runId, outputId],
  );
  return (res.rows[0] ?? null) as null | {
    path: string;
    extension: string;
    phase: string;
    artifact_id: string;
    representation_revision_id: string;
    image_prompt: string | null;
    image_provider: string | null;
    image_model: string | null;
  };
}

async function objectRow(artifactId: string) {
  const res = await sql(
    `SELECT type, data FROM "${S()}"."objects" WHERE id=$1 AND org_id=$2`,
    [artifactId, ORG],
  );
  return (res.rows[0] ?? null) as null | { type: string; data: Record<string, unknown> };
}

async function artifactBytes(artifactId: string, revision?: number): Promise<Buffer> {
  const res = await sql(
    `SELECT b.storage_key FROM "${S()}"."representation" r
       JOIN "${S()}"."resource" res ON res.id = r.resource_id AND res.org_id = r.org_id
       JOIN "${S()}"."artifact_blobs" b ON b.storage_key = res.metadata->>'storageKey'
      WHERE r.org_id=$1 AND r.artifact_id=$2
        ${revision === undefined ? "" : "AND r.revision = " + String(revision)}
      ORDER BY r.revision DESC LIMIT 1`,
    [ORG, artifactId],
  );
  const key = res.rows[0]?.storage_key as string | undefined;
  if (!key) return Buffer.alloc(0);
  return await fsp.readFile(path.join(BLOB_ROOT, key));
}

async function revisionCount(artifactId: string): Promise<number> {
  const res = await sql(
    `SELECT count(*)::int AS n FROM "${S()}"."representation" WHERE org_id=$1 AND artifact_id=$2`,
    [ORG, artifactId],
  );
  return Number((res.rows[0] as { n: number }).n);
}

beforeAll(async () => {
  if (!HAS_REAL_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  BLOB_ROOT = mkdtempSync(path.join(tmpdir(), "cin-3032-blobs-"));
  process.env.CINATRA_ARTIFACT_DATA_ROOT = BLOB_ROOT;

  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await client.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await client.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized =
    true;

  ({ runPostgresQueriesAsync } = await import("@/lib/postgres-async"));
  ({ getPostgresConnectionString } = await import("@/lib/postgres-config"));
  tool = await import("@/lib/artifact-image-tool");

  objectTypeRegistry._clearForTests();
  registerPictureType();
  registerNoteType();
  const imagePackRegistered = registerArtifactExtensionDir(
    resolvePath(REPO_ROOT, "extensions/cinatra-ai/image-artifact"),
  );
  if (!imagePackRegistered || !objectTypeRegistry.resolve(IMAGE_TYPE)) {
    throw new Error(
      "the pinned image-artifact pack did not register " +
        IMAGE_TYPE +
        ": sync the pinned extensions (scripts/ci/sync-dev-extensions.mjs --pinned) before this tier",
    );
  }
  await seedClaim(PICTURE_TYPE, PICTURE_EXT);
  await seedClaim(IMAGE_TYPE, IMAGE_EXT);
  await seedClaim(NOTE_TYPE, NOTE_EXT);
  await sql(
    `INSERT INTO "${S()}"."agent_templates"
       (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, status,
        package_name, package_version, owner_level, owner_id)
     VALUES ($1, $2, 'w8 picture fixture', 'n/a', '{}', '{}', 'auto', 'active',
             $3, '1.0.0', 'organization', $2)`,
    [TEMPLATE, ORG, "@cinatra-ai/picture-fixture-agent"],
  );
});

afterAll(async () => {
  if (!HAS_REAL_DB) return;
  objectTypeRegistry._clearForTests();
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
  await client.end().catch(() => {});
  if (BLOB_ROOT) rmSync(BLOB_ROOT, { recursive: true, force: true });
  delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean })
    .__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_REAL_DB)(
  "acceptance item 1 — a fixture agent makes a picture filed under its declared extension with its data",
  () => {
    it("files the picture as the extension's own declared type, carrying its data, with the prompt, the provider and the model on the ledger row", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const provider = providerServing([PNG_RED]);

      const outcome = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "picture-node",
          extension: PICTURE_EXT,
          title: "The lighthouse",
          prompt: "a lighthouse at dusk",
          data: { post: "post-artifact-1", placement: "featured" },
        },
        provider.deps(),
      );

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error(outcome.error);
      expect(outcome.revision).toBe(1);
      expect(outcome.provider).toBe("test-image-provider");
      expect(outcome.model).toBe("test-image-model-1");
      expect(outcome.mime).toBe("image/png");
      expect(provider.prompts).toEqual(["a lighthouse at dusk"]);

      // FILED UNDER ITS DECLARED EXTENSION: the row is the picture extension's
      // own declared type, not the other declared kind and not a fallback.
      const row = await objectRow(outcome.artifactId);
      expect(row?.type).toBe(PICTURE_TYPE);
      // WITH ITS DATA: the fields the caller named are on the object, beside the
      // envelope the writer owns.
      expect(row?.data.post).toBe("post-artifact-1");
      expect(row?.data.placement).toBe("featured");
      expect(row?.data.mime).toBe("image/png");
      expect(row?.data.latestRepresentationRevisionId).toBe(
        outcome.representationRevisionId,
      );

      // The bytes on disk are the bytes the provider produced.
      expect((await artifactBytes(outcome.artifactId)).toString("base64")).toBe(PNG_RED);

      // ONE WRITE WITH A LEDGER ROW, carrying what made the picture.
      const ledger = await ledgerRow(runId, "picture-node");
      expect(ledger?.path).toBe("materialize_tool");
      expect(ledger?.phase).toBe("finalized");
      expect(ledger?.extension).toBe(PICTURE_EXT);
      expect(ledger?.artifact_id).toBe(outcome.artifactId);
      expect(ledger?.image_prompt).toBe("a lighthouse at dusk");
      expect(ledger?.image_provider).toBe("test-image-provider");
      expect(ledger?.image_model).toBe("test-image-model-1");
    });

    it("refuses data the picture type's own schema rejects, and writes nothing", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const provider = providerServing([PNG_RED]);

      const outcome = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "picture-node",
          extension: PICTURE_EXT,
          title: "The lighthouse",
          prompt: "a lighthouse at dusk",
          // `placement` is not one the type declares.
          data: { post: "post-artifact-1", placement: "sidebar" },
        },
        provider.deps(),
      );

      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("unreachable");
      expect(outcome.reason).toBe("data_rejected");
      expect(outcome.error).toMatch(/does not satisfy the declared schema/);
      // Nothing was filed, and the ledger carries no finalized row for it.
      const ledger = await ledgerRow(runId, "picture-node");
      expect(ledger?.phase).not.toBe("finalized");
    });

    it("refuses a picture whose form the declared type does not accept", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const provider = providerServing([PNG_RED]);
      const outcome = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "note-node",
          // The note kind is declared production, and accepts markdown only.
          extension: NOTE_EXT,
          title: "Not a picture's home",
          prompt: "a lighthouse at dusk",
        },
        provider.deps(),
      );
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("unreachable");
      expect(outcome.reason).toBe("write_refused");
      expect(outcome.error).toMatch(/accepts \[text\/markdown\]/);
    });
  },
);

describe.skipIf(!HAS_REAL_DB)(
  "acceptance item 2 — a regeneration appends a revision to the same picture",
  () => {
    it("appends revision 2 to the SAME picture, moves the projection, and records the SECOND prompt on that write's own ledger row", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const provider = providerServing([PNG_RED, PNG_BLUE]);
      const first = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "picture-node",
          extension: PICTURE_EXT,
          title: "The lighthouse",
          prompt: "a lighthouse at dusk",
          data: { post: "post-artifact-1", placement: "featured" },
        },
        provider.deps(),
      );
      if (!first.ok) throw new Error(first.error);

      const again = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "picture-node",
          extension: PICTURE_EXT,
          title: "",
          prompt: "the same lighthouse, at dawn",
          artifactId: first.artifactId,
          baseRepresentationRevisionId: first.representationRevisionId,
        },
        provider.deps(),
      );

      expect(again.ok).toBe(true);
      if (!again.ok) throw new Error(again.error);
      // THE SAME PICTURE, one revision later — not a second artifact.
      expect(again.artifactId).toBe(first.artifactId);
      expect(again.representationRevisionId).not.toBe(first.representationRevisionId);
      expect(again.revision).toBe(2);
      expect(await revisionCount(first.artifactId)).toBe(2);

      // The projection follows the revision it points at.
      const row = await objectRow(first.artifactId);
      expect(row?.data.latestRepresentationRevisionId).toBe(again.representationRevisionId);
      // The picture's own data survives the append untouched.
      expect(row?.data.post).toBe("post-artifact-1");
      expect(row?.data.placement).toBe("featured");

      // The new revision's bytes are the regenerated picture.
      expect((await artifactBytes(first.artifactId)).toString("base64")).toBe(PNG_BLUE);
      expect((await artifactBytes(first.artifactId, 1)).toString("base64")).toBe(PNG_RED);

      // THE REVISION'S OWN LEDGER ROW carries the prompt of THAT write — a
      // regenerated picture has a prompt of its own.
      const appendLedger = await ledgerRow(
        runId,
        `picture-node#append:${first.artifactId}@${first.representationRevisionId}`,
      );
      expect(appendLedger?.phase).toBe("finalized");
      expect(appendLedger?.image_prompt).toBe("the same lighthouse, at dawn");
      expect(appendLedger?.image_provider).toBe("test-image-provider");
      expect(appendLedger?.image_model).toBe("test-image-model-1");
      // The first write's row still carries the FIRST prompt.
      const createLedger = await ledgerRow(runId, "picture-node");
      expect(createLedger?.image_prompt).toBe("a lighthouse at dusk");
    });

    it("refuses a regeneration that names a base another write has already built on", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const provider = providerServing([PNG_RED, PNG_BLUE, PNG_RED]);
      const first = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "picture-node",
          extension: PICTURE_EXT,
          title: "The lighthouse",
          prompt: "a lighthouse at dusk",
          data: { post: "post-artifact-1", placement: "featured" },
        },
        provider.deps(),
      );
      if (!first.ok) throw new Error(first.error);
      const winner = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "picture-node",
          extension: PICTURE_EXT,
          title: "",
          prompt: "at dawn",
          artifactId: first.artifactId,
          baseRepresentationRevisionId: first.representationRevisionId,
        },
        provider.deps(),
      );
      expect(winner.ok).toBe(true);

      const loser = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "other-node",
          extension: PICTURE_EXT,
          title: "",
          prompt: "at noon",
          artifactId: first.artifactId,
          // The revision the FIRST write produced — which the winner has
          // already built on.
          baseRepresentationRevisionId: first.representationRevisionId,
        },
        provider.deps(),
      );
      expect(loser.ok).toBe(false);
      if (loser.ok) throw new Error("unreachable");
      expect(loser.reason).toBe("stale_base");
      // The refusal left the picture at two revisions.
      expect(await revisionCount(first.artifactId)).toBe(2);
    });
  },
);

/** A provider of another name and model that answers the given picture. */
function otherProvider(image: string) {
  return async () => ({
    provider: "other-image-provider",
    generateImage: async () => ({ imageData: image, mimeType: "image/png", model: "other-model" }),
  });
}

describe.skipIf(!HAS_REAL_DB)(
  "cinatra#4223 — a re-drive reports the facts stored with the revision it returns",
  () => {
    it("a re-drive of the same node with the same bytes from another provider reports the first write's provider and model", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const base = {
        runId,
        orgId: ORG,
        templateId: TEMPLATE,
        packageVersion: "1.0.0",
        createdBy: "user-3032",
        nodeId: "picture-node",
        extension: PICTURE_EXT,
        title: "The lighthouse",
        prompt: "a lighthouse at dusk",
        data: { post: "post-artifact-1", placement: "featured" },
      };
      const first = await tool.generateArtifactImage(base, providerServing([PNG_RED]).deps());
      if (!first.ok) throw new Error(first.error);

      const again = await tool.generateArtifactImage(
        base,
        providerServing([PNG_RED]).deps({ resolveImageProvider: otherProvider(PNG_RED) }),
      );
      expect(again.ok).toBe(true);
      if (!again.ok) throw new Error(again.error);
      expect(again.deduped).toBe(true);
      expect(again.artifactId).toBe(first.artifactId);
      expect(again.representationRevisionId).toBe(first.representationRevisionId);
      // The facts stored with that revision, never this attempt's.
      expect(again.provider).toBe("test-image-provider");
      expect(again.model).toBe("test-image-model-1");
      const ledger = await ledgerRow(runId, "picture-node");
      expect(ledger?.image_provider).toBe("test-image-provider");
    });

    it("a re-drive of a landed regeneration from another provider reports that append's stored facts", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      const create = {
        runId,
        orgId: ORG,
        templateId: TEMPLATE,
        packageVersion: "1.0.0",
        createdBy: "user-3032",
        nodeId: "picture-node",
        extension: PICTURE_EXT,
        title: "The lighthouse",
        prompt: "a lighthouse at dusk",
        data: { post: "post-artifact-1", placement: "featured" },
      };
      const first = await tool.generateArtifactImage(create, providerServing([PNG_RED]).deps());
      if (!first.ok) throw new Error(first.error);
      const regen = {
        ...create,
        title: "",
        prompt: "the same lighthouse, at dawn",
        artifactId: first.artifactId,
        baseRepresentationRevisionId: first.representationRevisionId,
      };
      const appended = await tool.generateArtifactImage(regen, providerServing([PNG_BLUE]).deps());
      if (!appended.ok) throw new Error(appended.error);
      expect(appended.revision).toBe(2);

      const again = await tool.generateArtifactImage(
        regen,
        providerServing([PNG_BLUE]).deps({ resolveImageProvider: otherProvider(PNG_BLUE) }),
      );
      expect(again.ok).toBe(true);
      if (!again.ok) throw new Error(again.error);
      expect(again.deduped).toBe(true);
      expect(again.representationRevisionId).toBe(appended.representationRevisionId);
      expect(again.revision).toBe(2);
      expect(again.provider).toBe("test-image-provider");
      expect(again.model).toBe("test-image-model-1");
      expect(await revisionCount(first.artifactId)).toBe(2);
    });
  },
);

describe.skipIf(!HAS_REAL_DB)(
  "cinatra#4223 — the stored-facts read answers exactly one finalized picture row, or nothing",
  () => {
    it("reads the provider and model of exactly one finalized row of that organisation, artifact and revision", async () => {
      const { readRevisionImageProvenance } = await import("@/lib/artifacts/materialization-ledger");
      const runId = nextId("run");
      await seedRun(runId);
      const first = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "reader-node",
          extension: PICTURE_EXT,
          title: "The lighthouse",
          prompt: "a lighthouse at dusk",
          data: { post: "post-artifact-1", placement: "featured" },
        },
        providerServing([PNG_RED]).deps(),
      );
      if (!first.ok) throw new Error(first.error);
      const key = {
        orgId: ORG,
        artifactId: first.artifactId,
        representationRevisionId: first.representationRevisionId,
      };
      const table = `"${S()}"."artifact_materializations"`;
      const where = `run_id = $1 AND output_id = 'reader-node'`;

      // One finalized row: its facts.
      expect(await readRevisionImageProvenance(key)).toEqual({
        provider: "test-image-provider",
        model: "test-image-model-1",
      });
      // Another organisation, another revision: no row.
      expect(await readRevisionImageProvenance({ ...key, orgId: "org-other" })).toBeNull();
      expect(
        await readRevisionImageProvenance({ ...key, representationRevisionId: "rep-none" }),
      ).toBeNull();

      // A null or empty stored model reads as a null model.
      await sql(`UPDATE ${table} SET image_model = NULL WHERE ${where}`, [runId]);
      expect(await readRevisionImageProvenance(key)).toEqual({
        provider: "test-image-provider",
        model: null,
      });
      await sql(`UPDATE ${table} SET image_model = '' WHERE ${where}`, [runId]);
      expect((await readRevisionImageProvenance(key))?.model).toBeNull();

      // An empty stored provider is no fact: nothing.
      await sql(`UPDATE ${table} SET image_provider = '' WHERE ${where}`, [runId]);
      expect(await readRevisionImageProvenance(key)).toBeNull();
      await sql(`UPDATE ${table} SET image_provider = 'test-image-provider' WHERE ${where}`, [runId]);

      // A row that is not finalized is no fact: nothing.
      await sql(`UPDATE ${table} SET phase = 'claimed' WHERE ${where}`, [runId]);
      expect(await readRevisionImageProvenance(key)).toBeNull();
      await sql(`UPDATE ${table} SET phase = 'finalized' WHERE ${where}`, [runId]);
      expect((await readRevisionImageProvenance(key))?.provider).toBe("test-image-provider");

      // Two finalized rows for one revision are ambiguous: nothing, never a guess.
      await sql(
        `INSERT INTO ${table}
           (id, org_id, run_id, output_id, node_id, path, extension, content_hash, phase,
            artifact_id, representation_revision_id, image_prompt, image_provider, image_model)
         SELECT $2, org_id, run_id, output_id || '#second', node_id, path, extension, content_hash, phase,
                artifact_id, representation_revision_id, image_prompt, 'other-image-provider', image_model
           FROM ${table} WHERE ${where}`,
        [runId, nextId("ledger")],
      );
      expect(await readRevisionImageProvenance(key)).toBeNull();
    });
  },
);

describe.skipIf(!HAS_REAL_DB)(
  "the pipeline's image is filed as the REAL image type, joined to its post (cinatra#3033)",
  () => {
    it("files the image as @cinatra-ai/image-artifact:image with data.post equal to the run's post artifact and data.placement featured, as an image/* form", async () => {
      const runId = nextId("run");
      await seedRun(runId);
      // The run's post artifact id: what the draft-writing step filed. The
      // image names it, and the join below reads it back off the filed row.
      const postArtifactId = nextId("post-artifact");
      const provider = providerServing([PNG_RED]);

      const outcome = await tool.generateArtifactImage(
        {
          runId,
          orgId: ORG,
          templateId: TEMPLATE,
          packageVersion: "1.0.0",
          createdBy: "user-3032",
          nodeId: "image-node",
          extension: IMAGE_EXT,
          title: "Featured image",
          prompt: "a lighthouse at dusk",
          data: { post: postArtifactId, placement: "featured" },
        },
        provider.deps({
          // The run package declares the real image kind as its production.
          loadWriteFacts: async () => ({
            producesRefs: [{ extension: IMAGE_EXT, objectTypeId: IMAGE_TYPE }],
            reviewed: false,
          }),
        }),
      );

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error(outcome.error);

      const row = await objectRow(outcome.artifactId);
      // The filed row's type is the pack's real one, not the stand-in.
      expect(row?.type).toBe(IMAGE_TYPE);
      // The join: the image names the post the same run wrote, and where it sits.
      expect(row?.data.post).toBe(postArtifactId);
      expect(row?.data.placement).toBe("featured");
      // An image form, carried on the row and on the outcome.
      expect(String(row?.data.mime)).toMatch(/^image\//);
      expect(outcome.mime).toMatch(/^image\//);
      // The bytes on disk are the bytes the provider produced.
      expect((await artifactBytes(outcome.artifactId)).toString("base64")).toBe(PNG_RED);
    });
  },
);

// cinatra#5559: an agent an administrator uploaded and nobody published. Its
// package is unpacked by the product's own store writer, its install row, its
// finalized install and its run's dispatch record are rows of the real tables,
// and no road is given its declaration: each reads it, and what is asserted is
// what the database holds afterwards. This tier has no registry.
describe.skipIf(!HAS_REAL_DB)("cinatra#5559 — what an uploaded agent files is stored as, and asserted to be, its declared type", () => {
  const AGENT = "@quorvane/vellith-uploaded-agent";
  const UPLOADED = "tpl-5559";
  const PRODUCES = [
    { extension: PICTURE_EXT, objectTypeId: PICTURE_TYPE },
    { extension: NOTE_EXT, objectTypeId: NOTE_TYPE },
  ];
  const FLOW = Buffer.from(JSON.stringify({ component_type: "Flow", id: "vellith", name: "vellith" }));
  let dataRoot = "";
  let storeDir = "";

  beforeAll(async () => {
    dataRoot = mkdtempSync(path.join(tmpdir(), "cin-5559-packages-"));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", dataRoot);
    const stored = await materializeSuppliedPackageToStore({
      packageName: AGENT,
      version: "1.0.0",
      storeRoot: dataRoot,
      expectedKind: "agent",
      tarball: buildNpmLayoutTarball([
        [
          "package.json",
          Buffer.from(
            JSON.stringify({
              name: AGENT,
              version: "1.0.0",
              cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", produces: PRODUCES },
            }),
          ),
        ],
        ["cinatra/oas.json", FLOW],
      ]),
    });
    storeDir = stored.storeDir;
    const digest = path.basename(storeDir);
    await sql(
      `INSERT INTO "${S()}"."installed_extension"
         (id, package_name, owner_level, owner_id, organization_id, kind, status, source, version)
       VALUES ($1, $2, 'workspace', '__platform__', NULL, 'agent', 'active', $3::jsonb, '0.0.0')`,
      [
        nextId("install"),
        AGENT,
        JSON.stringify({
          type: "local",
          path: "upload.tgz",
          contentDigest: "a".repeat(64),
          integrity: stored.integrity,
          contentHash: stored.contentHash,
          activeDigest: digest,
        }),
      ],
    );
    const { beginInstallOp, finalizeInstallOp } = await import("@/lib/extension-install-ops");
    const installOpId = nextId("op");
    await beginInstallOp({ installOpId, packageName: AGENT, orgId: null, digest });
    await finalizeInstallOp(installOpId);
    await sql(
      `INSERT INTO "${S()}"."agent_templates"
         (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, status,
          package_name, package_version, owner_level, owner_id)
       VALUES ($1, $2, 'uploaded fixture', 'n/a', '{}', '{}', 'auto', 'active', $3, '1.0.0', 'organization', $2)`,
      [UPLOADED, ORG, AGENT],
    );
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    if (dataRoot) rmSync(dataRoot, { recursive: true, force: true });
  });

  /** A run started from the Run link: no pinned version, its flow recorded by its dispatch. */
  async function startedRun(): Promise<string> {
    const runId = nextId("run");
    await sql(
      `INSERT INTO "${S()}"."agent_runs" (id, template_id, org_id, run_by, status, input_params, obo_ceiling)
         VALUES ($1, $2, $3, 'user-3032', 'running', '{}', $4)`,
      [runId, UPLOADED, ORG, JSON.stringify([{ tier: "organization", id: ORG }])],
    );
    await sql(
      `INSERT INTO "${S()}"."agent_run_outward_action_policies" (run_id, org_id, execution_attempt_id, policy)
         VALUES ($1, $2, $3, $4::jsonb)`,
      [
        runId,
        ORG,
        nextId("attempt"),
        JSON.stringify({
          sourceSha256: createHash("sha256").update(FLOW).digest("hex"),
          pauseSteps: {
            version: 1,
            hasArtifactBindings: false,
            artifactBindings: serializeArtifactBindingDeclaration({ bindings: [], producesRefs: PRODUCES }),
          },
        }),
      ],
    );
    return runId;
  }
  const writeOf = (runId: string) => ({
    runId,
    orgId: ORG,
    templateId: UPLOADED,
    packageVersion: null,
    createdBy: "user-3032",
    nodeId: "write-node",
    title: "A vellith",
  });
  const picture = { extension: PICTURE_EXT, prompt: "a lighthouse", data: { post: "post-1", placement: "featured" } };
  /** The tool as the product wires it; only the picture's maker is supplied. */
  const deps = () => providerServing([PNG_RED]).deps({ loadWriteFacts: tool.artifactImageToolDeps().loadWriteFacts });
  /**
   * The artifact's type assertions. The agent's own claim of the type is written
   * with the artifact; the type's active claim of the organisation then takes its
   * place in the same transaction, so the agent's row stays as an archived record.
   */
  async function assertionsOf(artifactId: string) {
    const res = await sql(
      `SELECT extension, asserted_by AS by, assertion_basis AS basis, archived_at IS NULL AS active
         FROM "${S()}"."semantic_assertion" WHERE org_id=$1 AND artifact_id=$2 ORDER BY asserted_by`,
      [ORG, artifactId],
    );
    return res.rows;
  }
  const claimedAs = (extension: string) => [
    { extension, by: "agent", basis: "classic", active: false },
    { extension, by: "system", basis: "binding", active: true },
  ];

  it("files a picture as its declared type, with the agent's own claim of that type", async () => {
    const outcome = await tool.generateArtifactImage({ ...writeOf(await startedRun()), ...picture }, deps());
    if (!outcome.ok) throw new Error(outcome.error);
    expect((await objectRow(outcome.artifactId))?.type).toBe(PICTURE_TYPE);
    expect(await assertionsOf(outcome.artifactId)).toEqual(claimedAs(PICTURE_EXT));
  });

  it("files a text as its declared type with the agent's own claim, and appends its revision", async () => {
    const materializer = await import("@/lib/artifacts/run-artifact-materializer");
    const { appendArtifactRevision } = await import("@/lib/artifacts/artifact-revision-append");
    const runId = await startedRun();
    const write = { ...writeOf(runId), extension: NOTE_EXT, mime: "text/markdown", content: "# One" };
    const filed = await materializer.materializeToolArtifact(write);
    if (!filed.ok) throw new Error(filed.error);
    expect((await objectRow(filed.artifactId))?.type).toBe(NOTE_TYPE);
    expect(await assertionsOf(filed.artifactId)).toEqual(claimedAs(NOTE_EXT));

    const authorized = await materializer.authorizeToolMaterializeWrite({ ...write, content: "# Two" });
    if (!authorized.ok) throw new Error(authorized.error);
    const appended = await appendArtifactRevision({
      ...write,
      content: "# Two",
      artifactId: filed.artifactId,
      baseRepresentationRevisionId: filed.representationRevisionId,
      expectedObjectTypeId: authorized.target.objectTypeId,
    });
    expect(appended).toMatchObject({ ok: true, revision: 2 });
    expect((await artifactBytes(filed.artifactId, 2)).toString("utf8")).toBe("# Two");
  });

  it("reads the page capture's declaration from the run's own dispatch", async () => {
    const { artifactPageCaptureToolDeps } = await import("@/lib/artifact-page-capture-tool");
    const refs = await artifactPageCaptureToolDeps().loadProducesRefs({
      templateId: UPLOADED,
      packageVersion: null,
      run: { runId: await startedRun(), orgId: ORG },
    });
    expect(refs).toEqual(PRODUCES);
  });

  it("files nothing once the installed copy was changed, even for the type the changed copy names", async () => {
    writeFileSync(
      path.join(storeDir, "package.json"),
      JSON.stringify({ name: AGENT, version: "1.0.0", cinatra: { produces: [...PRODUCES, { extension: IMAGE_EXT }] } }),
    );
    for (const extension of [PICTURE_EXT, IMAGE_EXT]) {
      const runId = await startedRun();
      const outcome = await tool.generateArtifactImage({ ...writeOf(runId), ...picture, extension }, deps());
      expect(outcome).toMatchObject({ ok: false, reason: "write_refused" });
      expect(outcome.ok ? "" : outcome.error).toContain("missing or was changed");
      expect(await ledgerRow(runId, "write-node")).toBeNull();
    }
  });
});
