import { randomUUID } from "node:crypto";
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

async function seedAgent(setting: Setting, creatorId: string | null = setting === "team" ? users.creator : null) {
  const templateId = randomUUID();
  const visibility = setting === "team" ? [`team:${team}`] : [`org:${org}`];
  const policy = setting === "unset" ? null : JSON.stringify({
    runListVisibility: visibility, runDataVisibility: visibility, runExecuteVisibility: visibility, allowRunSharing: false,
  });
  await admin.query(
    `INSERT INTO "${schema}".agent_templates
       (id,org_id,owner_level,owner_id,creator_id,agent_auth_policy,name,source_nl,compiled_plan,input_schema,approval_policy)
     VALUES ($1,$2,$3,$4,$5,$6,'first','seed','[]','{}','{"steps":[]}')`,
    [templateId, org, setting === "team" ? "team" : "organization", setting === "team" ? team : org,
      creatorId, policy],
  );
  const first = await store.readAgentTemplateById(templateId);
  const from = await store.createAgentTemplateVersionIfChanged(first!);
  const second = await store.updateAgentTemplate(templateId, { name: "second" });
  const to = await store.createAgentTemplateVersionIfChanged(second!);
  return { templateId, fromVersionId: from.version.id, toVersionId: to.version.id };
}

// Read covers get, export, version list, version get and diff.
// Edit adds update and rollback. None means all seven report a missing resource.
const access = [
  { person: "teammate",      team: "read", organization: "read", unset: "read" },
  { person: "member",        team: "none", organization: "read", unset: "read" },
  { person: "former",        team: "none", organization: "none", unset: "read" },
  { person: "former",        team: "none", organization: "none", unset: "read", creatorId: users.former },
  { person: "creator",       team: "edit", organization: "read", unset: "read" },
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
      expect(await handlers.agent_update({
        primitiveName: "agent_update", input: { templateId, name: "third" }, actor, mode: "deterministic",
      })).toEqual(missing);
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

  for (const setting of settings) {
    for (const row of access) {
      const creatorId = "creatorId" in row ? row.creatorId : undefined;
      const person = creatorId ? "the creator without current organization membership" : row.person;
      const title = setting === "team" && row.person === "orgAdmin"
        ? "an organization administrator outside the team can read but mayEditInstalledAgent declines edits"
        : `${setting} grants ${row[setting]} to ${person}`;
      it(title, async () => {
        const ids = await seedAgent(setting, creatorId);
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
        } else expect(updated).toEqual(before);

        expect(await call("agent_version_rollback", { templateId, targetVersionId: fromVersionId })).toEqual(
          edit ? { templateId, currentVersionId: fromVersionId } : missing,
        );
        const restored = await store.readAgentTemplateById(templateId);
        if (edit) expect(restored).toMatchObject({ name: "first", currentVersionId: fromVersionId });
        else expect(restored).toEqual(updated);
      }, 90_000);
    }
  }
});
