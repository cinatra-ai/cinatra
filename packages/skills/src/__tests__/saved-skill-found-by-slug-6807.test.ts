/**
 * The skill saved from a person's review answers is stored under the agent's
 * full package name; the model bridge asks for it with the bare slug a step
 * sends (cinatra#6807). The autosave, the skill store, the agent list and the
 * package resolver are real. The database, the model and the run are doubled.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const FULL = "@example-org/note-agent";
const SLUG = "note-agent";
const SAME_SLUG = "@other-org/note-agent";
const OTHER = "@example-org/other-agent";
const USER = "user-1";
const BASE = "base-skill";

process.env.CINATRA_SKILL_STORE_PATH = mkdtempSync(path.join(tmpdir(), "s6807-"));

const db = vi.hoisted(() => ({
  catalog: { skillPackages: [] as unknown[], skills: [] as Array<Record<string, unknown>> },
  installed: [] as string[],
  installedReadable: true,
  agentsOnDisk: "/nonexistent",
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
  replaceSkillCatalogInDatabase: (next: typeof db.catalog) => {
    db.catalog = { skillPackages: next.skillPackages, skills: next.skills };
  },
  upsertCustomSkillAssignment: vi.fn(),
  readCustomSkillAssignmentsForAgent: () => [],
  readSystemGlobalSkillIdsForAgent: () => [],
  readSkillLifecycleStates: (ids: string[]) => ({ ok: true, states: new Map(ids.map((i) => [i, "active"])) }),
  getPostgresConnectionString: () => "",
  postgresSchema: "cinatra",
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
    if (!db.installedReadable) throw new Error("no connection");
    return db.installed.map((packageName) => ({ packageName, name: "Note", description: "" }));
  },
  readNonExcludedAgentIdsForRun: async () => [FULL],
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
  db.installed = [FULL, OTHER];
  db.installedReadable = true;
  db.agentsOnDisk = "/nonexistent";
  db.catalog = {
    skillPackages: [{ id: "custom:base", packageId: "custom:base", name: FULL, slug: "base", description: "", isCustom: true }],
    skills: [{
      id: BASE, name: "Base", slug: "base", description: "", content: "base", packageId: "custom:base",
      packageName: FULL, packageSlug: "base", sourcePath: "", usedBy: [], isCustom: true, level: "workspace",
    }],
  };
  await runSkillAutosaveOnRunCompletion("run-1");
});

describe("the skill saved from a person's review answers", () => {
  it("is stored under the full package name and found by the slug a step sends", async () => {
    expect(saved()).toMatchObject({ agentId: FULL, content: expect.stringContaining("Write short sentences.") });
    expect(await found(FULL)).toBe(saved().id);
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
    // The disk lists this one agent; the database, which may list a second one with its slug, does not answer.
    db.agentsOnDisk = mkdtempSync(path.join(tmpdir(), "s6807-agents-"));
    const dir = path.join(db.agentsOnDisk, "cinatra-ai", SLUG);
    mkdirSync(path.join(dir, "cinatra"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: FULL, cinatra: { kind: "agent" } }));
    writeFileSync(path.join(dir, "cinatra", "oas.json"), JSON.stringify({ component_type: "Flow", name: "Note" }));
    db.installedReadable = false;
    expect((await readAgentsForSkillMatching()).map((agent) => agent.packageId)).toEqual([FULL]);
    expect([await found(SLUG), await found(FULL)]).toEqual(["none", saved().id]);
  });
});
