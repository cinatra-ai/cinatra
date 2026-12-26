import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentAuthPolicySchema } from "../auth-policy-types";
import { readZipFiles } from "../zip-helpers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `template_access_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const otherOrg = randomUUID();
const team = randomUUID();
const users = {
  teammate: randomUUID(), member: randomUUID(), former: randomUUID(), creator: randomUUID(),
  orgAdmin: randomUUID(), platformAdmin: randomUUID(), outsider: randomUUID(),
};
type Person = keyof typeof users;

vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<typeof import("@/lib/auth-session")>()),
  getAuthSession: async () => ({
    user: { id: "session-admin", role: "admin" },
    session: { activeOrganizationId: org },
  }),
}));

// The objects mirror would dispatch a separate background indexing job.
vi.mock("@cinatra-ai/objects", async (original) => ({
  ...(await original<typeof import("@cinatra-ai/objects")>()),
  createDeterministicObjectsClient: () => ({ save: async () => undefined }),
}));

let admin: Client;
let store: typeof import("../store");
let handlers: ReturnType<typeof import("../mcp/handlers").createAgentBuilderPrimitiveHandlers>;

function actorFor(person: Person) {
  return {
    actorType: "model" as const, source: "agent" as const, userId: users[person],
    orgId: person === "outsider" || person === "platformAdmin" ? otherOrg : org,
    ...(person === "platformAdmin" ? { platformRole: "platform_admin" as const } : {}),
  };
}

async function seedPeople() {
  for (const id of [org, otherOrg]) {
    await admin.query('INSERT INTO public."organization" (id,name,slug,"createdAt") VALUES ($1,$1,$1,now())', [id]);
  }
  for (const person of Object.keys(users) as Person[]) {
    const { userId, orgId } = actorFor(person);
    await admin.query(
      `INSERT INTO public."user" (id,name,email,"emailVerified","createdAt","updatedAt",role)
       VALUES ($1,$1,$2,true,now(),now(),'user')`, [userId, `${userId}@example.invalid`],
    );
    if (person === "former") continue;
    await admin.query(
      `INSERT INTO public."member" (id,"userId","organizationId",role,"createdAt") VALUES ($1,$2,$3,$4,now())`,
      [randomUUID(), userId, orgId, person === "orgAdmin" ? "admin" : "member"],
    );
  }
  await admin.query('INSERT INTO public."team" (id,name,slug,"organizationId","createdAt") VALUES ($1,$1,$1,$2,now())', [team, org]);
  await admin.query('INSERT INTO public."teamMember" (id,"teamId","userId","createdAt") VALUES ($1,$2,$3,now())',
    [randomUUID(), team, users.teammate]);
}

const settings = ["team", "organization", "unset"] as const;
type Setting = typeof settings[number];

function policyFor(setting: Setting) {
  const visibility = setting === "team" ? [`team:${team}`] : [`org:${org}`];
  return setting === "unset" ? null : JSON.stringify({
    runListVisibility: visibility, runDataVisibility: visibility, runExecuteVisibility: visibility, allowRunSharing: false,
  });
}

async function seedAgent(
  setting: Setting,
  creatorId: string = users.creator,
  { stored, copy } = { stored: setting, copy: setting },
) {
  const templateId = randomUUID();
  await admin.query(
    `INSERT INTO "${schema}".agent_templates
       (id,org_id,owner_level,owner_id,creator_id,agent_auth_policy,name,source_nl,compiled_plan,input_schema,approval_policy)
     VALUES ($1,$2,$3,$4,$5,$6,'first','seed','[]','{}','{"steps":[]}')`,
    [templateId, org, setting === "team" ? "team" : "organization", setting === "team" ? team : org,
      creatorId, policyFor(copy)],
  );
  if (stored !== "unset") {
    await admin.query(
      `INSERT INTO "${schema}".extension_access_policy (resource_kind, resource_id, policy, updated_at)
       VALUES ('agent_template', $1, $2::jsonb, now())`,
      [templateId, policyFor(stored)],
    );
  }
  const first = await store.readAgentTemplateById(templateId);
  const from = await store.createAgentTemplateVersionIfChanged(first!);
  const second = await store.updateAgentTemplate(templateId, { name: "second" });
  const to = await store.createAgentTemplateVersionIfChanged(second!);
  return { templateId, fromVersionId: from.version.id, toVersionId: to.version.id };
}

async function versionHistory(templateId: string) {
  const { rows } = await admin.query(
    `SELECT * FROM "${schema}".agent_template_versions WHERE template_id = $1 ORDER BY version_number, id`,
    [templateId],
  );
  return rows;
}

// Read covers get, export, version list, version get and diff.
// Edit adds update and rollback. None means all seven report a missing resource.
const access = [
  { person: "teammate",      team: "read", organization: "read", unset: "read" },
  { person: "member",        team: "none", organization: "read", unset: "read" },
  { person: "former",        team: "none", organization: "none", unset: "read" },
  { person: "former",        team: "none", organization: "none", unset: "read", creatorId: users.former },
  { person: "creator",       team: "edit", organization: "edit", unset: "edit" },
  { person: "orgAdmin",      team: "read", organization: "edit", unset: "read" },
  { person: "platformAdmin", team: "edit", organization: "edit", unset: "edit" },
  { person: "outsider",      team: "none", organization: "none", unset: "none" },
] as const;

describe.skipIf(!url || isPlaceholderDbUrl(url))("template tools follow the stored setting", () => {
  const previousSchema = process.env.SUPABASE_SCHEMA;
  const previousInit = globalThis.__cinatraPostgresSchemaInitialized;

  const previousPools = new Set(globalThis.__cinatraPooledDb?.values());
  const previousAgentPool = globalThis.__cinatraAgentBuilderPool;
  const previousAuthPool = globalThis.__cinatraBetterAuthPool;
  const previousAuditPool = globalThis.__cinatraAuditPool;

  beforeAll(async () => {
    globalThis.__cinatraAgentBuilderPool = undefined;
    globalThis.__cinatraBetterAuthPool = undefined;
    globalThis.__cinatraAuditPool = undefined;
    admin = new Client({ connectionString: url });
    process.env.SUPABASE_SCHEMA = schema;
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema));
    // Exercise export of templates without package identities in this schema only.
    await admin.query(`ALTER TABLE "${schema}".agent_templates ALTER COLUMN package_name DROP NOT NULL`);
    globalThis.__cinatraPostgresSchemaInitialized = true;
    await seedPeople();
    store = await import("../store");
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    handlers = createAgentBuilderPrimitiveHandlers();
  }, 90_000);

  afterAll(async () => {
    try {
      const shared = [...(globalThis.__cinatraPooledDb?.entries() ?? [])]
        .filter(([, pool]) => !previousPools.has(pool));
      const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
      await Promise.all([
        globalThis.__cinatraAgentBuilderPool?.end(),
        globalThis.__cinatraBetterAuthPool?.end(),
        globalThis.__cinatraAuditPool?.end(),
        ...shared.map(([, pool]) => pool.end()),
      ]);
      for (const [name] of shared) __resetPooledDbForTests(name);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query('DELETE FROM public."teamMember" WHERE "teamId"=$1', [team]);
      await admin.query('DELETE FROM public."team" WHERE id=$1', [team]);
      await admin.query('DELETE FROM public."member" WHERE "organizationId" IN ($1,$2)', [org, otherOrg]);
      await admin.query('DELETE FROM public."user" WHERE id = ANY($1)', [Object.values(users)]);
      await admin.query('DELETE FROM public."organization" WHERE id IN ($1,$2)', [org, otherOrg]);
    } finally {
      globalThis.__cinatraAgentBuilderPool = previousAgentPool;
      globalThis.__cinatraBetterAuthPool = previousAuthPool;
      globalThis.__cinatraAuditPool = previousAuditPool;
      globalThis.__cinatraPostgresSchemaInitialized = previousInit;
      if (previousSchema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = previousSchema;
      await admin.end();
    }
  }, 90_000);

  it("records one denied read and update per team agent for a member outside the team", async () => {
    const actor = actorFor("member");
    const templateIds = [(await seedAgent("team")).templateId, (await seedAgent("team")).templateId];
    for (const templateId of templateIds) {
      const missing = { error: `Template not found: ${templateId}` };
      expect(await handlers.agent_get({
        primitiveName: "agent_get", input: { templateId }, actor, mode: "deterministic",
      })).toEqual(missing);
      const history = await versionHistory(templateId);
      expect(await handlers.agent_update({
        primitiveName: "agent_update", input: { templateId, name: "third" }, actor, mode: "deterministic",
      })).toEqual(missing);
      expect(await versionHistory(templateId)).toEqual(history);
    }

    await vi.waitFor(async () => {
      const { rows } = await admin.query(
        `SELECT resource_id, operation FROM "${schema}"."audit_events"
         WHERE actor_principal_id = $1 AND resource_type = 'agent_template'
           AND decision = 'denied' AND resource_id = ANY($2)`,
        [actor.userId, templateIds],
      );
      expect(rows).toHaveLength(4);
      for (const templateId of templateIds) {
        expect(rows).toContainEqual({ resource_id: templateId, operation: "read" });
        expect(rows).toContainEqual({ resource_id: templateId, operation: "update" });
      }
    }, { timeout: 5_000 });
  }, 90_000);

  it("reports another agent's version and a missing version as not found on rollback", async () => {
    const { templateId } = await seedAgent("team");
    const other = await seedAgent("team", users.member);
    const before = await store.readAgentTemplateById(templateId);
    const history = await versionHistory(templateId);
    for (const targetVersionId of [other.fromVersionId, randomUUID()]) {
      await expect(handlers.agent_version_rollback({
        primitiveName: "agent_version_rollback", input: { templateId, targetVersionId },
        actor: actorFor("creator"), mode: "deterministic",
      })).rejects.toThrow(new Error(`rollbackAgentTemplateToVersion: version ${targetVersionId} not found`));
      expect(await store.readAgentTemplateById(templateId)).toEqual(before);
      expect(await versionHistory(templateId)).toEqual(history);
    }
  }, 90_000);

  const invalid = {
    runListVisibility: "unknown-word", runDataVisibility: "owner", runExecuteVisibility: "owner", allowRunSharing: false,
  };
  for (const [label, value] of [
    ["invalid visibility", invalid], ["invalid text", "not json"], ["JSON null", null],
  ] as const) {
    for (const copy of ["unset", "organization"] as const) {
      it(`refuses stored ${label} with copy ${copy}`, async () => {
        expect(AgentAuthPolicySchema.safeParse(value).success).toBe(false);
        const ids = await seedAgent("organization", users.creator, { stored: "organization", copy });
        await admin.query(
          `UPDATE "${schema}".extension_access_policy SET policy = $2::jsonb
           WHERE resource_kind = 'agent_template' AND resource_id = $1`,
          [ids.templateId, JSON.stringify(value)],
        );
        await expectUnreadable(ids);
      }, 90_000);
    }
  }

  it("refuses unreadable policy text on the template when no setting is stored", async () => {
    const ids = await seedAgent("unset");
    await admin.query(`UPDATE "${schema}".agent_templates SET agent_auth_policy = 'not json' WHERE id = $1`,
      [ids.templateId]);
    await expectUnreadable(ids);
  }, 90_000);

  async function expectUnreadable(ids: Awaited<ReturnType<typeof seedAgent>>) {
    const { templateId, fromVersionId } = ids;
    const templateRow = async () => (await admin.query(
      `SELECT * FROM "${schema}".agent_templates WHERE id = $1`, [templateId],
    )).rows[0];
    const before = await templateRow();
    const history = await versionHistory(templateId);
    for (const person of ["creator", "member", "former"] as const) {
      const actor = actorFor(person);
      const call = (primitiveName: string, input: Record<string, unknown>) =>
        handlers[primitiveName]({ primitiveName, input, actor, mode: "deterministic" });
      const refused = {
        error: person === "former" ? `Template not found: ${templateId}` : "The access setting of this agent cannot be read.",
      };
      expect(await call("agent_get", { templateId })).toEqual(refused);
      expect(await call("agent_export", { templateId })).toEqual(refused);
      expect(await call("agent_version_list", { templateId })).toEqual(refused);
      await expect(call("agent_version_get", { versionId: fromVersionId })).rejects.toThrow(
        new Error(`agent_version_get: version ${fromVersionId} not found`),
      );
      expect(await call("agent_version_diff", ids)).toEqual(refused);
      expect(await call("agent_update", { templateId, name: "third" })).toEqual(refused);
      expect(await call("agent_version_rollback", { templateId, targetVersionId: fromVersionId })).toEqual(refused);
      expect(await templateRow()).toEqual(before);
      expect(await versionHistory(templateId)).toEqual(history);
    }
    expect(await handlers.agent_get({
      primitiveName: "agent_get", input: { templateId }, actor: actorFor("platformAdmin"), mode: "deterministic",
    })).toMatchObject({ id: templateId, name: "second" });
  }

  it("exports only the authorized package when two vendors share a short name", async () => {
    const mount = await import("../agent-runtime-mount");
    const identity = await import("@/lib/instance-identity-store");
    const root = await mkdtemp(join(tmpdir(), "agent-source-"));
    const source = vi.spyOn(mount, "resolveDevExtensionSourceRoot").mockReturnValue(root);
    const instance = vi.spyOn(identity, "readInstanceIdentity").mockReturnValue({
      instanceNamespace: "vendor-one", instanceDisplayName: "First", firstPublishedAt: null, createdAt: new Date().toISOString(),
    });
    async function stage(vendor: string, setting: Setting) {
      const { templateId } = await seedAgent(setting);
      const name = `@${vendor}/shared`;
      await admin.query(`UPDATE "${schema}".agent_templates SET package_name = $2 WHERE id = $1`, [templateId, name]);
      const dir = join(root, vendor, "shared");
      const definition = JSON.stringify({ component_type: "Flow", name, metadata: { cinatra: { type: "flow" } } });
      const manifest = JSON.stringify({ name });
      const license = `License for ${name}`;
      await mkdir(join(dir, "cinatra"), { recursive: true });
      await writeFile(join(dir, "cinatra", "oas.json"), definition);
      await writeFile(join(dir, "package.json"), manifest);
      await writeFile(join(dir, "LICENSE"), license);
      return { templateId, name, dir, definition, manifest, license };
    }
    const exportAgent = (templateId: string) => handlers.agent_export({
      primitiveName: "agent_export", input: { templateId }, actor: actorFor("member"), mode: "deterministic",
    });
    try {
      const first = await stage("vendor-one", "team");
      const second = await stage("vendor-two", "organization");
      expect(await exportAgent(first.templateId)).toEqual({ error: `Template not found: ${first.templateId}` });
      const result = await exportAgent(second.templateId) as { zipBase64: string };
      expect(result).toMatchObject({ templateId: second.templateId, zipBase64: expect.any(String) });
      const files = Object.fromEntries(readZipFiles(Buffer.from(result.zipBase64, "base64")));
      expect(files).toEqual({
        "cinatra/oas.json": second.definition, "package.json": second.manifest,
        LICENSE: second.license, "manifest.json": expect.any(String),
      });
      expect(JSON.stringify(files)).not.toContain(first.name);

      const missing = { error: expect.stringContaining(`no on-disk OAS definition found for package ${second.name}.`) };
      await rm(second.dir, { recursive: true });
      expect(await exportAgent(second.templateId)).toEqual(missing);
      await mkdir(join(second.dir, "cinatra"), { recursive: true });
      await writeFile(join(second.dir, "cinatra", "oas.json"), second.definition);
      for (const manifest of [first.manifest, "not json"]) {
        await writeFile(join(second.dir, "package.json"), manifest);
        expect(await exportAgent(second.templateId)).toEqual(missing);
      }
    } finally {
      instance.mockRestore();
      source.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);

  const teamCases = access.filter(({ person }) => ["teammate", "member", "creator", "orgAdmin"].includes(person));
  const scenarios = [
    ...settings.map((setting) => ({ setting, stored: setting, copy: setting, rows: access })),
    { setting: "team", stored: "team", copy: "unset", rows: teamCases },
    { setting: "team", stored: "team", copy: "organization", rows: teamCases },
    { setting: "team", stored: "unset", copy: "team", rows: teamCases },
  ] as const;
  for (const { setting, stored, copy, rows } of scenarios) {
    for (const row of rows) {
      const creatorId = "creatorId" in row ? row.creatorId : undefined;
      const person = creatorId ? "the creator without current organization membership" : row.person;
      const title = setting === "team" && row.person === "orgAdmin"
        ? "an organization administrator outside the team can read but mayEditInstalledAgent declines edits"
        : `${setting} grants ${row[setting]} to ${person}`;
      const label = stored === copy ? title : `stored ${stored}, copy ${copy}: ${title}`;
      it(label, async () => {
        const ids = await seedAgent(setting, creatorId, { stored, copy });
        const { templateId, fromVersionId, toVersionId } = ids;
        const before = await store.readAgentTemplateById(templateId);
        const actor = actorFor(row.person);
        const call = (primitiveName: string, input: Record<string, unknown>) =>
          handlers[primitiveName]({ primitiveName, input, actor, mode: "deterministic" });
        const missing = { error: `Template not found: ${templateId}` };
        const read = row[setting] !== "none";
        const edit = row[setting] === "edit";
        expect(await call("agent_get", { templateId })).toMatchObject(read ? { id: templateId } : missing);
        expect(await call("agent_export", { templateId })).toEqual(
          read ? { error: expect.stringMatching(/^Export unavailable:/) } : missing,
        );
        expect(await call("agent_version_list", { templateId })).toMatchObject(
          read ? { total: 2, items: [{ id: toVersionId }, { id: fromVersionId }] } : missing,
        );
        const get = call("agent_version_get", { versionId: fromVersionId });
        if (read) await expect(get).resolves.toMatchObject({ id: fromVersionId, snapshot: { name: "first" } });
        else await expect(get).rejects.toThrow(new Error(`agent_version_get: version ${fromVersionId} not found`));
        expect(await call("agent_version_diff", ids)).toMatchObject(
          read ? { from: { id: fromVersionId }, to: { id: toVersionId } } : missing,
        );

        expect(before).toMatchObject({ name: "second", currentVersionId: toVersionId });
        const history = await versionHistory(templateId);
        expect(history).toHaveLength(2);
        expect(await call("agent_update", { templateId, name: "third" })).toEqual(
          edit ? { templateId, updated: true } : missing,
        );
        const updated = await store.readAgentTemplateById(templateId);
        if (edit) {
          expect(updated?.name).toBe("third");
          expect(updated?.currentVersionId).not.toBe(toVersionId);
          expect(await store.readAgentTemplateVersionById(updated!.currentVersionId!)).toMatchObject({
            templateId, snapshot: { name: "third" },
          });
        } else {
          expect(updated).toEqual(before);
          expect(await versionHistory(templateId)).toEqual(history);
        }

        expect(await call("agent_version_rollback", { templateId, targetVersionId: fromVersionId })).toEqual(
          edit ? { templateId, currentVersionId: fromVersionId } : missing,
        );
        const restored = await store.readAgentTemplateById(templateId);
        if (edit) expect(restored).toMatchObject({ name: "first", currentVersionId: fromVersionId });
        else {
          expect(restored).toEqual(updated);
          expect(await versionHistory(templateId)).toEqual(history);
        }
      }, 90_000);
    }
  }
});
