import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resourceWithinCeiling } from "@cinatra-ai/mcp-server/obo-ceiling";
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

type StoredScope = Array<{ tier: string; id: string }>;
const ORG = { tier: "organization", id: orgId };
const WORKSPACE = { tier: "workspace", id: "workspace-1" };
const TEAM = { tier: "team", id: "team-1" };
const PERSON = { tier: "user", id: "person-1" };
const A = { tier: "project", id: "project-a" };
const B = { tier: "project", id: "project-b" };

/** A run with the scope that is stored with it. Each test writes that scope out; none derives it. */
async function seedRun(level: string, owner: string | null, projectId: string | null, scope: StoredScope | string | null) {
  const templateId = randomUUID();
  const runId = randomUUID();
  await db.query(
    `INSERT INTO "${schema}".agent_templates
       (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, owner_level, owner_id)
     VALUES ($1, $2, $1, '', '[]', '{}', 'auto', $3, $4, $5)`,
    [templateId, orgId, `@fixture/agent-${templateId}`, level, owner],
  );
  await db.query(
    `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, input_params, status, project_id, obo_ceiling)
     VALUES ($1, $2, $3, '{}', 'completed', $4, $5)`,
    [runId, templateId, orgId, projectId, Array.isArray(scope) ? JSON.stringify(scope) : scope],
  );
  return { templateId, runId, orgId };
}

/** The statements of the product that move a run to another project. */
async function move(runId: string, oldProjectId: string | null, newProjectId: string | null) {
  const { buildResourceProjectMoveQueries } = await import("@/lib/resource-project-move");
  const [update, audit] = buildResourceProjectMoveQueries({
    schemaName: schema, auditId: randomUUID(), table: "agent_runs", resourceKind: "agent_run",
    resourceId: runId, oldProjectId, newProjectId, actorId: "person-1",
  });
  expect((await db.query(update!.text, update!.values)).rowCount).toBe(1);
  await db.query(audit!.text, audit!.values);
}

function actor(principalId: string, projectIds: string[] = []): ActorContext {
  return {
    principalType: "HumanUser", principalId, organizationId: orgId, orgRole: "member",
    platformRole: "member", authSource: "ui", policyVersion: "v2", teamIds: [], projectIds,
    projectGrants: projectIds.map(projectId => ({ projectId, effectiveRole: "read", accessSource: "user" })),
  };
}

const writers = ["materializer", "first filing"] as const;

async function write(writer: typeof writers[number], run: Awaited<ReturnType<typeof seedRun>>, text = "Output") {
  const { runId } = run;
  const content = `${text} ${runId}`;
  if (writer === "first filing") {
    const result = await filing.fileFirstArtifactWrite({
      tool: "write", run: { orgId, runId, nodeId: "output", extension },
      bytes: new TextEncoder().encode(content), mime, target,
      resolveOwnership: () => materializer.resolveRunScopeOwnership(run),
      writerFields: () => ({ createdBy: "writer", title: "Output" }),
      additionalTx2Ops: () => [], readStored: ({ artifactId }) => artifactId,
      texts: { pathCollision: () => "collision", dataRejected: "data", writeFailed: "write" },
      logFields: () => ({}),
    });
    if (result.kind === "served") return result.answer;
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
      ["workspace", "workspace-1", null, [WORKSPACE, ORG], row("workspace", "workspace-1", "public")],
      ["organization", orgId, null, [ORG], row("organization", orgId, "organization")],
      ["team", "team-1", null, [TEAM, ORG], row("team", "team-1", "team")],
      ["project", "project-a", null, [A, ORG], row("organization", orgId, "private", "project-a")],
      ["project", "project-a", "project-a", [A, ORG], row("organization", orgId, "private", "project-a")],
      ["user", "person-1", null, [PERSON, ORG], row("user", "person-1", "private")],
      ["organization", orgId, "project-b", [ORG, B], row("organization", orgId, "organization", "project-b")],
      ["team", "team-1", "project-b", [TEAM, ORG, B], row("team", "team-1", "team", "project-b")],
    ])("files a run of an agent installed for %s %s, in project %s, at that place", async (level, owner, projectId, scope, expected) => {
      const run = await seedRun(level, owner, projectId, scope);
      const artifactId = await write(writer, run);
      expect(await stored(artifactId)).toEqual(expected);
      expect(await withinRun(run.runId, artifactId)).toBe(true);
    });

    // A run that another run started stores the narrower scope of both. Under a run of a
    // project the row carries that project, as for an agent that is started in it directly.
    it.each([
      ["organization", orgId, null, "a team", [TEAM, ORG], row("team", "team-1", "team")],
      ["workspace", "workspace-1", null, "a person", [PERSON, ORG], row("user", "person-1", "private")],
      ["organization", orgId, null, "a project", [A, ORG], row("organization", orgId, "private", "project-a")],
      ["user", "person-1", null, "a project", [PERSON, ORG, A], row("user", "person-1", "private", "project-a")],
      ["team", "team-1", null, "a project", [A, ORG, TEAM], row("team", "team-1", "team", "project-a")],
      ["project", "project-a", null, "a person", [A, ORG, PERSON], row("user", "person-1", "private", "project-a")],
      ["organization", orgId, "project-b", "a team", [TEAM, ORG, B], row("team", "team-1", "team", "project-b")],
    ])("files a run of an agent installed for %s %s, in project %s and started for %s, at the narrower place", async (level, owner, projectId, _starter, scope, expected) => {
      const run = await seedRun(level, owner, projectId, scope);
      const artifactId = await write(writer, run);
      expect(await stored(artifactId)).toEqual(expected);
      expect(await withinRun(run.runId, artifactId)).toBe(true);
    });

    it.each([
      ["from project A to project B", "project-a", "project-b", [ORG, A], row("organization", orgId, "private", "project-a")],
      ["out of project A", "project-a", null, [ORG, A], row("organization", orgId, "private", "project-a")],
      ["into project B, with a scope that names no project", null, "project-b", [ORG], row("organization", orgId, "organization", "project-b")],
    ])("files a result inside the stored scope after the run was moved %s", async (_move, from, to, scope, expected) => {
      const run = await seedRun("organization", orgId, from, scope);
      await move(run.runId, from, to);
      const artifactId = await write(writer, run);
      expect(await stored(artifactId)).toEqual(expected);
      expect(await withinRun(run.runId, artifactId)).toBe(true);
    });

    it("serves a repeated step after a move from its first filing, and files a new result in the stored project", async () => {
      const run = await seedRun("organization", orgId, "project-a", [ORG, A]);
      const first = await write(writer, run);
      expect(await stored(first)).toEqual(row("organization", orgId, "organization", "project-a"));
      await move(run.runId, "project-a", "project-b");
      const before = await storedSoFar();
      expect(await write(writer, run)).toBe(first);
      expect(await storedSoFar()).toEqual(before);
      const later = await write(writer, run, "Later output");
      expect(later).not.toBe(first);
      expect(await stored(later)).toEqual(row("organization", orgId, "private", "project-a"));
    });

    it.each([
      ["missing", null],
      ["unreadable", "{"],
      ["of another organization", [{ tier: "organization", id: "org-other" }]],
    ])("refuses the result of a run whose stored scope is %s, and stores nothing", async (_scope, scope) => {
      const run = await seedRun("organization", orgId, null, scope);
      const before = await storedSoFar();
      await expect(write(writer, run)).rejects.toThrow(/outside the stored scope of the run/);
      expect(await storedSoFar()).toEqual(before);
    });

    it("lets a member of the project of the agent open the artifact, and nobody outside it", async () => {
      const artifactId = await write(writer, await seedRun("project", "project-a", null, [A, ORG]));
      const read = (viewer: ActorContext) => service.readArtifactForDetail({ orgId, artifactId, actor: viewer });
      expect(read(actor("member", ["project-a"]))).toMatchObject({ kind: "ok", artifact: { artifactId } });
      expect(read(actor("outside")).kind).not.toBe("ok");
      expect(read(actor("other", ["project-b"])).kind).not.toBe("ok");
    });

    it("takes the project from the scope of the run, not from the request frame", async () => {
      const run = await seedRun("organization", orgId, null, [ORG]);
      const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
      const id = await mcpRequestContextStorage.run(
        { projectContext: { projectId: "project-b" } }, () => write(writer, run),
      );
      expect(await stored(id)).toEqual(row("organization", orgId, "organization"));
    });

    it("refuses the result of an agent of one project in a run of another, and stores nothing", async () => {
      const run = await seedRun("project", "project-a", "project-b", [A, ORG, B]);
      const before = await storedSoFar();
      await expect(write(writer, run)).rejects.toThrow(/outside the stored scope of the run/);
      expect(await storedSoFar()).toEqual(before);
    });

    // The only row that such a scope allows is open to the whole team or workspace.
    it.each([
      ["a team", [A, ORG, TEAM]],
      ["a workspace", [A, ORG, { tier: "workspace", id: "workspace-1" }]],
    ])("refuses the private result of an agent of a project that was started for %s, and stores nothing", async (_starter, scope) => {
      const run = await seedRun("project", "project-a", null, scope);
      const before = await storedSoFar();
      await expect(write(writer, run)).rejects.toThrow(/outside the stored scope of the run/);
      expect(await storedSoFar()).toEqual(before);
    });

    it("refuses the result of an agent of a team without an owner, and stores nothing", async () => {
      const run = await seedRun("team", null, null, [ORG]);
      const before = await storedSoFar();
      await expect(write(writer, run)).rejects.toThrow(/outside the stored scope of the run/);
      expect(await storedSoFar()).toEqual(before);
    });

    it("refuses an archived project of the agent, and stores nothing but the ledger claim", async () => {
      const run = await seedRun("project", "archived", null, [{ tier: "project", id: "archived" }, ORG]);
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
