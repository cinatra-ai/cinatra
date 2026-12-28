// red-first-expect: No "cloneConfiguredGitHubSkillRepository" export is defined
/**
 * cinatra#6471: the two settings saves that change WHICH skill files the catalog
 * describes bring the catalog up to date themselves. The skill read tools take
 * the persisted catalog as it is, so no later tool read does it for them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ calls: [] as string[], rebuildFails: false, cloneFails: false }));

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" } })),
}));
vi.mock("@/lib/connector-client-providers", () => ({
  requireGitHubConnectionClient: () => ({
    saveRepositorySelection: async () => {
      h.calls.push("select-repository");
    },
  }),
}));
vi.mock("@/lib/agents-store", () => ({}));
vi.mock("@/lib/projects-store", () => ({ projectsDb: {} }));
vi.mock("@/lib/skill-lifecycle-store", () => ({}));
vi.mock("@/lib/skill-efficacy", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({}));
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({ createSkillsPrimitiveHandlers: () => ({}) }));
vi.mock("@cinatra-ai/skills/store", () => ({
  writeSkillsStorageConfig: (value: { dataPath?: string }) => {
    h.calls.push(`store-path:${value.dataPath}`);
  },
}));
vi.mock("@cinatra-ai/skills", () => ({
  cloneConfiguredSkillRepository: async () => {
    if (h.cloneFails) throw new Error("clone refused");
    h.calls.push("clone");
  },
}));
vi.mock("@cinatra-ai/skills/skill-packages", () => ({
  rebuildSkillsCatalog: async ({ reason }: { reason: string }) => {
    h.calls.push(`rebuild:${reason}`);
    if (h.rebuildFails) throw new Error("lease busy");
  },
}));

import { saveGitHubRepoFromSkillsAction, saveSkillsDataPathAction } from "../actions";

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

beforeEach(() => {
  h.calls = [];
  h.rebuildFails = false;
  h.cloneFails = false;
});

describe("skills settings saves rebuild the catalog", () => {
  it("the data path save rebuilds after the path is stored", async () => {
    await saveSkillsDataPathAction(form({ dataPath: "data/other-skills" }));
    expect(h.calls).toEqual(["store-path:data/other-skills", "rebuild:skills-data-path-save"]);
  });

  it("the repository save rebuilds after the files are there", async () => {
    await saveGitHubRepoFromSkillsAction(form({ repositoryFullName: "acme/skills" }));
    expect(h.calls).toEqual(["select-repository", "clone", "rebuild:skills-repository-save"]);
  });

  it("a failed clone still fails the save and rebuilds nothing", async () => {
    h.cloneFails = true;
    await expect(
      saveGitHubRepoFromSkillsAction(form({ repositoryFullName: "acme/skills" })),
    ).rejects.toThrow("clone refused");
    expect(h.calls).toEqual(["select-repository"]);
  });

  it("a failed rebuild does not fail a save that is already stored", async () => {
    h.rebuildFails = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      saveSkillsDataPathAction(form({ dataPath: "data/other-skills" })),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("skills-data-path-save"),
      "lease busy",
    );
    warn.mockRestore();
  });
});
