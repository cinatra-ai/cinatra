/**
 * cinatra#4529: the blog image and the LinkedIn post draft of a blog run are
 * filed the same way before and after the two connectors lost their content
 * writers.
 *
 * The acceptance line: "Generated images and LinkedIn drafts of existing runs
 * are unchanged by the move (a test with one run of each before and after)."
 *
 * WHAT A RUN DOES. The blog pipeline files both pieces itself, from two steps
 * of its own flow that call the host's passthrough tools:
 *   - `file_image` calls `artifact_image_generate`: the picture is made by the
 *     deployment's image provider and filed as the agent's declared picture type;
 *   - `write_linkedin` calls `artifact_materialize`: the LinkedIn copy is filed
 *     as a `@cinatra-ai/linkedin:post-draft` artifact.
 * Neither step reaches a connector. The writers the connectors had (the blog
 * facade's `materializeBlogImage` member and the LinkedIn connector's
 * `linkedin-post-draft-writer` capability) were removed from their pinned
 * commits; each connector's own tests show that.
 *
 * BEFORE AND AFTER. Each case runs the same step twice, as one run each:
 *   - BEFORE: the capability registry has the two writers in the shape the
 *     connectors registered them (the `blog-system` facade with its image
 *     member, and the `linkedin-post-draft-writer` provider);
 *   - AFTER: the registry has neither, as with the pinned connectors.
 * The filed rows, their data and their bytes are the same in both runs, and the
 * old writers are never called.
 *
 * WHAT IS REAL. The run's agent package, installed through the product's own
 * package store with its install rows and its run's dispatch record; the step
 * inputs, rendered and put through the passthrough route's own input shapers;
 * the image tool and the text materializer the route calls; the write
 * authorization, the ledger, the artifact write, the host's LinkedIn draft type
 * and the blob store.
 *
 * WHAT IS MADE UP. Core tests name no pinned pack (the pack pin gate), so the
 * agent, the picture pack and the draft pack are made-up packs in a neutral
 * scope; the two steps keep the shape, the tools and the template forms the
 * pipeline's flow gives them. The image provider answers a fixed PNG (a real
 * provider call would prove a provider, not this road), and a small renderer
 * below stands in for the flow runtime's rendering of the step templates.
 *
 * ISOLATION: the #3032 tier's own schema, dropped and rebuilt from the canonical
 * DDL in `beforeAll` and dropped in `afterAll`; the config runs its files
 * serially.
 *
 *   SUPABASE_DB_URL=THE-SCRATCH-DSN pnpm test:lifecycle-c-w8
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { z } from "zod";
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { registerAllObjectTypes as registerHostObjectTypes } from "@cinatra-ai/objects/register-object-types";
import { serializeArtifactBindingDeclaration } from "@cinatra-ai/agents/artifact-binding";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const H = vi.hoisted(() => {
  // The store resolves its schema ONCE, at module load, so the name is stated
  // before any import of this file can reach it.
  const schema = "cinatra_test_w8_image_tool_3032";
  process.env.SUPABASE_SCHEMA = schema;
  return { schema };
});

// PARTIAL mock, the #3030 / #3032 posture: only the schema/connection the
// throwaway schema needs and the metadata reads are substituted.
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
// The suite registers the types it needs itself (below); the app-boot
// registrar must not clobber them.
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
// The meaning matcher is a post-commit best-effort enqueue onto a queue this
// tier does not run.
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({
  enqueueArtifactMatchRun: async () => {},
}));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_REAL_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);

if (process.env.CINATRA_LIFECYCLE_C_W8_REALDB === "1" && !HAS_REAL_DB) {
  throw new Error(
    "this tier exists to run against a real Postgres, and it was asked to run: " +
      "set SUPABASE_DB_URL to a scratch database.",
  );
}

const AGENT = "@quorvane/vellith-blog-agent";
const PICTURE_EXT = "@quorvane/vellith-picture-artifact";
const PICTURE_TYPE = "@quorvane/vellith-picture-artifact:picture";
const DRAFT_EXT = "@quorvane/vellith-post-artifacts";
const DRAFT_TYPE = "@cinatra-ai/linkedin:post-draft";

const ORG = "org-4529";
const TEMPLATE = "tpl-4529";
const USER = "user-4529";

/** A real 1x1 PNG: the picture the provider makes for every prompt. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

/** What the run's earlier steps handed the two filing steps. */
const RUN_VALUES = {
  title: "Five lessons from a year of field notes",
  postArtifactId: "post-artifact-4529",
  image: {
    placement: "featured",
    post: "post-artifact-4529",
    prompt: "a notebook open on a wooden desk in morning light",
    altText: "An open notebook on a desk",
  },
  content:
    "A year of field notes taught us five things.\n\nThe first: write it down the same day.\n\n#writing #notes",
};

let uniq = 0;
const nextId = (p: string) => `${p}-${Date.now()}-${uniq++}`;

/** What the run's agent declares it produces. */
const PRODUCES = [
  { extension: PICTURE_EXT, objectTypeId: PICTURE_TYPE },
  { extension: DRAFT_EXT, objectTypeId: DRAFT_TYPE },
];

type ApiNode = {
  component_type: "ApiNode";
  id: string;
  data: { tool: string; input: Record<string, string>; agent_run_id: string };
};

/** The two filing steps, in the shape the pipeline's flow gives them. */
const FILE_IMAGE: ApiNode = {
  component_type: "ApiNode",
  id: "file_image",
  data: {
    tool: "artifact_image_generate",
    input: {
      extension: PICTURE_EXT,
      objectTypeId: PICTURE_TYPE,
      title: "{{ title }}",
      prompt: "{# pyagentspec-input-hint (do not remove): {{ image }} #}{{ image.prompt }}",
      dataJson:
        '{# pyagentspec-input-hint (do not remove): {{ image }} {{ postArtifactId }} #}{"post":{{ postArtifactId | tojson }},"placement":"featured","altText":{{ image.altText | tojson }}}',
      node_id: "file_image",
    },
    agent_run_id: "{{ cinatra_run_id }}",
  },
};
const WRITE_LINKEDIN: ApiNode = {
  component_type: "ApiNode",
  id: "write_linkedin",
  data: {
    tool: "artifact_materialize",
    input: {
      extension: DRAFT_EXT,
      objectTypeId: DRAFT_TYPE,
      declaredMime: "text/plain",
      title: "{{ title }}",
      content: "{{ content }}",
      node_id: "write_linkedin",
    },
    agent_run_id: "{{ cinatra_run_id }}",
  },
};

/** The run's agent package: its manifest and a flow holding the two steps. */
const MANIFEST = Buffer.from(
  JSON.stringify({ name: AGENT, version: "1.0.0", cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", produces: PRODUCES } }),
);
const FLOW = Buffer.from(
  JSON.stringify({ component_type: "Flow", id: "vellith-blog-flow", name: "vellith blog", nodes: [FILE_IMAGE, WRITE_LINKEDIN] }),
);

/** The draft pack: it claims the host's LinkedIn draft type and accepts plain
 *  text, as the real one does; the materializer reads its accepted forms from
 *  the installed manifest, because a host-registered type declares none. */
const DRAFT_PACK_MANIFEST = Buffer.from(
  JSON.stringify({
    name: DRAFT_EXT,
    version: "1.0.0",
    cinatra: {
      apiVersion: "cinatra.ai/v1",
      kind: "artifact",
      displayName: "Post draft",
      vendor: { key: "quorvane", name: "Quorvane" },
      dependencies: [],
      artifact: {
        accepts: { file: { mimeTypes: ["text/plain"] } },
        objectTypes: [
          {
            type: DRAFT_TYPE,
            claim: "dedicated",
            dispositions: {
              projection: "artifact-safe",
              pinnable: true,
              snapshotPolicy: "content",
              sensitivity: "normal",
              mutability: "draftable",
            },
            schema: { type: "object", additionalProperties: true },
          },
        ],
      },
    },
  }),
);

let BLOB_ROOT = "";
let DATA_ROOT = "";

let runPostgresQueriesAsync: typeof import("@/lib/postgres-async").runPostgresQueriesAsync;
let getPostgresConnectionString: typeof import("@/lib/postgres-config").getPostgresConnectionString;
let imageTool: typeof import("@/lib/artifact-image-tool");
let materializer: typeof import("@/lib/artifacts/run-artifact-materializer");
let capabilities: typeof import("@/lib/extension-capabilities-registry");
let shapeImage: typeof import("@/app/api/agents/passthrough/artifact-image-shaper").shapeArtifactImageInput;
let shapeMaterialize: typeof import("@/app/api/agents/passthrough/artifact-materialize-shaper").shapeArtifactMaterializeInput;

const S = () => H.schema;

async function sql(text: string, values: unknown[] = []) {
  const [res] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text, values }],
  });
  return res;
}

// ---------------------------------------------------------------------------
// The flow runtime's rendering of a step's input.
// ---------------------------------------------------------------------------

/** The template forms the two steps use: `{# comment #}`, `{{ a.b }}` and
 *  `{{ a.b | tojson }}`. Anything else fails, so a changed step is noticed. */
function render(template: string, values: Record<string, unknown>): string {
  const lookup = (expr: string): unknown => {
    let v: unknown = values;
    for (const key of expr.split(".")) {
      if (v === null || typeof v !== "object" || !(key in (v as object))) {
        throw new Error(`the step template names ${expr}, which the run did not supply`);
      }
      v = (v as Record<string, unknown>)[key];
    }
    return v;
  };
  return template
    .replace(/\{#[\s\S]*?#\}/g, "")
    .replace(/\{\{\s*([\w.]+)\s*(\|\s*tojson\s*)?\}\}/g, (_m, expr: string, tojson?: string) => {
      const v = lookup(expr);
      return tojson ? JSON.stringify(v) : String(v);
    })
    .replace(/\{\{|\{%/g, () => {
      throw new Error(`the step template uses a form this test does not render: ${template}`);
    });
}

function renderedInput(step: ApiNode): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(step.data.input).map(([k, v]) => [k, render(v, RUN_VALUES)]),
  );
}

// ---------------------------------------------------------------------------
// The two writers as the connectors registered them before the move.
// ---------------------------------------------------------------------------

function registerFormerConnectorWriters() {
  const materializeBlogImage = vi.fn(async () => {
    throw new Error("the blog connector's image member was called");
  });
  const writeDraft = vi.fn(async () => {
    throw new Error("the LinkedIn connector's draft writer was called");
  });
  capabilities.registerCapabilityProvider("blog-system", {
    packageName: "@quorvane/vellith-blog-connector",
    impl: {
      buildDraftPayload: async () => ({}),
      materializeBlogImage,
      getWordPressContentConverter: () => null,
    },
  });
  capabilities.registerCapabilityProvider("linkedin-post-draft-writer", {
    packageName: "@quorvane/vellith-social-connector",
    impl: { writeDraft },
  });
  return { materializeBlogImage, writeDraft };
}

// ---------------------------------------------------------------------------
// One run: its dispatch record, then the two filing steps.
// ---------------------------------------------------------------------------

async function startedRun(): Promise<string> {
  const runId = nextId("run");
  await sql(
    `INSERT INTO "${S()}"."agent_runs" (id, template_id, org_id, run_by, status, input_params, obo_ceiling)
       VALUES ($1, $2, $3, $4, 'running', '{}', $5)`,
    [runId, TEMPLATE, ORG, USER, JSON.stringify([{ tier: "organization", id: ORG }])],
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
          artifactBindings: serializeArtifactBindingDeclaration({
            bindings: [],
            producesRefs: PRODUCES,
          }),
        },
      }),
    ],
  );
  return runId;
}

const runOf = (runId: string) => ({
  runId,
  orgId: ORG,
  templateId: TEMPLATE,
  packageVersion: null,
  createdBy: USER,
});

async function fileImage(runId: string) {
  const input = shapeImage(renderedInput(FILE_IMAGE));
  const prompts: string[] = [];
  const outcome = await imageTool.generateArtifactImage(
    {
      ...runOf(runId),
      nodeId: input.nodeId,
      extension: input.extension,
      title: input.title,
      prompt: input.prompt,
      ...(input.objectTypeId ? { objectTypeId: input.objectTypeId } : {}),
      ...(input.data ? { data: input.data } : {}),
    },
    {
      ...imageTool.artifactImageToolDeps(),
      resolveImageProvider: async () => ({
        provider: "test-image-provider",
        generateImage: async (call: { prompt: string }) => {
          prompts.push(call.prompt);
          return { imageData: PNG, mimeType: "image/png", model: "test-image-model-1" };
        },
      }),
    },
  );
  if (!outcome.ok) throw new Error(outcome.error);
  return { outcome, prompts };
}

async function writeDraftStep(runId: string) {
  const input = shapeMaterialize(renderedInput(WRITE_LINKEDIN));
  const outcome = await materializer.materializeToolArtifact({
    ...runOf(runId),
    nodeId: input.nodeId,
    extension: input.extension,
    objectTypeId: input.objectTypeId,
    title: input.title,
    mime: input.declaredMime,
    content: input.content,
  });
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome;
}

// ---------------------------------------------------------------------------
// What the run filed, without the identities a second run must differ in.
// ---------------------------------------------------------------------------

const RUN_SPECIFIC = new Set(["latestRepresentationRevisionId", "runId", "createdAt", "updatedAt"]);

async function filed(artifactId: string) {
  const res = await sql(`SELECT type, data FROM "${S()}"."objects" WHERE id=$1 AND org_id=$2`, [
    artifactId,
    ORG,
  ]);
  const row = res.rows[0] as { type: string; data: Record<string, unknown> } | undefined;
  if (!row) throw new Error(`no row for ${artifactId}`);
  const blob = await sql(
    `SELECT b.storage_key FROM "${S()}"."representation" r
       JOIN "${S()}"."resource" res ON res.id = r.resource_id AND res.org_id = r.org_id
       JOIN "${S()}"."artifact_blobs" b ON b.storage_key = res.metadata->>'storageKey'
      WHERE r.org_id=$1 AND r.artifact_id=$2 ORDER BY r.revision DESC LIMIT 1`,
    [ORG, artifactId],
  );
  const key = blob.rows[0]?.storage_key as string | undefined;
  const bytes = key ? await fsp.readFile(path.join(BLOB_ROOT, key)) : Buffer.alloc(0);
  return {
    type: row.type,
    data: Object.fromEntries(Object.entries(row.data).filter(([k]) => !RUN_SPECIFIC.has(k))),
    bytes,
  };
}

async function ledger(runId: string, outputId: string) {
  const res = await sql(
    `SELECT path, extension, phase, image_prompt FROM "${S()}"."artifact_materializations"
      WHERE run_id=$1 AND output_id=$2`,
    [runId, outputId],
  );
  return res.rows[0] ?? null;
}

async function seedClaim(type: string, ext: string) {
  await sql(
    `INSERT INTO "${S()}"."artifact_type_claims"
       (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
     VALUES ($1, $2, $3, 'dedicated', $4, '1.0.0', 'active', 1, $5::jsonb)`,
    [nextId("claim"), `org:${ORG}`, type, ext, JSON.stringify({ projection: "artifact-safe" })],
  );
}

beforeAll(async () => {
  if (!HAS_REAL_DB) return;
  BLOB_ROOT = mkdtempSync(path.join(tmpdir(), "cin-4529-blobs-"));
  DATA_ROOT = mkdtempSync(path.join(tmpdir(), "cin-4529-packages-"));
  process.env.CINATRA_ARTIFACT_DATA_ROOT = BLOB_ROOT;
  vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", DATA_ROOT);

  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${H.schema}" CASCADE`);
  await client.query(`CREATE SCHEMA "${H.schema}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(client, buildCreateStoreSchemaQueries(H.schema));
  await client.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  ({ runPostgresQueriesAsync } = await import("@/lib/postgres-async"));
  ({ getPostgresConnectionString } = await import("@/lib/postgres-config"));
  imageTool = await import("@/lib/artifact-image-tool");
  materializer = await import("@/lib/artifacts/run-artifact-materializer");
  capabilities = await import("@/lib/extension-capabilities-registry");
  ({ shapeArtifactImageInput: shapeImage } = await import("@/app/api/agents/passthrough/artifact-image-shaper"));
  ({ shapeArtifactMaterializeInput: shapeMaterialize } = await import(
    "@/app/api/agents/passthrough/artifact-materialize-shaper"
  ));

  // The types: the host's own registrar (the LinkedIn draft type is host-side)
  // and the made-up picture type, which declares the data the step files.
  objectTypeRegistry._clearForTests();
  registerHostObjectTypes();
  objectTypeRegistry.register(
    {
      type: PICTURE_TYPE,
      category: "report",
      schema: z.object({ post: z.string().min(1), placement: z.enum(["featured"]), altText: z.string() }),
      lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: ["image/png"] } } },
      dispositions: { projection: "artifact-safe" },
    } as never,
    PICTURE_EXT,
  );
  if (!objectTypeRegistry.resolve(DRAFT_TYPE)) throw new Error(`the host did not register ${DRAFT_TYPE}`);
  await seedClaim(PICTURE_TYPE, PICTURE_EXT);
  await seedClaim(DRAFT_TYPE, DRAFT_EXT);

  const version = "1.0.0";
  const { materializeSuppliedPackageToStore } = await import("@/lib/extension-package-store");
  const { buildNpmLayoutTarball } = await import("@/lib/supplied-package-tarball");

  // The draft pack's manifest, in the product's own package store.
  await materializeSuppliedPackageToStore({
    packageName: DRAFT_EXT,
    version,
    storeRoot: DATA_ROOT,
    expectedKind: "artifact",
    tarball: buildNpmLayoutTarball([["package.json", DRAFT_PACK_MANIFEST]]),
  });

  // The run's agent package, installed through the product's own store.
  const stored = await materializeSuppliedPackageToStore({
    packageName: AGENT,
    version,
    storeRoot: DATA_ROOT,
    expectedKind: "agent",
    tarball: buildNpmLayoutTarball([
      ["package.json", MANIFEST],
      ["cinatra/oas.json", FLOW],
    ]),
  });
  const digest = path.basename(stored.storeDir);
  await sql(
    `INSERT INTO "${S()}"."installed_extension"
       (id, package_name, owner_level, owner_id, organization_id, kind, status, source, version)
     VALUES ($1, $2, 'workspace', '__platform__', NULL, 'agent', 'active', $3::jsonb, $4)`,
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
      version,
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
     VALUES ($1, $2, 'vellith blog', 'n/a', '{}', '{}', 'auto', 'active', $3, $4, 'organization', $2)`,
    [TEMPLATE, ORG, AGENT, version],
  );
});

afterAll(async () => {
  if (!HAS_REAL_DB) return;
  capabilities?.__resetCapabilityRegistry();
  objectTypeRegistry._clearForTests();
  vi.unstubAllEnvs();
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${H.schema}" CASCADE`).catch(() => {});
  await client.end().catch(() => {});
  for (const dir of [BLOB_ROOT, DATA_ROOT]) if (dir) rmSync(dir, { recursive: true, force: true });
  delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_REAL_DB)("cinatra#4529 — a blog run files its image and its LinkedIn draft the same way before and after the move", () => {
  it("the image of a run: same type, data and bytes, and the connector's image member is never called", async () => {
    capabilities.__resetCapabilityRegistry();
    const former = registerFormerConnectorWriters();
    const beforeRun = await startedRun();
    const before = await fileImage(beforeRun);

    capabilities.__resetCapabilityRegistry();
    const afterRun = await startedRun();
    const after = await fileImage(afterRun);

    expect(former.materializeBlogImage).not.toHaveBeenCalled();
    expect(before.prompts).toEqual([RUN_VALUES.image.prompt]);
    expect(after.prompts).toEqual(before.prompts);

    const was = await filed(before.outcome.artifactId);
    const is = await filed(after.outcome.artifactId);
    expect(was.type).toBe(PICTURE_TYPE);
    expect(was.data).toMatchObject({
      post: RUN_VALUES.postArtifactId,
      placement: "featured",
      altText: RUN_VALUES.image.altText,
    });
    expect(was.bytes.toString("base64")).toBe(PNG);
    expect(is).toEqual(was);
    expect(after.outcome.artifactId).not.toBe(before.outcome.artifactId);

    for (const runId of [beforeRun, afterRun]) {
      expect(await ledger(runId, "file_image")).toMatchObject({
        path: "materialize_tool",
        extension: PICTURE_EXT,
        phase: "finalized",
        image_prompt: RUN_VALUES.image.prompt,
      });
    }
  });

  it("the LinkedIn draft of a run: same type, data and text, and the connector's draft writer is never called", async () => {
    capabilities.__resetCapabilityRegistry();
    const former = registerFormerConnectorWriters();
    const beforeRun = await startedRun();
    const before = await writeDraftStep(beforeRun);

    capabilities.__resetCapabilityRegistry();
    const afterRun = await startedRun();
    const after = await writeDraftStep(afterRun);

    expect(former.writeDraft).not.toHaveBeenCalled();

    const was = await filed(before.artifactId);
    const is = await filed(after.artifactId);
    expect(was.type).toBe(DRAFT_TYPE);
    expect(was.bytes.toString("utf8")).toBe(RUN_VALUES.content);
    expect(is).toEqual(was);
    expect(after.artifactId).not.toBe(before.artifactId);

    for (const runId of [beforeRun, afterRun]) {
      expect(await ledger(runId, "write_linkedin")).toMatchObject({
        path: "materialize_tool",
        extension: DRAFT_EXT,
        phase: "finalized",
      });
    }
  });
});
