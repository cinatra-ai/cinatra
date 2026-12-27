import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { scopeOwnershipFromCeilingChain, type OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { mcpRequestContextStorage as frames, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { createObjectsPrimitiveHandlers } from "@cinatra-ai/objects/mcp-handlers";
import { requireObjectsProvider } from "@cinatra-ai/sdk-extensions";
import type { ProjectGrant } from "@/lib/authz/actor-context";
import { resolveRunScopeOwnership } from "@/lib/artifacts/run-artifact-materializer";
import { historyAwareUpsert } from "@/lib/object-history/canonical-writer";
import { upsertObject } from "@/lib/objects-store";
import { sessionAuthorityFromResolvedRole } from "@/lib/org-write/authority";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import "@/lib/register-objects-provider";
import { deriveRunOboCeilingJson } from "../../../packages/agents/src/agent-run-serde";

vi.mock("../../../packages/objects/src/classifier", () => ({
  classifyObject: async (normalizedData: unknown, type: string) => ({
    type, normalizedData, confidence: 1, isNewType: false,
  }),
}));

// Vitest cannot resolve the default reader's require("@/...") alias.
vi.mock("@/lib/project-writable", async (original) => {
  const real = await original<typeof import("@/lib/project-writable")>();
  return {
    ...real,
    assertProjectWritable: (...[actor, id, mode]: Parameters<typeof real.assertProjectWritable>) =>
      real.assertProjectWritable(actor, id, mode, {
        readProjectRow: async projectId => {
          const { rows } = await db.query(
            'SELECT id, archived_at AS "archivedAt" FROM projects WHERE id = $1', [projectId],
          );
          return rows[0] ?? null;
        },
      }),
  };
});

const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
const contact = "@cinatra-ai/entity-contacts:contact";
const other = "@example/records:item";
const orgId = "org";
const userId = "owner";
const org: OboCeilingChain = [{ tier: "organization", id: orgId }];
const inA = { projectContext: { projectId: "a" } };
const inB = { projectContext: { projectId: "b" } };
const grants = ["a", "b", "archive"].map<ProjectGrant>(projectId => ({
  projectId, effectiveRole: "write", accessSource: "user",
}));
const authority = sessionAuthorityFromResolvedRole(orgId, "member");
const actor = {
  actorType: "model", source: "agent", roles: ["member"], userId, orgId, organizationId: orgId,
  teamIds: ["team"], projectGrants: grants, orgWriteAuthority: authority,
};
const handlers = createObjectsPrimitiveHandlers();

beforeAll(async () => {
  await db.connect();
  const { rows } = await db.query("SELECT current_database() AS name");
  expect(rows[0].name).toMatch(/^run_area_[0-9a-f]{32}$/);
  ensurePostgresSchema();
  await db.query("SET search_path TO cinatra_x7167, public");
  await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [orgId]);
  await db.query(`INSERT INTO projects (id, name, slug, owner_level, owner_id, organization_id)
    VALUES ('a', 'A', 'a', 'organization', $1, $1),
           ('b', 'B', 'b', 'organization', $1, $1),
           ('archive', 'Archive', 'archive', 'organization', $1, $1)`, [orgId]);
  for (const type of [contact, other]) {
    requireObjectsProvider().registerObjectType({
      type, category: "profile", schema: z.object({ external_id: z.string() }).passthrough(),
      lifecycle: { sources: ["agent"], mutableBy: ["agent"] },
      renderers: { listRow: null, card: null, detail: null },
    });
  }
});

afterAll(async () => { await db.end(); });

async function stored(id: string) {
  const { rows } = await db.query<{
    id: string;
    version: number;
    data: { external_id: string; revision: string };
  }>("SELECT * FROM objects WHERE id = $1", [id]);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function save(frame: McpRequestContext, typeHint = contact, key: string = randomUUID()) {
  const { objectId } = await frames.run(frame, () => requireObjectsProvider().saveObject({
    actor, typeHint, mode: "agentic", rawData: { external_id: key, revision: randomUUID() },
  }));
  return stored(objectId);
}

async function moves(id: string) {
  return (await db.query(`SELECT old_project_id, new_project_id FROM resource_project_moves
    WHERE resource_kind = 'object' AND resource_id = $1`, [id])).rows;
}

function read(objectId: string, reader: object) {
  return handlers.objects_get({
    primitiveName: "objects_get", input: { objectId }, mode: "agentic",
    actor: { actorType: "human", source: "ui", orgRole: "member", orgId, organizationId: orgId, ...reader } as never,
  });
}

const areas: { area: string; chain: OboCeilingChain; inside: object; outside: object }[] = [
  { area: "team", chain: [{ tier: "team", id: "team" }, ...org],
    inside: { userId: "member", teamIds: ["team"] }, outside: { userId: "outside" } },
  { area: "project", chain: [{ tier: "project", id: "a" }, ...org],
    inside: { userId: "member", projectGrants: grants.filter(g => g.projectId === "a") }, outside: { userId: "outside" } },
  { area: "organization", chain: org, inside: { userId: "member" },
    outside: { userId: "outside", orgId: "other", organizationId: "other" } },
  { area: "person", chain: [{ tier: "user", id: userId }, ...org],
    inside: { userId }, outside: { userId: "outside" } },
];

it.each(areas)("creates and reads a $area run entry within its area", async ({ chain, inside, outside }) => {
  const row = await save({ oboCeiling: chain });
  const expected = scopeOwnershipFromCeilingChain(chain, orgId);
  expect(row).toMatchObject({
    owner_level: expected.ownerLevel, owner_id: expected.ownerId,
    visibility: expected.visibility, project_id: expected.projectId,
  });
  await expect(read(row.id, inside)).resolves.toMatchObject({ object: { id: row.id } });
  await expect(read(row.id, outside)).resolves.toEqual({ object: null });
});

it("refines an organization-wide run with project B", async () => {
  expect(await save({ ...inB, oboCeiling: org })).toMatchObject({
    owner_level: "organization", owner_id: orgId, visibility: "organization", project_id: "b",
  });
});

// Stated limit: the page a run was started from does not decide the area yet.
// An entry and an artifact of the same run follow the installation alike.
it.each(["team", "project"])("files an organization-wide agent started from a %s page like its artifacts", async kind => {
  const [templateId, runId] = [randomUUID(), randomUUID()];
  await db.query(`INSERT INTO agent_templates
      (id, name, source_nl, compiled_plan, input_schema, approval_policy, org_id, package_name, owner_level, owner_id)
    VALUES ($1, 'Agent', 'test', '[]', '{}', '{"steps":[]}', $2, $1, 'organization', $2)`, [templateId, orgId]);
  await db.query(`INSERT INTO agent_runs (id, template_id, input_params, status, org_id, launch_scope_anchor)
    VALUES ($1, $2, '{}', 'running', $3, $4)`,
  [runId, templateId, orgId, JSON.stringify({ v: 1, kind, id: kind === "team" ? "team" : "a" })]);
  const chain = JSON.parse((await deriveRunOboCeilingJson({ templateId, orgId, projectId: null }))!) as OboCeilingChain;
  const artifact = await resolveRunScopeOwnership({ templateId, runId, orgId });
  expect(artifact).toMatchObject({ ownerLevel: "organization", visibility: "organization", projectId: null });
  expect(await save({ oboCeiling: chain, runId })).toMatchObject({
    owner_level: artifact.ownerLevel, owner_id: artifact.ownerId,
    visibility: artifact.visibility, project_id: artifact.projectId,
  });
});

it("saves new data from B without moving the entry from A", async () => {
  const before = await save(inA);
  const after = await save(inB, contact, before.data.external_id);
  expect(after).toMatchObject({ id: before.id, project_id: "a", version: 2 });
  expect(after.data.revision).not.toBe(before.data.revision);
  expect(await moves(before.id)).toEqual([]);
});

async function update(objectId: string, patch: object) {
  await frames.run(inB, () => handlers.objects_update({
    primitiveName: "objects_update", mode: "agentic", actor: actor as never, input: { objectId, ...patch },
  }));
  return stored(objectId);
}

it("keeps A on a data-only objects_update from B", async () => {
  const row = await save(inA);
  expect(await update(row.id, { data: { revision: "updated" } })).toMatchObject({
    project_id: "a", data: { revision: "updated" },
  });
});

it("keeps an unbound entry unbound on a save from B", async () => {
  const row = await save({});
  expect(await save(inB, contact, row.data.external_id)).toMatchObject({ id: row.id, project_id: null });
});

it("keeps A on a save without a project", async () => {
  const row = await save(inA);
  expect(await save({}, contact, row.data.external_id)).toMatchObject({ id: row.id, project_id: "a" });
});

it.each(["upsertObject", "historyAwareUpsert"])("keeps A when %s writes from B", async writer => {
  const row = await save(inA);
  const input = { id: row.id, orgId, type: contact, data: { ...row.data, revision: "updated" } };
  frames.run(inB, () => {
    if (writer === "upsertObject") upsertObject(input);
    else historyAwareUpsert(input, {
      expectedBaseVersion: row.version, historyEffect: "reversible-internal",
      actor: { actorKind: "user", actorId: userId, orgId }, authority,
    });
  });
  expect(await stored(row.id)).toMatchObject({ project_id: "a", data: { revision: "updated" } });
});

it("rejects a save from B when the stored project is archived", async () => {
  const row = await save({ projectContext: { projectId: "archive" } });
  await db.query("UPDATE projects SET archived_at = now() WHERE id = 'archive'");
  await expect(save(inB, contact, row.data.external_id)).rejects.toMatchObject({
    name: "AuthzError", statusCode: 403, message: "Project is archived; new writes rejected (archive)",
  });
  expect(await stored(row.id)).toEqual(row);
});

it("records exactly one explicit objects_update move from A to B", async () => {
  const row = await save(inA);
  expect(await update(row.id, { projectId: "b" })).toMatchObject({ project_id: "b" });
  expect(await moves(row.id)).toEqual([{ old_project_id: "a", new_project_id: "b" }]);
});

it("still binds an unbound entry of another type to B", async () => {
  const row = await save({}, other);
  expect(await save(inB, other, row.data.external_id)).toMatchObject({ id: row.id, project_id: "b" });
});

it("still refuses a save from B over A for another type", async () => {
  const row = await save(inA, other);
  await expect(save(inB, other, row.data.external_id)).rejects.toThrow(
    "bound to a different project than the active project context",
  );
});

it("defaults to the person's own entry without a ceiling", async () => {
  expect(await save({})).toMatchObject({
    owner_level: "user", owner_id: userId, visibility: "private", project_id: null,
  });
});
