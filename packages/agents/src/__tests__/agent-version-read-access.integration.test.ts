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
  orgAdmin: randomUUID(), platformAdmin: randomUUID(), stranger: randomUUID(), coOwner: randomUUID(),
};
type Person = keyof typeof users;

let duringStanding: (() => Promise<void>) | undefined;

vi.mock("@/lib/auth-session", async original => {
  const auth = await original<typeof import("@/lib/auth-session")>();
  return {
    ...auth,
    resolveActorGrantsForUserInOrg: async (id: string, orgId: string) => {
      const change = duringStanding;
      duringStanding = undefined;
      await change?.();
      return auth.resolveActorGrantsForUserInOrg(id, orgId);
    },
    getAuthSession: async () => ({
      user: { id: "session-admin", role: "admin" },
      session: { activeOrganizationId: org },
    }),
  };
});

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
    orgId: person === "stranger" || person === "platformAdmin" ? otherOrg : org,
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
       VALUES ($1,$1,$2,true,now(),now(),'user')`, [userId, randomUUID()],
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
       (id,package_name,org_id,owner_level,owner_id,creator_id,agent_auth_policy,name,source_nl,compiled_plan,input_schema,approval_policy)
     VALUES ($1,$1,$2,$3,$4,$5,$6,'first','seed','[]','{}','{"steps":[]}')`,
    [templateId, org, setting === "team" ? "team" : "organization", setting === "team" ? team : org,
      creatorId, policyFor(copy)],
  );
  await admin.query(
    `INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
     VALUES ('agent_template', $1, $2, $3)`,
    [templateId, users.coOwner, creatorId],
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

const tools = ["agent_version_list", "agent_version_get", "agent_version_diff"] as const;
type Tool = typeof tools[number];
type Ids = Awaited<ReturnType<typeof seedAgent>>;
type Answer = "found" | "not found" | "cannot be read";

async function checkTool(tool: Tool, person: Person, ids: Ids, answer: Answer) {
  const { templateId, fromVersionId, toVersionId } = ids;
  const inputs = {
    agent_version_list: { templateId },
    agent_version_get: { versionId: fromVersionId },
    agent_version_diff: ids,
  };
  const found = {
    agent_version_list: { total: 2, items: [{ id: toVersionId }, { id: fromVersionId }] },
    agent_version_get: { id: fromVersionId, templateId, snapshot: { name: "first" } },
    agent_version_diff: { from: { id: fromVersionId }, to: { id: toVersionId } },
  };
  const result = handlers[tool]({
    primitiveName: tool, input: inputs[tool], actor: actorFor(person), mode: "deterministic",
  });
  if (answer === "found") {
    expect(await result).toMatchObject(found[tool]);
    return;
  }
  const error = answer === "cannot be read" ? "The access setting of this agent cannot be read."
    : tool === "agent_version_get" ? `agent_version_get: version ${fromVersionId} not found`
    : `Template not found: ${templateId}`;
  if (tool === "agent_version_get") await expect(result).rejects.toThrow(new Error(error));
  else expect(await result).toEqual({ error });
}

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

  async function moveAndPublish(templateId: string) {
    const id = randomUUID();
    const visibility = [`org:${otherOrg}`];
    const policy = JSON.stringify({
      runListVisibility: visibility, runDataVisibility: visibility,
      runExecuteVisibility: visibility, allowRunSharing: false,
    });
    await admin.query("BEGIN");
    try {
      await admin.query(
        `UPDATE "${schema}".extension_access_policy SET policy = $2::jsonb
         WHERE resource_kind = 'agent_template' AND resource_id = $1`, [templateId, policy],
      );
      await admin.query(
        `INSERT INTO "${schema}".agent_template_versions
          (id,template_id,version_number,semver,bump_type,content_hash,snapshot)
         VALUES ($1,$2,3,'1.0.2','patch',$1,'{"name":"third"}')`, [id, templateId],
      );
      await admin.query(
        `UPDATE "${schema}".agent_templates SET org_id = $2, owner_level = 'organization',
         owner_id = $2, agent_auth_policy = $3, current_version_id = $4, name = 'third' WHERE id = $1`,
        [templateId, otherOrg, policy, id],
      );
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }

  for (const tool of tools) {
    it(`${tool} uses the extension setting first and the agent setting when stored alone`, async () => {
      for (const copies of [
        { stored: "team", copy: "organization" },
        { stored: "unset", copy: "team" },
      ] as const) {
        const ids = await seedAgent("team", users.creator, copies);
        await checkTool(tool, "teammate", ids, "found");
        await checkTool(tool, "member", ids, "not found");
        await checkTool(tool, "former", ids, "not found");
      }
      const unset = await seedAgent("unset");
      await checkTool(tool, "member", unset, "found");
      await checkTool(tool, "stranger", unset, "not found");
    });

    it(`${tool} reports unreadable settings to members`, async () => {
      const extension = await seedAgent("organization");
      await admin.query(
        `UPDATE "${schema}".extension_access_policy SET policy = '{}'::jsonb WHERE resource_id = $1`,
        [extension.templateId],
      );
      const agent = await seedAgent("unset");
      await admin.query(
        `UPDATE "${schema}".agent_templates SET agent_auth_policy = '{' WHERE id = $1`, [agent.templateId],
      );
      for (const ids of [extension, agent]) {
        await checkTool(tool, "member", ids, "cannot be read");
        await checkTool(tool, "former", ids, "not found");
        await checkTool(tool, "stranger", ids, "not found");
        await checkTool(tool, "platformAdmin", ids, "found");
      }
    });

    it(`${tool} decides again when the agent moves during the read`, async () => {
      for (const person of ["teammate", "member"] as const) {
        const ids = await seedAgent("team");
        await checkTool(tool, "stranger", ids, "not found");
        duringStanding = () => moveAndPublish(ids.templateId);
        try {
          await checkTool(tool, person, ids, "not found");
          expect(duringStanding).toBeUndefined();
          expect((await store.readAgentTemplateVersions(ids.templateId)).total).toBe(3);
        } finally {
          duringStanding = undefined;
        }
      }
    });

    it(`${tool} never joins an old setting with a new membership`, async () => {
      const ids = await seedAgent("team");
      const joined = randomUUID();
      // On the other connection: the team loses access, then the caller joins it.
      duringStanding = async () => {
        await admin.query(
          `UPDATE "${schema}".extension_access_policy SET policy = $2::jsonb, updated_at = now()
           WHERE resource_kind = 'agent_template' AND resource_id = $1`,
          [ids.templateId, policyFor("team")!.replaceAll(team, randomUUID())],
        );
        await admin.query(
          'INSERT INTO public."teamMember" (id,"teamId","userId","createdAt") VALUES ($1,$2,$3,now())',
          [joined, team, users.member],
        );
      };
      try {
        await checkTool(tool, "member", ids, "not found");
        expect(duringStanding).toBeUndefined();
      } finally {
        duringStanding = undefined;
        await admin.query('DELETE FROM public."teamMember" WHERE id = $1', [joined]);
      }
    });

    it(`${tool} reads snapshot text only for an allowed caller`, async () => {
      const ids = await seedAgent("team");
      await admin.query(
        `UPDATE "${schema}".agent_templates SET compiled_plan = '{' WHERE id = $1`, [ids.templateId],
      );
      await checkTool(tool, "stranger", ids, "not found");
      await checkTool(tool, "teammate", ids, "found");
      await admin.query(
        `UPDATE "${schema}".agent_template_versions SET snapshot = '{' WHERE id = $1`, [ids.fromVersionId],
      );
      await checkTool(tool, "stranger", ids, "not found");
      await checkTool(tool, "member", ids, "not found");
      await expect(checkTool(tool, "teammate", ids, "found")).rejects.toBeInstanceOf(SyntaxError);
    });
  }

  it("keeps the total and cursor across pages", async () => {
    const { templateId, fromVersionId, toVersionId } = await seedAgent("team");
    const page = (cursor?: string) => handlers.agent_version_list({
      primitiveName: "agent_version_list", actor: actorFor("teammate"), mode: "deterministic",
      input: { templateId, limit: 1, cursor },
    });
    expect(await page()).toMatchObject({
      total: 2, items: [{ id: toVersionId }], hasMore: true, nextCursor: "2",
    });
    expect(await page("2")).toMatchObject({
      total: 2, items: [{ id: fromVersionId }], hasMore: false, nextCursor: null,
    });
  });

  it("reports a missing or unrelated version on the requested side of a diff", async () => {
    const ids = await seedAgent("team");
    const other = await seedAgent("unset");
    await admin.query(
      `UPDATE "${schema}".agent_template_versions SET snapshot = '{' WHERE id = $1`, [other.fromVersionId],
    );
    for (const side of ["from", "to"]) {
      for (const id of [randomUUID(), other.fromVersionId]) {
        await expect(handlers.agent_version_diff({
          primitiveName: "agent_version_diff", actor: actorFor("teammate"), mode: "deterministic",
          input: { ...ids, [`${side}VersionId`]: id },
        })).rejects.toThrow(new Error(`agent_version_diff: ${side} version not found for template ${ids.templateId}`));
      }
    }
  });
});
