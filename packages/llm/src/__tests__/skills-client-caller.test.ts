/**
 * Who a model call reads skills as: with the role and the organization of the
 * person it runs for while that person is signed in on the request, and with
 * neither in every other case.
 *
 * The cases below pass before the change and with it: a run and a worker read
 * as they did.
 * red-first-pin: an agent run without a session states neither, also for an administrator
 * red-first-pin: a caller that is not a person states neither beside a session
 * red-first-pin: a person states neither beside another person's session
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: null as unknown, actors: [] as unknown[] }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => state.session,
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
}));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: (options: { actor: unknown }) => {
    state.actors.push(options.actor);
    return { installed: { get: async () => ({ body: "text" }) } };
  },
}));
vi.mock("@cinatra-ai/skills", () => ({ readSkillFileContent: async () => "" }));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: () => null,
  getLlmProviderSurface: () => null,
  requireLlmProviderSurface: () => null,
}));

import { withActorContext } from "../actor-context";
import { readSkillContent } from "../tools/skills";

type Frame = Parameters<typeof withActorContext>[0];
const signIn = (id: string, role: string) => {
  state.session = { user: { id, role }, session: { activeOrganizationId: "org-session" } };
};
const person = (over: Record<string, unknown> = {}) =>
  ({ principalType: "HumanUser", principalId: "user-admin", authSource: "ui", policyVersion: "v2", ...over }) as Frame;
const readAs = async (frame: Frame) => {
  await withActorContext(frame, () => readSkillContent("skill-1"));
  return state.actors.at(-1);
};
const NEITHER = { actorType: "model", source: "agent" };

beforeEach(() => {
  state.session = null;
  state.actors = [];
});

describe("the skills reader of a model call", () => {
  // Catches: a chat of an administrator losing the skills only administrators may read.
  it("states role and organization of the signed-in person's own frame", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ platformRole: "platform_admin", organizationId: "org-1" }))).toEqual({
      ...NEITHER,
      platformRole: "platform_admin",
      orgId: "org-1",
    });
  });

  // Catches: a run served in the person's own request losing what it reads there.
  it("takes from the person's own session what the frame leaves out", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ authSource: "a2a" }))).toEqual({
      ...NEITHER,
      platformRole: "platform_admin",
      orgId: "org-session",
    });
  });

  it("an agent run without a session states neither, also for an administrator", async () => {
    expect(await readAs(person({ authSource: "a2a", platformRole: "platform_admin", organizationId: "org-1" }))).toEqual(NEITHER);
  });

  it("a caller that is not a person states neither beside a session", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ principalType: "InternalWorker" }))).toEqual(NEITHER);
  });

  it("a person states neither beside another person's session", async () => {
    signIn("user-other", "admin");
    expect(await readAs(person({ platformRole: "member" }))).toEqual(NEITHER);
  });
});
