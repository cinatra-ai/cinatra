import { beforeAll, describe, expect, it } from "vitest";
import type { PersistedSkill } from "./skills-store";

// Loaded in a hook so that a tree without the module fails by an assertion.
let loaded: typeof import("./run-skill") | null = null;
beforeAll(async () => {
  const specifier = "./run-skill";
  loaded = await import(/* @vite-ignore */ specifier).catch(() => null);
});
function runSkill(): typeof import("./run-skill") {
  expect(loaded?.chooseRunSkill, "the run-skill module").toBeTypeOf("function");
  return loaded!;
}

const own = { content: "mine" } as PersistedSkill;
const workspace = { content: "workspace" } as PersistedSkill;
const entries = { own, workspace, has_null_entries: true, platform_live: false, workspace_live: false, own_live: false };

describe("run skill selection", () => {
  // red-first-expect: the run-skill module
  it("keeps all shared metadata outside the five content fields", () => {
    const { overlayRunSkill } = runSkill();
    const shared = { id: "p:s", level: "agent", scope: "a", accessPolicy: {}, allowAnthropicUpload: false, usedBy: ["a"] };
    const content = { name: "Guide", description: "New", sourcePath: "/new", source: null, content: "updated" };
    const entry = { ...content, id: "other", level: "system", allowAnthropicUpload: true } as PersistedSkill;
    expect(overlayRunSkill(shared, entry)).toEqual({ ...shared, ...content });
  });

  // red-first-expect: the run-skill module
  it("prefers a live organization over platform and platform over retained entries", () => {
    const { chooseRunSkill, SkillNotInstalledError } = runSkill();
    const platform = { ...entries, platform_live: true };
    expect(chooseRunSkill("Guide", "A", { ...platform, own_live: true })).toBe(own);
    expect(chooseRunSkill("Guide", "A", platform)).toBe(workspace);
    expect(() => chooseRunSkill("Guide", "A", { ...platform, workspace: null })).toThrow(SkillNotInstalledError);
  });

  // red-first-expect: the run-skill module
  it.each(["workspace_live", "platform_live"])("uses shared content before a %s update", level => {
    const { chooseRunSkill } = runSkill();
    const live = { ...entries, [level]: true, workspace: null, has_null_entries: false };
    expect(chooseRunSkill("Guide", "A", live)).toBeNull();
    expect(chooseRunSkill("Guide", null, live)).toBeNull();
  });

  // red-first-expect: the run-skill module
  it("uses the shared row until the first installation entry", () => {
    const { chooseRunSkill } = runSkill();
    expect(chooseRunSkill("Guide", "A", null)).toBeNull();
  });

  // red-first-expect: the run-skill module
  it("gives a live workspace installation precedence, including a missing skill", () => {
    const { chooseRunSkill, SkillNotInstalledError } = runSkill();
    const live = { ...entries, workspace_live: true, own_live: true };
    expect(chooseRunSkill("Guide", "A", live)).toBe(workspace);
    expect(() => chooseRunSkill("Guide", "A", { ...live, workspace: null })).toThrow(SkillNotInstalledError);
  });

  // red-first-expect: the run-skill module
  it("requires the live organization's entry when the workspace is inactive", () => {
    const { chooseRunSkill } = runSkill();
    const live = { ...entries, own_live: true };
    expect(chooseRunSkill("Guide", "A", live)).toBe(own);
    expect(() => chooseRunSkill("Guide", "A", { ...live, own: null })).toThrow("The skill Guide is not installed");
  });

  // red-first-expect: the run-skill module
  it("prefers the organization's retained entry when neither installation is live", () => {
    const { chooseRunSkill } = runSkill();
    expect(chooseRunSkill("Guide", "A", entries)).toBe(own);
    expect(chooseRunSkill("Guide", "A", { ...entries, own: null })).toBe(workspace);
  });

  // red-first-expect: the run-skill module
  it("requires a workspace entry without an organization", () => {
    const { chooseRunSkill, SkillNotInstalledError } = runSkill();
    expect(chooseRunSkill("Guide", null, entries)).toBe(workspace);
    expect(() => chooseRunSkill("Guide", null, { ...entries, workspace: null })).toThrow(SkillNotInstalledError);
  });

  // red-first-expect: the run-skill module
  it("keeps an explicit workspace run separate from the session and concurrent runs", async () => {
    const { withRunSkillOrganization, runSkillOrganization } = runSkill();
    const values = await Promise.all(["A", null, "B"].map(id => withRunSkillOrganization(id, async () => {
      await Promise.resolve();
      return runSkillOrganization("session");
    })));
    expect(values).toEqual(["A", null, "B"]);
    expect(runSkillOrganization("session")).toBe("session");
  });
});
