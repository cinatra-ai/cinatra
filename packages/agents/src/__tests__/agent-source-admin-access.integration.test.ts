/**
 * Who gets the source of an agent by its short name from agent_source_read and
 * agent_source_validate, on the real check and a real database. A refused call
 * looks at nothing on disk.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = `source_admin_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID();
const users = { member: randomUUID(), former: randomUUID(), orgOwner: randomUUID(), platformAdmin: randomUUID() };
type Person = keyof typeof users;

const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz", async original => ({
  ...(await original<typeof import("@/lib/authz")>()), logAuditEvent: audit,
}));
vi.mock("@/lib/instance-identity-store", async original => ({
  ...(await original<typeof import("@/lib/instance-identity-store")>()), readInstanceIdentity: () => ({ vendorName: "acme-tools" }),
}));
/** The source root, and every look at the disk below it. */
const disk = vi.hoisted(() => ({ root: "", looks: [] as string[] }));
const noted = vi.hoisted(() => <T extends (...args: never[]) => unknown>(what: string, real: T) => ((...args: Parameters<T>) => {
  if (disk.root && String(args[0]).startsWith(disk.root)) disk.looks.push(`${what} ${String(args[0])}`);
  return real(...args);
}) as T);
vi.mock("../agent-runtime-mount", async original => ({
  ...(await original<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: () => {
    disk.looks.push("the source root");
    return disk.root;
  },
}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const watched = { ...fs, existsSync: noted("exists", fs.existsSync) };
  return { ...watched, default: watched };
});
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  const watched = { ...fs, readFile: noted("read", fs.readFile) };
  return { ...watched, default: watched };
});

let database: Client;
let toolMeta: typeof import("../mcp/schemas").AGENT_BUILDER_TOOL_META;
let handlers: ReturnType<typeof import("../mcp/handlers").createAgentBuilderPrimitiveHandlers>;

const tools = ["agent_source_read", "agent_source_validate"] as const;
type Tool = typeof tools[number];

/** Calls the tool as it is registered. */
function call(tool: string, person: Person, input: object, extra: object = {}): Promise<unknown> {
  return handlers[tool]({
    primitiveName: tool, input: toolMeta[tool].inputSchema.parse(input) as object, mode: "deterministic",
    actor: {
      actorType: "model", source: "agent", userId: users[person], orgId: org,
      ...(person === "platformAdmin" && { platformRole: "platform_admin" }), ...extra,
    },
  });
}

/** The answer of each tool that carries one error text. */
const says = (tool: Tool, text: string) => tool === "agent_source_read" ? { error: text } : { valid: false, errors: [text] };
const missing = (tool: Tool, slug: string) => says(tool, tool === "agent_source_read"
  ? `Agent file not found: extensions/<instance namespace>/${slug}/cinatra/oas.json`
  : `Agent file not found for slug "${slug}". Use agent_source_write first, or pass content directly.`);

const flow = (marker: string) => ({
  agentspec_version: "26.1.0", component_type: "Flow", id: "planner", name: "Planner", description: marker,
  metadata: { cinatra: { type: "node" } }, inputs: [], outputs: [],
  nodes: [{ $component_ref: "start" }, { $component_ref: "end" }], start_node: { $component_ref: "start" },
  control_flow_connections: [],
  $referenced_components: { start: { component_type: "StartNode", id: "start" }, end: { component_type: "EndNode", id: "end" } },
});

/** JSON, but no valid definition, and what the validator says about it. */
const wrongFlow = { ...flow("wrong"), agentspec_version: "25.0.0" };
const WRONG_FLOW = ["agentspec_version: Invalid input: expected \"26.1.0\""];

async function put(file: string, content: unknown) {
  const path = join(disk.root, file);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

/** "planner" with an agent that every member may see, "draft" without an agent. */
async function seed() {
  const path = await put("acme-tools/planner/cinatra/oas.json", flow("the planner"));
  await put("acme-tools/draft/cinatra/oas.json", flow("the draft"));
  await database.query(
    `INSERT INTO "${schema}".agent_templates
       (id,package_name,org_id,owner_level,owner_id,name,source_nl,compiled_plan,input_schema,approval_policy)
     VALUES ($1,'@acme-tools/planner',$2,'organization',$2,'agent','seed','[]','{}','{"steps":[]}')`, [randomUUID(), org]);
  disk.looks = [];
  return path;
}

describe.skipIf(!url || isPlaceholderDbUrl(url))("agent_source_read and agent_source_validate by a short name", () => {
  const previousSchema = process.env.SUPABASE_SCHEMA;
  const previousInit = globalThis.__cinatraPostgresSchemaInitialized;
  const previousPools = new Set(globalThis.__cinatraPooledDb?.values());
  const previousAgentPool = globalThis.__cinatraAgentBuilderPool;
  const previousAuthPool = globalThis.__cinatraBetterAuthPool;
  const previousAuditPool = globalThis.__cinatraAuditPool;
  const roots: string[] = [];

  beforeAll(async () => {
    globalThis.__cinatraAgentBuilderPool = undefined;
    globalThis.__cinatraBetterAuthPool = undefined;
    globalThis.__cinatraAuditPool = undefined;
    database = new Client({ connectionString: url });
    process.env.SUPABASE_SCHEMA = schema;
    await database.connect();
    await database.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(database, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    await database.query('INSERT INTO public."organization" (id,name,slug,"createdAt") VALUES ($1,$1,$1,now())', [org]);
    for (const person of Object.keys(users) as Person[]) {
      await database.query(
        `INSERT INTO public."user" (id,name,email,"emailVerified","createdAt","updatedAt",role)
         VALUES ($1,$1,$2,true,now(),now(),$3)`, [users[person], randomUUID(), person === "platformAdmin" ? "admin" : "user"]);
      if (person === "former") continue;
      await database.query(
        `INSERT INTO public."member" (id,"userId","organizationId",role,"createdAt") VALUES ($1,$2,$3,$4,now())`,
        [randomUUID(), users[person], org, person === "orgOwner" ? "owner" : "member"]);
    }
    toolMeta = (await import("../mcp/schemas")).AGENT_BUILDER_TOOL_META;
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    handlers = createAgentBuilderPrimitiveHandlers();
  }, 90_000);

  afterAll(async () => {
    try {
      const shared = [...(globalThis.__cinatraPooledDb?.entries() ?? [])].filter(([, pool]) => !previousPools.has(pool));
      const { __resetPooledDbForTests } = await import("@/lib/db/pooled");
      await Promise.all([
        globalThis.__cinatraAgentBuilderPool?.end(), globalThis.__cinatraBetterAuthPool?.end(), globalThis.__cinatraAuditPool?.end(),
        ...shared.map(([, pool]) => pool.end()),
      ]);
      for (const [name] of shared) __resetPooledDbForTests(name);
      await database.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await database.query('DELETE FROM public."member" WHERE "organizationId"=$1', [org]);
      await database.query('DELETE FROM public."user" WHERE id = ANY($1)', [Object.values(users)]);
      await database.query('DELETE FROM public."organization" WHERE id=$1', [org]);
      for (const root of roots) await rm(root, { recursive: true, force: true });
    } finally {
      globalThis.__cinatraAgentBuilderPool = previousAgentPool;
      globalThis.__cinatraBetterAuthPool = previousAuthPool;
      globalThis.__cinatraAuditPool = previousAuditPool;
      globalThis.__cinatraPostgresSchemaInitialized = previousInit;
      if (previousSchema === undefined) delete process.env.SUPABASE_SCHEMA;
      else process.env.SUPABASE_SCHEMA = previousSchema;
      await database.end();
    }
  }, 90_000);

  beforeEach(async () => {
    disk.root = await mkdtemp(join(tmpdir(), "source-admin-"));
    roots.push(disk.root);
    await database.query(`DELETE FROM "${schema}".agent_templates`);
    audit.mockClear();
  });

  describe.each(tools)("%s", (tool) => {
    it("gives a platform administrator the source, with and without an agent", async () => {
      const path = await seed();
      const planner = await call(tool, "platformAdmin", { packageSlug: "planner" });
      expect(planner).toEqual(tool === "agent_source_read"
        ? { content: flow("the planner"), path: relative(process.cwd(), path) } : { valid: true, errors: [] });
      // The same doubles that show no look for a refused call do see this one.
      expect(disk.looks).toEqual(expect.arrayContaining(["the source root", `exists ${path}`, `read ${path}`]));
      const draft = await call(tool, "platformAdmin", { packageSlug: "draft" });
      expect(draft).toEqual(tool === "agent_source_read"
        ? { content: flow("the draft"), path: relative(process.cwd(), path).replace("planner", "draft") } : { valid: true, errors: [] });
      await put("acme-tools/draft/cinatra/oas.json", wrongFlow);
      expect(await call(tool, "platformAdmin", { packageSlug: "draft" })).toEqual(tool === "agent_source_read"
        ? { content: wrongFlow, path: relative(process.cwd(), path).replace("planner", "draft") } : { valid: false, errors: WRONG_FLOW });
      expect(audit).not.toHaveBeenCalled();
    });

    it("tells a platform administrator what is wrong with the name or the file", async () => {
      const ask = (packageSlug: string) => call(tool, "platformAdmin", { packageSlug });
      expect(await ask("../planner")).toEqual(says(tool, "packageSlug must not contain path separators or '..'."));
      expect(await ask("planner")).toEqual(missing(tool, "planner"));
      const path = await put("acme-tools/planner/cinatra/oas.json", "{");
      const shown = relative(process.cwd(), path);
      expect(await ask("planner")).toEqual(says(tool, `${tool === "agent_source_read" ? shown : "content"} is not valid JSON.`));
      await rm(path);
      const old = relative(process.cwd(), await put("acme-tools/planner/cinatra/agent.json", "{}"));
      expect(await ask("planner")).toEqual(says(tool,
        `Agent definition is in the old layout: found ${old} in ${old.replace("/cinatra/agent.json", "")}, which is no longer read. ` +
        `The definition must be at ${shown}; move it there.`));
      expect(audit).not.toHaveBeenCalled();
    });

    it("tells everyone that a name is required when none is given", async () => {
      await seed();
      for (const person of Object.keys(users) as Person[]) {
        for (const extra of [{}, { orgId: undefined }]) {
          expect(await call(tool, person, { packageSlug: "" }, extra)).toEqual(says(tool, tool === "agent_source_read"
            ? "packageSlug is required." : "content (JSON string) or packageSlug is required."));
        }
      }
      expect(disk.looks).toEqual([]);
      expect(audit).not.toHaveBeenCalled();
    });

    const noOrganization = says(tool, "Active organization required.");
    const limited = { oboCeiling: [{ tier: "organization", id: org }] };
    it.each([
      ["a member who may see the agent", "member", {}, null],
      ["an owner of the organization", "orgOwner", {}, null],
      ["a former member", "former", {}, null],
      ["a person who only states the role of an administrator", "member", { platformRole: "platform_admin" }, null],
      ["an administrator who states the role of a member", "platformAdmin", { platformRole: "member" }, null],
      ["a run of an administrator that is limited to a scope", "platformAdmin", limited, null],
      ["a caller that only carries the user id of an administrator", "platformAdmin", { actorType: "a2a" }, null],
      ["a caller without a user id", "platformAdmin", { userId: undefined }, null],
      ["a member without an organization", "member", { orgId: undefined }, noOrganization],
      ["an administrator without an organization", "platformAdmin", { orgId: undefined }, noOrganization],
    ] as const)("tells %s the same for every name, records it and looks at nothing on disk", async (_who, person, extra, answer) => {
      await seed();
      for (const packageSlug of ["planner", "draft", "nothing-here", "../planner", "planner..draft"]) {
        audit.mockClear();
        expect(await call(tool, person, { packageSlug }, extra)).toEqual(answer ?? missing(tool, packageSlug));
        expect(audit.mock.calls).toEqual([[expect.objectContaining({
          actorPrincipalId: "userId" in extra ? undefined : users[person], resourceType: "agent_source", resourceId: packageSlug,
          operation: "read", decision: "denied", deniedCooldown: "record_every",
        })]]);
      }
      expect(disk.looks).toEqual([]);
    });
  });

  // The table takes no NUL, and its index on the name takes no long one.
  it.each([
    ["a NUL in it", "planner\u0000draft", "planner\\u0000draft"],
    ["half of a character in it", "planner\ud800", "planner\\ud800"],
    ["its 200th character outside the basic plane", `${"a".repeat(199)}\u{1F600}rest`, `${"a".repeat(199)}\u{1F600}`],
    ["20000 characters", Array.from({ length: 556 }, randomUUID).join(""), null],
  ])("a refusal for a name with %s stands in the audit table", async (_what, packageSlug, stored) => {
    const { logAuditEvent } = await vi.importActual<typeof import("@/lib/authz")>("@/lib/authz");
    audit.mockImplementation(logAuditEvent);
    try {
      for (const tool of tools) {
        await database.query(`DELETE FROM "${schema}".audit_events`);
        expect(await call(tool, "member", { packageSlug })).toEqual(missing(tool, packageSlug));
        await audit.mock.results.at(-1)!.value;
        const { rows } = await database.query(
          `SELECT resource_type, resource_id, actor_principal_id, decision FROM "${schema}".audit_events`);
        expect(rows).toEqual([{
          resource_type: "agent_source", resource_id: stored ?? packageSlug.slice(0, 200),
          actor_principal_id: users.member, decision: "denied",
        }]);
      }
    } finally {
      audit.mockReset();
    }
  });

  it("agent_source_validate checks a text that is passed in for everyone", async () => {
    await seed();
    for (const person of Object.keys(users) as Person[]) {
      for (const extra of [{}, { orgId: undefined }]) {
        for (const [content, errors] of [
          [JSON.stringify(flow("passed in")), []], [JSON.stringify(wrongFlow), WRONG_FLOW], ["{", ["content is not valid JSON."]],
        ] as const) {
          expect(await call("agent_source_validate", person, { content }, extra)).toEqual({ valid: errors.length === 0, errors });
        }
      }
    }
    expect(disk.looks).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
  });

  it("agent_source_validate reads what the administrator has just written, and what stands there later", async () => {
    const path = relative(process.cwd(), join(disk.root, "acme-tools/written/cinatra/oas.json"));
    const written = await call("agent_source_write", "platformAdmin", { packageSlug: "written", content: JSON.stringify(flow("written")) });
    expect(written).toMatchObject({ written: true, path });
    disk.looks = [];
    expect(await call("agent_source_validate", "platformAdmin", { packageSlug: "written" })).toEqual({ valid: true, errors: [] });
    expect(disk.looks).toContain(`read ${join(disk.root, "acme-tools/written/cinatra/oas.json")}`);
    expect(await call("agent_source_read", "platformAdmin", { packageSlug: "written" })).toEqual({ content: flow("written"), path });
    await put("acme-tools/written/cinatra/oas.json", wrongFlow);
    expect(await call("agent_source_validate", "platformAdmin", { packageSlug: "written" })).toEqual({ valid: false, errors: WRONG_FLOW });
  });
});
