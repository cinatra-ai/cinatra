import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { readZipFiles } from "../zip-helpers";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `agent_change_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const otherOrg = randomUUID();
const team = randomUUID();
const users = {
  teammate: randomUUID(), member: randomUUID(), former: randomUUID(), creator: randomUUID(), coOwner: randomUUID(),
  installer: randomUUID(), developer: randomUUID(), orgAdmin: randomUUID(), platformAdmin: randomUUID(),
  stranger: randomUUID(), demoted: randomUUID(),
};
type Person = keyof typeof users;

/** Changes another connection makes while the caller's rights are read, each once. */
const during: { beforeRights?: () => Promise<unknown>; afterRights?: () => Promise<unknown> } = {};
async function step(name: keyof typeof during) {
  const change = during[name];
  delete during[name];
  await change?.();
}

vi.mock("@/lib/auth-session", async original => {
  const auth = await original<typeof import("@/lib/auth-session")>();
  return {
    ...auth,
    // Somebody else, an administrator, is signed in on the request beside the call.
    getAuthSession: async () => ({ user: { id: users.platformAdmin, role: "admin" }, session: { activeOrganizationId: org } }),
    resolveActorGrantsForUserInOrg: async (...args: Parameters<typeof auth.resolveActorGrantsForUserInOrg>) => {
      await step("beforeRights");
      const grants = await auth.resolveActorGrantsForUserInOrg(...args);
      await step("afterRights");
      return grants;
    },
  };
});
const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz", async original => ({
  ...(await original<typeof import("@/lib/authz")>()), logAuditEvent: audit,
}));
// The objects mirror would dispatch a separate background indexing job.
vi.mock("@cinatra-ai/objects", async (original) => ({
  ...(await original<typeof import("@cinatra-ai/objects")>()),
  createDeterministicObjectsClient: () => ({ save: async () => undefined }),
}));

let admin: Client;
let root: string;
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
  await admin.query(
    `INSERT INTO "${schema}".role_grant (subject_user_id,role,scope_level,scope_record_id,org_id,granted_by)
     VALUES ($1,'developer','organization',$2,$2,$3), ($4,'developer','organization',$5,$5,$3)`,
    [users.developer, org, users.orgAdmin, users.member, otherOrg]);
}

type Setting = "team" | "organization" | "unset";

function policyFor(name: string) {
  return JSON.stringify({
    runListVisibility: [name], runDataVisibility: [name], runExecuteVisibility: [name], allowRunSharing: false,
  });
}

async function seedAgent(setting: Setting) {
  const templateId = randomUUID();
  const place = setting === "team" ? ["team", team] : ["organization", org];
  await admin.query(
    `INSERT INTO "${schema}".agent_templates
       (id,package_name,org_id,owner_level,owner_id,creator_id,name,source_nl,compiled_plan,input_schema,approval_policy)
     VALUES ($1,$2,$3,$4,$5,$6,'first','seed','[]','{}','{"steps":[]}')`,
    [templateId, `@${org}/${templateId}`, org, ...place, users.creator]);
  await admin.query(
    `INSERT INTO "${schema}".extension_co_owners (resource_kind, resource_id, user_id, granted_by)
     VALUES ('agent_template', $1, $2, $3)`, [templateId, users.coOwner, users.creator]);
  if (setting !== "unset") {
    await admin.query(
      `INSERT INTO "${schema}".extension_access_policy (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
       VALUES ('agent_template', $1, $2::jsonb, $3, now())`,
      [templateId, policyFor(setting === "team" ? `team:${team}` : `org:${org}`), users.installer]);
  }
  await store.createAgentTemplateVersionIfChanged((await store.readAgentTemplateById(templateId))!);
  return templateId;
}

/** Everything the database holds of the agent. */
async function stored(templateId: string) {
  const { rows: [agent] } = await admin.query(`SELECT * FROM "${schema}".agent_templates WHERE id = $1`, [templateId]);
  const { rows: versions } = await admin.query(
    `SELECT * FROM "${schema}".agent_template_versions WHERE template_id = $1 ORDER BY version_number`, [templateId]);
  return { agent, versions };
}

type Tool = "agent_update" | "agent_export" | "agent_version_list" | "agent_version_get" | "agent_version_diff" | "agent_version_rollback";
function call(tool: Tool, person: Person, input: object, extra = {}): Promise<unknown> {
  return handlers[tool]({
    primitiveName: tool, input, actor: { ...actorFor(person), ...extra }, mode: "deterministic",
  }) as Promise<unknown>;
}
const update = (person: Person, templateId: string, extra = {}) =>
  call("agent_update", person, { templateId, name: "second" }, extra);
const exportOf = (person: Person, templateId: string, extra = {}) => call("agent_export", person, { templateId }, extra);

/** The agent with its second version in use, and the first one to go back to. */
async function seedTwoVersions(setting: Setting) {
  const templateId = await seedAgent(setting);
  await store.createAgentTemplateVersionIfChanged((await store.updateAgentTemplate(templateId, { name: "second" }))!);
  const { versions: [first, second] } = await stored(templateId);
  return { templateId, targetVersionId: first.id as string, inUse: second.id as string };
}
type TwoVersions = Awaited<ReturnType<typeof seedTwoVersions>>;
const rollback = (person: Person, { templateId, targetVersionId }: Omit<TwoVersions, "inUse">, extra = {}) =>
  call("agent_version_rollback", person, { templateId, targetVersionId }, extra);

async function expectRolledBack({ templateId, targetVersionId }: TwoVersions, result: unknown) {
  expect(result).toEqual({ templateId, currentVersionId: targetVersionId });
  const { agent, versions } = await stored(templateId);
  expect(agent).toMatchObject({ name: "first", current_version_id: targetVersionId });
  expect(versions).toHaveLength(2);
}

const notFound = (templateId: string) => ({ error: `Template not found: ${templateId}` });
const UNREADABLE = { error: "The access setting of this agent cannot be read." };

async function expectChanged(templateId: string, result: unknown) {
  expect(result).toEqual({ templateId, updated: true });
  const { agent, versions } = await stored(templateId);
  expect(agent.name).toBe("second");
  expect(versions).toHaveLength(2);
  expect(versions[1]).toMatchObject({ id: agent.current_version_id });
  expect(JSON.parse(versions[1].snapshot)).toMatchObject({ name: "second" });
}

async function expectRefused(templateId: string, attempt: () => Promise<unknown>, answer: unknown = notFound(templateId)) {
  const before = await stored(templateId);
  audit.mockClear();
  expect(await attempt()).toEqual(answer);
  expect(await stored(templateId)).toEqual(before);
}

const recorded = (person: Person, resourceId: string, operation: string) => expect(audit).toHaveBeenCalledExactlyOnceWith(
  expect.objectContaining({
    actorPrincipalId: users[person], resourceType: "agent_template", resourceId, operation,
    decision: "denied", deniedCooldown: "record_every",
  }));

async function stage(templateId: string) {
  const dir = join(root, org, templateId);
  await mkdir(join(dir, "cinatra"), { recursive: true });
  await writeFile(join(dir, "cinatra/oas.json"), JSON.stringify({ component_type: "Flow", name: templateId }));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: `@${org}/${templateId}` }));
}

function expectExported(templateId: string, result: unknown) {
  expect(result).toMatchObject({ templateId, zipBase64: expect.any(String) });
  const files = Object.fromEntries(readZipFiles(Buffer.from((result as { zipBase64: string }).zipBase64, "base64")));
  expect(JSON.parse(String(files["cinatra/oas.json"]))).toMatchObject({ name: templateId });
}

// Who may change (a rollback is a change) and who may export, for each setting of the agent.
const people: Array<{ person: Person } & Record<Setting, "" | "export" | "change" | "both">> = [
  { person: "teammate",      team: "export", organization: "export", unset: "export" },
  { person: "member",        team: "",       organization: "export", unset: "export" },
  { person: "creator",       team: "both",   organization: "both",   unset: "both" },
  { person: "coOwner",       team: "both",   organization: "both",   unset: "both" },
  { person: "installer",     team: "both",   organization: "both",   unset: "export" },
  { person: "developer",     team: "",       organization: "both",   unset: "export" },
  { person: "orgAdmin",      team: "export", organization: "both",   unset: "export" },
  { person: "platformAdmin", team: "both",   organization: "both",   unset: "both" },
  { person: "former",        team: "",       organization: "",       unset: "" },
  { person: "stranger",      team: "",       organization: "",       unset: "" },
  { person: "demoted",       team: "",       organization: "",       unset: "" },
];

describe.skipIf(!url || isPlaceholderDbUrl(url))("changing and exporting an agent follow its access setting", () => {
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
    root = await mkdtemp(join(tmpdir(), "agent-source-"));
    vi.spyOn(await import("../agent-runtime-mount"), "resolveDevExtensionSourceRoot").mockReturnValue(root);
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
      if (root) await rm(root, { recursive: true, force: true });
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
  const setPolicy = (templateId: string, name: string) => admin.query(
    `UPDATE "${schema}".extension_access_policy SET policy = $2::jsonb
     WHERE resource_kind = 'agent_template' AND resource_id = $1`, [templateId, policyFor(name)]);

  /** The three real pools. Each is made at its first use. */
  async function pools() {
    await (await import("../db")).agentBuilderPool.query("SELECT 1");
    await (await import("@/lib/better-auth-db")).betterAuthPool.query("SELECT 1");
    await (await import("@/lib/authz/role-grant-store")).readRoleGrantsForUser(users.member, org);
    const { getPooledDb } = await import("@/lib/db/pooled");
    return {
      agents: globalThis.__cinatraAgentBuilderPool!, people: globalThis.__cinatraBetterAuthPool!,
      grants: getPooledDb({ name: "role-grant-store" }),
    };
  }

  for (const { person, ...may } of people) {
    for (const setting of ["team", "organization", "unset"] as const) {
      const title = setting === "unset" ? "without a setting" : `open to one ${setting}`;
      const changes = may[setting] === "both" || may[setting] === "change";
      const exports = may[setting] === "both" || may[setting] === "export";

      it(`agent_update ${changes ? "changes" : "refuses"} an agent ${title} for ${person}`, async () => {
        const templateId = await seedAgent(setting);
        if (changes) return expectChanged(templateId, await update(person, templateId));
        await expectRefused(templateId, () => update(person, templateId));
        recorded(person, templateId, "update");
      });

      it(`agent_version_rollback ${changes ? "changes" : "refuses"} an agent ${title} for ${person}`, async () => {
        const ids = await seedTwoVersions(setting);
        if (changes) return expectRolledBack(ids, await rollback(person, ids));
        await expectRefused(ids.templateId, () => rollback(person, ids));
        recorded(person, ids.templateId, "rollback");
      });

      it(`agent_export ${exports ? "exports" : "refuses"} an agent ${title} for ${person}`, async () => {
        const templateId = await seedAgent(setting);
        await stage(templateId);
        if (exports) return expectExported(templateId, await exportOf(person, templateId));
        await expectRefused(templateId, () => exportOf(person, templateId));
        recorded(person, templateId, "read");
      });
    }
  }

  it("a refusal reads the same as for an agent that does not exist, whatever the caller asks for", async () => {
    const hidden = await seedAgent("team");
    for (const templateId of [hidden, randomUUID()]) {
      for (const change of [{ packageName: "@vendor/new" }, { name: "second", packageName: "@vendor/new" }, { status: "published" }]) {
        expect(await call("agent_update", "member", { templateId, ...change })).toEqual(notFound(templateId));
      }
      expect(await exportOf("member", templateId)).toEqual(notFound(templateId));
    }
    expect((await stored(hidden)).versions).toHaveLength(1);
  });

  it("a setting that cannot be read opens the agent only to who may set it anew", async () => {
    const seedBroken = async () => {
      const templateId = await seedAgent("organization");
      await admin.query(
        `UPDATE "${schema}".extension_access_policy SET policy = '{}'::jsonb WHERE resource_id = $1`, [templateId]);
      await stage(templateId);
      return templateId;
    };
    const broken = await seedBroken();
    for (const person of ["member", "orgAdmin", "developer"] as const) {
      await expectRefused(broken, () => update(person, broken), UNREADABLE);
      recorded(person, broken, "update");
      await expectRefused(broken, () => exportOf(person, broken), UNREADABLE);
    }
    await expectRefused(broken, () => exportOf("coOwner", broken), UNREADABLE);
    await expectRefused(broken, () => update("former", broken));
    expectExported(broken, await exportOf("platformAdmin", broken));
    for (const person of ["creator", "coOwner", "installer", "platformAdmin"] as const) {
      const templateId = await seedBroken();
      await expectChanged(templateId, await update(person, templateId));
    }
  });

  it("the place of a run bounds what its person may change and export", async () => {
    const templateId = await seedAgent("team");
    const elsewhere = { oboCeiling: [{ tier: "team", id: randomUUID() }] };
    for (const person of ["creator", "platformAdmin"] as const) {
      await expectRefused(templateId, () => update(person, templateId, elsewhere));
      await expectRefused(templateId, () => exportOf(person, templateId, elsewhere));
    }
    await expectChanged(templateId, await update("creator", templateId, { oboCeiling: [{ tier: "team", id: team }] }));
  });

  it("a caller under a borrowed user id has no access as that person", async () => {
    const templateId = await seedAgent("unset");
    for (const person of ["creator", "platformAdmin"] as const) {
      const frame = { userId: users[person], orgId: org, userIsCaller: false };
      await mcpRequestContextStorage.run(frame, () => expectRefused(templateId, () => update(person, templateId)));
    }
  });

  it("a call without a person exports only an agent without a setting, and changes nothing", async () => {
    const nobody = { userId: undefined };
    for (const [setting, open] of [["unset", true], ["organization", false]] as const) {
      const templateId = await seedAgent(setting);
      await stage(templateId);
      if (open) expectExported(templateId, await exportOf("member", templateId, nobody));
      else await expectRefused(templateId, () => exportOf("member", templateId, nobody));
      await expectRefused(templateId, () => update("member", templateId, nobody));
    }
  });

  it("a call without an organization is refused before anything is read", async () => {
    const templateId = await seedAgent("unset");
    const { agents, people: records, grants } = await pools();
    const used = [agents, records, grants].flatMap(pool => [vi.spyOn(pool, "query"), vi.spyOn(pool, "connect")]);
    try {
      for (const person of ["creator", "platformAdmin"] as const) {
        for (const tool of [update, exportOf]) {
          expect(await tool(person, templateId, { orgId: undefined })).toEqual({ error: "Active organization required." });
        }
      }
      for (const use of used) expect(use).not.toHaveBeenCalled();
    } finally {
      for (const use of used) use.mockRestore();
    }
  });

  it("the caller's rights, the change and its version are one transaction", async () => {
    const { agents, people: records, grants } = await pools();
    const beside = [
      ...[records, grants].flatMap(pool => [vi.spyOn(pool, "query"), vi.spyOn(pool, "connect")]), vi.spyOn(agents, "query"),
    ];
    const opened = vi.spyOn(agents, "connect");
    try {
      const templateId = await seedAgent("organization");
      for (const use of [...beside, opened]) use.mockClear();
      expect(await update("orgAdmin", templateId)).toEqual({ templateId, updated: true });
      expect(opened).toHaveBeenCalledOnce();
      for (const use of beside) expect(use).not.toHaveBeenCalled();
    } finally {
      for (const use of [...beside, opened]) use.mockRestore();
    }
  });

  it("a change whose version cannot be stored leaves the agent as it was", async () => {
    const templateId = await seedAgent("organization");
    // The version it has stays; the database refuses the row of the next one.
    await admin.query(
      `ALTER TABLE "${schema}".agent_template_versions
       ADD CONSTRAINT no_next_version CHECK (template_id <> '${templateId}') NOT VALID`);
    try {
      await expectRefused(templateId, () => update("creator", templateId), {
        error: expect.stringMatching(/^Update failed: .*insert into .*"agent_template_versions"/),
      });
    } finally {
      await admin.query(`ALTER TABLE "${schema}".agent_template_versions DROP CONSTRAINT no_next_version`);
    }
    await expectChanged(templateId, await update("creator", templateId));
  });

  // Neither person has the right in the old state or in the new one: only a mix of the two gives it.
  for (const [name, tool, person] of [["agent_update", update, "orgAdmin"], ["agent_export", exportOf, "member"]] as const) {
    it(`${name} never joins an old setting with a new membership`, async () => {
      const templateId = await seedAgent("team");
      await stage(templateId);
      during.beforeRights = async () => {
        await setPolicy(templateId, `team:${randomUUID()}`);
        await setTeam(person, true);
      };
      try {
        expect(await tool(person, templateId)).toEqual(notFound(templateId));
      } finally {
        await setTeam(person, false);
      }
      expect((await stored(templateId)).agent.name).toBe("first");
    });
  }

  it("a change beside another writer is decided again on the new state", async () => {
    const allowed = await seedAgent("organization");
    during.afterRights = () => admin.query(
      `UPDATE "${schema}".agent_templates SET description = 'by another writer' WHERE id = $1`, [allowed]);
    await expectChanged(allowed, await update("orgAdmin", allowed));
    expect((await stored(allowed)).agent.description).toBe("by another writer");

    const moved = await seedAgent("organization");
    during.afterRights = async () => {
      await setPolicy(moved, `team:${team}`);
      await admin.query(
        `UPDATE "${schema}".agent_templates SET owner_level = 'team', owner_id = $2 WHERE id = $1`, [moved, team]);
    };
    expect(await update("orgAdmin", moved)).toEqual(notFound(moved));
    expect(await stored(moved)).toMatchObject({ agent: { name: "first" }, versions: [{}] });
  });

  it("tells only a caller who may change the agent that its package name stays", async () => {
    const templateId = await seedAgent("team");
    const named = (person: Person) =>
      call("agent_update", person, { templateId, name: "second", packageName: "@vendor/other" });
    await expectRefused(templateId, () => named("teammate"));
    await expectRefused(templateId, () => named("coOwner"),
      { error: expect.stringContaining(`packageName is immutable once assigned. Current value: '@${org}/${templateId}'`) });
  });

  it("each version tool goes by the rights of its caller, not by those of the administrator signed in beside", async () => {
    const ids = await seedTwoVersions("team");
    const { templateId, targetVersionId, inUse } = ids;
    const page = { total: 2, items: [{ id: inUse }, { id: targetVersionId }] };
    const list = (person: Person) => call("agent_version_list", person, { templateId });
    const get = (person: Person) => call("agent_version_get", person, { versionId: targetVersionId });
    const diff = (person: Person) =>
      call("agent_version_diff", person, { templateId, fromVersionId: targetVersionId, toVersionId: inUse });

    for (const person of ["teammate", "platformAdmin"] as const) {
      expect(await list(person)).toMatchObject(page);
      expect(await get(person)).toMatchObject({ id: targetVersionId, templateId });
      expect(await diff(person)).toMatchObject({ from: { id: targetVersionId }, to: { id: inUse } });
    }
    for (const refused of [list, diff]) await expectRefused(templateId, () => refused("member"));
    await expect(get("member")).rejects.toThrow(new Error(`agent_version_get: version ${targetVersionId} not found`));
    for (const person of ["teammate", "member"] as const) await expectRefused(templateId, () => rollback(person, ids));
    await expectRolledBack(ids, await rollback("platformAdmin", ids));
  });

  it("a refused rollback reads the same as for an agent that does not exist, whatever version is named", async () => {
    const hidden = await seedTwoVersions("team");
    const other = await seedTwoVersions("team");
    for (const templateId of [hidden.templateId, randomUUID()]) {
      for (const targetVersionId of [hidden.targetVersionId, other.targetVersionId, randomUUID()]) {
        expect(await rollback("member", { templateId, targetVersionId })).toEqual(notFound(templateId));
      }
    }
    expect((await stored(hidden.templateId)).agent).toMatchObject({ name: "second", current_version_id: hidden.inUse });
  });

  it("a rollback to a version the agent does not have changes nothing, and does not tell whose it is", async () => {
    const { templateId } = await seedTwoVersions("team");
    const other = await seedTwoVersions("team");
    const before = await stored(templateId);
    for (const targetVersionId of [other.targetVersionId, randomUUID()]) {
      await expect(rollback("creator", { templateId, targetVersionId })).rejects.toThrow(
        new Error(`rollbackAgentTemplateToVersion: version ${targetVersionId} not found for template ${templateId}`));
    }
    expect(await stored(templateId)).toEqual(before);
  });

  it("a rollback asks for a person, an organization and the place of the run, as a change does", async () => {
    const ids = await seedTwoVersions("team");
    const { templateId } = ids;
    for (const person of ["creator", "platformAdmin"] as const) {
      const go = (extra = {}) => rollback(person, ids, extra);
      await expectRefused(templateId, () => go({ oboCeiling: [{ tier: "team", id: randomUUID() }] }));
      await expectRefused(templateId, () => go({ userId: undefined }));
      await expectRefused(templateId, () => go({ orgId: undefined }), { error: "Active organization required." });
      const frame = { userId: users[person], orgId: org, userIsCaller: false };
      await mcpRequestContextStorage.run(frame, () => expectRefused(templateId, () => go()));
    }
  });

  it("a rollback clears a description and a task that the earlier version did not have", async () => {
    const ids = await seedTwoVersions("team");
    await store.updateAgentTemplate(ids.templateId, { description: "later", taskSpec: "later" });
    await expectRolledBack(ids, await rollback("creator", ids));
    expect((await stored(ids.templateId)).agent).toMatchObject({ description: null, task_spec: null });
  });

  it("a rollback that cannot be stored whole leaves the agent as it was", async () => {
    const ids = await seedTwoVersions("team");
    await admin.query(
      `ALTER TABLE "${schema}".agent_templates
       ADD CONSTRAINT not_the_first CHECK (current_version_id IS DISTINCT FROM '${ids.targetVersionId}') NOT VALID`);
    const before = await stored(ids.templateId);
    try {
      await expect(rollback("creator", ids)).rejects.toThrow();
      expect(await stored(ids.templateId)).toEqual(before);
    } finally {
      await admin.query(`ALTER TABLE "${schema}".agent_templates DROP CONSTRAINT not_the_first`);
    }
    await expectRolledBack(ids, await rollback("creator", ids));
  });
});
