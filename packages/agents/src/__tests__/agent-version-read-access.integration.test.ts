import { randomUUID } from "node:crypto";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `template_access_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const otherOrg = randomUUID();
const team = randomUUID();
const users = {
  teammate: randomUUID(), member: randomUUID(), former: randomUUID(), creator: randomUUID(),
  orgAdmin: randomUUID(), platformAdmin: randomUUID(), stranger: randomUUID(), coOwner: randomUUID(), demoted: randomUUID(),
};
type Person = keyof typeof users;

/** Changes another connection makes while the caller's rights are read, each once. */
const during: { beforeRights?: () => Promise<void>; beforeProjects?: () => Promise<void>; afterRights?: () => Promise<void> } = {};
async function step(name: keyof typeof during) {
  const change = during[name];
  delete during[name];
  await change?.();
}

vi.mock("@/lib/auth-session", async original => {
  const auth = await original<typeof import("@/lib/auth-session")>();
  return {
    ...auth,
    resolveActorGrantsForUserInOrg: async (...args: Parameters<typeof auth.resolveActorGrantsForUserInOrg>) => {
      await step("beforeRights");
      const grants = await auth.resolveActorGrantsForUserInOrg(...args);
      await step("afterRights");
      return grants;
    },
  };
});
vi.mock("@/lib/better-auth-db", async original => {
  const people = await original<typeof import("@/lib/better-auth-db")>();
  return {
    ...people,
    readProjectGrantsForUser: async (...args: Parameters<typeof people.readProjectGrantsForUser>) => {
      await step("beforeProjects");
      return people.readProjectGrantsForUser(...args);
    },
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
  // Both state the role. Only the record of the first confirms it.
  const states = person === "platformAdmin" || person === "demoted";
  return {
    actorType: "model" as const, source: "agent" as const, userId: users[person],
    orgId: person === "stranger" || states ? otherOrg : org,
    ...(states ? { platformRole: "platform_admin" as const } : {}),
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
       VALUES ($1,$1,$2,true,now(),now(),$3)`, [userId, randomUUID(), person === "platformAdmin" ? "user,admin" : "user"],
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

const tools = ["agent_get", "agent_version_list", "agent_version_get", "agent_version_diff"] as const;
type Tool = typeof tools[number];
type Ids = Awaited<ReturnType<typeof seedAgent>>;
type Answer = "found" | "not found" | "cannot be read";

async function callTool(tool: Tool, person: Person, ids: Ids, cursor?: string, extra = {}): Promise<unknown> {
  const inputs = {
    agent_get: { templateId: ids.templateId },
    agent_version_list: { templateId: ids.templateId, cursor },
    agent_version_get: { versionId: ids.fromVersionId },
    agent_version_diff: ids,
  };
  return handlers[tool]({
    primitiveName: tool, input: inputs[tool], actor: { ...actorFor(person), ...extra }, mode: "deterministic",
  });
}

async function checkTool(tool: Tool, person: Person, ids: Ids, answer: Answer) {
  const { templateId, fromVersionId, toVersionId } = ids;
  const found = {
    agent_get: { id: templateId, orgId: org, name: "second", inputSchema: {} },
    agent_version_list: { total: 2, items: [{ id: toVersionId }, { id: fromVersionId }] },
    agent_version_get: { id: fromVersionId, templateId, snapshot: { name: "first" } },
    agent_version_diff: { from: { id: fromVersionId }, to: { id: toVersionId } },
  };
  const result = callTool(tool, person, ids);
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

  afterEach(() => {
    const left = Object.keys(during);
    for (const name of left) delete during[name as keyof typeof during];
    expect(left).toEqual([]);
  });

  const setTeam = (person: Person, joined: boolean) => admin.query(joined
    ? 'INSERT INTO public."teamMember" (id,"teamId","userId","createdAt") VALUES ($3,$1,$2,now())'
    : 'DELETE FROM public."teamMember" WHERE "teamId" = $1 AND "userId" = $2',
  [team, users[person], ...(joined ? [randomUUID()] : [])]);
  const setPolicy = (templateId: string, names: string) => admin.query(
    `UPDATE "${schema}".extension_access_policy SET policy = $2::jsonb
     WHERE resource_kind = 'agent_template' AND resource_id = $1`,
    [templateId, policyFor("team")!.replaceAll(`team:${team}`, names)],
  );
  const publish = (templateId: string) => admin.query(
    `INSERT INTO "${schema}".agent_template_versions
      (id,template_id,version_number,semver,bump_type,content_hash,snapshot)
     VALUES ($1,$2,3,'1.0.2','patch',$1,'{"name":"third"}')`, [randomUUID(), templateId],
  );

  /** The two real pools. Each is made at its first use. */
  async function pools() {
    await (await import("../db")).agentBuilderPool.query("SELECT 1");
    await (await import("@/lib/better-auth-db")).betterAuthPool.query("SELECT 1");
    return { agents: globalThis.__cinatraAgentBuilderPool!, people: globalThis.__cinatraBetterAuthPool! };
  }

  it("both connection pools of the product reach the same database", async () => {
    const { agentBuilderPool } = await import("../db");
    const { betterAuthPool } = await import("@/lib/better-auth-db");
    const [agents, people] = [await agentBuilderPool.connect(), await betterAuthPool.connect()];
    const lock = "SELECT pg_try_advisory_lock(hashtext($1)) AS ok";
    try {
      // An advisory lock belongs to one database: held here, it is refused there.
      expect((await agents.query(lock, [schema])).rows).toEqual([{ ok: true }]);
      expect((await people.query(lock, [schema])).rows).toEqual([{ ok: false }]);
      expect((await people.query(lock, [`${schema}-free`])).rows).toEqual([{ ok: true }]);
    } finally {
      await agents.query("SELECT pg_advisory_unlock_all()");
      await people.query("SELECT pg_advisory_unlock_all()");
      agents.release();
      people.release();
    }
  });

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
      // A person has to be a current member here too, a platform administrator not.
      await checkTool(tool, "former", unset, "not found");
      await checkTool(tool, "platformAdmin", unset, "found");
    });

    it(`${tool} gives an agent of one person to that person`, async () => {
      const ids = await seedAgent("team");
      await setPolicy(ids.templateId, "owner");
      await admin.query(
        `UPDATE "${schema}".agent_templates SET owner_level = 'user', owner_id = $2 WHERE id = $1`,
        [ids.templateId, users.member],
      );
      await checkTool(tool, "member", ids, "found");
      await checkTool(tool, "teammate", ids, "not found");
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
        await checkTool(tool, "demoted", ids, "not found");
      }
    });

    it(`${tool} answers from the state the decision was made on when the agent moves`, async () => {
      for (const [person, answer] of [["teammate", "found"], ["member", "not found"]] as const) {
        const ids = await seedAgent("team");
        during.beforeRights = () => moveAndPublish(ids.templateId);
        await checkTool(tool, person, ids, answer);
        expect((await store.readAgentTemplateVersions(ids.templateId)).total).toBe(3);
        // The next call sees the new place.
        await checkTool(tool, person, ids, "not found");
      }
    });

    it(`${tool} never joins an old setting with a new membership`, async () => {
      const ids = await seedAgent("team");
      during.beforeRights = async () => {
        await setPolicy(ids.templateId, `team:${randomUUID()}`);
        await setTeam("member", true);
      };
      try {
        await checkTool(tool, "member", ids, "not found");
      } finally {
        await setTeam("member", false);
      }
    });

    it(`${tool} gives nothing that was written after the caller lost access`, async () => {
      const ids = await seedAgent("team");
      const before = await callTool(tool, "teammate", ids);
      during.afterRights = async () => {
        await setTeam("teammate", false);
        // Also the versions that are asked for change.
        await admin.query(
          `UPDATE "${schema}".agent_template_versions SET semver = '9.0.' || version_number,
           snapshot = '{"name":"later"}' WHERE template_id = $1`, [ids.templateId],
        );
        await admin.query(`UPDATE "${schema}".agent_templates SET name = 'later' WHERE id = $1`, [ids.templateId]);
        await publish(ids.templateId);
      };
      try {
        expect(await callTool(tool, "teammate", ids)).toEqual(before);
        await checkTool(tool, "teammate", ids, "not found");
        expect(await callTool(tool, "platformAdmin", ids)).not.toEqual(before);
      } finally {
        await setTeam("teammate", true);
      }
    });

    it(`${tool} is not moved by a setting that is changed and put back`, async () => {
      const ids = await seedAgent("team");
      during.beforeRights = async () => {
        await setPolicy(ids.templateId, `team:${randomUUID()}`);
        await setTeam("member", true);
      };
      during.afterRights = async () => {
        await setTeam("member", false);
        await setPolicy(ids.templateId, `team:${team}`);
      };
      await checkTool(tool, "member", ids, "not found");
    });

    it(`${tool} never joins an old team with a new project grant`, async () => {
      const ids = await seedAgent("team");
      const project = randomUUID();
      await admin.query(
        `INSERT INTO "${schema}".projects (id,name,slug,owner_level,owner_id,organization_id)
         VALUES ($1,$1,$1,'user',$2,$3)`, [project, users.creator, org],
      );
      await setPolicy(ids.templateId, `project:${project}`);
      during.beforeProjects = async () => {
        await setTeam("teammate", false);
        await admin.query(
          `INSERT INTO "${schema}".project_access (project_id,principal_level,principal_id,role,granted_by)
           VALUES ($1,'team',$2,'read',$3)`, [project, team, users.creator],
        );
      };
      try {
        await checkTool(tool, "teammate", ids, "not found");
      } finally {
        await setTeam("teammate", true);
      }
      // With both in force the grant does open the agent.
      await checkTool(tool, "teammate", ids, "found");
    });

    it(`${tool} reads the caller's rights only where it reads the versions`, async () => {
      const ids = await seedAgent("team");
      const { people } = await pools();
      const used = [vi.spyOn(people, "query"), vi.spyOn(people, "connect")];
      try {
        await checkTool(tool, "teammate", ids, "found");
        for (const use of used) expect(use).not.toHaveBeenCalled();
      } finally {
        for (const use of used) use.mockRestore();
      }
    });

    it(`${tool} refuses when the versions are in a database without the caller's record`, async () => {
      const ids = await seedAgent("team");
      const name = `elsewhere_${randomUUID().replaceAll("-", "")}`;
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
      const address = new URL(url);
      address.pathname = `/${name}`;
      const elsewhere = new Pool({ connectionString: address.href, max: 1 });
      const tables = ["agent_templates", "agent_template_versions", "extension_access_policy", "extension_co_owners"];
      try {
        await elsewhere.query(`CREATE SCHEMA "${schema}"`);
        for (const table of tables) {
          const { rows: columns } = await admin.query(
            `SELECT quote_ident(attname) || ' ' || format_type(atttypid, atttypmod) AS text FROM pg_attribute
             WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`, [`"${schema}".${table}`],
          );
          await elsewhere.query(`CREATE TABLE "${schema}".${table} (${columns.map(c => c.text).join(",")})`);
          const { rows: [{ all }] } = await admin.query(
            `SELECT coalesce(json_agg(t), '[]')::text AS all FROM "${schema}".${table} t`);
          await elsewhere.query(
            `INSERT INTO "${schema}".${table} SELECT * FROM json_populate_recordset(NULL::"${schema}".${table}, $1)`, [all]);
        }
        const agents = globalThis.__cinatraAgentBuilderPool!;
        const there = vi.spyOn(agents, "connect").mockImplementation(() => elsewhere.connect());
        try {
          // No people there at all: the read itself fails, on the missing table.
          const failed = callTool(tool, "teammate", ids);
          if (tool === "agent_get") expect(await failed).toEqual({ error: expect.stringMatching(/^Get failed: /) });
          else await expect(failed).rejects.toMatchObject({ cause: { code: "42P01" } });
          expect(there).toHaveBeenCalledOnce();
          // The tables are there and do not know the caller: refused, not looked up here.
          await elsewhere.query('CREATE TABLE public."user" (id text, role text)');
          await elsewhere.query('CREATE TABLE public."member" ("userId" text, "organizationId" text, role text)');
          await checkTool(tool, "teammate", ids, "not found");
          await checkTool(tool, "platformAdmin", ids, "not found");
          expect(there).toHaveBeenCalledTimes(3);
        } finally {
          there.mockRestore();
        }
      } finally {
        await elsewhere.end();
        await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      }
    }, 30_000);

    it(`${tool} gives a caller under a borrowed user id no access as that person`, async () => {
      const owned = await seedAgent("team");
      await setPolicy(owned.templateId, "owner");
      const open = await seedAgent("unset");
      await checkTool(tool, "creator", owned, "found");
      for (const person of ["creator", "teammate", "orgAdmin"] as const) {
        const frame = { userId: users[person], orgId: org, userIsCaller: false };
        await mcpRequestContextStorage.run(frame, async () => {
          await checkTool(tool, person, owned, "not found");
          await checkTool(tool, person, open, "found");
        });
      }
    });

    it(`${tool} reads what it gives out after the last read that decides, and not at all for a refused caller`, async () => {
      const ids = await seedAgent("team");
      const { agents, people } = await pools();
      const connect = agents.connect.bind(agents);

      /** The statements the database really gets for one call, each named by what it reads. */
      async function statements(person: Person, answer: Answer) {
        const texts: string[] = [];
        const clients: Array<{ mockRestore(): void }> = [];
        const opened = vi.spyOn(agents, "connect").mockImplementation((async () => {
          const client = await connect();
          const query = client.query.bind(client);
          clients.push(vi.spyOn(client, "query").mockImplementation(((...args: Parameters<typeof query>) => {
            texts.push(typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text);
            return query(...args);
          }) as never));
          return client;
        }) as never);
        const beside = [vi.spyOn(agents, "query"), vi.spyOn(people, "query"), vi.spyOn(people, "connect")];
        try {
          await checkTool(tool, person, ids, answer);
          expect(opened).toHaveBeenCalledOnce();
          for (const use of beside) expect(use).not.toHaveBeenCalled();
        } finally {
          for (const spy of [opened, ...clients, ...beside]) spy.mockRestore();
        }
        expect(texts[0]).toMatch(/^begin.*isolation level repeatable read.*read only/i);
        expect(texts.at(-1)).toMatch(/^commit/i);
        return texts.slice(1, -1).map(text => {
          // The row of the agent that is given out, and not the few columns that decide.
          if (/^select .*"compiled_plan".* from "[^"]+"\."agent_templates"/i.test(text)) return "answer";
          if (!text.includes("agent_template_versions")) return "decides";
          // To find the agent of a version, its id alone is read.
          return /^select "template_id" from/i.test(text) ? "decides" : "answer";
        });
      }

      const allowed = await statements("teammate", "found");
      expect(allowed).toContain("answer");
      expect(allowed.lastIndexOf("decides")).toBeLessThan(allowed.indexOf("answer"));
      expect(allowed.indexOf("answer")).toBeGreaterThan(5);
      for (const person of ["stranger", "member", "former", "demoted"] as const) {
        const refused = await statements(person, "not found");
        expect(refused).toContain("decides");
        expect(refused).not.toContain("answer");
      }
    });

    it(`${tool} refuses a caller without an organization before it reads anything`, async () => {
      const ids = await seedAgent("unset");
      const { agents, people } = await pools();
      const used = [agents, people].flatMap(pool => [vi.spyOn(pool, "query"), vi.spyOn(pool, "connect")]);
      try {
        // No request is open here, so the real session lookup would throw.
        for (const person of ["member", "platformAdmin"] as const) {
          const result = callTool(tool, person, ids, undefined, { orgId: undefined });
          if (tool === "agent_version_get") {
            await expect(result).rejects.toThrow(new Error(`agent_version_get: version ${ids.fromVersionId} not found`));
          } else expect(await result).toEqual({ error: "Active organization required." });
        }
        for (const use of used) expect(use).not.toHaveBeenCalled();
      } finally {
        for (const use of used) use.mockRestore();
      }
      await checkTool(tool, "platformAdmin", ids, "found");
    });

    it(`${tool} parses a stored text only for an allowed caller`, async () => {
      const ids = await seedAgent("team");
      await admin.query(
        `UPDATE "${schema}".agent_templates SET compiled_plan = '{' WHERE id = $1`, [ids.templateId],
      );
      await checkTool(tool, "stranger", ids, "not found");
      if (tool === "agent_get") {
        await checkTool(tool, "member", ids, "not found");
        expect(await callTool(tool, "teammate", ids)).toEqual({ error: expect.stringMatching(/^Get failed: .*JSON/) });
        return;
      }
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
    // The lowest number of the column is a position like any other: nothing is below it.
    expect(await page("-2147483648")).toEqual({ total: 2, items: [], hasMore: false, nextCursor: null });
  });

  it.each(["2147483648", "-2147483649", "1e300"])("answers the cursor %s the same for a hidden and a missing agent", async cursor => {
    const ids = await seedAgent("team");
    const missing = { ...ids, templateId: randomUUID() };
    for (const asked of [ids, missing]) {
      expect(await callTool("agent_version_list", "stranger", asked, cursor))
        .toEqual({ error: `Template not found: ${asked.templateId}` });
    }
    // Like any other malformed cursor: the first page.
    expect(await callTool("agent_version_list", "teammate", ids, cursor)).toMatchObject({ total: 2, items: [{}, {}] });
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
