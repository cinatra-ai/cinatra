/**
 * A chat turn delivers a skill that is shared with an organization, a team, a
 * project or the workspace to its members, and to nobody else. The tool assembly, the delivery and the skills
 * tool behind it are the real ones; the stores below them are made up.
 *
 * red-first-pin: a member's turn gets the skill
 * red-first-pin: a turn in another organization does not get it
 * red-first-pin: a member's turn does not get a skill of another team
 * red-first-pin: a member's turn does not get a skill of another project
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { InjectionResolverPorts } from "@cinatra-ai/skills/injection";
import type { ActorContext } from "@/lib/authz/actor-context";

const SKILL = "@sample/tools:house-style";
const state = vi.hoisted(() => ({ session: null as unknown, members: [] as string[], skill: { level: "organization", scope: "studio" as string | null } }));

// Loaded at the call: the skills tool behind it reaches this package again.
vi.mock("@cinatra-ai/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/llm")>()),
  deliverInjectedSkillsInline: async (input: never) =>
    (await import("../../../../packages/llm/src/tools/skills")).deliverInjectedSkillsInline(input),
}));
vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("@/lib/llm-provider-surfaces", () => ({ declaredSkillDeliveryTransport: () => ({ kind: "none" }) }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => state.session,
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: async (user: string, org: string) =>
    user === "bea" && org === "studio"
      ? { teamIds: ["art"], projectGrants: [{ projectId: "mural", effectiveRole: "read", accessSource: "user" }] }
      : { teamIds: [], projectGrants: [] },
}));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthPool: {
    query: async (_sql: string, [org, user]: string[]) => ({
      rows: state.members.includes(`${user}/${org}`) ? [{ one: 1 }] : [],
    }),
  },
  lookupUserIsPlatformAdmin: async () => false,
  readTeamsForUser: async (user: string, org: string) => (user === "bea" && org === "studio" ? [{ id: "art", name: "Art" }] : []),
  readProjectGrantsForUser: async (user: string, org: string) =>
    user === "bea" && org === "studio" ? [{ projectId: "mural", effectiveRole: "read", accessSource: "user" }] : [],
}));
vi.mock("@/lib/database", () => ({
  readSkillActiveRevisionFromDatabase: () => null,
  readSkillRevisionContentForRollback: () => null,
  readSkillLifecycleStates: () => ({ ok: true, states: new Map([[SKILL, "active"]]) }),
}));
vi.mock("@cinatra-ai/skills", () => ({ readSkillFileContent: async () => "" }));
vi.mock("../../../../packages/skills/src/skills-registry", () => ({
  getInstalledSkillById: async (id: string) => ({
    id,
    name: "House style",
    slug: "house-style",
    description: "How we write",
    ...state.skill,
    content: "Write short sentences.",
  }),
  parseFrontmatter: (body: string) => ({ body }),
}));
vi.mock("../../../../packages/skills/src/skills-store", () => ({ resolveEffectiveSkillAccessPolicy: () => null }));
vi.mock("../../../../packages/skills/src/skill-packages", () => ({ readSkillsCatalogSnapshot: async () => ({}) }));
vi.mock("../../../../packages/skills/src/extension-skill-resolver", () => ({ isWidgetChatSkillId: async () => false }));
vi.mock("../../../../packages/skills/src/personal-skills", () => ({}));
vi.mock("../../../../packages/skills/src/recommendation/recommend.server", () => ({}));
vi.mock("../../../../packages/skills/src/llm-matching", () => ({}));
vi.mock("../../../../packages/skills/src/llm-matching/event-hooks", () => ({}));
vi.mock("@/lib/agents-store", () => ({}));
vi.mock("@/lib/background-jobs", () => ({}));

import { assembleAssistantTurnTools } from "../turn-tool-assembly";

async function skillTextOfTurn(organizationId: string): Promise<string> {
  state.session = { user: { id: "bea" }, session: { activeOrganizationId: organizationId } };
  const run = assembleAssistantTurnTools({
    provider: "gemini",
    defaultModel: "sample-model",
    skillIds: [SKILL],
    allowedTools: [],
    assistantAgentId: "@sample/assistant",
    userId: "bea",
    actorContext: {
      principalType: "HumanUser",
      principalId: "bea",
      organizationId,
      authSource: "ui",
      policyVersion: "v2",
    } as ActorContext,
    sessionId: "thread",
    injectionPorts: {
      authorizeAssistantSession: async () => ({ ok: true, runOwnerUserId: "bea" }),
      resolveAssistantRequiredSkills: async () => [{ skillId: SKILL }],
      resolveAssistantAssignedSkills: async () => [],
    } as unknown as InjectionResolverPorts,
  });
  await run.next();
  const { value } = await run.next({ kind: "skills_registered" });
  if (!value || value.kind !== "assembled") throw new Error("the turn was not assembled");
  return value.skillSystemContext;
}

beforeEach(() => {
  state.members = ["bea/studio", "bea/office"];
  state.skill = { level: "organization", scope: "studio" };
});

it("a member's turn gets the skill", async () => {
  expect(await skillTextOfTurn("studio")).toContain("Write short sentences.");
});

it("a turn in another organization does not get it", async () => {
  expect(await skillTextOfTurn("office")).not.toContain("Write short sentences.");
});

it("a person who has left the organization does not get it", async () => {
  state.members = [];
  expect(await skillTextOfTurn("studio")).not.toContain("Write short sentences.");
});

it.each([
  ["their team", "team", "art"],
  ["their project", "project", "mural"],
  ["the workspace", "workspace", null],
])("a member's turn gets a skill of %s", async (_label, level, scope) => {
  state.skill = { level, scope };
  expect(await skillTextOfTurn("studio")).toContain("Write short sentences.");
});

it.each([
  ["team", "music"],
  ["project", "statue"],
])("a member's turn does not get a skill of another %s", async (level, scope) => {
  state.skill = { level, scope };
  expect(await skillTextOfTurn("studio")).not.toContain("Write short sentences.");
});
