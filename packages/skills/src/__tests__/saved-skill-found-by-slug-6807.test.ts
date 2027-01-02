/**
 * The skill saved from a person's review answers is stored under the agent's
 * full package name; the model bridge asks for it with the bare slug a step
 * sends (cinatra#6807), and a skill the person made on the skills page for the
 * agent is the one the autosave updates. The autosave, the skill store, the
 * agent list and the package resolver are real. The database, the model and the
 * run are doubled.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { symlinkSync } from "node:fs";
import { writeFile } from "fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi, beforeAll } from "vitest";

const FULL = "@example-org/note-agent";
const SLUG = "note-agent";
const SAME_SLUG = "@other-org/note-agent";
const OTHER = "@example-org/other-agent";
const USER = "user-1";
const BASE = "base-skill";

process.env.CINATRA_SKILL_STORE_PATH = mkdtempSync(path.join(tmpdir(), "s6807-"));

const db = vi.hoisted(() => ({
  names: {} as Record<string, string>,
  catalog: { skillPackages: [] as unknown[], skills: [] as Array<Record<string, unknown>> },
  installed: [] as string[],
  installedReadable: true,
  agentsOnDisk: "/nonexistent",
  coOwners: [] as Array<Record<string, unknown>>,
  runAgent: "",
  generation: 0,
  duringRecheck: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("fs/promises", async (orig) => ({
  ...(await orig<typeof import("fs/promises")>()),
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
}));
vi.mock("../storage/git-commit", () => ({ commitSkillChange: vi.fn(async () => undefined) }));
vi.mock("../skill-packages", async (orig) => ({
  ...(await orig<typeof import("../skill-packages")>()),
  installedSkillPackages: [],
}));
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: vi.fn(async () => ({ provider: "openai", connection: { apiKey: "x" } })),
  runResolvedDeterministicLlmTask: vi.fn(async () => ({
    text: JSON.stringify({ name: "n", description: "d", content: "---\nidentifier: n\n---\nWrite short sentences." }),
  })),
  parseStructuredJson: (t: string) => JSON.parse(t),
}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: vi.fn(() => ({})),
  writeConnectorConfigToDatabase: vi.fn(),
  readSkillCatalogFromDatabase: () => db.catalog,
  // Stands in for the database running the guard's statements before the write.
  replaceSkillCatalogInDatabase: (next: typeof db.catalog & {
    rowGuard?: Array<{ text: string; values?: unknown[] }>;
  }) => {
    const unmoved = next.rowGuard?.find((q) => q.text.includes("cinatra.skill_catalog_moved"));
    if (unmoved && unmoved.values?.[1] !== String(db.generation)) {
      throw new Error('unrecognized configuration parameter "cinatra.skill_catalog_moved"');
    }
    const own = next.rowGuard?.find((q) => q.text.includes("cinatra.private_skill_changed"));
    const [id, owner, agentId, name, content, description] = (own?.values ?? []) as string[];
    if (id) {
      const row = db.catalog.skills.find((s) => s.id === id);
      const pkg = (db.catalog.skillPackages as Array<Record<string, unknown>>).find((p) => p.id === row?.packageId);
      const policy = (row?.accessPolicy ?? pkg?.accessPolicy) as { runListVisibility?: string[] } | undefined;
      const same = row && row.ownerUserId === owner && (row.agentId ?? "") === agentId
        && row.name === name && row.content === content && (row.description ?? "") === description;
      const mine = same && row.level === "personal" && (row.scope || owner) === owner
        && (policy?.runListVisibility ?? []).every((grant) => grant === "owner")
        && db.coOwners.every((c) => c.skill_id !== id || c.user_id === owner);
      // The check of a stored skill has six values; a check for a skill that is not there yet has fewer.
      if ((own?.values?.length ?? 0) < 6 ? !!row : !mine) throw new Error('unrecognized configuration parameter "cinatra.private_skill_changed"');
    }
    db.catalog = { skillPackages: next.skillPackages, skills: next.skills };
    db.generation += 1;
  },
  upsertCustomSkillAssignment: vi.fn(),
  readCustomSkillAssignmentsForAgent: () => [],
  readSystemGlobalSkillIdsForAgent: () => [],
  readSkillLifecycleStates: (ids: string[]) => ({ ok: true, states: new Map(ids.map((i) => [i, "active"])) }),
  getPostgresConnectionString: () => "",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/database-metadata", async (orig) => ({
  ...(await orig<object>()),
  readSkillCatalogGenerationTokenInternal: () => String(db.generation),
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Array<{ text: string; values?: unknown[] }> }) =>
    queries.map((q) => ({
      rows: q.text.includes("skill_co_owners")
        ? db.coOwners.filter((row) => row.skill_id === q.values?.[0] && row.user_id !== q.values?.[1])
        : q.text.includes("skill_packages")
          ? (db.catalog.skillPackages as { id: string }[]).map((p) => ({ id: p.id, payload: JSON.stringify(p) }))
          : db.catalog.skills.filter((s) => s.id === q.values?.[0]).map((s) => ({ payload: JSON.stringify(s) })),
    })),
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => db.agentsOnDisk,
  resolveDevExtensionSourceRoot: () => "/nonexistent",
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/agent-assigned-skills-store", () => ({ readAssignedSkillsForAgentPackage: async () => [] }));
vi.mock("@/lib/skill-autosave", () => ({ readSkillAutosaveConfig: () => ({ enabled: true }) }));
vi.mock("@/lib/auth-session", () => ({
  resolveUserContextForUserId: async (id: string) => ({
    actorContext: {
      principalType: "HumanUser", principalId: id, authSource: "ui", organizationId: "org-1",
      teamIds: [], projectIds: [], platformRole: "member", policyVersion: "v1",
    },
  }),
}));
vi.mock("../../../agents/src/store", () => ({
  readInstalledAgentTemplates: async () => {
    await db.duringRecheck?.();
    if (!db.installedReadable) throw new Error("no connection");
    return db.installed.map((packageName) => ({ packageName, name: db.names[packageName] ?? "Note", description: "" }));
  },
  readNonExcludedAgentIdsForRun: async () => [db.runAgent || FULL],
  readHitlPromptsForRun: async () => [
    { id: "p1", message: "Write short sentences.", stepKey: "s", capturedAt: new Date() },
  ],
  readAgentTemplateByPackageName: async () => ({ name: "Note" }),
  readAgentRunById: async () => ({ id: "run-1", title: "Run", runBy: USER, orgId: "org-1" }),
}));
vi.mock("../llm-matching/skill-matches-store", async (orig) => ({
  ...(await orig<object>()),
  readSkillMatchesByAgent: async () => [{ skillId: BASE, matched: true, status: "ok" }],
}));

import { runResolvedDeterministicLlmTask } from "@cinatra-ai/llm";
// Loaded in a hook so that a tree without the module fails by an assertion.
let runSkill: typeof import("../run-skill") | null = null;
beforeAll(async () => {
  const specifier = "../run-skill";
  runSkill = await import(/* @vite-ignore */ specifier).catch(() => null);
});
import { runSkillAutosaveOnRunCompletion } from "../../../agents/src/skill-autosave";
import { createOrUpdateChatCaptureSkill, getCustomSkillForCurrentUserAndAgent } from "../personal-skills";
import { upsertCustomSkill } from "../skills-store";
import { readAgentsForSkillMatching } from "@/lib/agents-store";

const saved = () => db.catalog.skills.find((s) => s.ownerUserId === USER && s.id !== BASE)!;
/** The bridge's own call: the agent id of the step and the owner of the run. */
const found = async (agentId: string, user = USER) =>
  (await getCustomSkillForCurrentUserAndAgent(agentId, user))?.id ?? "none";
const saveOnThePage = (agentId: string, skillId?: string) =>
  upsertCustomSkill({
    skillId, agentId, ownerUserId: USER, name: "Mine", content: "---\nidentifier: mine\n---\nMine.",
    ownerType: "user", ownerId: USER, createdBy: USER,
  });

beforeEach(async () => {
  db.names = {};
  db.installed = [FULL, OTHER];
  db.installedReadable = true;
  db.agentsOnDisk = "/nonexistent";
  db.coOwners = [];
  db.runAgent = "";
  db.duringRecheck = undefined;
  db.catalog = {
    skillPackages: [{ id: "custom:base", packageId: "custom:base", name: FULL, slug: "base", description: "", isCustom: true }],
    skills: [{
      id: BASE, name: "Base", slug: "base", description: "", content: "base", packageId: "custom:base",
      packageName: FULL, packageSlug: "base", sourcePath: "", usedBy: [], isCustom: true, level: "workspace",
    }],
  };
  vi.mocked(runResolvedDeterministicLlmTask).mockClear();
});

/** A disk that lists this one agent, while the database does not answer. */
const listOnDiskOnly = () => {
  db.agentsOnDisk = mkdtempSync(path.join(tmpdir(), "s6807-agents-"));
  const dir = path.join(db.agentsOnDisk, "cinatra-ai", SLUG);
  mkdirSync(path.join(dir, "cinatra"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: FULL, cinatra: { kind: "agent" } }));
  writeFileSync(path.join(dir, "cinatra", "oas.json"), JSON.stringify({ component_type: "Flow", name: "Note" }));
  db.installedReadable = false;
};

/** A mount with a folder that is no vendor's and cannot be read: its definition file is a link to itself. */
const holdAnUnreadableFolder = () => {
  db.agentsOnDisk = mkdtempSync(path.join(tmpdir(), "s6807-mount-"));
  mkdirSync(path.join(db.agentsOnDisk, "lost+found"));
  symlinkSync("cinatra", path.join(db.agentsOnDisk, "lost+found", "cinatra"));
};

describe("the skill saved from a person's review answers", () => {
  beforeEach(async () => {
    await runSkillAutosaveOnRunCompletion("run-1");
  });
  it("is stored under the full package name and found by the slug a step sends", async () => {
    expect(saved()).toMatchObject({ agentId: FULL, content: expect.stringContaining("Write short sentences.") });
    expect(await found(FULL)).toBe(saved().id);
    expect(await found(SLUG)).toBe(saved().id);
  });
  // red-first-pin: is found by the slug beside an unreadable folder of the agent mount
  it("is found by the slug beside an unreadable folder of the agent mount", async () => {
    holdAnUnreadableFolder();
    expect(await found(SLUG)).toBe(saved().id);
  });
  it("is found for its owner only, and for its agent only", async () => {
    expect(await found(SLUG, "user-2")).toBe("none");
    expect(await found("other-agent")).toBe("none");
  });
  it("comes after a skill the person saved for the slug on the skills page", async () => {
    const made = await saveOnThePage(SLUG);
    expect(await found(SLUG)).toBe(made.id);
  });
  it("is no longer found for its first agent once the person moved it to another one", async () => {
    await saveOnThePage("other-agent", String(saved().id));
    expect(await found(SLUG)).toBe("none");
    expect(await found("other-agent")).toBe(saved().id);
  });
  it("is not found for another vendor's package that took its package's place", async () => {
    db.installed = [SAME_SLUG, OTHER];
    expect([await found(SLUG), await found(SAME_SLUG)]).toEqual(["none", "none"]);
  });
  it("is found by the full name only while two installed packages share the slug", async () => {
    db.installed = [FULL, SAME_SLUG, OTHER];
    expect([await found(SLUG), await found(FULL), await found(SAME_SLUG)]).toEqual(["none", saved().id, "none"]);
  });
  it("is not found by the slug while only the agents on disk can be read, not the installed ones", async () => {
    // The database may list a second agent with this slug.
    listOnDiskOnly();
    expect((await readAgentsForSkillMatching()).map((agent) => agent.packageId)).toEqual([FULL]);
    expect([await found(SLUG), await found(FULL)]).toEqual(["none", saved().id]);
  });
});

describe("the skill the person made on the skills page", () => {
  type Row = Record<string, unknown>;
  const personal = () => db.catalog.skills.filter((s) => s.id !== BASE);
  const row = (id: string) => personal().find((s) => s.id === id)!;
  const autosave = () => runSkillAutosaveOnRunCompletion("run-1");

  // red-first-expect: the run-skill module
  it("uses the completed run's organization while generating a personal skill", async () => {
    expect(runSkill?.runSkillOrganization, "the run-skill module").toBeTypeOf("function");
    const seen: Array<string | null> = [];
    vi.mocked(runResolvedDeterministicLlmTask).mockImplementationOnce(async () => {
      seen.push(runSkill?.runSkillOrganization() as string | null);
      return { text: JSON.stringify({ name: "Note", description: "Note", content: "Short sentences." }) } as never;
    });
    await autosave();
    expect(seen).toEqual(["org-1"]);
  });
  const policy = (...grants: string[]) => ({
    runListVisibility: grants, runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false,
  });
  const updated = (id: string) => ({
    id, agentId: SLUG, name: "Mine", content: expect.stringContaining("Write short sentences."),
  });

  const saveChat = (instruction = "Write short sentences.") => createOrUpdateChatCaptureSkill({
    ownerUserId: USER,
    instruction,
    provenance: { threadId: "thread-1", turnId: "turn-1" },
  }).catch((error: unknown) => error);

  it("creates an owner-only chat skill in a workspace-shared Custom Skills package", async () => {
    const packageId = "custom:personal-skills";
    db.catalog.skillPackages.push({
      id: packageId, packageId, name: "Custom Skills", slug: "custom-skills", description: "",
      isCustom: true, level: "personal", accessPolicy: policy("workspace"),
    });
    const result = await saveChat();
    expect(result).toMatchObject({ packageId });
    expect(saved()?.accessPolicy).toEqual(policy("owner"));
  });

  it("starts the second chat save from the first saved text", async () => {
    const first = await saveChat();
    expect(first).toMatchObject({ content: expect.stringContaining("Write short sentences.") });
    const { id, content } = saved();
    const second = await saveChat("Use active voice.");
    expect(second).toMatchObject({ id });
    expect(runResolvedDeterministicLlmTask).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ user: expect.stringContaining(String(content)) }),
    );
  });

  it("surfaces a disk error after the committed chat skill is shared", async () => {
    const failure = new Error("Disk full");
    vi.mocked(writeFile).mockImplementationOnce(async () => {
      saved().accessPolicy = policy("workspace");
      throw failure;
    });

    const result = await saveChat();
    expect(result).toBe(failure);
    expect(saved()).toMatchObject({
      accessPolicy: policy("workspace"),
      content: expect.stringContaining("Write short sentences."),
    });
  });

  it("is updated by the autosave, under its own key and name, instead of getting a second one", async () => {
    const made = await saveOnThePage(SLUG);
    await autosave();
    expect(personal()).toEqual([expect.objectContaining(updated(made.id))]);
    expect(vi.mocked(runResolvedDeterministicLlmTask).mock.calls[0]![0].user).toContain("Mine.");
    expect(await found(SLUG)).toBe(made.id);
  });
  // red-first-pin: is updated by the autosave beside an unreadable folder of the agent mount
  it("is updated by the autosave beside an unreadable folder of the agent mount", async () => {
    const made = await saveOnThePage(SLUG);
    holdAnUnreadableFolder();
    await autosave();
    expect(personal()).toEqual([expect.objectContaining(updated(made.id))]);
  });
  it("is the one updated where an earlier run had already saved a second one", async () => {
    await autosave();
    const own = structuredClone(personal()[0]!);
    const made = await saveOnThePage(SLUG);
    await autosave();
    expect(personal()).toHaveLength(2);
    expect(row(made.id)).toMatchObject(updated(made.id));
    expect(row(String(own.id))).toEqual(own);
  });
  it("is still updated when its stored access names its owner alone", async () => {
    const made = await saveOnThePage(SLUG);
    row(made.id).accessPolicy = policy("owner");
    db.coOwners = [{ skill_id: made.id, user_id: USER, granted_by: USER, granted_at: new Date() }];
    await autosave();
    expect(personal()).toEqual([expect.objectContaining(updated(made.id))]);
  });

  const leftAlone: Array<[string, () => string, ((made: Row) => void)?]> = [
    ["for another agent", () => "other-agent"],
    ["for a slug two installed packages share", () => ((db.installed = [FULL, SAME_SLUG, OTHER]), SLUG)],
    ["while the installed agents cannot be read", () => (listOnDiskOnly(), SLUG)],
    ["shared by its own access policy", () => SLUG, (made) => (made.accessPolicy = policy("owner", "team:t1"))],
    ["shared by the access policy of its package", () => SLUG, (made) => {
      const own = (db.catalog.skillPackages as Row[]).find((p) => p.packageId === made.packageId)!;
      own.accessPolicy = policy("workspace");
    }],
    ["shared by its access labels", () => SLUG, (made) => Object.assign(made, { level: "team", scope: "t1" })],
    ["held by a co-owner too", () => SLUG, (made) => {
      db.coOwners = [{ skill_id: made.id, user_id: "user-2", granted_by: USER, granted_at: new Date() }];
    }],
  ];
  it.each(leftAlone)("is left alone when it is %s", async (_case, arrange, change) => {
    const made = await saveOnThePage(arrange());
    change?.(row(made.id));
    const before = structuredClone(row(made.id));
    await autosave();
    expect(row(made.id)).toEqual(before);
    expect(personal().filter((s) => s.id !== made.id)).toEqual([expect.objectContaining({ agentId: FULL })]);
  });
  const duringTheCall: Array<[string, (made: Row) => void]> = [
    ["given a co-owner", (made) => {
      db.coOwners = [{ skill_id: made.id, user_id: "user-2", granted_by: USER, granted_at: new Date() }];
    }],
    ["shared by its own access policy", (made) => (made.accessPolicy = policy("owner", "team:t1"))],
    ["shared by the access policy of its package", (made) => {
      const own = (db.catalog.skillPackages as Row[]).find((p) => p.packageId === made.packageId)!;
      own.accessPolicy = policy("workspace");
    }],
    ["moved to a team", (made) => Object.assign(made, { level: "team", scope: "t1" })],
    ["moved to an organization", (made) => Object.assign(made, { level: "organization", scope: "org-1" })],
    ["edited", (made) => (made.content = "Changed by the person.")],
    ["joined by a second agent with its slug", () => void db.installed.push(SAME_SLUG)],
  ];
  it.each(duringTheCall)("is not written when it is %s during the model call", async (_case, change) => {
    const made = await saveOnThePage(SLUG);
    let before: Row | undefined;
    vi.mocked(runResolvedDeterministicLlmTask).mockImplementationOnce(async () => {
      change(row(made.id));
      before = structuredClone(row(made.id));
      return { text: JSON.stringify({ name: "n", description: "d", content: "---\nidentifier: n\n---\nFrom the review." }) } as never;
    });
    await autosave();
    expect(row(made.id)).toEqual(before);
    expect(personal().filter((s) => s.id !== made.id)).toEqual([expect.objectContaining({ agentId: FULL })]);
  });
  const saveForAnother = (name: string, skillId?: string) =>
    upsertCustomSkill({
      skillId, agentId: "theirs", ownerUserId: "user-2", name, content: `---\nidentifier: t\n---\n${name}.`,
      ownerType: "user", ownerId: "user-2", createdBy: "user-2",
    });
  it("keeps what another person saves while the agents are read again", async () => {
    const made = await saveOnThePage(SLUG);
    const theirs = await saveForAnother("Theirs");
    let added = "";
    vi.mocked(runResolvedDeterministicLlmTask).mockImplementationOnce(async () => {
      db.duringRecheck = async () => {
        db.duringRecheck = undefined;
        await saveForAnother("Edited", theirs.id);
        added = (await saveForAnother("Added")).id;
      };
      return { text: JSON.stringify({ name: "n", description: "d", content: "---\nidentifier: n\n---\nFrom the review." }) } as never;
    });
    await autosave();
    expect(row(theirs.id).content).toContain("Edited.");
    expect(row(added).content).toContain("Added.");
    expect(row(made.id).content).toContain("From the review.");
    expect(personal().filter((s) => s.ownerUserId === USER)).toHaveLength(1);
  });
  it("is refused, and nothing is written over, when the catalog moves at every try", async () => {
    const made = await saveOnThePage(SLUG);
    const before = structuredClone(row(made.id));
    let tries = 0;
    await expect(
      upsertCustomSkill({
        skillId: made.id, agentId: SLUG, ownerUserId: USER, name: "Mine", content: "---\nidentifier: mine\n---\nNew.",
        guardWrite: async () => {
          tries += 1;
          await saveForAnother(`Try ${tries}`);
          return [];
        },
      }),
    ).rejects.toThrow("The skill was not saved");
    expect(tries).toBe(5);
    expect(row(made.id)).toEqual(before);
    expect(db.catalog.skills.filter((s) => s.ownerUserId === "user-2")).toHaveLength(5);
  });
  it.each([["before", 0], ["after", 1]])("gives the model its own agent when the package sharing its slug is listed %s it", async (_order, at) => {
    const dotted = "@b-org/note.agent";
    const other = "@a-org/note-agent";
    db.runAgent = dotted;
    db.installed = at === 0 ? [other, dotted] : [dotted, other];
    db.names = { [other]: "Alpha notes", [dotted]: "Beta notes" };
    const made = await saveOnThePage(SLUG);
    const before = structuredClone(row(made.id));
    vi.mocked(runResolvedDeterministicLlmTask).mockClear();
    await autosave();
    const asked = JSON.stringify(vi.mocked(runResolvedDeterministicLlmTask).mock.calls);
    expect(asked).toContain("Beta notes");
    expect(asked).not.toContain("Alpha notes");
    expect(row(made.id)).toEqual(before);
    expect(personal().filter((skill) => skill.id !== made.id)).toEqual([expect.objectContaining({ agentId: dotted })]);
  });

  it("is found for a package whose name carries a dot", async () => {
    db.runAgent = "@example-org/note.agent";
    db.installed = [db.runAgent, OTHER];
    const made = await saveOnThePage(SLUG);
    await autosave();
    expect(personal()).toEqual([expect.objectContaining(updated(made.id))]);
  });
  it("is left alone when it is another person's", async () => {
    const theirs = await upsertCustomSkill({
      agentId: SLUG, ownerUserId: "user-2", name: "Theirs", content: "---\nidentifier: theirs\n---\nTheirs.",
      ownerType: "user", ownerId: "user-2", createdBy: "user-2",
    });
    const before = structuredClone(row(theirs.id));
    await autosave();
    expect(row(theirs.id)).toEqual(before);
    expect(personal().filter((s) => s.id !== theirs.id)).toEqual([expect.objectContaining({ agentId: FULL, ownerUserId: USER })]);
  });
});
