import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `source_access_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const otherOrg = randomUUID();
const team = randomUUID();
const users = {
  teammate: randomUUID(), member: randomUUID(), former: randomUUID(), stranger: randomUUID(), platformAdmin: randomUUID(),
};
type Person = keyof typeof users;
const VENDOR = "acme-tools";
const FIRST_PARTY = "cinatra-ai";

const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz", async original => ({
  ...(await original<typeof import("@/lib/authz")>()), logAuditEvent: audit,
}));
vi.mock("@/lib/instance-identity-store", async original => ({
  ...(await original<typeof import("@/lib/instance-identity-store")>()), readInstanceIdentity: () => ({ vendorName: "acme-tools" }),
}));
const mount = vi.hoisted(() => ({ root: "" }));
vi.mock("../agent-runtime-mount", async original => ({
  ...(await original<typeof import("../agent-runtime-mount")>()), resolveDevExtensionSourceRoot: () => mount.root,
}));
/** What happens on disk while the check runs, once. */
const during = vi.hoisted((): { check?: () => Promise<unknown> } => ({}));
vi.mock("../agent-version-access", async original => {
  const access = await original<typeof import("../agent-version-access")>();
  return {
    ...access,
    readSourceAccess: async (...args: Parameters<typeof access.readSourceAccess>) => {
      const answer = await access.readSourceAccess(...args);
      const change = during.check;
      delete during.check;
      await change?.();
      return answer;
    },
  };
});

let admin: Client;
let toolMeta: typeof import("../mcp/schemas").AGENT_BUILDER_TOOL_META;
let handlers: ReturnType<typeof import("../mcp/handlers").createAgentBuilderPrimitiveHandlers>;

function actorFor(person: Person) {
  return {
    actorType: "model" as const, source: "agent" as const, userId: users[person],
    orgId: person === "stranger" || person === "platformAdmin" ? otherOrg : org,
    ...(person === "platformAdmin" && { platformRole: "platform_admin" as const }),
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
       VALUES ($1,$1,$2,true,now(),now(),$3)`, [userId, randomUUID(), person === "platformAdmin" ? "admin" : "user"]);
    if (person === "former") continue;
    await admin.query(
      `INSERT INTO public."member" (id,"userId","organizationId",role,"createdAt") VALUES ($1,$2,$3,'member',now())`,
      [randomUUID(), userId, orgId]);
  }
  await admin.query('INSERT INTO public."team" (id,name,slug,"organizationId","createdAt") VALUES ($1,$1,$1,$2,now())', [team, org]);
  await admin.query('INSERT INTO public."teamMember" (id,"teamId","userId","createdAt") VALUES ($1,$2,$3,now())',
    [randomUUID(), team, users.teammate]);
}

/** A text with a finding of its own: validate and review both quote the unknown field, so each answer tells which package was looked at. */
const markOf = (name: string) => `field of ${name}`;
const contentOf = (name: string) => ({
  component_type: "Flow", name: `flow of ${name}`, metadata: { cinatra: { type: "flow", llm: { [markOf(name)]: true } } },
});

/** A source on disk, and its agent unless `setting` is left out. "team" names the team, "organization" the organization. */
async function seedSource(vendor: string, slug: string, setting?: "team" | "organization" | "unset" | "unreadable") {
  const name = `@${vendor}/${slug}`;
  const dir = join(mount.root, vendor, slug);
  await mkdir(join(dir, "cinatra"), { recursive: true });
  const content = contentOf(name);
  await writeFile(join(dir, "cinatra", "oas.json"), JSON.stringify(content));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "0.1.0" }));
  const id = randomUUID();
  if (!setting) return { id, name, slug, dir, content };
  await admin.query(
    `INSERT INTO "${schema}".agent_templates
       (id,package_name,org_id,owner_level,owner_id,name,source_nl,compiled_plan,input_schema,approval_policy)
     VALUES ($1,$2,$3,'organization',$3,'agent','seed','[]','{}','{"steps":[]}')`, [id, name, org]);
  if (setting !== "unset") {
    const visibility = [setting === "team" ? `team:${team}` : `org:${org}`];
    const policy = setting === "unreadable" ? null : {
      runListVisibility: visibility, runDataVisibility: visibility, runExecuteVisibility: visibility, allowRunSharing: false,
    };
    await admin.query(
      `INSERT INTO "${schema}".extension_access_policy (resource_kind, resource_id, policy, updated_at)
       VALUES ('agent_template', $1, $2::jsonb, now())`, [id, JSON.stringify(policy)]);
  }
  return { id, name, slug, dir, content };
}
type Source = Awaited<ReturnType<typeof seedSource>>;

const named = ["agent_source_read", "agent_source_validate", "agent_source_review"] as const;
type Named = typeof named[number];

/** Calls the tool as it is registered: an input that its schema refuses does not reach the handler. */
async function call(tool: string, person: Person, input = {}, extra = {}): Promise<unknown> {
  return callHandler(tool, person, toolMeta[tool].inputSchema.parse(input) as object, extra);
}
/** Calls the handler itself, past the schema of the tool. */
function callHandler(tool: string, person: Person, input = {}, extra = {}): Promise<unknown> {
  return handlers[tool]({ primitiveName: tool, input, actor: { ...actorFor(person), ...extra }, mode: "deterministic" });
}
function ask(tool: Named, person: Person, packageSlug: string, extra = {}) {
  return call(tool, person, { packageSlug, ...(tool === "agent_source_review" && { reviewMode: "deterministic" }) }, extra);
}
/** The answer of the tool holds what this source, and no other, has in it. */
async function expectSource(tool: Named, answer: unknown, source: Source) {
  expect(JSON.stringify(answer)).toContain(markOf(source.name));
  if (tool === "agent_source_read") {
    expect(answer).toMatchObject({ content: source.content, path: expect.stringContaining(join(source.name.slice(1), "cinatra")) });
    return;
  }
  // What the tool says about the same text when the caller passes it in.
  const input = { content: JSON.stringify(source.content), ...(tool === "agent_source_review" && { reviewMode: "deterministic" }) };
  expect(answer).toEqual(await call(tool, "platformAdmin", input));
}
/** Word for word the answer for a name that nothing has. */
async function expectMissing(tool: Named, person: Person, name: string, extra = {}) {
  const absent = name.replace(/[^/]+$/, "nothing-here");
  const nothing = JSON.stringify(await ask(tool, person, absent, extra));
  expect(nothing).toContain("not found");
  expect(JSON.stringify(await ask(tool, person, name, extra)).replaceAll(name, absent)).toBe(nothing);
}
async function listed(person: Person, extra = {}) {
  const list = await call("agent_source_list", person, {}, extra) as {
    items: { packageName: string; name: string; path: string }[]; total: number; warnings: string[];
  };
  expect(list.total).toBe(list.items.length);
  // Name, text and folder of an item belong to one package.
  for (const item of list.items) {
    expect(item.name).toBe(`flow of ${item.packageName}`);
    expect(item.path).toContain(join(item.packageName.slice(1), "cinatra", "oas.json"));
  }
  return { names: list.items.map(item => item.packageName).sort(), warnings: list.warnings };
}
/** A place as the messages print it. */
const shown = (...parts: string[]) => relative(process.cwd(), join(...parts));
const refusals = () => audit.mock.calls.map(([event]) => event).filter(event => event.decision === "denied");

describe.skipIf(!url || isPlaceholderDbUrl(url))("the source tools ask who may see the agent", () => {
  const previousSchema = process.env.SUPABASE_SCHEMA;
  const previousInit = globalThis.__cinatraPostgresSchemaInitialized;
  const previousPools = new Set(globalThis.__cinatraPooledDb?.values());
  const previousAgentPool = globalThis.__cinatraAgentBuilderPool;
  const previousAuthPool = globalThis.__cinatraBetterAuthPool;
  const roots: string[] = [];

  beforeAll(async () => {
    globalThis.__cinatraAgentBuilderPool = undefined;
    globalThis.__cinatraBetterAuthPool = undefined;
    admin = new Client({ connectionString: url });
    process.env.SUPABASE_SCHEMA = schema;
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    await seedPeople();
    toolMeta = (await import("../mcp/schemas")).AGENT_BUILDER_TOOL_META;
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    handlers = createAgentBuilderPrimitiveHandlers();
  }, 90_000);

  afterAll(async () => {
    try {
      const shared = [...(globalThis.__cinatraPooledDb?.entries() ?? [])].filter(([, pool]) => !previousPools.has(pool));
      const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
      await Promise.all([
        globalThis.__cinatraAgentBuilderPool?.end(), globalThis.__cinatraBetterAuthPool?.end(), ...shared.map(([, pool]) => pool.end()),
      ]);
      for (const [name] of shared) __resetPooledDbForTests(name);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query('DELETE FROM public."teamMember" WHERE "teamId"=$1', [team]);
      await admin.query('DELETE FROM public."team" WHERE id=$1', [team]);
      await admin.query('DELETE FROM public."member" WHERE "organizationId" IN ($1,$2)', [org, otherOrg]);
      await admin.query('DELETE FROM public."user" WHERE id = ANY($1)', [Object.values(users)]);
      await admin.query('DELETE FROM public."organization" WHERE id IN ($1,$2)', [org, otherOrg]);
      for (const root of roots) await rm(root, { recursive: true, force: true });
    } finally {
      globalThis.__cinatraAgentBuilderPool = previousAgentPool;
      globalThis.__cinatraBetterAuthPool = previousAuthPool;
      globalThis.__cinatraPostgresSchemaInitialized = previousInit;
      if (previousSchema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = previousSchema;
      await admin.end();
    }
  }, 90_000);

  beforeEach(async () => {
    mount.root = await mkdtemp(join(tmpdir(), "source-access-"));
    roots.push(mount.root);
    await admin.query(`DELETE FROM "${schema}".agent_templates`);
    audit.mockClear();
    delete during.check;
  });

  describe("an agent whose setting names a team", () => {
    it.each(["teammate", "platformAdmin"] as const)("%s gets its source from each tool", async (person) => {
      const source = await seedSource(VENDOR, "planner", "team");
      for (const tool of named) {
        for (const name of ["planner", source.name]) await expectSource(tool, await ask(tool, person, name), source);
      }
      expect((await listed(person)).names).toEqual([source.name]);
      expect(refusals()).toEqual([]);
    });

    it.each(["member", "former", "stranger"] as const)("%s gets the answer for a source that does not exist", async (person) => {
      const source = await seedSource(VENDOR, "planner", "team");
      for (const tool of named) {
        for (const name of ["planner", source.name]) {
          audit.mockClear();
          await expectMissing(tool, person, name);
          expect(refusals()).toEqual([expect.objectContaining({
            actorPrincipalId: users[person], resourceType: "agent_template", resourceId: source.id, operation: "read",
          })]);
        }
      }
      audit.mockClear();
      expect(await listed(person)).toEqual({ names: [], warnings: [] });
      expect(refusals()).toEqual([]);
    });
  });

  it("an agent without a setting shows its source to the members of its organization", async () => {
    const source = await seedSource(VENDOR, "planner", "unset");
    for (const tool of named) {
      for (const person of ["teammate", "member", "platformAdmin"] as const) {
        await expectSource(tool, await ask(tool, person, "planner"), source);
      }
      for (const person of ["former", "stranger"] as const) await expectMissing(tool, person, "planner");
    }
    expect((await listed("member")).names).toEqual([source.name]);
    expect((await listed("former")).names).toEqual([]);
  });

  it("a setting that cannot be read is named to a member of the organization only, as for the agent itself", async () => {
    const source = await seedSource(VENDOR, "planner", "unreadable");
    for (const tool of named) {
      expect(JSON.stringify(await ask(tool, "member", "planner"))).toContain("The access setting of this agent cannot be read.");
      for (const person of ["former", "stranger"] as const) await expectMissing(tool, person, source.name);
    }
    expect(await listed("member")).toEqual({ names: [], warnings: [] });
  });

  it("a caller that only carries the user id of a person is not that person", async () => {
    const source = await seedSource(VENDOR, "planner", "team");
    await seedSource(VENDOR, "draft");
    const carried = { actorType: "a2a" };
    for (const tool of named) {
      await expectMissing(tool, "teammate", source.name, carried);
      for (const name of [source.name, "draft"]) await expectMissing(tool, "platformAdmin", name, carried);
    }
    for (const person of ["teammate", "platformAdmin"] as const) expect((await listed(person, carried)).names).toEqual([]);
  });

  describe("two vendors have a package of one short name", () => {
    const setUp = async () => ({
      restricted: await seedSource(VENDOR, "planner", "team"), open: await seedSource(FIRST_PARTY, "planner", "organization"),
    });

    it.each(named)("%s answers each full name with its own package", async (tool) => {
      const { restricted, open } = await setUp();
      const answers = [await ask(tool, "teammate", restricted.name), await ask(tool, "teammate", open.name)];
      expect(JSON.stringify(answers[0])).not.toContain(markOf(open.name));
      expect(JSON.stringify(answers[1])).not.toContain(markOf(restricted.name));
      await expectSource(tool, answers[0], restricted);
      await expectSource(tool, answers[1], open);
      await expectSource(tool, await ask(tool, "member", open.name), open);
      await expectMissing(tool, "member", restricted.name);
    });

    it("agent_source_review scans the other files of the package that is named", async () => {
      const { restricted, open } = await setUp();
      // The scan reports a long mixed string.
      await writeFile(join(restricted.dir, "restricted.md"), "abcdefghijklmnopqrstuvwxyz");
      await writeFile(join(open.dir, "open.md"), "abcdefghijklmnopqrstuvwxyz");
      const found = (location: string) => (answer: unknown) => {
        const { blockers } = answer as { blockers: { code: string; location: string }[] };
        expect(blockers.filter(b => b.code === "literal_credential_in_sibling_file").map(b => b.location)).toEqual([location]);
      };
      found("restricted.md:1")(await ask("agent_source_review", "teammate", restricted.name));
      found("open.md:1")(await ask("agent_source_review", "teammate", open.name));
      found("open.md:1")(await ask("agent_source_review", "member", "planner"));
    });

    it.each(named)("%s asks for the full name when the person may see both", async (tool) => {
      const { restricted, open } = await setUp();
      for (const person of ["teammate", "platformAdmin"] as const) {
        expect(JSON.stringify(await ask(tool, person, "planner"))).toContain(
          `Several packages have the name planner. Use the full package name: ${restricted.name} or ${open.name}.`);
      }
    });

    it.each(named)("%s takes the short name for the one package the person may see and names no other", async (tool) => {
      const { restricted, open } = await setUp();
      const answer = await ask(tool, "member", "planner");
      await expectSource(tool, answer, open);
      expect(JSON.stringify(answer)).not.toContain(restricted.name.slice(1));
      expect(refusals()).toEqual([]);
      await expectMissing(tool, "stranger", "planner");
      expect(refusals().map(event => event.resourceId).sort()).toEqual([restricted.id, open.id].sort());
    });

    it("the list holds what each person may see and no trace of the other", async () => {
      const { restricted, open } = await setUp();
      expect((await listed("teammate")).names).toEqual([restricted.name, open.name].sort());
      const list = await call("agent_source_list", "member");
      expect(list).toMatchObject({ total: 1, items: [{ packageName: open.name, shadowed: null }], warnings: [] });
      expect(JSON.stringify(list)).not.toContain(VENDOR);
    });
  });

  describe("a source without an agent in the store", () => {
    it("is for a platform administrator", async () => {
      const draft = await seedSource(VENDOR, "draft");
      for (const tool of named) await expectSource(tool, await ask(tool, "platformAdmin", "draft"), draft);
      expect((await listed("platformAdmin")).names).toEqual([draft.name]);
      for (const person of ["teammate", "member", "former", "stranger"] as const) {
        for (const tool of named) await expectMissing(tool, person, "draft");
        expect(await listed(person)).toEqual({ names: [], warnings: [] });
      }
    });

    it("is not for a role the caller only states", async () => {
      await seedSource(VENDOR, "draft");
      for (const tool of named) await expectMissing(tool, "member", "draft", { platformRole: "platform_admin" });
    });

    it("is not for an administrator's run that is limited to a scope", async () => {
      const limited = { oboCeiling: [{ tier: "organization", id: otherOrg }] };
      const source = await seedSource(VENDOR, "planner", "organization");
      await seedSource(VENDOR, "draft");
      for (const tool of named) {
        for (const name of ["draft", source.name]) await expectMissing(tool, "platformAdmin", name, limited);
      }
      expect(await listed("platformAdmin", limited)).toEqual({ names: [], warnings: [] });
      expect((await listed("platformAdmin", { oboCeiling: [{ tier: "organization", id: org }] })).names).toEqual([source.name]);
    });
  });

  describe("what is asked about is what is read", () => {
    const place = (slug: string, ...parts: string[]) => join(mount.root, VENDOR, slug, ...parts);
    const oas = ["cinatra", "oas.json"];
    /** Another package of the vendor, its agent for one team. The caller of a refused row must not get its text. */
    const other = () => seedSource(VENDOR, "other", "team");
    const link = async (target: string, at: string) => {
      await rm(at, { recursive: true, force: true });
      await symlink(target, at);
    };
    type Row = { row: string; setUp: () => Promise<unknown>; member: boolean; administrator: boolean };
    const both = { member: true, administrator: true };
    const administrator = { member: false, administrator: true };
    const nobody = { member: false, administrator: false };
    const withAgent = () => seedSource(VENDOR, "planner", "organization");
    const withoutAgent = () => seedSource(VENDOR, "planner");
    const states = (name: string) => writeFile(place("planner", "package.json"), JSON.stringify({ name }));
    const rows: Row[] = [
      { row: "the names agree, with an agent", setUp: withAgent, ...both },
      { row: "the names agree, without an agent", setUp: withoutAgent, ...administrator },
      { row: "package.json names another package, with an agent", setUp: async () => { await withAgent(); await states(`@${VENDOR}/nobody`); }, ...nobody },
      { row: "package.json names another package that has the only agent", setUp: async () => { await withoutAgent(); await states((await other()).name); }, ...nobody },
      { row: "package.json names no package", setUp: async () => { await withAgent(); await writeFile(place("planner", "package.json"), "null"); }, ...nobody },
      { row: "package.json is no JSON", setUp: async () => { await withAgent(); await writeFile(place("planner", "package.json"), "no json"); }, ...nobody },
      { row: "package.json is missing, with an agent", setUp: async () => { await withAgent(); await rm(place("planner", "package.json")); }, ...administrator },
      { row: "package.json is missing, without an agent", setUp: async () => { await withoutAgent(); await rm(place("planner", "package.json")); }, ...administrator },
      { row: "the definition is a link inside the package", setUp: async () => {
        await withAgent();
        await rename(place("planner", ...oas), place("planner", "flow.json"));
        await symlink(join("..", "flow.json"), place("planner", ...oas));
      }, ...both },
      { row: "the definition is a link to that of another package", setUp: async () => { await withAgent(); await link(join((await other()).dir, ...oas), place("planner", ...oas)); }, ...nobody },
      { row: "the definition is a link to that of another package, without an agent", setUp: async () => { await withoutAgent(); await link(join((await other()).dir, ...oas), place("planner", ...oas)); }, ...nobody },
      { row: "the definition is a link that leads nowhere", setUp: async () => { await withAgent(); await link("nowhere.json", place("planner", ...oas)); }, ...nobody },
      { row: "the folder of the definition is a link to that of another package", setUp: async () => { await withAgent(); await link(join((await other()).dir, "cinatra"), place("planner", "cinatra")); }, ...nobody },
      { row: "package.json is a link out of the package", setUp: async () => {
        await withAgent();
        await rename(place("planner", "package.json"), join(mount.root, "outside.json"));
        await symlink(join(mount.root, "outside.json"), place("planner", "package.json"));
      }, ...nobody },
      { row: "the package folder is a link to another package", setUp: async () => { await withAgent(); await link((await other()).dir, place("planner")); }, ...nobody },
      { row: "an old definition beside it is a link out of the package", setUp: async () => {
        await withAgent();
        await rm(place("planner", ...oas));
        await symlink(join((await other()).dir, ...oas), place("planner", "cinatra", "agent.json"));
      }, ...nobody },
    ];
    const full = `@${VENDOR}/planner`;

    it.each(rows)("$row", async ({ setUp, ...may }) => {
      await setUp();
      const callers = [["member", may.member], ["platformAdmin", may.administrator]] as const;
      for (const [person, allowed] of callers) {
        for (const tool of named) {
          for (const name of ["planner", full]) {
            if (allowed) {
              const answer = await ask(tool, person, name);
              expect(JSON.stringify(answer)).toContain(markOf(full));
              expect(JSON.stringify(answer)).not.toContain(markOf(`@${VENDOR}/other`));
            } else {
              await expectMissing(tool, person, name);
            }
          }
        }
        const list = await call("agent_source_list", person) as { items: { name: string; path: string }[] };
        const items = list.items.filter(item => !item.path.includes("other"));
        expect(items.map(item => item.name)).toEqual(allowed ? [`flow of ${full}`] : []);
        if (!allowed) expect(JSON.stringify(list)).not.toContain("planner");
      }
    });

    it.each(rows)("$row: a call without an organization gets nothing", async ({ setUp }) => {
      await setUp();
      for (const person of ["member", "platformAdmin"] as const) {
        for (const tool of named) {
          for (const name of ["planner", full]) {
            const answer = JSON.stringify(await ask(tool, person, name, { orgId: undefined }));
            expect(answer).toContain("Active organization required.");
            expect(answer).toBe(JSON.stringify(await ask(tool, person, "nothing-here", { orgId: undefined })));
          }
        }
        expect(await call("agent_source_list", person, {}, { orgId: undefined }))
          .toEqual({ items: [], total: 0, warnings: ["Active organization required."] });
      }
    });

    it("the list names a folder without package.json by its place, not by what its text claims", async () => {
      await withoutAgent();
      await rm(place("planner", "package.json"));
      const claimed = (await other()).name;
      await writeFile(place("planner", ...oas), JSON.stringify({ ...contentOf(full), packageName: claimed, metadata: { cinatra: { packageName: claimed } } }));
      const list = await call("agent_source_list", "platformAdmin") as { items: { packageName: string; path: string }[] };
      expect(list.items.filter(item => item.path.includes("planner")).map(item => item.packageName)).toEqual([full]);
    });

    it("a folder without package.json is not for a run of an administrator that is limited to a scope", async () => {
      await withAgent();
      await rm(place("planner", "package.json"));
      const limited = { oboCeiling: [{ tier: "organization", id: org }] };
      for (const tool of named) await expectMissing(tool, "platformAdmin", full, limited);
      expect((await listed("platformAdmin", limited)).names).toEqual([]);
    });

    it("the text is the one read before the check", async () => {
      for (const tool of named) {
        const source = await withAgentOf(`kept-${randomUUID()}`);
        during.check = () => writeFile(join(source.dir, ...oas), JSON.stringify(contentOf("@somebody/swapped")));
        await expectSource(tool, await ask(tool, "member", source.name), source);
        await rm(source.dir, { recursive: true });
      }
      const source = await withAgentOf("kept");
      during.check = () => writeFile(join(source.dir, ...oas), JSON.stringify(contentOf("@somebody/swapped")));
      expect((await listed("member")).names).toContain(source.name);
    });
    const withAgentOf = (slug: string) => seedSource(VENDOR, slug, "organization");

    it("a refusal is recorded also when a second folder of the short name holds another package", async () => {
      const refused = await seedSource(VENDOR, "planner", "team");
      const second = await seedSource(FIRST_PARTY, "planner", "organization");
      await writeFile(join(second.dir, "package.json"), JSON.stringify({ name: "@somebody/else" }));
      for (const tool of named) {
        audit.mockClear();
        await expectMissing(tool, "member", "planner");
        expect(refusals().map(event => event.resourceId)).toEqual([refused.id]);
      }
    });
  });

  it("the message about an old layout goes to who may see the agent; a flat folder to administrators", async () => {
    const source = await seedSource(VENDOR, "planner", "team");
    await rm(join(source.dir, "cinatra", "oas.json"));
    await writeFile(join(source.dir, "cinatra", "agent.json"), "{}");
    await mkdir(join(mount.root, "flat"));
    await writeFile(join(mount.root, "flat", "agent.json"), "{}");
    for (const tool of named) {
      expect(JSON.stringify(await ask(tool, "teammate", "planner"))).toContain(`old layout: found ${shown(source.dir, "cinatra", "agent.json")} `);
      expect(JSON.stringify(await ask(tool, "platformAdmin", "flat"))).toContain(`old layout: found ${shown(mount.root, "flat", "agent.json")} `);
      await expectMissing(tool, "member", "planner");
      for (const name of ["flat", `@${VENDOR}/flat`]) await expectMissing(tool, "teammate", name);
    }
    expect((await listed("teammate")).warnings).toEqual([expect.stringContaining(shown(source.dir))]);
    expect((await listed("member")).warnings).toEqual([]);
    expect((await listed("platformAdmin")).warnings).toHaveLength(2);
  });

  it("a text the caller passes in is checked for everyone", async () => {
    const source = await seedSource(VENDOR, "planner", "team");
    const content = JSON.stringify(contentOf("@somebody/passed-in"));
    for (const tool of ["agent_source_validate", "agent_source_review"] as const) {
      const input = { content, ...(tool === "agent_source_review" && { reviewMode: "deterministic" }) };
      for (const person of ["teammate", "member", "former", "stranger", "platformAdmin"] as const) {
        const answer = JSON.stringify(await call(tool, person, input));
        expect(answer).toContain(markOf("@somebody/passed-in"));
        expect(answer).not.toContain(markOf(source.name));
      }
    }
    expect(refusals()).toEqual([]);
  });

  it("agent_source_validate checks the passed text and leaves the name beside it alone", async () => {
    const source = await seedSource(VENDOR, "planner", "team");
    const content = JSON.stringify(contentOf("@somebody/passed-in"));
    for (const person of ["teammate", "member"] as const) {
      const answer = await call("agent_source_validate", person, { content, packageSlug: source.name });
      expect(answer).toEqual(await call("agent_source_validate", person, { content }));
    }
    expect(refusals()).toEqual([]);
  });

  it("agent_source_review takes a text or a name, not both", async () => {
    await expect(call("agent_source_review", "teammate", { content: "{}", packageSlug: "planner", reviewMode: "deterministic" }))
      .rejects.toThrow("Provide exactly one of packageSlug or content.");
  });

  it("direct handler call, which the tool's schema refuses: a review of a text beside a name scans the package only for who may see it", async () => {
    const source = await seedSource(VENDOR, "planner", "team");
    // The scan of the other files of a package reports a long mixed string.
    await writeFile(join(source.dir, "notes.md"), "abcdefghijklmnopqrstuvwxyz");
    const review = { content: JSON.stringify(source.content), reviewMode: "deterministic" };
    for (const person of ["member", "former", "stranger"] as const) {
      expect(await callHandler("agent_source_review", person, { ...review, packageSlug: "planner" })).toEqual(await call("agent_source_review", person, review));
    }
    const answer = await callHandler("agent_source_review", "teammate", { ...review, packageSlug: "planner" });
    expect(answer).toMatchObject({ blockers: expect.arrayContaining([
      expect.objectContaining({ code: "literal_credential_in_sibling_file", location: "notes.md:1" }),
    ]) });
  });

  describe("a source that comes to disk while the check runs", () => {
    const later = [["with an agent", "organization"], ["without an agent", undefined]] as const;

    it.each(later)("%s is not read", async (_, setting) => {
      for (const tool of named) {
        for (const full of [false, true]) {
          const slug = `late-${randomUUID()}`;
          during.check = () => seedSource(VENDOR, slug, setting);
          const answer = JSON.stringify(await ask(tool, "platformAdmin", full ? `@${VENDOR}/${slug}` : slug));
          expect(during.check).toBeUndefined();
          expect(answer).toContain("not found");
          expect(answer).not.toContain(markOf(`@${VENDOR}/${slug}`));
        }
      }
    });

    it.each(later)("%s is not read in place of a flat folder", async (_, setting) => {
      for (const tool of named) {
        const slug = `late-${randomUUID()}`;
        await mkdir(join(mount.root, slug));
        await writeFile(join(mount.root, slug, "agent.json"), "{}");
        during.check = () => seedSource(VENDOR, slug, setting);
        const answer = JSON.stringify(await ask(tool, "platformAdmin", slug));
        expect(answer).toContain(`old layout: found ${shown(mount.root, slug, "agent.json")} `);
        expect(answer).not.toContain(markOf(`@${VENDOR}/${slug}`));
      }
    });

    it.each(later)("%s does not stand in for the package of the other vendor, by name or in the list", async (_, setting) => {
      for (const tool of named) {
        const slug = `late-${randomUUID()}`;
        const checked = await seedSource(FIRST_PARTY, slug, "organization");
        during.check = () => seedSource(VENDOR, slug, setting);
        await expectSource(tool, await ask(tool, "platformAdmin", slug), checked);
      }
      during.check = () => seedSource(VENDOR, "late", setting);
      expect((await listed("platformAdmin")).names).not.toContain(`@${VENDOR}/late`);
    });
  });

  it("a name that is neither a short nor a full package name is refused", async () => {
    for (const tool of named) {
      for (const name of ["a/b", "@a/b/c", "@../b", "@a/..", "@/b", "@a/b\\c", ".."]) {
        expect(JSON.stringify(await ask(tool, "platformAdmin", name))).toContain("packageSlug must be a short package name or the full one, @vendor/name.");
      }
    }
  });
});
