import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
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
vi.mock("@/lib/verdaccio-config", async (original) => ({
  ...await original<Record<string, unknown>>(),
  loadVerdaccioConfigForReads: async () => ({}),
}));
vi.mock("@cinatra-ai/registries", async (original) => ({
  ...await original<Record<string, unknown>>(),
  getAgentPackage: async () => ({
    manifest: { cinatra: { packageType: "agent", produces: [{ extension, objectTypeId }] } },
  }),
}));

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
let authoring: typeof import("../artifact-authoring");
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
      skills: { authoring: [`${extension}:write`] },
    },
    dispositions: { projection: "artifact-safe" },
  } as never, extension);
  await db.query(
    `INSERT INTO "${schema}".artifact_type_claims
       (id, scope, object_type_id, claim_kind, extension_package, extension_version, status, generation, dispositions)
     VALUES ('claim', $1, $2, 'dedicated', $3, '1.0.0', 'active', 1, '{"projection":"artifact-safe"}')`,
    [`org:${orgId}`, objectTypeId, extension],
  );
  for (const id of ["project-a", "project-b", "archived"]) {
    await db.query(
      `INSERT INTO "${schema}".projects (id, name, slug, owner_level, owner_id, organization_id, archived_at)
       VALUES ($1, $1, $1, 'organization', $2, $2, CASE WHEN $1 = 'archived' THEN now() END)`,
      [id, orgId],
    );
  }
  materializer = await import("../run-artifact-materializer");
  filing = await import("../first-artifact-filing");
  authoring = await import("../artifact-authoring");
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

async function seedRun(level: string, owner: string, projectId: string | null = null, organization = orgId) {
  const templateId = randomUUID();
  const runId = randomUUID();
  await db.query(
    `INSERT INTO "${schema}".agent_templates
       (id, org_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, owner_level, owner_id)
     VALUES ($1, $2, $1, '', '[]', '{}', 'auto', $3, $4, $5)`,
    [templateId, organization, `@fixture/agent-${templateId}`, level, owner],
  );
  await db.query(
    `INSERT INTO "${schema}".agent_runs (id, template_id, org_id, input_params, status, project_id)
     VALUES ($1, $2, $3, '{}', 'completed', $4)`,
    [runId, templateId, organization, projectId],
  );
  return { templateId, runId, orgId: organization };
}

function actor(principalId: string, teamIds: string[] = [], projectIds: string[] = []): ActorContext {
  return {
    principalType: "HumanUser", principalId, organizationId: orgId, orgRole: "member",
    platformRole: "member", authSource: "ui", policyVersion: "v2", teamIds, projectIds,
    projectGrants: projectIds.map(projectId => ({ projectId, effectiveRole: "read", accessSource: "user" })),
  };
}

function author(runId?: string) {
  return authoring.authorArtifact({
    orgId, runId, actor: actor("writer"), extension, declaredMime: mime,
    title: "Output", content: `Authored output ${runId ?? "chat"}`,
  });
}

const writers = ["materializer", "first filing", "authoring"] as const;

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
  const result = writer === "authoring" ? await author(runId) : await materializer.writeClaimedArtifact({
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

async function counts() {
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM "${schema}".objects) AS objects,
            (SELECT count(*) FROM "${schema}".authoring_invocation_ledger WHERE status = 'open') AS open_steps`,
  );
  return rows[0];
}

describe.skipIf(!hasDb)("run output scope", () => {
  describe.each(writers)("%s", writer => {
    it.each([
      ["workspace", "workspace-1", row("workspace", "workspace-1", "public")],
      ["organization", orgId, row("organization", orgId, "organization")],
      ["team", "team-1", row("team", "team-1", "team")],
      ["project", "project-a", row("organization", orgId, "private", "project-a")],
      ["user", "person-1", row("user", "person-1", "private")],
    ] as const)("stores the scope of a run of an agent installed for: %s", async (level, owner, expected) => {
      const run = await seedRun(level, owner);
      const artifactId = await write(writer, run);
      expect(await stored(artifactId)).toEqual(expected);
      if (level === "team" || level === "project") {
        const member = level === "team" ? actor("member", [owner]) : actor("member", [], [owner]);
        const read = (viewer: ActorContext) => service.readArtifactForDetail({ orgId, artifactId, actor: viewer });
        expect(read(member)).toMatchObject({ kind: "ok", artifact: { artifactId } });
        expect(read(actor("outside")).kind).not.toBe("ok");
      }
    });

    it.each([
      ["project", "project-a", row("organization", orgId, "private", "project-a")],
      ["organization", orgId, row("organization", orgId, "organization", "project-b")],
    ] as const)("stores the scope of a run in project B of an agent installed for: %s", async (level, owner, expected) => {
      const run = await seedRun(level, owner, "project-b");
      const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
      const id = await mcpRequestContextStorage.run(
        { projectContext: { projectId: "project-b" } }, () => write(writer, run),
      );
      expect(await stored(id)).toEqual(expected);
    });

    it("takes the project from the run's scope, not from the request frame", async () => {
      const run = await seedRun("organization", orgId);
      const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
      const id = await mcpRequestContextStorage.run(
        { projectContext: { projectId: "project-b" } }, () => write(writer, run),
      );
      expect(await stored(id)).toEqual(row("organization", orgId, "organization"));
    });

    it("refuses an archived installation project without filing an artifact", async () => {
      const run = await seedRun("project", "archived");
      const before = await counts();
      await expect(write(writer, run)).rejects.toThrow(writer === "first filing" ? /write_refused/ : /archived/);
      expect(await counts()).toEqual(before);
    });

    it("waits for an archive that is under way, then files nothing", async () => {
      const project = "late-" + randomUUID();
      await db.query(
        `INSERT INTO "${schema}".projects (id, name, slug, owner_level, owner_id, organization_id)
         VALUES ($1, $1, $1, 'organization', $2, $2)`, [project, orgId],
      );
      const run = await seedRun("project", project);
      const before = await counts();
      const other = new Client({ connectionString });
      await other.connect();
      try {
        await other.query("BEGIN");
        await other.query(`UPDATE "${schema}".projects SET archived_at = now() WHERE id = $1`, [project]);
        // The writer blocks this thread, so the database itself commits once the writer waits for the archive.
        const archived = other.query(`DO $$ BEGIN
          FOR i IN 1..200 LOOP
            PERFORM pg_stat_clear_snapshot();
            IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) THEN RETURN; END IF;
            PERFORM pg_sleep(0.05);
          END LOOP;
          RAISE EXCEPTION 'No writer waited for the archive';
        END $$; COMMIT`).then(() => "committed", (error: Error) => error.message);
        await expect(write(writer, run)).rejects.toThrow(writer === "first filing" ? /write_refused/ : /archived/);
        expect(await archived).toBe("committed");
        expect(await counts()).toEqual(before);
      } finally {
        await other.end();
      }
    });
  });

  it("keeps chat authoring organization-owned", async () => {
    const result = await author();
    if (!result.ok) throw new Error(result.message);
    expect(await stored(result.artifactId)).toEqual({
      ownerLevel: "organization", ownerId: orgId, visibility: "organization", projectId: null,
    });
  });

  it("refuses unknown and foreign runs before opening a step", async () => {
    const foreign = await seedRun("organization", "other", null, "other");
    const before = await counts();
    for (const runId of [randomUUID(), foreign.runId]) {
      expect(await author(runId)).toMatchObject({ ok: false, reason: "access-denied" });
      expect(await counts()).toEqual(before);
      const steps = await db.query(`SELECT 1 FROM "${schema}".authoring_invocation_ledger WHERE run_id = $1`, [runId]);
      expect(steps.rows).toHaveLength(0);
    }
  });
});
