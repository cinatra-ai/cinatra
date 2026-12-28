/**
 * A model call states a platform role, an organization and its person when its
 * human caller is signed in on the request, the last two only for a member.
 *
 * red-first-pin: an agent run without a session states no role, also for an administrator
 * red-first-pin: a caller that is not a person states no role beside a session
 * red-first-pin: a person states no role beside another person's session
 * red-first-pin: states no organization the person is not a member of
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: null as unknown, actors: [] as unknown[], members: [] as string[] }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => state.session,
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
}));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthPool: {
    query: async (_sql: string, [org, user]: string[]) => ({
      rows: state.members.includes(`${user}/${org}`) ? [{ one: 1 }] : [],
    }),
  },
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
const MODEL = { actorType: "model", source: "agent" };

beforeEach(() => {
  state.session = null;
  state.actors = [];
  state.members = ["user-admin/org-1", "user-admin/org-session"];
});

describe("the skills reader of a model call", () => {
  // Catches: a chat of an administrator losing the skills only administrators may read.
  it("states the role and the organization of the signed-in person's own frame", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ platformRole: "platform_admin", organizationId: "org-1" }))).toEqual({
      ...MODEL,
      platformRole: "platform_admin",
      orgId: "org-1",
      userId: "user-admin",
    });
  });

  // Catches: a run served in the person's own request losing what it reads there.
  it("uses the person's own session when the frame omits role and organization", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ authSource: "a2a" }))).toEqual({
      ...MODEL,
      platformRole: "platform_admin",
      orgId: "org-session",
      userId: "user-admin",
    });
  });

  // Catches: a person who has left an organization still reading what is shared with it.
  it("states no organization the person is not a member of", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ organizationId: "org-left" }))).toEqual({ ...MODEL, platformRole: "platform_admin" });
  });

  it("an agent run without a session states no role, also for an administrator", async () => {
    expect(await readAs(person({ authSource: "a2a", platformRole: "platform_admin", organizationId: "org-1" }))).toEqual(MODEL);
  });

  it("a caller that is not a person states no role beside a session", async () => {
    signIn("user-admin", "admin");
    expect(await readAs(person({ principalType: "InternalWorker" }))).toEqual(MODEL);
  });

  it("a person states no role beside another person's session", async () => {
    signIn("user-other", "admin");
    expect(await readAs(person({ platformRole: "member" }))).toEqual(MODEL);
  });
});
