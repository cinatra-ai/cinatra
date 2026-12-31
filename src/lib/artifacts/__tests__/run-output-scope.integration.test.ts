import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { deriveOboCeilingChain, resourceWithinCeiling } from "@cinatra-ai/mcp-server/obo-ceiling";
import type { ActorContext } from "@/lib/authz/actor-context";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The tier config aliases the database module to an inert stand-in; this suite writes to the real one.
vi.mock("@/lib/database", () => import("../../database"));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
vi.mock("@cinatra-ai/skills", async (original) => ({
  ...await original<Record<string, unknown>>(),
  resolveDeclaredSkillEdgeForPackage: async () => null,
}));
vi.mock("../matcher-enqueue", () => ({ enqueueArtifactMatchRun: async () => {} }));

const connectionString = process.env.SUPABASE_DB_URL ?? "";
const hasDb = !!connectionString && !isPlaceholderDbUrl(connectionString);
if (!hasDb && process.env.CINATRA_LIFECYCLE_C_W8_REALDB === "1") {
  throw new Error("Set SUPABASE_DB_URL to a scratch database for test:lifecycle-c-w8.");
}

const schema = `cinatra_test_scope_7632_${randomUUID().replaceAll("-", "")}`;
const orgId = "org-scope";
const extension = "@fixture/scope-artifact";
const objectTypeId = `${extension}:artifact`;
const mime = "text/plain";
const target = { objectTypeId, acceptedFileMimeTypes: [mime] };
const db = new Client({ connectionString });
let createdSchema = false;
let root: string;
let materializer: typeof import("../run-artifact-materializer");
let filing: typeof import("../first-artifact-filing");
let service: typeof import("../artifact-service");

beforeAll(async () => {
  if (!hasDb) return;
  root = mkdtempSync(join(tmpdir(), "scope-7632-"));
  vi.stubEnv("SUPABASE_SCHEMA", schema);
  vi.stubEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
  await db.connect();
  await db.query(`CREATE SCHEMA "${schema}"`);
  createdSchema = true;
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(db, buildCreateStoreSchemaQueries(schema));
  vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);

  const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
  objectTypeRegistry.register({
    type: objectTypeId,
    category: "report",
    schema: z.record(z.string(), z.unknown()),
    lifecycle: { sources: ["agent", "user", "import"], mutableBy: ["agent", "user"] },
    renderers: { listRow: null, card: null, detail: null },
    isArtifact: {
      accepts: { file: { mimeTypes: [mime] } },
    },
    dispositions: { projection: "artifact-safe" },
  } as never, extension);
  await db.query(
    `INSERT INTO "${schema}".artifact_type_claims
       (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
     VALUES ('claim', $1, $2, 'dedicated', $3, '1.0.0', 'active', 1, '{"projection":"artifact-safe"}')`,
    [`org:${orgId}`, objectTypeId, extension],
  );
  for (const id of ["project-a", "project-b", "archived", "archived-late"]) {
    await db.query(
      `INSERT INTO "${schema}".projects (id, name, slug, owner_level, owner_id, organization_id, archived_at)
       VALUES ($1, $1, $1, 'organization', $2, $2, CASE WHEN $1 = 'archived' THEN now() END)`,
      [id, orgId],
    );
  }
  materializer = await import("../run-artifact-materializer");
  filing = await import("../first-artifact-filing");
  service = await import("../artifact-service");
});

afterAll(async () => {
  if (!hasDb) return;
  try {
    if (createdSchema) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
  } finally {
    await db.end();
    if (root) rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

/** A run as a start stores it: with the limit that its reads ask, derived from the same place. */
async function seedRun(level: string, owner: string, projectId: string | null = null) {
  const templateId = randomUUID();
  const runId = randomUUID();
  const limit = deriveOboCeilingChain({ ownerLevel: level, ownerId: owner, orgId, projectId });
  await db.query(
    `INSERT INTO "${schema}".agent_templates
       (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, owner_level, owner_id)
     VALUES ($1, $2, $1, '', '[]', '{}', 'auto', $3, $4, $5)`,
    [templateId, orgId, `@fixture/agent-${templateId}`, level, owner],
  );
  await db.query(
    `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, input_params, status, project_id, obo_ceiling)
     VALUES ($1, $2, $3, '{}', 'completed', $4, $5)`,
    [runId, templateId, orgId, projectId, JSON.stringify(limit)],
  );
  return { templateId, runId, orgId };
}

function actor(principalId: string, projectIds: string[] = []): ActorContext {
  return {
    principalType: "HumanUser", principalId, organizationId: orgId, orgRole: "member",
    platformRole: "member", authSource: "ui", policyVersion: "v2", teamIds: [], projectIds,
    projectGrants: projectIds.map(projectId => ({ projectId, effectiveRole: "read", accessSource: "user" })),
  };
}

const writers = ["materializer", "first filing"] as const;

async function write(writer: typeof writers[number], run: Awaited<ReturnType<typeof seedRun>>) {
  const { runId } = run;
  const content = `Output ${runId}`;
  if (writer === "first filing") {
    const result = await filing.fileFirstArtifactWrite({
      tool: "write", run: { orgId, runId, nodeId: "output", extension },
      bytes: new TextEncoder().encode(content), mime, target,
      resolveOwnership: () => materializer.resolveRunScopeOwnership(run),
      writerFields: () => ({ createdBy: "writer", title: "Output" }),
      additionalTx2Ops: () => [], readStored: () => { throw new Error("Unexpected reuse"); },
      texts: { pathCollision: () => "collision", dataRejected: "data", writeFailed: "write" },
      logFields: () => ({}),
    });
    if (result.kind !== "filed") throw new Error(JSON.stringify(result));
    return result.artifactId;
  }
  const result = await materializer.writeClaimedArtifact({
    orgId, runId, outputId: "output", nodeId: null, path: "end_node_binding",
    createdBy: "writer", title: "Output", extension, content, mime, mimeDescription: "output",
    resolvedTarget: target, ownership: await materializer.resolveRunScopeOwnership(run),
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.artifactId;
}

async function stored(id: string) {
  const { rows } = await db.query(
    `SELECT owner_level AS "ownerLevel", owner_id AS "ownerId", visibility, project_id AS "projectId"
     FROM "${schema}".objects WHERE id = $1`, [id],
  );
  return rows[0];
}

function row(ownerLevel: string, ownerId: string, visibility: string, projectId: string | null = null) {
  return { ownerLevel, ownerId, visibility, projectId };
}

/** Does the stored artifact lie inside the limit that the run stores for what it reads? */
async function withinRun(runId: string, artifactId: string) {
  const { rows } = await db.query(`SELECT obo_ceiling FROM "${schema}".agent_runs WHERE id = $1`, [runId]);
  const { ownerLevel, ownerId, projectId } = await stored(artifactId);
  return resourceWithinCeiling({ orgId, owner: { tier: ownerLevel, id: ownerId }, projectId }, JSON.parse(rows[0].obo_ceiling));
}

/** Everything that a write of an artifact stores: its rows, its ledger claim in any phase, and its file. */
async function storedSoFar() {
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM "${schema}".objects) AS objects,
            (SELECT count(*) FROM "${schema}".representation) AS revisions,
            (SELECT count(*) FROM "${schema}".resource) AS resources,
            (SELECT count(*) FROM "${schema}".artifact_blobs) AS blobs,
            (SELECT count(*) FROM "${schema}".artifact_materializations) AS claims,
            (SELECT count(*) FROM "${schema}".artifact_materializations WHERE phase = 'finalized') AS filings`,
  );
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return { ...rows[0], files: files.length };
}

describe.skipIf(!hasDb)("run output scope", () => {
  describe.each(writers)("%s", writer => {
    it.each([
      ["workspace", "workspace-1", null, row("workspace", "workspace-1", "public")],
      ["organization", orgId, null, row("organization", orgId, "organization")],
      ["team", "team-1", null, row("team", "team-1", "team")],
      ["project", "project-a", null, row("organization", orgId, "private", "project-a")],
      ["project", "project-a", "project-a", row("organization", orgId, "private", "project-a")],
      ["user", "person-1", null, row("user", "person-1", "private")],
      ["organization", orgId, "project-b", row("organization", orgId, "organization", "project-b")],
      ["team", "team-1", "project-b", row("team", "team-1", "team", "project-b")],
    ] as const)("stores the scope of a run of an agent installed for %s %s, in project %s", async (level, owner, projectId, expected) => {
      const run = await seedRun(level, owner, projectId);
      const artifactId = await write(writer, run);
      expect(await stored(artifactId)).toEqual(expected);
      expect(await withinRun(run.runId, artifactId)).toBe(true);
    });

    it("lets a member of the project of the agent open the artifact, and nobody outside it", async () => {
      const artifactId = await write(writer, await seedRun("project", "project-a"));
      const read = (viewer: ActorContext) => service.readArtifactForDetail({ orgId, artifactId, actor: viewer });
      expect(read(actor("member", ["project-a"]))).toMatchObject({ kind: "ok", artifact: { artifactId } });
      expect(read(actor("outside")).kind).not.toBe("ok");
      expect(read(actor("other", ["project-b"])).kind).not.toBe("ok");
    });

    it("takes the project from the scope of the run, not from the request frame", async () => {
      const run = await seedRun("organization", orgId);
      const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
      const id = await mcpRequestContextStorage.run(
        { projectContext: { projectId: "project-b" } }, () => write(writer, run),
      );
      expect(await stored(id)).toEqual(row("organization", orgId, "organization"));
    });

    it("refuses the result of an agent of one project in a run of another, and stores nothing", async () => {
      const run = await seedRun("project", "project-a", "project-b");
      const before = await storedSoFar();
      await expect(write(writer, run)).rejects.toThrow(/outside the place of the run/);
      expect(await storedSoFar()).toEqual(before);
    });

    it("refuses an archived project of the agent, and stores nothing but the ledger claim", async () => {
      const run = await seedRun("project", "archived");
      const before = await storedSoFar();
      await expect(write(writer, run)).rejects.toThrow(writer === "first filing" ? /write_refused/ : /archived/);
      expect(await storedSoFar()).toEqual({ ...before, claims: String(Number(before.claims) + 1) });
    });
  });

  it("refuses a project that is archived while the bytes are read", async () => {
    const { createSemanticArtifact } = await import("../artifact-creation");
    const before = await storedSoFar();
    await expect(createSemanticArtifact({
      orgId, objectType: objectTypeId, createdBy: "writer", ownerLevel: "organization", ownerId: orgId,
      runScopeProjectId: "archived-late", title: "Output", declaredMime: mime, skipFallbackClassification: true,
      stream: (async function* () {
        await db.query(`UPDATE "${schema}".projects SET archived_at = now() WHERE id = 'archived-late'`);
        yield new TextEncoder().encode("Late output");
      })(),
    })).rejects.toThrow(/archived/);
    expect(await storedSoFar()).toMatchObject({ objects: before.objects, revisions: before.revisions });
  });
});
