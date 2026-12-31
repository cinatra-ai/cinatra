import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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
type Change = () => Promise<unknown>;
/**
 * What happens on disk, once: after the check, or right before or after a file
 * or folder of a name is opened. `files` notes the names of the files that are
 * opened. `noProc` takes /proc away, as on a system that has none; `tried`
 * counts how often it was asked for. The reader answers "not found" for any
 * failure, one of these doubles included. So each notes in `done` what it has
 * really done, and the test asserts that outside the reader.
 */
const during = vi.hoisted((): {
  check?: Change; open?: { when: "before" | "after"; name: string; change: Change }; files: string[]; noProc: boolean | "for now"; tried: number;
  done: ("check" | "open" | "no /proc")[];
} => ({ files: [], noProc: false, tried: 0, done: [] }));
vi.mock("../agent-version-access", async original => {
  const access = await original<typeof import("../agent-version-access")>();
  return {
    ...access,
    checkSourceAccess: async (...args: Parameters<typeof access.checkSourceAccess>) => {
      const answer = await access.checkSourceAccess(...args);
      const change = during.check;
      delete during.check;
      if (change) {
        await change();
        during.done.push("check");
      }
      return answer;
    },
  };
});
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  const noted = {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const path = String(args[0]);
      const name = path.slice(path.lastIndexOf("/") + 1);
      if (/^[/]proc[/]self[/]fd[/][0-9]+[/][.]$/.test(path)) during.tried++;
      if (during.noProc && path.startsWith("/proc/")) {
        during.done.push("no /proc");
        throw Object.assign(new Error("no /proc"), { code: during.noProc === "for now" ? "EMFILE" : "ENOENT" });
      }
      if (name.endsWith(".json")) during.files.push(name);
      const now = async (when: "before" | "after") => {
        const planned = during.open;
        if (planned?.when !== when || planned.name !== name) return;
        delete during.open;
        await planned.change();
        during.done.push("open");
      };
      await now("before");
      const handle = await fs.open(...args);
      await now("after");
      return handle;
    },
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith(".json")) during.files.push(String(args[0]));
      return fs.readFile(...args);
    },
  };
  return { ...noted, default: noted };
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

/** A text with a finding of its own: validate quotes the unknown field, so its answer tells which package was looked at. */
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

const tools = ["agent_source_read", "agent_source_validate"] as const;
type Tool = typeof tools[number];

/** Calls the tool as it is registered. */
function call(tool: string, person: Person, input: object, extra = {}): Promise<unknown> {
  return handlers[tool]({
    primitiveName: tool, input: toolMeta[tool].inputSchema.parse(input) as object,
    actor: { ...actorFor(person), ...extra }, mode: "deterministic",
  });
}
const ask = (tool: Tool, person: Person, packageSlug: string, extra = {}) => call(tool, person, { packageSlug }, extra);
/** The answer of the tool holds what this source, and no other, has in it. */
async function expectSource(tool: Tool, answer: unknown, source: Source) {
  expect(JSON.stringify(answer)).toContain(markOf(source.name));
  if (tool === "agent_source_read") {
    expect(answer).toEqual({ content: source.content, path: relative(process.cwd(), join(source.dir, "cinatra", "oas.json")) });
  } else {
    // What the tool says about the same text when the caller passes it in.
    expect(answer).toEqual(await call(tool, "platformAdmin", { content: JSON.stringify(source.content) }));
  }
}
/** Word for word the answer for a name that nothing has. */
async function expectMissing(tool: Tool, person: Person, slug: string, extra = {}) {
  const nothing = JSON.stringify(await ask(tool, person, "nothing-here", extra));
  expect(nothing).toContain("not found");
  expect(JSON.stringify(await ask(tool, person, slug, extra)).replaceAll(slug, "nothing-here")).toBe(nothing);
}
const refusals = () => audit.mock.calls.map(([event]) => event).filter(event => event.decision === "denied");

describe.skipIf(!url || isPlaceholderDbUrl(url))("agent_source_read and agent_source_validate ask who may see the agent", () => {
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
    mount.root = await mkdtemp(join(await realpath(tmpdir()), "source-access-"));
    roots.push(mount.root);
    await admin.query(`DELETE FROM "${schema}".agent_templates`);
    audit.mockClear();
    delete during.check;
    delete during.open;
    during.files = [];
    during.done = [];
  });

  describe("an agent whose setting names a team", () => {
    it.each(["teammate", "platformAdmin"] as const)("%s gets its source", async (person) => {
      const source = await seedSource(VENDOR, "planner", "team");
      for (const tool of tools) await expectSource(tool, await ask(tool, person, "planner"), source);
      expect(refusals()).toEqual([]);
    });

    it.each(["member", "former", "stranger"] as const)("%s gets the answer for a source that does not exist", async (person) => {
      const source = await seedSource(VENDOR, "planner", "team");
      for (const tool of tools) {
        audit.mockClear();
        await expectMissing(tool, person, "planner");
        expect(refusals()).toEqual([expect.objectContaining({
          actorPrincipalId: users[person], resourceType: "agent_template", resourceId: source.id, operation: "read",
        })]);
      }
    });
  });

  it("an agent without a setting shows its source to the members of its organization", async () => {
    const source = await seedSource(VENDOR, "planner", "unset");
    for (const tool of tools) {
      for (const person of ["teammate", "member", "platformAdmin"] as const) {
        await expectSource(tool, await ask(tool, person, "planner"), source);
      }
      for (const person of ["former", "stranger"] as const) await expectMissing(tool, person, "planner");
    }
  });

  it("a setting that cannot be read is named to a member of the organization only, as for the agent itself", async () => {
    await seedSource(VENDOR, "planner", "unreadable");
    for (const tool of tools) {
      expect(JSON.stringify(await ask(tool, "member", "planner"))).toContain("The access setting of this agent cannot be read.");
      for (const person of ["former", "stranger"] as const) await expectMissing(tool, person, "planner");
    }
  });

  it("a caller that only carries the user id of a person is not that person", async () => {
    await seedSource(VENDOR, "planner", "team");
    await seedSource(VENDOR, "draft");
    const carried = { actorType: "a2a" };
    for (const tool of tools) {
      await expectMissing(tool, "teammate", "planner", carried);
      for (const slug of ["planner", "draft"]) await expectMissing(tool, "platformAdmin", slug, carried);
    }
  });

  describe("only a platform administrator, and no run of one that is limited to a scope, gets", () => {
    it.each([
      ["a source without an agent", undefined, true],
      ["a source without an agent and without a package.json", undefined, false],
      ["the source of an agent without a package.json", "organization", false],
    ] as const)("%s", async (_what, setting, manifest) => {
      const source = await seedSource(VENDOR, "planner", setting);
      if (!manifest) await rm(join(source.dir, "package.json"));
      for (const tool of tools) {
        await expectSource(tool, await ask(tool, "platformAdmin", "planner"), source);
        await expectMissing(tool, "platformAdmin", "planner", { oboCeiling: [{ tier: "organization", id: org }] });
        for (const person of ["teammate", "member", "former", "stranger"] as const) await expectMissing(tool, person, "planner");
      }
    });
  });

  it("a run that is limited to a scope gets the source of an agent in that scope only", async () => {
    const source = await seedSource(VENDOR, "planner", "organization");
    for (const tool of tools) {
      for (const person of ["member", "platformAdmin"] as const) {
        const limited = (id: string) => ({ orgId: org, oboCeiling: [{ tier: "organization", id }] });
        await expectSource(tool, await ask(tool, person, "planner", limited(org)), source);
        await expectMissing(tool, person, "planner", limited(otherOrg));
      }
    }
  });

  it("validate reads what agent_source_write has just written, for the administrator who wrote it", async () => {
    const content = JSON.stringify({
      agentspec_version: "26.1.0", component_type: "Flow", id: "written", name: "Written", description: "just written",
      metadata: { cinatra: { type: "node" } }, inputs: [], outputs: [],
      nodes: [{ $component_ref: "start" }, { $component_ref: "end" }], start_node: { $component_ref: "start" },
      control_flow_connections: [],
      $referenced_components: { start: { component_type: "StartNode", id: "start" }, end: { component_type: "EndNode", id: "end" } },
    });
    expect(await call("agent_source_write", "platformAdmin", { packageSlug: "written", content })).not.toHaveProperty("error");
    during.files = [];
    expect(await ask("agent_source_validate", "platformAdmin", "written")).toEqual({ valid: true, errors: [] });
    expect(during.files).toEqual(["oas.json", "package.json"]);
    await expectMissing("agent_source_validate", "member", "written");
  });

  it("a call without an organization gets one answer for every name", async () => {
    await seedSource(VENDOR, "planner", "unset");
    await seedSource(VENDOR, "draft");
    for (const tool of tools) {
      for (const person of ["member", "platformAdmin"] as const) {
        for (const slug of ["planner", "draft", "nothing-here"]) {
          const error = "Active organization required.";
          expect(await ask(tool, person, slug, { orgId: undefined }))
            .toEqual(tool === "agent_source_read" ? { error } : { valid: false, errors: [error] });
        }
      }
    }
  });

  it("a short name stands for the package of the first vendor, also for a person who may see only the second", async () => {
    const first = await seedSource(VENDOR, "planner", "team");
    await seedSource(FIRST_PARTY, "planner", "organization");
    for (const tool of tools) {
      for (const person of ["teammate", "platformAdmin"] as const) {
        await expectSource(tool, await ask(tool, person, "planner"), first);
      }
      await expectMissing(tool, "member", "planner");
    }
  });

  it.each([
    ["names another package", JSON.stringify({ name: `@${VENDOR}/other` })],
    ["names the same package of another vendor", JSON.stringify({ name: `@${FIRST_PARTY}/planner` })],
    ["states no name", "{}"], ["is not an object", "null"], ["is no JSON", "no json"],
  ])("a folder whose package.json %s is not found, for everyone", async (_what, manifest) => {
    const { dir } = await seedSource(VENDOR, "planner", "organization");
    await seedSource(VENDOR, "other", "organization");
    await writeFile(join(dir, "package.json"), manifest);
    for (const tool of tools) {
      for (const person of ["member", "platformAdmin"] as const) await expectMissing(tool, person, "planner");
    }
  });

  it("a folder with only an old definition file is not found, for everyone", async () => {
    for (const place of [join(VENDOR, "scoped", "cinatra"), join("flat", "cinatra"), "bare"]) {
      await mkdir(join(mount.root, place), { recursive: true });
      await writeFile(join(mount.root, place, "agent.json"), JSON.stringify(contentOf("old")));
    }
    for (const tool of tools) {
      for (const slug of ["scoped", "flat", "bare"]) await expectMissing(tool, "platformAdmin", slug);
    }
  });

  describe.each([join("cinatra", "oas.json"), "package.json"])("%s has to be a regular file at its place", (place) => {
    /** Its text would be accepted if the link were followed. */
    const elsewhere = async (file: string) => {
      const { content, name } = await seedSource(VENDOR, "planner", "organization");
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(place === "package.json" ? { name } : content));
      return file;
    };
    const at = () => join(mount.root, VENDOR, "planner", place);
    const linkTo = async (target: string) => {
      await rm(at());
      await symlink(target, at());
    };
    const forms: Record<string, () => Promise<unknown>> = {
      "a directory": async () => { await rm(at()); await mkdir(at()); },
      "a pipe": async () => { await rm(at()); execFileSync("mkfifo", [at()]); },
      "a link inside the package": async () => linkTo(await elsewhere(join(mount.root, VENDOR, "planner", "kept.json"))),
      "a link out of the package": async () => linkTo(await elsewhere(join(mount.root, "outside.json"))),
      "a link that leads nowhere": async () => linkTo("nowhere.json"),
      "behind a link for its folder": async () => {
        const folder = dirname(at());
        await rename(folder, join(mount.root, "moved"));
        await symlink(join(mount.root, "moved"), folder);
      },
      "behind a link for the vendor folder": async () => {
        await rename(join(mount.root, VENDOR), join(mount.root, "moved"));
        await symlink("moved", join(mount.root, VENDOR));
      },
    };
    it.each(Object.keys(forms).flatMap(form => tools.map(tool => [form, tool] as const)))("%s: %s", async (form, tool) => {
      await seedSource(VENDOR, "planner", "organization");
      during.files = [];
      if (form.startsWith("a link inside") || form.startsWith("a link out")) await admin.query(`DELETE FROM "${schema}".agent_templates`);
      await forms[form]();
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise(resolve => { timer = setTimeout(() => resolve("stalled"), 3_000); });
      const answer = await Promise.race([ask(tool, "platformAdmin", "planner"), stalled]);
      clearTimeout(timer);
      // Lets go of a reader that waits for the pipe, so that the run can end.
      if (answer === "stalled") await (await open(at(), constants.O_RDWR | constants.O_NONBLOCK)).close();
      const nothing = JSON.stringify(await ask(tool, "platformAdmin", "nothing-here"));
      expect(JSON.stringify(answer).replaceAll("planner", "nothing-here")).toBe(nothing);
      await expectMissing(tool, "member", "planner");
    });
  });

  describe("whatever is replaced meanwhile, the text and the name are those of the one folder that was opened", () => {
    const place = (...parts: string[]) => join(mount.root, VENDOR, "planner", ...parts);
    const oas = join("cinatra", "oas.json");
    /** Puts `next` in the place of what is there, by names only, as a deployment or a checkout does. */
    const swap = async (at: string, next: string) => {
      await rename(at, join(mount.root, `gone-${randomUUID()}`));
      await rename(next, at);
    };
    /** Outside the walk: a file, a folder of the package or a vendor folder that is about to take a place. */
    const aside = async (parts: Record<string, string>) => {
      const dir = join(mount.root, `next-${randomUUID()}`);
      for (const [file, text] of Object.entries(parts)) {
        await mkdir(dirname(join(dir, file)), { recursive: true });
        await writeFile(join(dir, file), text);
      }
      return dir;
    };
    const NEXT = "@somebody/next";
    const text = (name: string) => JSON.stringify(contentOf(name));
    const states = (name: string) => JSON.stringify({ name });
    const full = `@${VENDOR}/planner`;
    const swapFile = (file: string, content: string) => async () => swap(place(file), join(await aside({ file: content }), "file"));
    const swapFolder = (manifest: string) => async () => swap(place(), await aside({ [oas]: text(NEXT), "package.json": states(manifest) }));
    const swapVendor = (manifest: string) => async () =>
      swap(dirname(place()), await aside({ [join("planner", oas)]: text(NEXT), [join("planner", "package.json")]: states(manifest) }));
    /** The real thing moves away and a link to it, or to another folder, takes its place. */
    const linkInstead = (at: () => string, target?: Change) => async () => {
      const moved = join(mount.root, `moved-${randomUUID()}`);
      await rename(at(), moved);
      await symlink(target ? String(await target()) : moved, at());
    };
    const other = () => aside({ [oas]: text(NEXT), "package.json": states(full), "oas.json": text(NEXT) });

    type Row = [moment: string, what: string, when: "before" | "after", name: string, change: Change, answer: "opened" | "next" | "none"];
    const rows: Row[] = [
      ["before the vendor folder is opened", "the vendor folder", "before", VENDOR, swapVendor(full), "next"],
      ["before the vendor folder is opened", "the vendor folder, by a link", "before", VENDOR, linkInstead(() => dirname(place())), "none"],
      ["before the package folder is opened", "a file", "before", "planner", swapFile(oas, text(NEXT)), "next"],
      ["before the package folder is opened", "the package folder", "before", "planner", swapFolder(full), "next"],
      ["before the package folder is opened", "the package folder, by one of another package", "before", "planner", swapFolder(NEXT), "none"],
      ["before the package folder is opened", "the package folder, by a link", "before", "planner", linkInstead(() => place()), "none"],
      ["before the package folder is opened", "the vendor folder, by a link", "before", "planner", linkInstead(() => dirname(place()), other), "opened"],
      ["before the inner folder is opened", "the inner folder", "before", "cinatra", async () => swap(place("cinatra"), await aside({ "oas.json": text(NEXT) })), "next"],
      ["before the inner folder is opened", "the inner folder, by a link", "before", "cinatra", linkInstead(() => place("cinatra")), "none"],
      ["before the inner folder is opened", "the package folder", "before", "cinatra", swapFolder(NEXT), "opened"],
      ["before the definition is opened", "the definition, by a directory", "before", "oas.json", async () => swap(place(oas), await aside({ file: "" })), "none"],
      ["before the definition is opened", "the definition, by a link", "before", "oas.json", linkInstead(() => place(oas)), "none"],
      ["before the definition is opened", "its folder", "before", "oas.json", linkInstead(() => place("cinatra"), other), "opened"],
      ["before the definition is opened", "the package folder", "before", "oas.json", swapFolder(NEXT), "opened"],
      ["before the definition is opened", "the vendor folder, by a link", "before", "oas.json", linkInstead(() => dirname(place()), other), "opened"],
      ["between the two files", "the definition", "after", "oas.json", swapFile(oas, text(NEXT)), "opened"],
      ["between the two files", "package.json, by one that names another package", "after", "oas.json", swapFile("package.json", states(NEXT)), "none"],
      ["between the two files", "package.json, by a directory", "after", "oas.json", async () => swap(place("package.json"), await aside({ file: "" })), "none"],
      ["between the two files", "package.json, by a pipe", "after", "oas.json", async () => {
        await rm(place("package.json"));
        execFileSync("mkfifo", [place("package.json")]);
      }, "none"],
      ["between the two files", "package.json, by a link", "after", "oas.json", linkInstead(() => place("package.json")), "none"],
      ["between the two files", "the package folder", "after", "oas.json", swapFolder(NEXT), "opened"],
      ["between the two files", "the package folder, by a link", "after", "oas.json", linkInstead(() => place(), other), "opened"],
      ["between the two files", "the vendor folder", "after", "oas.json", swapVendor(NEXT), "opened"],
      ["between the two files", "the vendor folder, by a link", "after", "oas.json", linkInstead(() => dirname(place()), other), "opened"],
      ["after both files are opened", "package.json", "after", "package.json", swapFile("package.json", states(NEXT)), "opened"],
      ["after both files are opened", "the package folder", "after", "package.json", swapFolder(NEXT), "opened"],
      ["after both files are opened", "the vendor folder, by a link", "after", "package.json", linkInstead(() => dirname(place()), other), "opened"],
    ];
    const expectAnswer = async (tool: Tool, answer: unknown, expected: Row[5], source: Source) => {
      if (expected === "none") {
        expect(JSON.stringify(answer)).toContain("not found");
        for (const name of [source.name, NEXT]) expect(JSON.stringify(answer)).not.toContain(markOf(name));
      } else {
        await expectSource(tool, answer, expected === "opened" ? source : { ...source, name: NEXT, content: contentOf(NEXT) });
      }
    };

    describe.each(tools)("%s", (tool) => {
      it.each(rows)("%s: %s", async (_moment, _what, when, name, change, expected) => {
        const source = await seedSource(VENDOR, "planner", "organization");
        during.open = { when, name, change };
        const answer = await ask(tool, "member", "planner");
        expect(during.done).toEqual(["open"]);
        await expectAnswer(tool, answer, expected, source);
      });

      it.each([["after", "oas.json"], ["before", "package.json"]] as const)(
        "between the two files, right %s %s: the folder of another package, by the right one", async (when, name) => {
        const right = await seedSource(VENDOR, "planner", "organization");
        const next = join(mount.root, "right");
        await rename(place(), next);
        await rename(await aside({ [oas]: text(NEXT), "package.json": states(NEXT) }), place());
        during.open = { when, name, change: () => swap(place(), next) };
        const answer = await ask(tool, "member", "planner");
        expect(during.done).toEqual(["open"]);
        await expectAnswer(tool, answer, "none", right);
      });

      it.each([
        ["both files", async () => { await swapFile(oas, text(NEXT))(); await swapFile("package.json", states(NEXT))(); }],
        ["the package folder", swapFolder(NEXT)],
        ["the vendor folder, by a link", linkInstead(() => dirname(place()), other)],
      ] as const)("between the check and the answer: %s", async (_what, change) => {
        const source = await seedSource(VENDOR, "planner", "organization");
        during.files = [];
        during.check = async () => {
          expect(during.files).toEqual(["oas.json", "package.json"]);
          await change();
        };
        const answer = await ask(tool, "member", "planner");
        expect(during.done).toEqual(["check"]);
        expect(during.files).toEqual(["oas.json", "package.json"]);
        await expectAnswer(tool, answer, "opened", source);
      });

      it("a replacement that fails is not taken for one that was done", async () => {
        await seedSource(VENDOR, "planner", "organization");
        during.open = { when: "before", name: "oas.json", change: () => rename(place("not-there"), place("anywhere")) };
        expect(JSON.stringify(await ask(tool, "member", "planner"))).toContain("not found");
        expect(during.done).toEqual([]);
      });

      it("the limit: files of the opened folder that are replaced one by one can be of different age, of the same package", async () => {
        const source = await seedSource(VENDOR, "planner", "organization");
        // The definition is the earlier one, package.json the later one, which still states the name of the folder.
        during.open = { when: "after", name: "oas.json", change: async () => {
          await swapFile(oas, text(NEXT))();
          await swapFile("package.json", JSON.stringify({ name: full, version: "0.2.0" }))();
        } };
        const answer = await ask(tool, "member", "planner");
        expect(during.done).toEqual(["open"]);
        await expectAnswer(tool, answer, "opened", source);
      });
    });
  });

  describe("on a system that cannot open a file from an opened folder", () => {
    let kept: typeof handlers;
    beforeAll(async () => {
      kept = handlers;
      during.noProc = true;
      during.tried = 0;
      vi.resetModules();
      handlers = (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers();
    }, 90_000);
    afterAll(() => {
      handlers = kept;
      during.noProc = false;
      vi.resetModules();
    });

    const refused = (tool: Tool) => {
      const error = "An agent source cannot be read from disk here: files cannot be opened through /proc.";
      return tool === "agent_source_read" ? { error } : { valid: false, errors: [error] };
    };

    it("nobody gets a source, every name gets one answer and no file is opened", async () => {
      await seedSource(VENDOR, "planner", "organization");
      await seedSource(VENDOR, "draft");
      for (const tool of tools) {
        for (const slug of ["planner", "draft", "nothing-here"]) {
          for (const person of Object.keys(users) as Person[]) expect(await ask(tool, person, slug)).toEqual(refused(tool));
          expect(JSON.stringify(await ask(tool, "platformAdmin", slug, { orgId: undefined }))).toContain("Active organization required.");
        }
      }
      expect(during.files).toEqual([]);
      // The system was asked once, not at each call.
      expect(during.done).toEqual(["no /proc"]);
      expect(during.tried).toBe(1);
      const content = JSON.stringify(contentOf("mine"));
      expect(JSON.stringify(await call("agent_source_validate", "member", { content }))).toContain(markOf("mine"));
    });

    it.each(tools)("%s does not follow a link that takes the place of an opened folder", async (tool) => {
      const { dir } = await seedSource(VENDOR, "planner", "organization");
      const outside = await mkdtemp(join(await realpath(tmpdir()), "source-outside-"));
      roots.push(outside);
      await writeFile(join(outside, "oas.json"), JSON.stringify(contentOf("@somebody/outside")));
      during.open = { when: "before", name: "oas.json", change: async () => {
        await rename(join(dir, "cinatra"), join(mount.root, "moved"));
        await symlink(outside, join(dir, "cinatra"));
      } };
      expect(await ask(tool, "platformAdmin", "planner")).toEqual(refused(tool));
      // The moment does not come, because nothing is opened.
      expect(during.files).toEqual([]);
      expect(during.done).toEqual([]);
    });

    it("a failure that passes is not kept: the next call reads", async () => {
      const source = await seedSource(VENDOR, "planner", "organization");
      during.noProc = "for now";
      vi.resetModules();
      const usual = handlers;
      try {
        handlers = (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers();
        expect(await ask("agent_source_read", "member", "planner")).toEqual(refused("agent_source_read"));
        expect(during.done).toEqual(["no /proc"]);
        during.noProc = false;
        for (const tool of tools) await expectSource(tool, await ask(tool, "member", "planner"), source);
      } finally {
        handlers = usual;
        during.noProc = true;
      }
    }, 90_000);
  });

  it.each(tools)("%s does not find a source that comes to disk during the check", async (tool) => {
    during.check = () => seedSource(VENDOR, "late", "team");
    const answer = JSON.stringify(await ask(tool, "platformAdmin", "late"));
    expect(during.done).toEqual(["check"]);
    expect(answer).toContain("not found");
  });

  it("a text that the caller passes in is validated for everyone, whatever name comes with it", async () => {
    await seedSource(VENDOR, "planner", "team");
    const content = JSON.stringify(contentOf("mine"));
    for (const person of Object.keys(users) as Person[]) {
      const answer = await call("agent_source_validate", person, { content, packageSlug: "planner" });
      expect(JSON.stringify(answer)).toContain(markOf("mine"));
      expect(answer).toEqual(await call("agent_source_validate", person, { content }));
    }
    expect(during.files).toEqual([]);
    expect(refusals()).toEqual([]);
  });
});
