import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const FULL = "@example-org/note-agent";
const SLUG = "note-agent";
// A second installed package that shares its slug with a third one.
const TWIN_A = "@example-org/twin-agent";
const TWIN_B = "@other-org/twin-agent";
// Another agent of the same person, and another vendor's package with the agent's slug.
const OTHER = "@example-org/other-agent";
const REPLACEMENT = "@other-org/note-agent";
const USER = "user-1";
const BASE = "base-skill";

process.env.CINATRA_SKILL_STORE_PATH = mkdtempSync(path.join(tmpdir(), "p12-"));

type Row = { skillId: string; agentId: string; ownerType: string; ownerId: string; createdBy: string | null };
const db = vi.hoisted(() => ({
  catalog: { skillPackages: [] as unknown[], skills: [] as Array<Record<string, unknown>> },
  rows: [] as Row[],
  runAgent: "",
  installed: [] as string[],
  coOwners: [] as Array<{ skill_id: string; user_id: string }>,
  coOwnersReadable: true,
  duringGeneration: () => {},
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
  runResolvedDeterministicLlmTask: vi.fn(async () => {
    db.duringGeneration();
    return { text: JSON.stringify({ name: "n", description: "d", content: "---\nidentifier: n\n---\nWrite short sentences." }) };
  }),
  parseStructuredJson: (t: string) => JSON.parse(t),
}));
// Only the co-owner list of a skill is read through this seam here.
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Array<{ text: string; values?: unknown[] }> }) =>
    queries.map((q) => {
      if (!q.text.includes("skill_co_owners")) return { rows: [] };
      if (!db.coOwnersReadable) throw new Error("no connection");
      return { rows: db.coOwners.filter((c) => c.skill_id === q.values?.[0]).map((c) => ({ ...c, granted_by: USER, granted_at: new Date() })) };
    }),
}));
// The table, in memory: the same condition the statement states (agent_id is one of $1).
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: vi.fn(() => ({})),
  writeConnectorConfigToDatabase: vi.fn(),
  readSkillCatalogFromDatabase: () => db.catalog,
  replaceSkillCatalogInDatabase: (next: typeof db.catalog) => {
    db.catalog = { skillPackages: next.skillPackages, skills: next.skills };
  },
  // The statement pair is proved on its own (custom-skill-assignment-one-agent-6807.test.ts).
  upsertCustomSkillAssignment: (r: Row) => {
    db.rows = [...db.rows.filter((o) => o.skillId !== r.skillId), r];
  },
  deleteCustomSkillAssignment: (skillId: string, agentId: string) => {
    db.rows = db.rows.filter((o) => o.skillId !== skillId || o.agentId !== agentId);
  },
  readCustomSkillAssignmentsForAgent: (agentIds: string | string[], a: { principalId: string }) =>
    db.rows.filter((r) => [agentIds].flat().includes(r.agentId) && r.ownerType === "user" && r.ownerId === a.principalId),
  readSystemGlobalSkillIdsForAgent: () => [],
  readSkillLifecycleStates: (ids: string[]) => ({ ok: true, states: new Map(ids.map((i) => [i, "active"])) }),
  getPostgresConnectionString: () => "",
  postgresSchema: "cinatra",
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/nonexistent",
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
  readInstalledAgentTemplates: async () =>
    db.installed.map((packageName) => ({ packageName, name: "Note", description: "" })),
  readNonExcludedAgentIdsForRun: async () => [db.runAgent],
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

import { runSkillAutosaveOnRunCompletion } from "../../../agents/src/skill-autosave";
import { getCustomSkillForCurrentUserAndAgent } from "../personal-skills";
import { deleteCustomSkill, getCustomSkillById, upsertCustomSkill } from "../skills-store";
import { getAssignedSkillIdsForAgent, readAgentsForSkillMatching } from "@/lib/agents-store";

const actor = { principalId: USER, organizationId: "org-1", teamIds: [], projectIds: [], platformRole: "member" as const };
const runScope = { snapshot: { v: 1, orgId: "org-1", originatingHumanUserId: USER, teamIds: [], projectId: null } };
const own = () => db.catalog.skills.filter((s) => s.ownerUserId === USER);
const saved = () => own()[0];
const personalFor = async (id: string) => (await getCustomSkillForCurrentUserAndAgent(id, USER))?.id;
const assignedFor = (id: string) => getAssignedSkillIdsForAgent(id, actor, runScope as never);
const saveOnThePage = (agentId: string, skillId?: string) =>
  upsertCustomSkill({
    skillId, agentId, ownerUserId: USER, name: "Mine", content: "---\nidentifier: mine\n---\nMine.",
    ownerType: "user", ownerId: USER, createdBy: USER,
  });
/** The rows a save wrote before one key was used: the full package name in both places. */
const storedBefore = () => {
  saved().agentId = FULL;
  delete saved().agentPackageName;
  db.rows = db.rows.map((r) => ({ ...r, agentId: FULL }));
};

beforeEach(() => {
  db.runAgent = FULL;
  db.installed = [FULL, OTHER, TWIN_A, TWIN_B];
  db.rows = [];
  db.coOwners = [];
  db.coOwnersReadable = true;
  db.duringGeneration = () => {};
  db.catalog = {
    skillPackages: [{ id: "custom:base", packageId: "custom:base", name: FULL, slug: "base", description: "", isCustom: true }],
    skills: [{
      id: BASE, name: "Base", slug: "base", description: "", content: "base", packageId: "custom:base",
      packageName: FULL, packageSlug: "base", sourcePath: "", usedBy: [], isCustom: true, level: "workspace",
    }],
  };
});

describe("the skill saved from a person's run answers", () => {
  beforeEach(() => runSkillAutosaveOnRunCompletion("run-1"));

  it("is stored under the bare package slug in both places", () => {
    expect(saved()?.agentId).toBe(SLUG);
    expect(db.rows.map((r) => [r.skillId, r.agentId])).toEqual([[saved()?.id, SLUG]]);
  });
  it.each([["full name", FULL], ["slug", SLUG]])("the bridge's personal lookup finds it by the %s", async (_n, id) => {
    expect(await personalFor(id)).toBe(saved().id);
  });
  it.each([["full name", FULL], ["slug", SLUG]])("the bridge's assignment lookup returns it by the %s", async (_n, id) => {
    expect(await assignedFor(id)).toContain(saved().id);
  });
});

describe("a skill stored before under the full package name", () => {
  beforeEach(async () => {
    await runSkillAutosaveOnRunCompletion("run-1");
    storedBefore();
  });

  it.each([["full name", FULL], ["slug", SLUG]])("is still found by the %s, in both places", async (_n, id) => {
    expect(await personalFor(id)).toBe(saved().id);
    expect(await assignedFor(id)).toContain(saved().id);
  });
  it("is read by the edit form with the id its agent has in the form's list", async () => {
    const skill = await getCustomSkillById({ ownerUserId: USER, skillId: String(saved().id) });
    const agents = await readAgentsForSkillMatching();
    expect(agents.find((a) => a.id === skill?.agentId)?.packageId).toBe(FULL);
  });
  it("is brought to the one key by its next save, with no second row left behind", async () => {
    await runSkillAutosaveOnRunCompletion("run-2");
    expect(own().map((s) => s.agentId)).toEqual([SLUG]);
    expect(db.rows.map((r) => r.agentId)).toEqual([SLUG]);
  });
  it("no longer reaches the agent after the person gives it to another one", async () => {
    await saveOnThePage(TWIN_A, String(saved().id));
    expect(await personalFor(SLUG)).toBeUndefined();
    expect(await assignedFor(SLUG)).not.toContain(saved().id);
  });
  it("is deleted from both places", async () => {
    expect(await deleteCustomSkill({ ownerUserId: USER, skillId: String(saved().id) })).toBe(true);
    expect([own(), db.rows]).toEqual([[], []]);
  });
});

describe("a skill the person made on the skills page", () => {
  it("is updated by the autosave, which saves no second one", async () => {
    const made = await saveOnThePage(SLUG);
    await runSkillAutosaveOnRunCompletion("run-1");
    expect(own().map((s) => s.id)).toEqual([made.id]);
    expect(saved().content).toContain("Write short sentences.");
  });
  it("comes before an older one stored under the full package name", async () => {
    await runSkillAutosaveOnRunCompletion("run-1");
    storedBefore();
    const made = await saveOnThePage(SLUG);
    expect([await personalFor(SLUG), await personalFor(FULL)]).toEqual([made.id, made.id]);
  });
});

describe("a skill moved to another agent before its first assignment row was removed with it", () => {
  beforeEach(async () => {
    await runSkillAutosaveOnRunCompletion("run-1");
    storedBefore();
    // What the move wrote then: the skill and a new row name the other agent, the first row stayed.
    saved().agentId = "other-agent";
    db.rows = [...db.rows, { ...db.rows[0], agentId: "other-agent" }];
  });

  it.each([["full name", FULL], ["slug", SLUG]])("does not come back to its first agent, asked by the %s", async (_n, id) => {
    expect(await assignedFor(id)).not.toContain(saved().id);
    expect(await personalFor(id)).toBeUndefined();
  });
  it("still reaches the agent it was moved to", async () => {
    expect(await assignedFor("other-agent")).toContain(saved().id);
  });
  it("keeps one row after its next save", async () => {
    await saveOnThePage("other-agent", String(saved().id));
    expect(db.rows.map((r) => r.agentId)).toEqual(["other-agent"]);
  });
});

describe("a package replaced by another vendor's package with the same slug", () => {
  const uninstallAndReplace = () => { db.installed = [REPLACEMENT, OTHER]; };

  it.each([
    ["autosaved", () => runSkillAutosaveOnRunCompletion("run-1")],
    ["made on the page", () => saveOnThePage(SLUG)],
    ["stored before under the full name", async () => { await runSkillAutosaveOnRunCompletion("run-1"); storedBefore(); }],
  ])("does not receive a skill %s for the former package", async (_n, save) => {
    await save();
    uninstallAndReplace();
    for (const id of [SLUG, REPLACEMENT]) {
      expect(await personalFor(id)).toBeUndefined();
      expect(await assignedFor(id)).not.toContain(saved().id);
    }
  });
  it("gets a skill of its own, and the former package finds its own again", async () => {
    await saveOnThePage(SLUG);
    const former = saved().id;
    uninstallAndReplace();
    db.runAgent = REPLACEMENT;
    await runSkillAutosaveOnRunCompletion("run-2");
    const next = own().find((s) => s.id !== former);
    expect(next?.agentPackageName).toBe(REPLACEMENT);
    expect(await personalFor(SLUG)).toBe(next?.id);
    expect(own().find((s) => s.id === former)?.content).toContain("Mine.");
    db.installed = [FULL, OTHER];
    expect(await personalFor(SLUG)).toBe(former);
  });
  it("is not selected in the edit form for the former package's skill", async () => {
    await saveOnThePage(SLUG);
    uninstallAndReplace();
    const skill = await getCustomSkillById({ ownerUserId: USER, skillId: String(saved().id) });
    expect((await readAgentsForSkillMatching()).some((a) => a.id === skill?.agentId)).toBe(false);
  });
});

describe("a skill its owner has shared", () => {
  const ANSWER = "Write short sentences.";
  const only = (field: string, token: string) => ({
    runListVisibility: ["owner"], runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false, [field]: [token],
  });
  const ways: Array<[string, () => void]> = [
    ["with a team", () => Object.assign(saved(), { level: "team", scope: "t1", accessPolicy: only("runListVisibility", "team:t1") })],
    ["with an organization", () => Object.assign(saved(), { level: "organization", scope: "org", accessPolicy: only("runListVisibility", "org:org-1") })],
    ["with the workspace, by its level alone", () => Object.assign(saved(), { level: "workspace", scope: undefined })],
    ["with a team, for its data only", () => Object.assign(saved(), { accessPolicy: only("runDataVisibility", "team:t1") })],
    ["with one other person", () => { db.coOwners = [{ skill_id: String(saved().id), user_id: "user-2" }]; }],
  ];
  /** The shared skill is as the person left it; the answer is in a new one nobody else can read. */
  const expectTheAnswerInAPrivateOne = (sharedId: string, contentBefore: unknown) => {
    expect(own().find((s) => s.id === sharedId)?.content).toBe(contentBefore);
    const others = own().filter((s) => s.id !== sharedId);
    expect(others).toHaveLength(1);
    expect(others[0]).toMatchObject({ level: "personal", content: expect.stringContaining(ANSWER) });
    expect(others[0].accessPolicy ?? null).toBeNull();
  };

  it.each(ways)("%s does not receive the review answers", async (_n, share) => {
    const made = await saveOnThePage(SLUG);
    share();
    await runSkillAutosaveOnRunCompletion("run-1");
    expectTheAnswerInAPrivateOne(made.id, made.content);
    await runSkillAutosaveOnRunCompletion("run-2");
    expectTheAnswerInAPrivateOne(made.id, made.content);
  });
  it.each(ways)("%s while the text was generated does not receive it", async (_n, share) => {
    const made = await saveOnThePage(SLUG);
    db.duringGeneration = share;
    await runSkillAutosaveOnRunCompletion("run-1");
    expectTheAnswerInAPrivateOne(made.id, made.content);
  });
  it("is assumed when the co-owners cannot be read", async () => {
    const made = await saveOnThePage(SLUG);
    db.coOwnersReadable = false;
    await runSkillAutosaveOnRunCompletion("run-1");
    expectTheAnswerInAPrivateOne(made.id, made.content);
  });
  it("is still private with only its owner in the co-owner list and an owner-only policy", async () => {
    const made = await saveOnThePage(SLUG);
    saved().accessPolicy = only("runListVisibility", "owner");
    db.coOwners = [{ skill_id: made.id, user_id: USER }];
    await runSkillAutosaveOnRunCompletion("run-1");
    expect(own().map((s) => s.id)).toEqual([made.id]);
    expect(saved().content).toContain(ANSWER);
  });
});

describe("a skill saved with the skills_personal_upsert tool", () => {
  it("is stored under the slug and found by the bridge's personal lookup", async () => {
    const { createSkillsPrimitiveHandlers } = await import("../mcp/handlers");
    await createSkillsPrimitiveHandlers()["skills_personal_upsert"]({
      input: { agentId: FULL, name: "Mine", content: "Mine." },
      actor: { principalId: USER },
    } as never);
    expect([saved()?.agentId, saved()?.agentPackageName]).toEqual([SLUG, FULL]);
    expect(await personalFor(SLUG)).toBe(saved().id);
  });
});

describe("two installed packages that share a slug", () => {
  const SHARED = "twin-agent";

  it("keep a skill saved for one of them away from the other", async () => {
    await saveOnThePage(TWIN_A);
    expect(saved().agentId).toBe(TWIN_A);
    expect(await personalFor(TWIN_A)).toBe(saved().id);
    expect(await personalFor(TWIN_B)).toBeUndefined();
    expect(await personalFor(SHARED)).toBeUndefined();
  });
  it("get no skill saved under the slug alone, by the page's save or by the tool", async () => {
    const { createSkillsPrimitiveHandlers } = await import("../mcp/handlers");
    const byTheTool = async () => createSkillsPrimitiveHandlers()["skills_personal_upsert"]({
      input: { agentId: SHARED, name: "Mine", content: "Mine." },
      actor: { principalId: USER },
    } as never);
    await expect(saveOnThePage(SHARED)).rejects.toThrow("full package name");
    await expect(byTheTool()).rejects.toThrow("full package name");
    expect([own(), db.rows]).toEqual([[], []]);
  });
  it("do not change a stored skill saved under the slug alone", async () => {
    const made = await saveOnThePage(TWIN_A);
    await expect(saveOnThePage(SHARED, made.id)).rejects.toThrow("full package name");
    expect([saved().agentId, saved().agentPackageName]).toEqual([TWIN_A, TWIN_A]);
  });
  it.each([TWIN_A, TWIN_B, SHARED])("do not receive a skill that names only the slug, asked by %s", async (id) => {
    await saveOnThePage(TWIN_A);
    saved().agentId = SHARED;
    delete saved().agentPackageName;
    db.rows = db.rows.map((r) => ({ ...r, agentId: SHARED }));
    expect(await personalFor(id)).toBeUndefined();
    expect(await assignedFor(id)).not.toContain(saved().id);
  });
});

describe("a second vendor's package with the same slug, installed after the save", () => {
  beforeEach(async () => {
    await saveOnThePage(SLUG);
    db.installed = [FULL, REPLACEMENT, OTHER];
  });

  it("does not hide the skill from the package it was saved for", async () => {
    expect(await personalFor(FULL)).toBe(saved().id);
    expect(await assignedFor(FULL)).toContain(saved().id);
  });
  it.each([REPLACEMENT, SLUG])("does not bring the skill to %s", async (id) => {
    expect(await personalFor(id)).toBeUndefined();
    expect(await assignedFor(id)).not.toContain(saved().id);
  });
  it("leaves one skill and one row after the next save, found by both ids once it is gone", async () => {
    await runSkillAutosaveOnRunCompletion("run-1");
    expect([own().length, db.rows.map((r) => r.agentId)]).toEqual([1, [FULL]]);
    db.installed = [FULL, OTHER];
    for (const id of [FULL, SLUG]) {
      expect(await personalFor(id)).toBe(saved().id);
      expect(await assignedFor(id)).toContain(saved().id);
    }
  });
  it("does not hide the skill by its full name when the installed agents cannot be listed", async () => {
    db.installed = [];
    expect(await personalFor(FULL)).toBe(saved().id);
    expect(await assignedFor(FULL)).toContain(saved().id);
  });
  it("is shown in the edit form with the first package still selected", async () => {
    const { agentOptionValue } = await import("../attachable-agents");
    const skill = await getCustomSkillById({ ownerUserId: USER, skillId: String(saved().id) });
    const agents = await readAgentsForSkillMatching();
    expect(agents.filter((a) => agentOptionValue(a, agents) === skill?.agentId).map((a) => a.packageId)).toEqual([FULL]);
  });
});
