import { beforeAll, describe, expect, it } from "vitest";
import type { PersistedSkill } from "./skills-store";
import * as pickers from "@/lib/extension-install-anchor";

// Loaded in a hook so that a tree without the module fails by an assertion.
let loaded: typeof import("./run-skill") | null = null;
beforeAll(async () => {
  const specifier = "./run-skill";
  loaded = await import(/* @vite-ignore */ specifier).catch(() => null);
});
function runSkill(): typeof import("./run-skill") {
  expect(loaded?.selectEntry, "the run-skill module").toBeTypeOf("function");
  return loaded!;
}

function row(level: "organization" | "workspace" | "platform", organizationId: string | null, text: string | null, more = {}) {
  return {
    id: `${level}-${organizationId}`,
    status: "active",
    organizationId,
    ownerLevel: level,
    ownerId: organizationId ?? "__platform__",
    isDefault: true,
    source: { type: level === "platform" ? "bundled" : "verdaccio" },
    has_entries: text !== null,
    payload: text === null ? null : { content: text } as PersistedSkill,
    shared_from_installation: false,
    ...more,
  };
}
const shipped = row("platform", null, null);
const A = row("organization", "A", "text of A");
const B = row("organization", "B", "text of B");
const workspace = row("workspace", null, "text of the workspace");

describe("the installation a run reads", () => {
  // red-first-expect: the run-skill module
  it("gives each organization its own installation", () => {
    const { selectEntry } = runSkill();
    expect(selectEntry([A, B, shipped], "A", pickers)?.content).toBe("text of A");
    expect(selectEntry([A, B, shipped], "B", pickers)?.content).toBe("text of B");
  });

  // red-first-expect: the run-skill module
  it("gives the workspace installation to everyone, also beside a locked one of an organization", () => {
    const { selectEntry } = runSkill();
    const rows = [{ ...A, status: "locked" }, workspace, shipped];
    for (const org of ["A", "B", null]) expect(selectEntry(rows, org, pickers)?.content).toBe("text of the workspace");
  });

  // red-first-expect: the run-skill module
  it("gives the shipped text to an organization without an installation", () => {
    const { selectEntry } = runSkill();
    expect(selectEntry([A, shipped], "B", pickers)).toBeNull();
    expect(selectEntry([A, shipped], null, pickers)).toBeNull();
    expect(selectEntry([], "B", pickers)).toBeNull();
  });

  // red-first-expect: the run-skill module
  it("gives no text of another installation", () => {
    const { selectEntry } = runSkill();
    expect(selectEntry([A], "B", pickers)).toBeUndefined();
    expect(selectEntry([{ ...A, status: "archived" }], "A", pickers)).toBeUndefined();
    expect(selectEntry([A, { ...workspace, payload: null }], "A", pickers)).toBeUndefined();
    expect(selectEntry([A, { ...shipped, shared_from_installation: true }], "B", pickers)).toBeUndefined();
  });

  // red-first-expect: the run-skill module
  it("keeps all shared metadata outside the five content fields", () => {
    const { overlayRunSkill } = runSkill();
    const shared = { id: "p:s", level: "agent", scope: "a", accessPolicy: {}, allowAnthropicUpload: false, usedBy: ["a"] };
    const content = { name: "Guide", description: "New", sourcePath: "/new", source: null, content: "updated" };
    const entry = { ...content, id: "other", level: "system", allowAnthropicUpload: true } as PersistedSkill;
    expect(overlayRunSkill(shared, entry)).toEqual({ ...shared, ...content });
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
