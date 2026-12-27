import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZipFiles } from "../zip-helpers";
import { AgentAuthPolicySchema } from "../auth-policy-types";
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
let root: string;
const scope = randomUUID();

async function stage(vendor: string, slug: string, sourceRoot = root) {
  const name = `@${vendor}/${slug}`;
  const dir = join(sourceRoot, vendor, slug);
  const files = {
    "cinatra/oas.json": JSON.stringify({ component_type: "Flow", name, metadata: { cinatra: { type: "flow" } } }),
    "package.json": JSON.stringify({ name }),
    LICENSE: `License for ${name}`,
  };
  await mkdir(join(dir, "cinatra"), { recursive: true });
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, file), text);
  return { dir, name, files };
}

function checkArchive(result: unknown, source: Awaited<ReturnType<typeof stage>>) {
  const { zipBase64 } = result as { zipBase64: string };
  const files = Object.fromEntries(readZipFiles(Buffer.from(zipBase64, "base64")));
  expect(files).toEqual({ ...source.files, "manifest.json": expect.any(String) });
  return files;
}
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
     VALUES ($1,$7,$2,$3,$4,$5,$6,'first','seed','[]','{}','{"steps":[]}')`,
    [templateId, org, setting === "team" ? "team" : "organization", setting === "team" ? team : org,
      creatorId, policyFor(copy), `@${scope}/${templateId}`],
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

async function versionHistory(templateId: string) {
  const { rows } = await admin.query(
    `SELECT * FROM "${schema}".agent_template_versions WHERE template_id = $1 ORDER BY version_number, id`,
    [templateId],
  );
  return rows;
}

const tools = ["agent_get", "agent_export", "agent_version_list", "agent_version_get", "agent_version_diff", "agent_version_rollback", "agent_update"] as const;
type Tool = typeof tools[number];
const edits = (tool: Tool) => tool === "agent_update" || tool === "agent_version_rollback";
type Ids = Awaited<ReturnType<typeof seedAgent>>;
type Answer = "found" | "not found" | "cannot be read";

const expected = {
  read: {
    member:        { readable: "not found", unreadable: "cannot be read", missing: "found" },
    coOwner:       { readable: "found",     unreadable: "cannot be read", missing: "found" },
    platformAdmin: { readable: "found",     unreadable: "found",          missing: "found" },
    stranger:      { readable: "not found", unreadable: "not found",      missing: "not found" },
  },
  edit: {
    member:        { readable: "not found", unreadable: "cannot be read", missing: "not found" },
    coOwner:       { readable: "found",     unreadable: "cannot be read", missing: "found" },
    platformAdmin: { readable: "found",     unreadable: "found",          missing: "found" },
    stranger:      { readable: "not found", unreadable: "not found",      missing: "not found" },
  },
} as const;

async function templateRow(templateId: string) {
  return (await admin.query(
    `SELECT * FROM "${schema}".agent_templates WHERE id = $1`, [templateId],
  )).rows[0];
}

async function checkTool(tool: Tool, person: Person, ids: Ids, answer: Answer) {
  const { templateId, fromVersionId, toVersionId } = ids;
  const inputs = {
    agent_get: { templateId },
    agent_export: { templateId },
    agent_update: { templateId, name: "third" },
    agent_version_list: { templateId },
    agent_version_get: { versionId: fromVersionId },
    agent_version_diff: ids,
    agent_version_rollback: { templateId, targetVersionId: fromVersionId },
  };
  const found = {
    agent_get: { id: templateId, name: "second" },
    agent_export: { templateId, zipBase64: expect.any(String) },
    agent_update: { templateId, updated: true },
    agent_version_list: { total: 2, items: [{ id: toVersionId }, { id: fromVersionId }] },
    agent_version_get: { id: fromVersionId, templateId, snapshot: { name: "first" } },
    agent_version_diff: { from: { id: fromVersionId }, to: { id: toVersionId } },
    agent_version_rollback: { templateId, currentVersionId: fromVersionId },
  };
  const source = tool === "agent_export" ? await stage(scope, templateId) : undefined;
  const before = edits(tool) ? await templateRow(templateId) : undefined;
  const history = edits(tool) ? await versionHistory(templateId) : undefined;
  if (edits(tool)) {
    expect(before).toMatchObject({ name: "second", current_version_id: toVersionId });
    expect(history).toHaveLength(2);
  }
  const result = handlers[tool]({
    primitiveName: tool, input: inputs[tool], actor: actorFor(person), mode: "deterministic",
  });
  if (answer === "found") {
    const response = await result;
    expect(response).toMatchObject(found[tool]);
    if (source) checkArchive(response, source);
    if (tool === "agent_update") {
      const updated = await store.readAgentTemplateById(templateId);
      expect(updated?.name).toBe("third");
      const versions = await versionHistory(templateId);
      expect(versions).toHaveLength(3);
      expect(versions[2].id).toBe(updated?.currentVersionId);
      expect(await store.readAgentTemplateVersionById(versions[2].id)).toMatchObject({
        templateId, snapshot: { name: "third" },
      });
    }
    if (tool === "agent_version_rollback") {
      expect(await store.readAgentTemplateById(templateId)).toMatchObject({ name: "first", currentVersionId: fromVersionId });
    }
    return;
  }
  const error = answer === "cannot be read" ? "The access setting of this agent cannot be read."
    : tool === "agent_version_get" ? `agent_version_get: version ${fromVersionId} not found`
    : `Template not found: ${templateId}`;
  if (tool === "agent_version_get") await expect(result).rejects.toThrow(new Error(error));
  else expect(await result).toEqual({ error });
  if (edits(tool)) {
    expect(await templateRow(templateId)).toEqual(before);
    expect(await versionHistory(templateId)).toEqual(history);
  }
}

// Read covers get, export, version list, version get and diff. Edit adds rollback and update.
const access = [
  { person: "teammate",      team: "read", organization: "read", unset: "read" },
  { person: "member",        team: "none", organization: "read", unset: "read" },
  { person: "former",        team: "none", organization: "none", unset: "read" },
  { person: "former",        team: "none", organization: "none", unset: "read", creatorId: users.former },
  { person: "creator",       team: "edit", organization: "edit", unset: "edit" },
  { person: "orgAdmin",      team: "read", organization: "edit", unset: "read" },
  { person: "platformAdmin", team: "edit", organization: "edit", unset: "edit" },
  { person: "stranger",      team: "none", organization: "none", unset: "none" },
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
    globalThis.__cinatraPostgresSchemaInitialized = true;
    await seedPeople();
    root = await mkdtemp(join(tmpdir(), "agent-source-"));
    vi.spyOn(await import("../agent-runtime-mount"), "resolveDevExtensionSourceRoot").mockReturnValue(root);
    vi.spyOn(await import("@/lib/instance-identity-store"), "readInstanceIdentity").mockReturnValue({
      instanceNamespace: scope, instanceDisplayName: scope, firstPublishedAt: null, createdAt: new Date().toISOString(),
    });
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
      vi.restoreAllMocks();
      if (root) await rm(root, { recursive: true, force: true });
    }
  }, 90_000);

  for (const tool of tools) {
    const kind = edits(tool) ? "edit" : "read";
    for (const person of ["member", "coOwner", "platformAdmin", "stranger"] as const) {
      for (const setting of ["readable", "unreadable", "missing"] as const) {
        const answer = expected[kind][person][setting];
        it(`${tool} for ${person} with ${setting} setting: ${answer}`, async () => {
          const ids = await seedAgent(setting === "missing" ? "unset" : "team");
          if (setting === "unreadable") {
            await admin.query(
              `UPDATE "${schema}".extension_access_policy SET policy = '"invalid"'::jsonb
               WHERE resource_kind = 'agent_template' AND resource_id = $1`, [ids.templateId],
            );
          }
          await checkTool(tool, person, ids, answer);
        }, 90_000);
      }
    }
  }

  it("records one denied read, update and rollback per team agent for a member outside the team", async () => {
    const actor = actorFor("member");
    const agents = [await seedAgent("team"), await seedAgent("team")];
    const templateIds = agents.map(({ templateId }) => templateId);
    for (const ids of agents) {
      await checkTool("agent_get", "member", ids, "not found");
      await checkTool("agent_update", "member", ids, "not found");
      await checkTool("agent_version_rollback", "member", ids, "not found");
    }

    await vi.waitFor(async () => {
      const { rows } = await admin.query(
        `SELECT resource_id, operation FROM "${schema}"."audit_events"
         WHERE actor_principal_id = $1 AND resource_type = 'agent_template'
           AND decision = 'denied' AND resource_id = ANY($2)`,
        [actor.userId, templateIds],
      );
      expect(rows).toHaveLength(6);
      for (const templateId of templateIds) {
        expect(rows).toContainEqual({ resource_id: templateId, operation: "read" });
        expect(rows).toContainEqual({ resource_id: templateId, operation: "update" });
        expect(rows).toContainEqual({ resource_id: templateId, operation: "rollback" });
      }
    }, { timeout: 5_000 });
  }, 90_000);

  const exportAgent = (templateId: string) => handlers.agent_export({
    primitiveName: "agent_export", input: { templateId }, actor: actorFor("member"), mode: "deterministic",
  });
  async function setName(templateId: string, name: string) {
    await admin.query(`UPDATE "${schema}".agent_templates SET package_name = $2 WHERE id = $1`, [templateId, name]);
  }

  it("reads, validates, reviews and lists only the sources visible to each person", async () => {
    const mount = await import("../agent-runtime-mount");
    const { DEFAULT_VENDOR_SEGMENT } = await import("../mcp/agent-source-paths");
    const sourceRoot = await mkdtemp(join(root, "source-access-"));
    const source = vi.mocked(mount.resolveDevExtensionSourceRoot).mockReturnValue(sourceRoot);
    async function stageSource(slug: string, setting?: Setting, vendor: string = scope) {
      const { name, dir, files } = await stage(vendor, slug, sourceRoot);
      if (slug === "legacy") {
        await rename(join(dir, "cinatra", "oas.json"), join(dir, "cinatra", "agent.json"));
      }
      const id = setting && (await seedAgent(setting)).templateId;
      if (id) await setName(id, name);
      return { id, name, dir, content: files["cinatra/oas.json"] };
    }
    const call = (person: Person, tool: string, packageSlug?: string, content?: string) => {
      const primitiveName = `agent_source_${tool}`;
      const input = {
        ...(packageSlug && { packageSlug }), ...(content && { content }),
        ...(tool === "review" && { reviewMode: "deterministic" }),
      };
      return handlers[primitiveName]({ primitiveName, input, actor: actorFor(person), mode: "deterministic" });
    };
    const tools = ["read", "validate", "review"];
    async function missing(person: Person, tool: string, slug: string, content?: string) {
      const absent = await call(person, tool, "absent", content);
      expect(JSON.stringify(absent)).toContain("Agent file not found");
      expect(JSON.stringify(await call(person, tool, slug, content)).replaceAll(slug, "absent")).toBe(JSON.stringify(absent));
    }
    try {
      const restricted = await stageSource("restricted", "team");
      const draft = await stageSource("draft");
      const legacy = await stageSource("legacy", "team");
      for (const person of ["teammate", "member", "former", "platformAdmin"] as const) {
        const inside = person === "teammate" || person === "platformAdmin";
        const items = inside ? [expect.objectContaining({ packageName: restricted.name })] : [];
        if (person === "platformAdmin") items.push(expect.objectContaining({ packageName: draft.name }));
        const list = await call(person, "list");
        expect(list).toMatchObject({
          total: items.length, items: expect.arrayContaining(items),
          warnings: inside ? [expect.stringContaining("legacy")] : [],
        });
        expect(list).toHaveProperty("items.length", items.length);
        for (const [slug, pkg, allowed] of [
          ["restricted", restricted, inside], ["draft", draft, person === "platformAdmin"],
        ] as const) {
          if (!allowed) {
            for (const tool of tools) await missing(person, tool, slug);
            await missing(person, "review", slug, draft.content);
            continue;
          }
          expect(await call(person, "read", slug)).toMatchObject({ content: JSON.parse(pkg.content) });
          for (const tool of ["validate", "review"]) {
            expect(await call(person, tool, slug)).toEqual(await call(person, tool, undefined, pkg.content));
          }
        }
      }
      // A run of a platform administrator stays inside its ceiling.
      const actor = { ...actorFor("platformAdmin"), oboCeiling: [{ tier: "organization" as const, id: otherOrg }] };
      const confined = (tool: string, input = {}) =>
        handlers[`agent_source_${tool}`]({ primitiveName: `agent_source_${tool}`, input, actor, mode: "deterministic" });
      expect(await confined("list")).toEqual({ items: [], total: 0, warnings: [] });
      for (const packageSlug of ["restricted", "draft"]) {
        expect(JSON.stringify(await confined("read", { packageSlug }))).toContain("Agent file not found");
      }

      const { rows } = await admin.query(
        `SELECT resource_id FROM "${schema}".audit_events WHERE resource_id = $1 AND decision = 'denied'`,
        [legacy.id],
      );
      expect(rows).toEqual([]);

      for (const manifest of [JSON.stringify({ name: draft.name }), "invalid"]) {
        await writeFile(join(restricted.dir, "package.json"), manifest);
        for (const tool of tools) {
          await missing("teammate", tool, "restricted");
          expect(await call("platformAdmin", tool, "restricted")).toEqual(await call("platformAdmin", tool, restricted.name));
        }
        expect(await call("platformAdmin", "read", "restricted")).toMatchObject({ content: JSON.parse(restricted.content) });
        expect(await call("teammate", "list")).toMatchObject({ total: 0, items: [], warnings: [expect.stringContaining("legacy")] });
      }
      await writeFile(join(restricted.dir, "package.json"), JSON.stringify({ name: restricted.name }));
      await mkdir(join(sourceRoot, "flat"));
      await writeFile(join(sourceRoot, "flat", "agent.json"), "{}");
      for (const tool of tools) {
        await missing("teammate", tool, "flat");
        expect(JSON.stringify(await call("platformAdmin", tool, "flat"))).toContain("old layout");
      }

      const first = await stageSource("paired", "team");
      const second = await stageSource("paired", "organization", DEFAULT_VENDOR_SEGMENT);
      // The alphabet triggers the sibling scanner's entropy check without a credential.
      const alphabet = "abcdefghijklmnopqrstuvwxyz";
      await writeFile(join(first.dir, "private.md"), alphabet);
      await writeFile(join(second.dir, "open.md"), alphabet);
      for (const tool of tools) {
        expect(await call("member", tool, "paired")).toEqual(await call("member", tool, second.name));
        const ambiguous = JSON.stringify(await call("teammate", tool, "paired"));
        for (const text of ["full package name", first.name, second.name]) expect(ambiguous).toContain(text);
      }
      expect(await call("member", "list")).toMatchObject({
        total: 1, items: [{ packageName: second.name, shadowed: null }], warnings: [],
      });
      const filtered = await admin.query(
        `SELECT resource_id FROM "${schema}".audit_events WHERE resource_id = $1 AND decision = 'denied'`,
        [first.id],
      );
      expect(filtered.rows).toEqual([]);
      for (const tool of tools) await missing("member", tool, first.name);
      for (const [pkg, file] of [[first, "private.md"], [second, "open.md"]] as const) {
        expect(await call("teammate", "read", pkg.name)).toMatchObject({ content: JSON.parse(pkg.content) });
        expect(await call("teammate", "review", pkg.name, draft.content)).toMatchObject({
          blockers: [{ code: "literal_credential_in_sibling_file", location: `${file}:1` }],
        });
      }
      expect(await call("member", "review", "paired", draft.content)).toMatchObject({
        blockers: [{ code: "literal_credential_in_sibling_file", location: "open.md:1" }],
      });
      await missing("member", "review", first.name, draft.content);
      await admin.query(
        `UPDATE "${schema}".extension_access_policy SET policy = 'null'::jsonb WHERE resource_id IN ($1, $2)`,
        [restricted.id, first.id],
      );
      for (const tool of tools) {
        for (const slug of ["restricted", first.name]) {
          expect(JSON.stringify(await call("member", tool, slug))).toContain("The access setting of this agent cannot be read.");
        }
        expect(await call("member", tool, "paired")).toEqual(await call("member", tool, second.name));
      }
      const lookup = vi.spyOn(store, "readAgentTemplateByPackageName").mockRejectedValue(new Error("store unavailable"));
      try {
        for (const tool of [...tools, "list"]) {
          await expect(call("member", tool, tool === "list" ? undefined : "restricted")).rejects.toThrow("store unavailable");
        }
      } finally {
        lookup.mockRestore();
      }
    } finally {
      source.mockReturnValue(root);
    }
  }, 90_000);

  it("exports only the authorized package when two vendors share a short name", async () => {
    const slug = randomUUID();
    const first = await stage(scope, slug);
    const second = await stage(randomUUID(), slug);
    const hidden = await seedAgent("team");
    const visible = await seedAgent("organization");
    await setName(hidden.templateId, first.name);
    await setName(visible.templateId, second.name);
    expect(await exportAgent(hidden.templateId)).toEqual({ error: `Template not found: ${hidden.templateId}` });
    const files = checkArchive(await exportAgent(visible.templateId), second);
    expect(JSON.stringify(files)).not.toContain(first.name);
  }, 90_000);

  for (const problem of [
    "other directory only", "missing manifest", "invalid JSON", "no name", "different name", "symlink",
    "leading space", "trailing space", "unscoped", "extra part",
  ]) {
    it(`agent_export reports a missing source package for ${problem}`, async () => {
      const { templateId } = await seedAgent("organization");
      const other = await stage(scope, templateId);
      const vendor = randomUUID();
      let name = `@${vendor}/${templateId}`;
      if (problem !== "other directory only") {
        const source = await stage(vendor, templateId);
        const file = join(source.dir, "package.json");
        switch (problem) {
          case "missing manifest": await rm(file); break;
          case "invalid JSON": await writeFile(file, "{"); break;
          case "no name": await writeFile(file, "{}"); break;
          case "different name": await writeFile(file, other.files["package.json"]); break;
          case "symlink":
            await writeFile(join(source.dir, "target"), source.files["package.json"]);
            await rm(file);
            await symlink("target", file);
            break;
          case "leading space": name = " " + name; break;
          case "trailing space": name += " "; break;
          case "unscoped": name = templateId; break;
          case "extra part": name = `@${vendor}/extra/${templateId}`; break;
        }
      }
      await setName(templateId, name);
      expect(await exportAgent(templateId)).toEqual({
        error: `Export unavailable: no on-disk OAS definition found for package ${name}. ` +
          "The canonical source package is missing from this instance's extensions directory; " +
          "re-create it (agent_source_write + agent_source_compile) or reinstall the package, " +
          "then re-run agent_export.",
      });
    }, 90_000);
  }

  it("reports a missing or foreign version on either side of a diff as not found", async () => {
    const ids = await seedAgent("team");
    const other = await seedAgent("team", users.member);
    for (const side of ["from", "to"] as const) {
      for (const versionId of [other.fromVersionId, randomUUID()]) {
        await expect(handlers.agent_version_diff({
          primitiveName: "agent_version_diff", input: { ...ids, [`${side}VersionId`]: versionId },
          actor: actorFor("creator"), mode: "deterministic",
        })).rejects.toThrow(new Error(`agent_version_diff: ${side} version not found for template ${ids.templateId}`));
      }
    }
  }, 90_000);

  it("reports another agent's version and a missing version as not found on rollback", async () => {
    const { templateId } = await seedAgent("team");
    const other = await seedAgent("team", users.member);
    const before = await templateRow(templateId);
    const history = await versionHistory(templateId);
    for (const targetVersionId of [other.fromVersionId, randomUUID()]) {
      await expect(handlers.agent_version_rollback({
        primitiveName: "agent_version_rollback", input: { templateId, targetVersionId },
        actor: actorFor("creator"), mode: "deterministic",
      })).rejects.toThrow(new Error(`rollbackAgentTemplateToVersion: version ${targetVersionId} not found`));
      expect(await templateRow(templateId)).toEqual(before);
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

  async function expectUnreadable(ids: Ids) {
    for (const person of ["creator", "member", "former"] as const) {
      for (const tool of tools) {
        await checkTool(tool, person, ids, person === "former" ? "not found" : "cannot be read");
      }
    }
    await checkTool("agent_get", "platformAdmin", ids, "found");
  }

  const teamCases = access.filter(({ person }) => ["teammate", "member", "creator", "orgAdmin"].includes(person));
  const scenarios = [
    ...settings.map((setting) => ({
      setting, stored: setting, copy: setting,
      rows: setting === "organization" ? access
        : access.filter(({ person }) => !["member", "platformAdmin", "stranger"].includes(person)),
    })),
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
        for (const tool of tools) {
          const allowed = edits(tool) ? row[setting] === "edit" : row[setting] !== "none";
          // Give each successful edit its own copy of version two.
          const target = tool === "agent_update" && allowed ? await seedAgent(setting, creatorId, { stored, copy }) : ids;
          await checkTool(tool, row.person, target, allowed ? "found" : "not found");
        }
      }, 90_000);
    }
  }
});
