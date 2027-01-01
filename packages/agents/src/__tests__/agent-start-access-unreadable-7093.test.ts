/**
 * cinatra#7093: a start is allowed, refused, or who may start the agent could not be read. The third
 * outcome is no permission and no refusal: nothing is started, nothing is recorded as denied, and the
 * same start is answered once the read works again.
 *
 * Real: the start check, the reader of a person's standing, the project access reader, the row reader
 * of the agent and the access decision. Doubles: the rows of the agent, the memberships, the install
 * records and the database driver. All people are made up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
const facts = vi.hoisted(() => ({
  setting: "" as string | null,
  creatorId: "creator",
  bound: [] as string[],
  down: new Set<string>(),
}));
const audit = vi.hoisted(() => vi.fn());

const read = <T,>(fact: string, value: T): T => {
  if (facts.down.has(fact)) throw new Error(`${fact}: connection lost`);
  return value;
};

vi.mock("server-only", () => ({}));
vi.mock("pg", () => {
  class Pool {
    on() {}
    async query() {
      return { rows: read("project binding", facts.bound.map((id) => ({ project_id: id, visibility: "visible" }))) };
    }
  }
  return { Pool, default: { Pool } };
});
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async (_org: string, id: string) => read("role", id === "guest" ? undefined : "member"),
  resolveActorGrantsForUserInOrg: async (id: string) =>
    read("memberships", {
      ...(id === "guest" ? {} : { orgRole: "member" }),
      teamIds: id === "teammate" ? ["blue"] : [],
      projectGrants: id === "project writer" ? [{ projectId: "shared", effectiveRole: "write", accessSource: "user" }] : [],
    }),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdminStrict: async (id: string) => read("administrator", id === "administrator"),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionInstalledBy: async () => read("installer", "installer"),
  readExtensionCoOwners: async () => read("co-owners", [{ userId: "co-owner" }]),
}));
vi.mock("@/lib/authz", async (original) => ({ ...(await original<object>()), logAuditEvent: audit }));
vi.mock("../store", async () => {
  const { deserializeTemplate } = await import("../store-template-versions");
  return {
    readAgentTemplateById: async (id: string) =>
      read("agent", deserializeTemplate({
        id, orgId: ORG, ownerLevel: "organization", ownerId: ORG, creatorId: facts.creatorId, name: "Agent",
        compiledPlan: "[]", inputSchema: "{}", approvalPolicy: "{}", agentAuthPolicy: facts.setting,
      } as never)),
  };
});

import { assertAgentStartAllowed } from "../agent-start-access";

const setting = (...who: string[]) => JSON.stringify({
  runListVisibility: who, runDataVisibility: who, runExecuteVisibility: who, allowRunSharing: false,
});
const start = (userId: string) => assertAgentStartAllowed({ templateId: "agent-1", orgId: ORG, userId });
const outcome = (userId: string) => start(userId).then(() => "allowed", (err: { code?: string }) => err.code ?? String(err));

const UNREADABLE = "AGENT_START_ACCESS_UNREADABLE";
const REFUSED = "AGENT_TEMPLATE_SCOPE_DENIED";

beforeEach(() => {
  audit.mockReset();
  facts.down.clear();
  Object.assign(facts, { setting: setting("owner"), creatorId: "creator", bound: ["shared"] });
});

/** Each person is admitted by one fact, and that fact is the one that cannot be read. */
describe.each([
  { fact: "installer", person: "installer", who: "owner" },
  { fact: "co-owners", person: "co-owner", who: "owner" },
  { fact: "memberships", person: "teammate", who: "team:blue" },
  { fact: "project binding", person: "project writer", who: "owner" },
  { fact: "administrator", person: "administrator", who: "owner" },
  { fact: "agent", person: "creator", who: "owner" },
])("the $fact cannot be read", ({ fact, person, who }) => {
  it("is no refusal, and the person starts once it can be read", async () => {
    facts.setting = setting(who);
    facts.down.add(fact);
    expect(await outcome(person)).toBe(UNREADABLE);
    expect(audit).not.toHaveBeenCalled();
    facts.down.clear();
    expect(await outcome(person)).toBe("allowed");
    expect(audit).not.toHaveBeenCalled();
  });
});

it.each(["installer", "co-owners", "memberships", "administrator"])(
  "is no permission either: the setting admits everyone and the %s cannot be read",
  async (fact) => {
    facts.setting = setting("workspace");
    expect(await outcome("stranger")).toBe("allowed");
    facts.down.add(fact);
    expect(await outcome("stranger")).toBe(UNREADABLE);
  },
);

it("is no answer either when the role of a person who has none cannot be read once more", async () => {
  facts.setting = setting("workspace");
  expect(await outcome("guest")).toBe("allowed");
  facts.down.add("role");
  expect(await outcome("guest")).toBe(UNREADABLE);
  expect(audit).not.toHaveBeenCalled();
});

// red-first-pin: refuses a person when every fact was read and none admits the person
it("refuses a person when every fact was read and none admits the person", async () => {
  expect(await outcome("stranger")).toBe(REFUSED);
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ decision: "denied", actorPrincipalId: "stranger" }));
});

describe("the stored setting", () => {
  it.each(["{", "null", "", '{"runExecuteVisibility":["owner"]', '{"runExecuteVisibility":"nobody we know"}'])(
    "%j cannot be read, so nobody starts the agent and nobody is refused",
    async (stored) => {
      facts.setting = stored;
      for (const person of ["creator", "stranger"]) expect(await outcome(person)).toBe(UNREADABLE);
      expect(audit).not.toHaveBeenCalled();
      facts.setting = setting("owner");
      expect([await outcome("creator"), await outcome("stranger")]).toEqual(["allowed", REFUSED]);
    },
  );

  // red-first-pin: is absent: the install scope alone decides
  it("is absent: the install scope alone decides", async () => {
    facts.setting = null;
    expect(await outcome("stranger")).toBe("allowed");
  });
});

it("says that it could not be read, without the words of the database", async () => {
  facts.down.add("memberships");
  await expect(start("teammate")).rejects.toThrow("Who may start this agent could not be read. Nothing was started. Try again.");
});
