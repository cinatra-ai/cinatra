/**
 * The skill list of a step (`fetchInstalledSkillsForAgent`) is read as the
 * signed-in person: both tool calls carry that person's user id. A signed-out
 * reader names nobody.
 *
 * red-first-pin: a signed-out reader names no user
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: null as unknown, calls: [] as Array<{ name: string; actor: Record<string, unknown> }> }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => state.session, isPlatformAdmin: () => false }));
vi.mock("@cinatra-ai/skills", () => ({ deriveSkillRegistration: () => ({ skillId: "s" }) }));
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({
  createSkillsPrimitiveHandlers: () => ({
    skills_installed_resolve_for_agent: async (req: { actor: Record<string, unknown> }) => {
      state.calls.push({ name: "resolve", actor: req.actor });
      return { skillIds: ["skill-1"] };
    },
    skills_installed_list: async (req: { actor: Record<string, unknown> }) => {
      state.calls.push({ name: "list", actor: req.actor });
      return { items: [{ id: "skill-1", name: "One", description: "" }] };
    },
  }),
}));

import { fetchInstalledSkillsForAgent } from "../skill-actions";

beforeEach(() => {
  state.session = null;
  state.calls = [];
});

describe("the assigned skills of an agent", () => {
  // Catches: one of the two calls going out without the reader's own id.
  it("are read as the signed-in person", async () => {
    state.session = { user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } };
    expect((await fetchInstalledSkillsForAgent("agent-1")).map((s) => s.id)).toEqual(["skill-1"]);
    expect(state.calls.map((c) => [c.name, c.actor.userId])).toEqual([["resolve", "user-1"], ["list", "user-1"]]);
  });

  it("a signed-out reader names no user", async () => {
    await fetchInstalledSkillsForAgent("agent-1");
    expect(state.calls.map((c) => c.actor.userId)).toEqual([undefined, undefined]);
  });
});
