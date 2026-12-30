/**
 * cinatra#6471: the five skill READ tools read. None of them writes a catalog
 * row, a file or any other row, and none of them queues a background job.
 *
 * The handlers, the registry, the store, the assignment resolver and the
 * recommendation entry are the REAL modules. Only the edges are replaced: the
 * persisted catalog (in memory), the SQL runner (every statement is recorded)
 * and the job queue.
 *
 * The write cases run on a catalog that is BEHIND its disk: a new skill file
 * lies in the skills folder and one row has no prefill text, so a catalog sync
 * would both write and queue. The output cases run on an up-to-date catalog.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({
  catalog: { skillPackages: [] as Record<string, unknown>[], skills: [] as Record<string, unknown>[] },
  storage: { dataPath: "", storePath: "" },
  /** The tables have no row order: this switch turns the order a read answers in. */
  rowsReversed: true,
  catalogWrites: 0,
  jobs: [] as unknown[],
  sql: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../github", () => ({
  ensureConfiguredRepositorySynced: vi.fn(async () => undefined),
  pushSkillStoreToGitHub: vi.fn(async () => undefined),
}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { SKILL_PREFILL_GENERATION: "skill-prefill-generation" },
  enqueueBackgroundJob: vi.fn(async (...args: unknown[]) => {
    h.jobs.push(args);
  }),
}));
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/postgres-sync")>()),
  runPostgresQueriesSync: vi.fn((input: { queries: { text: string }[] }) =>
    input.queries.map(({ text }) => {
      h.sql.push(text);
      const rows =
        text.includes('."skill_matches"') && text.trim().startsWith("SELECT")
          ? [
              {
                agent_id: "@acme/demo-agent",
                skill_id: "custom:acme:house-style",
                source: "llm",
                matched: true,
                score: "0.800",
                rationale: "fits",
                evaluator_version: "v1",
                status: "ok",
                evaluated_at: "2026-01-01T00:00:00.000Z",
                job_started_at: "2026-01-01T00:00:00.000Z",
              },
            ]
          : [];
      return { rows, rowCount: rows.length };
    }),
  ),
}));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database")>()),
  ensurePostgresSchema: vi.fn(),
  readConnectorConfigFromDatabase: vi.fn((key: string, fallback: unknown) =>
    key === "skills_storage" ? h.storage : fallback,
  ),
  readSkillCatalogFromDatabase: vi.fn(() =>
    h.rowsReversed
      ? {
          skillPackages: [...h.catalog.skillPackages].reverse(),
          skills: [...h.catalog.skills].reverse(),
        }
      : h.catalog,
  ),
  replaceSkillCatalogInDatabase: vi.fn((input: typeof h.catalog) => {
    h.catalogWrites += 1;
    h.catalog = JSON.parse(
      JSON.stringify({ skillPackages: input.skillPackages, skills: input.skills }),
    );
  }),
  readCustomSkillAssignmentsForAgent: vi.fn(async () => []),
  readSystemGlobalSkillIdsForAgent: vi.fn(() => []),
  readSkillLifecycleStates: (ids: string[]) => ({
    ok: true as const,
    states: new Map(ids.map((id) => [id, "active" as string | null])),
  }),
}));
vi.mock("@/lib/skill-lifecycle-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skill-lifecycle-store")>()),
  readSkillActiveRevisionFromDatabase: vi.fn((id: string) => ({
    activeRevisionId: `${id}@active`,
    contentDigest: null,
    content: null,
  })),
}));
vi.mock("@/lib/skill-bundle-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skill-bundle-store")>()),
  isRedundantSkillBundleWrite: vi.fn(() => false),
}));
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/agents/store")>()),
  readInstalledAgentTemplates: vi.fn(async () => [
    { packageName: "@acme/demo-agent", name: "Demo agent", description: "" },
  ]),
}));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: vi.fn(async () => ({
    user: { id: "admin-1", role: "admin" },
    session: { activeOrganizationId: null },
  })),
  isPlatformAdmin: vi.fn(() => true),
  getActorContext: async () => ({ principalType: "HumanUser", principalId: "admin-1" }),
  requireActorContext: async () => ({ principalType: "HumanUser", principalId: "admin-1" }),
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { createSkillsPrimitiveHandlers } from "../handlers";
import { OWNER_ONLY_SKILL_ACCESS } from "../../skill-packages";
import { getExtensionStoreSkillRootPath, upsertRepositoryBackedSkillPackage, syncInstalledSkillsToDatabase, updateSkillVisibility, upsertCustomSkill, upsertSkill, writeSkillAccessPolicy } from "../../skills-store";

const TEAM_SKILL = "custom:acme:house-style";
const DISK_SKILL = "installed:demo-pack:writing";

let root: string;

function writeDiskSkill(slug: string, description: string) {
  const dir = path.join(h.storage.dataPath, "demo-pack", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: ${description}\n---\nBody of ${slug}.`,
  );
}

/** Every file below the fixture root with its content. */
function files(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file)] = readFileSync(file, "utf8");
  }
  return out;
}

const handlers = createSkillsPrimitiveHandlers() as unknown as Record<
  string,
  (request: unknown) => Promise<unknown>
>;
const call = (tool: string, input: unknown = {}) =>
  handlers[tool]!({
    primitiveName: tool,
    input,
    actor: { actorType: "human", source: "ui", userId: "admin-1", platformRole: "platform_admin" },
    mode: "deterministic",
  });

const READ_TOOLS: [tool: string, input: unknown][] = [
  ["skills_installed_get", { skillId: TEAM_SKILL }],
  ["skills_installed_list", {}],
  ["skills_installed_resolve_for_agent", { agentId: "@acme/demo-agent", customSkillId: TEAM_SKILL }],
  ["skills_packages_list", {}],
  ["skills_recommend_for_task", { agentId: "@acme/demo-agent", promptText: "write in house style" }],
];

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "cinatra-6471-"));
  h.catalog = { skillPackages: [], skills: [] };
  h.rowsReversed = true;
  h.storage = {
    dataPath: path.join(root, "data", "skills"),
    storePath: path.join(root, "data", "skill-store"),
  };
  mkdirSync(h.storage.dataPath, { recursive: true });
  writeDiskSkill("writing", "Write well.");
  // A package with a plugin manifest is a scanner-owned row: every sync derives
  // it from the disk again.
  const manifestDir = path.join(h.storage.dataPath, "demo-pack", "cinatra");
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(path.join(manifestDir, "plugin.json"), JSON.stringify({ skills: { type: "system" } }));
  await upsertSkill({
    type: "team",
    packageName: "Acme",
    name: "House style",
    description: "The house style.",
    content: "---\nname: house-style\n---\nHouse style body.",
    skillId: TEAM_SKILL,
  });
  // The catalog is up to date from here on.
  await syncInstalledSkillsToDatabase();
  h.catalogWrites = 0;
  h.jobs = [];
  h.sql = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the skill read tools write nothing", () => {
  it("the fixture is one a sync WOULD write and queue for", async () => {
    writeDiskSkill("editing", "Edit well.");
    await syncInstalledSkillsToDatabase();
    expect(h.catalogWrites).toBeGreaterThan(0);
    expect(h.jobs.length).toBeGreaterThan(0);
  });

  it.each(READ_TOOLS)("%s writes no row and no file and queues no job", async (tool, input) => {
    writeDiskSkill("editing", "Edit well.");
    const rowsBefore = JSON.stringify(h.catalog);
    const filesBefore = files();

    const result = await call(tool, input);

    expect(result).toBeTruthy();
    expect(h.catalogWrites).toBe(0);
    expect(h.jobs).toEqual([]);
    expect(h.sql.filter((text) => /\b(INSERT|UPDATE|DELETE)\b/i.test(text))).toEqual([]);
    expect(JSON.stringify(h.catalog)).toBe(rowsBefore);
    expect(files()).toEqual(filesBefore);
  });

  it("skills_installed_get answers a row without a sourcePath from its content and does not save it", async () => {
    h.catalog.skills = h.catalog.skills.map((row) => {
      if (row.id !== TEAM_SKILL) return row;
      const old = { ...row };
      delete old.sourcePath;
      delete old.source;
      return old;
    });
    const rowsBefore = JSON.stringify(h.catalog);
    const filesBefore = files();

    const result = (await call("skills_installed_get", { skillId: TEAM_SKILL })) as Record<string, unknown>;

    expect(result.body).toBe("House style body.");
    expect(h.catalogWrites).toBe(0);
    expect(JSON.stringify(h.catalog)).toBe(rowsBefore);
    expect(files()).toEqual(filesBefore);
  });
});

describe("the skill read tools answer as before on an up-to-date catalog", () => {
  it("skills_installed_get", async () => {
    expect(await call("skills_installed_get", { skillId: TEAM_SKILL })).toMatchObject({
      id: TEAM_SKILL,
      name: "House style",
      description: "The house style.",
      packageId: "custom:acme",
      level: "team",
      usedBy: ["Demo agent"],
      body: "House style body.",
    });
    expect(await call("skills_installed_get", { skillId: DISK_SKILL })).toMatchObject({
      id: DISK_SKILL,
      description: "Write well.",
      level: "system",
      body: "Body of writing.",
    });
    expect(await call("skills_installed_get", { skillId: "custom:acme:absent" })).toBeNull();
  });

  it("skills_installed_list", async () => {
    const page = (await call("skills_installed_list")) as { items: { id: string; usedBy: string[] }[] };
    expect(page.items.map(({ id, usedBy }) => ({ id, usedBy }))).toEqual([
      { id: DISK_SKILL, usedBy: [] },
      { id: TEAM_SKILL, usedBy: ["Demo agent"] },
    ]);
  });

  it("skills_installed_resolve_for_agent", async () => {
    expect(
      await call("skills_installed_resolve_for_agent", {
        agentId: "@acme/demo-agent",
        customSkillId: TEAM_SKILL,
      }),
    ).toEqual({
      skillIds: [TEAM_SKILL, DISK_SKILL],
      customSkillContent: "---\nname: house-style\n---\nHouse style body.",
    });
  });

  it("skills_packages_list", async () => {
    const packages = (await call("skills_packages_list")) as {
      packageId: string;
      skillCount: number;
      skills: { id: string }[];
    }[];
    expect(
      packages.map((p) => ({ id: p.packageId, count: p.skillCount, skills: p.skills.map((s) => s.id) })),
    ).toEqual([
      { id: "installed:demo-pack", count: 1, skills: [DISK_SKILL] },
      { id: "custom:acme", count: 1, skills: [TEAM_SKILL] },
    ]);
  });

  it("skills_recommend_for_task", async () => {
    const result = (await call("skills_recommend_for_task", {
      agentId: "@acme/demo-agent",
      promptText: "write in house style",
    })) as { recommendations: { skillId: string; skillRevisionId: string; rank: number }[] };
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0]).toMatchObject({
      skillId: TEAM_SKILL,
      skillRevisionId: `${TEAM_SKILL}@active`,
      name: "House style",
    });
  });
});

describe("the skill read tools do not depend on the row order of the tables", () => {
  /** A second scanned skill and a second saved one. */
  beforeEach(async () => {
    writeDiskSkill("editing", "Edit well.");
    await upsertSkill({
      type: "team",
      packageName: "Aardvark",
      name: "Tone",
      content: "---\nname: tone\n---\nTone body.",
      skillId: "custom:aardvark:tone",
    });
    await syncInstalledSkillsToDatabase();
  });

  it.each([[1], [2], [3]])(
    "skills_installed_list pages of %i list every skill once while a row update moves rows, scanned skills first",
    async (limit) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await call("skills_installed_list", { limit, cursor })) as {
          items: { id: string }[];
          nextCursor?: string | null;
        };
        seen.push(...page.items.map(({ id }) => id));
        cursor = page.nextCursor ?? undefined;
        h.rowsReversed = !h.rowsReversed;
      } while (cursor && seen.length < 20);
      expect(seen).toEqual([
        "installed:demo-pack:editing",
        DISK_SKILL,
        "custom:aardvark:tone",
        TEAM_SKILL,
      ]);
    },
  );

  it.each(READ_TOOLS)("%s answers the same in either row order", async (tool, input) => {
    h.rowsReversed = false;
    const inOrder = await call(tool, input);
    h.rowsReversed = true;
    expect(await call(tool, input)).toEqual(inOrder);
  });

  it("skills_packages_list lists scanned packages first, then the saved ones, each with its skills in order", async () => {
    const packages = (await call("skills_packages_list")) as { packageId: string; skills: { id: string }[] }[];
    expect(packages.map((p) => [p.packageId, p.skills.map((s) => s.id)])).toEqual([
      ["installed:demo-pack", ["installed:demo-pack:editing", DISK_SKILL]],
      ["custom:aardvark", ["custom:aardvark:tone"]],
      ["custom:acme", [TEAM_SKILL]],
    ]);
  });
});

describe("installed skill edits", () => {
  it.each([
    ["personal", true],
    ["team", true],
    ["personal", false],
  ] as const)("keeps the package, policy and file at %s level (marked %s)", async (level, marked) => {
    const row = h.catalog.skills.find((entry) => entry.id === TEAM_SKILL)!;
    const pkg = h.catalog.skillPackages.find((entry) => entry.id === row.packageId)!;
    const accessPolicy = {
      runListVisibility: ["workspace"], runDataVisibility: ["workspace"],
      runExecuteVisibility: ["workspace"], allowRunSharing: false,
    };
    pkg.accessPolicy = accessPolicy;
    const identity = {
      isCustomSkill: marked, ownerUserId: "admin-1", agentId: "writer",
      level, scope: level === "personal" ? "admin-1" : "editors",
      packageId: row.packageId, packageName: row.packageName, packageSlug: row.packageSlug,
      sourcePath: row.sourcePath, slug: row.slug,
    };
    Object.assign(row, identity, { prefillText: "-" });
    const before = files();
    const content = "Use short headings.";
    expect(await call("skills_installed_upsert", { skillId: TEAM_SKILL, content })).toMatchObject({ content });
    expect(h.catalog.skills.find((entry) => entry.id === TEAM_SKILL)).toMatchObject(identity);
    expect(h.catalog.skillPackages.find((entry) => entry.id === identity.packageId)).toMatchObject({ accessPolicy });
    expect(files()).toEqual({ ...before, [path.relative(root, String(identity.sourcePath))]: content });
  });

  it.each(["outside", "filename"])("checks the stored personal path before writing (%s)", async (kind) => {
    const row = h.catalog.skills.find((entry) => entry.id === TEAM_SKILL)!;
    const sourcePath = kind === "outside" ? path.join(root, "SKILL.md") : path.join(h.storage.storePath, "notes.md");
    Object.assign(row, { isCustomSkill: true, ownerUserId: "admin-1", sourcePath });
    const before = files();
    await expect(call("skills_installed_upsert", { skillId: TEAM_SKILL, content: "Use headings." }))
      .rejects.toThrow(kind === "outside" ? /outside the canonical/ : /file name/);
    expect(files()).toEqual(before);
    expect(h.catalog.skills.find((entry) => entry.id === TEAM_SKILL)?.content).toBe(row.content);
  });

  const runEdit = (skillId: string, content: string) =>
    mcpRequestContextStorage.run({ runId: "run" }, () => call("skills_installed_upsert", { skillId, content }));

  it.each(["Acme", "Personal Skills"])("keeps owner-only package skills in %s", async (packageName) => {
    const { id, packageId, sourcePath } = await upsertSkill({
      type: "team", packageName, name: "Notes", content: "Short notes.", ownerUserId: "admin-1",
    });
    const { accessPolicy } = OWNER_ONLY_SKILL_ACCESS;
    await writeSkillAccessPolicy(id, accessPolicy);
    const row = () => h.catalog.skills.find((entry) => entry.id === id)!;
    expect(row().level).toBe("personal");
    expect(await runEdit(id, "Run edit.")).toHaveProperty("error");
    expect(row().content).toBe("Short notes.");
    const content = "Use headings.";
    expect(await call("skills_installed_upsert", { skillId: id, content })).toMatchObject({ content });
    expect(row()).toMatchObject({ packageId, sourcePath, accessPolicy, ownerUserId: "admin-1", scope: "admin-1" });
    expect(row().isCustomSkill).not.toBe(true);
  });

  it.each([
    { location: "skills data", packageId: "github:vendor/notes", origin: "github" },
    { location: "extension store", packageId: "verdaccio:@vendor/notes", origin: "extension" },
  ])("saves owner-only package edits from the $location folder", async ({ packageId, origin }) => {
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", path.join(root, "extensions"));
    try {
      const extensionRegistered = origin === "extension";
      const repositoryPath = extensionRegistered
        ? path.join(getExtensionStoreSkillRootPath(), "notes", "digest")
        : path.join(h.storage.dataPath, "workspace", "vendor", "notes");
      const installed = path.join(repositoryPath, "writing", "SKILL.md");
      mkdirSync(path.dirname(installed), { recursive: true });
      writeFileSync(installed, "Short notes.");
      const { skills } = await upsertRepositoryBackedSkillPackage({
        packageId, repositoryPath, extensionRegistered,
        catalogSkillIdPrefix: extensionRegistered ? "@vendor/notes" : undefined,
        name: "Notes", slug: "notes", description: "Notes", repositoryUrl: "https://example.org/notes",
      });
      const skillId = skills[0]!.id;
      const { accessPolicy } = OWNER_ONLY_SKILL_ACCESS;
      await writeSkillAccessPolicy(skillId, accessPolicy);
      const row = () => h.catalog.skills.find((entry) => entry.id === skillId)!;
      expect(row()).toMatchObject({ level: "personal", sourcePath: installed });

      const content = "Use headings.";
      const sourcePath = path.join(h.storage.storePath, "workspace", "notes", "writing", "SKILL.md");
      expect(await call("skills_installed_upsert", { skillId, content })).toMatchObject({ content, sourcePath });
      expect(row()).toMatchObject({
        packageId, sourcePath, accessPolicy, isCustom: !extensionRegistered, source: { origin, packageRef: packageId },
      });
      expect(readFileSync(installed, "utf8")).toBe("Short notes.");
      expect(readFileSync(sourcePath, "utf8")).toBe(content);
      expect(await call("skills_installed_get", { skillId })).toMatchObject({ body: content });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks package identity on personal saves", async () => {
    const row = h.catalog.skills.find((entry) => entry.id === TEAM_SKILL)!;
    Object.assign(row, { level: "personal", ownerUserId: "admin-1", scope: "admin-1" });
    await expect(upsertCustomSkill({
      skillId: TEAM_SKILL, ownerUserId: "admin-1", agentId: "writer", name: "Notes", content: "Use headings.",
    })).rejects.toThrow(/not a personal skill/);
  });

  it.each(["form", "programmatic"])("checks package identity in the %s action", async (action) => {
    const { savePersonalSkillAction, personalSkillSaveAction } = await import("../../actions");
    const row = h.catalog.skills.find((entry) => entry.id === TEAM_SKILL)!;
    Object.assign(row, { level: "personal", ownerUserId: "admin-1", scope: "admin-1" });
    const input = { skillId: TEAM_SKILL, agentId: "demo-agent", name: "Notes", content: "Use headings." };
    if (action === "form") {
      const form = new FormData();
      for (const [key, value] of Object.entries(input)) form.set(key, value);
      await expect(savePersonalSkillAction(form)).rejects.toMatchObject({ digest: expect.stringContaining("skill-not-found") });
    } else {
      await expect(personalSkillSaveAction(input)).rejects.toThrow(/not found/);
    }
  });

  it.each(["policy", "visibility"])("keeps the scope owner when sharing by %s", async (method) => {
    const { id } = await upsertSkill({
      type: "personal", ownerUserId: "admin-1", packageName: "Drafts", name: "Notes", content: "Short notes.",
    });
    const row = h.catalog.skills.find((entry) => entry.id === id)!;
    delete row.ownerUserId;
    delete row.isCustomSkill;
    if (method === "policy") {
      await writeSkillAccessPolicy(id, {
        runListVisibility: ["workspace"], runDataVisibility: ["workspace"],
        runExecuteVisibility: ["workspace"], allowRunSharing: false,
      });
    } else {
      await updateSkillVisibility(id, "workspace");
    }
    expect(h.catalog.skills.find((entry) => entry.id === id)).toMatchObject({
      ownerUserId: "admin-1", isCustomSkill: true, level: "workspace",
    });
  });

  it("keeps extension provenance with owner-only visibility", async () => {
    const { id, sourcePath } = await upsertSkill({
      type: "workspace", extensionRegistered: true, packageName: "Extension", name: "Notes",
      storagePackagePath: "vendor/extension", content: "Short notes.",
    });
    const row = h.catalog.skills.find((entry) => entry.id === id)!;
    Object.assign(row, { level: "personal", prefillText: "-" });
    expect(await call("skills_installed_upsert", { skillId: id, content: "Use headings." })).toMatchObject({
      sourcePath, isCustom: false, source: { origin: "extension" },
    });
  });

  it("uses the registered level when an extension has no policy", async () => {
    const input = {
      type: "workspace" as const, extensionRegistered: true, packageName: "Extension", name: "Notes", content: "Short notes.",
    };
    const { id } = await upsertSkill(input);
    await updateSkillVisibility(id, "owner");
    expect(await upsertSkill({ ...input, skillId: id })).toMatchObject({ level: "workspace" });
  });

  it("writes a legacy personal file to the canonical store", async () => {
    const { id, slug, sourcePath } = await upsertSkill({
      type: "personal", ownerUserId: "admin-1", packageName: "Drafts", name: "Notes", content: "Short notes.",
    });
    const legacy = path.join(h.storage.dataPath, "personal", "admin-1", slug, "SKILL.md");
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, "Old notes.");
    h.catalog.skills.find((entry) => entry.id === id)!.sourcePath = legacy;
    const before = files();
    const content = "Use headings.";
    expect(await call("skills_installed_upsert", { skillId: id, content })).toMatchObject({ content, sourcePath });
    expect(files()).toEqual({ ...before, [path.relative(root, sourcePath!)]: content });
  });

  it.each(["person", "run"])("keeps a personal owner recorded only in scope for a %s", async (caller) => {
    const { id } = await upsertSkill({
      type: "personal", ownerUserId: "admin-1", agentId: "writer",
      packageName: "Drafts", name: "Outline", content: "Use headings.",
    });
    const row = h.catalog.skills.find((entry) => entry.id === id)!;
    delete row.ownerUserId;
    expect(row.scope).toBe("admin-1");
    const content = "Use short headings.";
    const result = caller === "run" ? await runEdit(id, content) : await call("skills_installed_upsert", { skillId: id, content });
    expect(result).toMatchObject({ content });
    expect(h.catalog.skills.find((entry) => entry.id === id)).toMatchObject({
      ownerUserId: "admin-1",
      level: "personal", scope: "admin-1", sourcePath: row.sourcePath, content,
    });
  });
});
