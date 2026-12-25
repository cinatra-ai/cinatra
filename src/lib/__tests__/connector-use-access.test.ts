// cinatra#7121: one question for every caller, "may this person, or everyone in
// this area, use this connector?". The stored rule and the person are made up;
// the decision itself is the real one of the connector pages.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorUseSubject } from "@cinatra-ai/sdk-extensions";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { CanonicalConnectorAccess, ConnectorCanonicalResult } from "@/lib/connector-access-resolver";

vi.mock("server-only", () => ({}));

const ORG = "org-1";
// Not in the connectors catalog, like a provider that has no page of its own.
const PKG = "@example/provider-connector";

const state = vi.hoisted(() => ({
  stored: { status: "absent" } as unknown,
  people: {} as Record<string, object>,
  teams: {} as Record<string, string>,
  projects: {} as Record<string, { organizationId: string | null; ownerLevel: string; ownerId: string }>,
}));

vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: (orgId: string) =>
    orgId === "org-1" ? state.stored : { status: "absent" },
}));
vi.mock("@/lib/connector-access-config-host", () => ({
  connectorCatalogAccessDeclaration: () => null,
  connectorCatalogDefaultVisibility: () => "admin",
}));
vi.mock("drizzle-orm", () => ({ eq: (_column: unknown, value: unknown) => value }));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthUsers: { id: "id" },
  readTeamForOrg: async (id: string, organizationId: string) =>
    state.teams[id] === organizationId ? { id, organizationId } : null,
  readProjectOrganizationFacts: async (ids: string[]) =>
    ids.flatMap((id) => (state.projects[id] ? [{ id, ...state.projects[id] }] : [])),
  betterAuthDb: {
    select: () => ({
      from: () => ({
        where: (userId: string) => ({ limit: async () => (state.people[userId] ? [{ id: userId }] : []) }),
      }),
    }),
  },
}));
vi.mock("@/lib/auth-session", () => ({
  resolveUserContextForUserId: async (userId: string, { activeOrganizationId }: { activeOrganizationId: string }) => ({
    actorContext: {
      principalType: "HumanUser",
      principalId: userId,
      organizationId: activeOrganizationId,
      authSource: "ui",
      policyVersion: "v2",
      ...state.people[userId],
    } as ActorContext,
  }),
}));

import { mayUseConnector } from "@/lib/connector-use-access";

type Token = NonNullable<CanonicalConnectorAccess["policy"]>["runDataVisibility"][number];

function rule(tokens: Token[] | null, over: Partial<CanonicalConnectorAccess> = {}): ConnectorCanonicalResult {
  return {
    status: "found",
    access: {
      resourceId: "install-1",
      owner: { ownerLevel: "organization", ownerId: ORG, organizationId: ORG },
      policy: tokens
        ? ({
            runListVisibility: tokens,
            runDataVisibility: tokens,
            runExecuteVisibility: tokens,
            allowRunSharing: false,
          } as CanonicalConnectorAccess["policy"])
        : null,
      coOwnerUserIds: [],
      installedByUserId: null,
      accessDeclaration: { formatVersion: 1, mode: "default", scope: "admin", source: "declared" },
      ...over,
    },
  };
}

const person = (userId: string): ConnectorUseSubject => ({ kind: "person", userId });
const organization: ConnectorUseSubject = { kind: "organization" };
const team = (teamId: string): ConnectorUseSubject => ({ kind: "team", teamId });
const project = (projectId: string): ConnectorUseSubject => ({ kind: "project", projectId });
const ask = (subject: ConnectorUseSubject) => mayUseConnector({ packageName: PKG, orgId: ORG, subject });

beforeEach(() => {
  state.people = {
    member: { orgRole: "member", platformRole: "member", teamIds: ["sales"], projectIds: ["launch"] },
    admin: { orgRole: "org_admin", platformRole: "member" },
    operator: { platformRole: "platform_admin" },
    outsider: { platformRole: "member" },
  };
  const inOrg = { organizationId: ORG, ownerLevel: "user", ownerId: "member" };
  state.teams = { sales: ORG, support: ORG, launch: ORG, foreign: "org-2" };
  state.projects = { launch: inOrg, other: inOrg, sales: inOrg };
});

describe("mayUseConnector: a person", () => {
  it("a connector that starts for administrators is refused to a member, who learns who can open it", async () => {
    state.stored = rule(null);
    expect(await ask(person("member"))).toEqual({
      allowed: false,
      reason: "administrators_only",
      accessGivenBy: "organization_admin",
    });
    expect(await ask(person("admin"))).toEqual({ allowed: true });
  });

  it("an administrator's stored rule opens it to the members", async () => {
    state.stored = rule(["workspace"]);
    expect(await ask(person("member"))).toEqual({ allowed: true });
  });

  it("a rule for a team or a project admits its people and nobody else", async () => {
    for (const [open, closed] of [
      ["team:sales", "team:support"],
      ["project:launch", "project:other"],
    ] as const) {
      state.stored = rule([open]);
      expect(await ask(person("member"))).toEqual({ allowed: true });
      state.stored = rule([closed]);
      expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_open" });
    }
  });

  it("someone who is not in the organization is refused, also with a rule open to all", async () => {
    state.stored = rule(["workspace"], { owner: { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } });
    for (const userId of ["outsider", "deleted"]) {
      expect(await ask(person(userId))).toMatchObject({ allowed: false, reason: "not_a_member" });
    }
    expect(await ask(person("operator"))).toEqual({ allowed: true });
  });

  it("a connector fixed to administrators stays closed whatever is stored, and nobody can open it", async () => {
    state.stored = rule(["workspace"], {
      accessDeclaration: { formatVersion: 1, mode: "only", scope: "admin", source: "declared" },
    });
    for (const subject of [person("member"), organization, team("sales"), project("launch")]) {
      expect(await ask(subject)).toEqual({ allowed: false, reason: "administrators_only", accessGivenBy: null });
    }
    expect(await ask(person("admin"))).toEqual({ allowed: true });
  });
});

describe("mayUseConnector: everyone in an area", () => {
  it("a rule for the whole organization covers its teams and projects", async () => {
    for (const token of ["workspace", "org", `org:${ORG}`] as Token[]) {
      state.stored = rule([token]);
      for (const subject of [organization, team("sales"), project("launch")]) {
        expect(await ask(subject)).toEqual({ allowed: true });
      }
    }
  });

  it("a rule for one team or project covers only that one", async () => {
    state.stored = rule(["team:sales"]);
    expect(await ask(team("sales"))).toEqual({ allowed: true });
    for (const subject of [organization, team("support"), project("sales")]) {
      expect(await ask(subject)).toEqual({ allowed: false, reason: "not_open", accessGivenBy: "organization_admin" });
    }
    state.stored = rule(["project:launch"]);
    expect(await ask(project("launch"))).toEqual({ allowed: true });
    for (const subject of [organization, project("other"), team("launch")]) {
      expect(await ask(subject)).toMatchObject({ allowed: false, reason: "not_open" });
    }
  });

  it("a rule for administrators, one owner or another organization opens no area", async () => {
    for (const token of ["admin", "owner", "org:org-2"] as Token[]) {
      state.stored = rule([token], { installedByUserId: "member", coOwnerUserIds: ["member"] });
      for (const subject of [organization, team("sales"), project("launch")]) {
        expect((await ask(subject)).allowed).toBe(false);
      }
    }
  });
});

describe("mayUseConnector: an area of another organization", () => {
  const older = (ownerLevel: string, ownerId: string) => ({ organizationId: null, ownerLevel, ownerId });

  it("is rejected, also with a rule open to all or to that very area", async () => {
    state.projects = {
      stored: { organizationId: "org-2", ownerLevel: "organization", ownerId: ORG },
      "by-owner": older("organization", "org-2"),
      "by-team": older("team", "foreign"),
      "by-person": older("user", "member"),
    };
    for (const subject of [team("foreign"), team("deleted"), project("deleted"), ...Object.keys(state.projects).map(project)]) {
      for (const token of ["workspace", "team:foreign", "project:stored"] as Token[]) {
        state.stored = rule([token]);
        await expect(ask(subject)).rejects.toThrow("does not belong to the organization");
      }
    }
  });

  it("an older project without a stored organization counts by its owner", async () => {
    state.projects = { "by-owner": older("organization", ORG), "by-team": older("team", "sales") };
    state.stored = rule(["workspace"]);
    for (const id of Object.keys(state.projects)) expect(await ask(project(id))).toEqual({ allowed: true });
  });
});

describe("mayUseConnector: without a rule to read", () => {
  it("names the platform administrator for a connector installed for the whole system", async () => {
    state.stored = rule(null, { owner: { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } });
    expect(await ask(team("sales"))).toEqual({
      allowed: false,
      reason: "administrators_only",
      accessGivenBy: "platform_admin",
    });
  });

  it("says that a connector is not installed", async () => {
    state.stored = { status: "absent" };
    expect(await ask(person("admin"))).toMatchObject({ allowed: false, reason: "not_installed" });
  });

  it("rejects when the rule cannot be read, and never answers", async () => {
    state.stored = { status: "error" };
    for (const subject of [person("admin"), organization]) {
      await expect(ask(subject)).rejects.toThrow("could not be read");
    }
  });

  it("rejects without an organization", async () => {
    await expect(mayUseConnector({ packageName: PKG, orgId: "", subject: organization })).rejects.toThrow("orgId");
  });
});
