/**
 * Binding an agent to a project follows the access setting of the agent, on a real
 * database and through the registered tools: the rights of the caller are the ones
 * the registry reads for the person of the request.
 */
import { randomUUID } from "node:crypto";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `project_binding_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const otherOrg = randomUUID();
const team = randomUUID();
const users = {
  /** The four people below have the write role in the project; the name says what they are to the agent. */
  teammate: randomUUID(), member: randomUUID(), creator: randomUUID(), orgAdmin: randomUUID(),
  /** In the team of the agent, with the read role in the project only. */
  reader: randomUUID(),
  /** In no organization of the project, and an administrator of the platform. */
  platformAdmin: randomUUID(),
  owner: randomUUID(),
};
type Person = keyof typeof users;
const writers = ["teammate", "member", "creator", "orgAdmin"] as const;

vi.mock("@/lib/auth-session", async original => ({
  ...(await original<typeof import("@/lib/auth-session")>()),
  // Somebody else, an administrator, is signed in on the request beside the call.
  getAuthSession: async () => ({ user: { id: users.platformAdmin, role: "admin" }, session: { activeOrganizationId: org } }),
}));
// The question whether the project is archived loads its reader with `require`, which this runner
// does not resolve. No project here is archived.
vi.mock("@/lib/project-writable", () => ({ assertProjectWritable: async () => undefined }));
const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz", async original => ({
  ...(await original<typeof import("@/lib/authz")>()), logAuditEvent: audit,
}));

let admin: Client;
let start: typeof import("../agent-start-access");
let assertInScope: typeof import("../agent-run-serde").assertAgentRunScopeAuthorized;
const tools: Record<string, (input: object) => Promise<{ structuredContent: unknown }>> = {};

async function seedPeople() {
  for (const id of [org, otherOrg]) {
    await admin.query('INSERT INTO public."organization" (id,name,slug,"createdAt") VALUES ($1,$1,$1,now())', [id]);
  }
  for (const person of Object.keys(users) as Person[]) {
    const isAdmin = person === "platformAdmin";
    await admin.query(
      `INSERT INTO public."user" (id,name,email,"emailVerified","createdAt","updatedAt",role)
       VALUES ($1,$1,$2,true,now(),now(),$3)`, [users[person], randomUUID(), isAdmin ? "admin" : "user"]);
    await admin.query(
      `INSERT INTO public."member" (id,"userId","organizationId",role,"createdAt") VALUES ($1,$2,$3,$4,now())`,
      [randomUUID(), users[person], isAdmin ? otherOrg : org, person === "orgAdmin" ? "admin" : "member"]);
  }
  await admin.query('INSERT INTO public."team" (id,name,slug,"organizationId","createdAt") VALUES ($1,$1,$1,$2,now())', [team, org]);
  for (const person of ["teammate", "reader"] as const) {
    await admin.query('INSERT INTO public."teamMember" (id,"teamId","userId","createdAt") VALUES ($1,$2,$3,now())',
      [randomUUID(), team, users[person]]);
  }
}

async function seedProject() {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO "${schema}".projects (id,name,slug,owner_level,owner_id,organization_id) VALUES ($1,$1,$1,'user',$2,$3)`,
    [id, users.owner, org]);
  for (const person of [...writers, "reader"] as const) await giveRole(id, person, person === "reader" ? "read" : "write");
  return id;
}
const giveRole = (project: string, person: Person, role: "read" | "write") => admin.query(
  `INSERT INTO "${schema}".project_access (project_id,principal_level,principal_id,role,granted_by)
   VALUES ($1,'user',$2,$3,$4)`, [project, users[person], role, users.owner]);

/** `names`: whom the setting lets start the agent, or null for an agent without a setting. */
async function seedAgent(names: string[] | null, place: { level: string; id: string; org?: string } = { level: "organization", id: org }) {
  const id = randomUUID();
  const policy = names && JSON.stringify({
    runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: names, allowRunSharing: false,
  });
  await admin.query(
    `INSERT INTO "${schema}".agent_templates
       (id,package_name,org_id,owner_level,owner_id,creator_id,name,source_nl,compiled_plan,input_schema,approval_policy,agent_auth_policy)
     VALUES ($1,$2,$3,$4,$5,$6,'agent','seed','[]','{}','{"steps":[]}',$7)`,
    [id, `@${org}/${id}`, place.org ?? org, place.level, place.id, users.creator, policy]);
  return id;
}

/** The binding as an administrator of the database makes it. */
const bound = (projectId: string, agentTemplateId: string) => admin.query(
  `INSERT INTO "${schema}".project_agent_template_bindings (project_id,agent_template_id,visibility,created_by)
   VALUES ($1,$2,'visible',$3)`, [projectId, agentTemplateId, users.owner]);
const bindings = async (projectId: string) => (await admin.query(
  `SELECT agent_template_id, visibility, created_by FROM "${schema}".project_agent_template_bindings
   WHERE project_id = $1 ORDER BY agent_template_id`, [projectId])).rows;

/** One call of a tool in the request of this person. */
function call(tool: "create" | "update" | "delete", person: Person, input: object, frame: object = {}) {
  const request = { userId: users[person], orgId: person === "platformAdmin" ? otherOrg : org, ...frame };
  return mcpRequestContextStorage.run(request as never, async () =>
    (await tools[`project_agent_template_bindings_${tool}`]!(input)).structuredContent);
}
const bind = (person: Person, projectId: string, agentTemplateId: string, frame = {}) =>
  call("create", person, { projectId, agentTemplateId, visibility: "visible" }, frame);
const hide = (person: Person, projectId: string, agentTemplateId: string, frame = {}) =>
  call("update", person, { projectId, agentTemplateId, visibility: "hidden" }, frame);

async function expectRefused(projectId: string, agentTemplateId: string, attempt: () => Promise<unknown>) {
  const before = await bindings(projectId);
  await expect(attempt()).rejects.toMatchObject({
    name: "AuthzError", statusCode: 404, reason: "hidden", message: `Template not found: ${agentTemplateId}`,
  });
  expect(await bindings(projectId)).toEqual(before);
}
const recorded = (person: Person, resourceId: string) => expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
  actorPrincipalId: users[person], resourceType: "agent_template", resourceId, operation: "bind_to_project",
  decision: "denied", deniedCooldown: "record_every",
}));

/** May this person start the agent now? The two questions every start asks. */
async function mayStart(person: Person, templateId: string) {
  try {
    await start.assertAgentStartAllowed({ templateId, orgId: org, userId: users[person] });
    await assertInScope({ stage: "create", templateId, orgId: org, runBy: users[person] });
    return true;
  } catch (error) {
    expect(error).toMatchObject({ code: "AGENT_TEMPLATE_SCOPE_DENIED" });
    return false;
  }
}

describe.skipIf(!url || isPlaceholderDbUrl(url))("binding an agent to a project follows the agent's access setting", () => {
  const previousSchema = process.env.SUPABASE_SCHEMA;
  const previousInit = globalThis.__cinatraPostgresSchemaInitialized;

  beforeAll(async () => {
    admin = new Client({ connectionString: url });
    process.env.SUPABASE_SCHEMA = schema;
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    await seedPeople();
    start = await import("../agent-start-access");
    assertInScope = (await import("../agent-run-serde")).assertAgentRunScopeAuthorized;
    const { registerProjectsPrimitives } = await import("../../../projects/src/mcp/registry");
    registerProjectsPrimitives({
      registerTool: (name: string, _meta: object, run: (typeof tools)[string]) => { tools[name] = run; },
    } as never);
  }, 90_000);

  afterAll(async () => {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query('DELETE FROM public."teamMember" WHERE "teamId"=$1', [team]);
      await admin.query('DELETE FROM public."team" WHERE id=$1', [team]);
      await admin.query('DELETE FROM public."member" WHERE "organizationId" IN ($1,$2)', [org, otherOrg]);
      await admin.query('DELETE FROM public."user" WHERE id = ANY($1)', [Object.values(users)]);
      await admin.query('DELETE FROM public."organization" WHERE id IN ($1,$2)', [org, otherOrg]);
    } finally {
      globalThis.__cinatraPostgresSchemaInitialized = previousInit;
      if (previousSchema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = previousSchema;
      await admin.end();
    }
  }, 90_000);

  // Who of the people with the write role may start the agent themselves, and so bind it.
  const inTeam = { level: "team", id: team };
  const settings = [
    { title: "open to one team", names: [`team:${team}`], may: ["teammate", "creator"] },
    { title: "open to the organization", names: [`org:${org}`], may: writers },
    { title: "open to its owner", names: ["owner"], may: ["creator"] },
    { title: "without a setting", names: null, may: writers },
    { title: "without a setting, installed for a team", names: null, place: inTeam, may: ["teammate"] },
    { title: "open to the organization, installed for a team", names: [`org:${org}`], place: inTeam, may: ["teammate"] },
  ] satisfies Array<{ title: string; names: string[] | null; place?: typeof inTeam; may: readonly Person[] }>;

  for (const { title, names, place, may } of settings) {
    for (const person of writers) {
      const allowed = (may as readonly Person[]).includes(person);

      it(`an agent ${title} is ${allowed ? "bound" : "not bound"} by ${person}`, async () => {
        const [projectId, agent] = [await seedProject(), await seedAgent(names, place)];
        expect(await mayStart(person, agent)).toBe(allowed);
        audit.mockClear();
        if (!allowed) {
          await expectRefused(projectId, agent, () => bind(person, projectId, agent));
          recorded(person, agent);
          expect(await mayStart(person, agent)).toBe(false);
          return;
        }
        expect(await bind(person, projectId, agent)).toEqual({ ok: true });
        expect(await bindings(projectId)).toEqual([
          { agent_template_id: agent, visibility: "visible", created_by: users[person] }]);
        expect(await hide(person, projectId, agent)).toEqual({ ok: true });
        expect(await bindings(projectId)).toMatchObject([{ visibility: "hidden" }]);
        expect(audit).not.toHaveBeenCalled();
      });
    }
  }

  it("a refusal reads the same as for an agent that does not exist or belongs to another organization", async () => {
    const projectId = await seedProject();
    const elsewhere = await seedAgent([`org:${otherOrg}`], { level: "organization", id: otherOrg, org: otherOrg });
    const open = await seedAgent(null, { level: "organization", id: otherOrg, org: otherOrg });
    const hidden = await seedAgent([`team:${team}`]);
    for (const agent of [hidden, elsewhere, open, randomUUID()]) {
      await expectRefused(projectId, agent, () => bind("member", projectId, agent));
      await expectRefused(projectId, agent, () => hide("member", projectId, agent));
    }
  });

  it("an administrator of the platform binds any agent; one who only says so does not", async () => {
    const [projectId, agent] = [await seedProject(), await seedAgent([`team:${team}`])];
    expect(await bind("platformAdmin", projectId, agent)).toEqual({ ok: true });
    expect(await hide("platformAdmin", projectId, agent)).toEqual({ ok: true });
    await expectRefused(projectId, agent, () => hide("member", projectId, agent, { platformRole: "platform_admin" }));
    const missing = randomUUID();
    await expectRefused(projectId, missing, () => bind("platformAdmin", projectId, missing));
  });

  it("the role in the project is asked too, before the agent", async () => {
    const [projectId, agent] = [await seedProject(), await seedAgent([`team:${team}`])];
    expect(await mayStart("reader", agent)).toBe(true);
    for (const asked of [agent, randomUUID()]) {
      await expect(bind("reader", projectId, asked)).rejects.toMatchObject({ statusCode: 403, message: "Requires write; have read" });
    }
    expect(await bindings(projectId)).toEqual([]);
  });

  it("access through a project the agent is bound to does not count for a binding", async () => {
    const [first, projectId, agent] = [await seedProject(), await seedProject(), await seedAgent([`team:${team}`])];
    await bound(first, agent);
    expect(await mayStart("member", agent)).toBe(true);
    await expectRefused(projectId, agent, () => bind("member", projectId, agent));
    for (const change of [bind, hide]) await expectRefused(first, agent, () => change("member", first, agent));
  });

  it("a project the setting names counts, because the setting itself lets its people start the agent", async () => {
    const [named, projectId] = [await seedProject(), await seedProject()];
    const agent = await seedAgent([`project:${named}`]);
    expect(await bind("member", projectId, agent)).toEqual({ ok: true });
  });

  it("removing a binding asks for the role in the project only", async () => {
    const [projectId, agent] = [await seedProject(), await seedAgent([`team:${team}`])];
    await bound(projectId, agent);
    const input = { projectId, agentTemplateId: agent };
    await expect(call("delete", "reader", input)).rejects.toMatchObject({ statusCode: 403 });
    expect(await bindings(projectId)).toHaveLength(1);
    expect(await call("delete", "member", input)).toEqual({ ok: true });
    expect(await bindings(projectId)).toEqual([]);
    expect(await mayStart("member", agent)).toBe(false);
  });

  it("a caller under a borrowed user id binds no agent", async () => {
    const [projectId, agent] = [await seedProject(), await seedAgent([`org:${org}`])];
    const frame = { userIsCaller: false, platformRole: "platform_admin" };
    await expectRefused(projectId, agent, () => bind("platformAdmin", projectId, agent, frame));
  });

  it("an update without a field, and one without a binding, follow the setting first", async () => {
    const [projectId, agent] = [await seedProject(), await seedAgent([`team:${team}`])];
    const input = { projectId, agentTemplateId: agent };
    await expectRefused(projectId, agent, () => call("update", "member", input));
    expect(await call("update", "teammate", input)).toEqual({ ok: true });
    await expect(hide("teammate", projectId, agent)).rejects.toMatchObject({ statusCode: 404, message: "Binding not found" });
  });
});
