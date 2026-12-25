// cinatra#7121: one question for every caller, "may this person, or everyone in
// this area, use this connector?". The database rows and the person are made up;
// what is read from the rows, and the decision itself, are the real ones. The
// same rows in a real database: install-semantics-connector-substrate.integration.test.ts.
//
// The module is new and is loaded inside the tests, so the file itself loads
// without it and every test then says what is missing.
// red-first-expect: Cannot find module '/src/lib/connector-use-access'

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorUseSubject, HostConnectorAccessService } from "@cinatra-ai/sdk-extensions";
import type { ActorContext } from "@/lib/authz/actor-context";

vi.mock("server-only", () => ({}));

const ORG = "org-1";
// Not in the connectors catalog, like a provider that has no page of its own.
const PKG = "@example/provider-connector";

const state = vi.hoisted(() => ({
  installed: [] as InstalledRow[],
  // The older table: what an organization stored for a connector without a record of its own.
  older: null as string | null,
  shipped: null as { scope: string } | null,
  statements: [] as string[],
  databaseDown: false,
  whilePersonIsRead: () => {},
  people: {} as Record<string, object>,
  teams: {} as Record<string, string>,
  projects: {} as Record<string, { organizationId: string | null; ownerLevel: string; ownerId: string }>,
}));

vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "test",
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Array<{ text: string; values: string[] }> }) =>
    queries.map(({ text, values }) => {
      if (state.databaseDown) throw new Error("the database does not answer");
      state.statements.push(text);
      if (text.includes('"connector_access_policy"')) {
        return { rows: state.older ? [{ visibility: state.older, created_at: "", updated_at: "" }] : [] };
      }
      const [packageName, orgId] = values;
      return {
        rows: state.installed.filter(
          (row) => row.package_name === packageName && [orgId, null].includes(row.organization_id),
        ),
      };
    }),
}));
vi.mock("@/lib/connector-access-config-host", () => ({
  connectorCatalogAccessDeclaration: () => state.shipped,
  connectorCatalogDefaultVisibility: () => (state.shipped?.scope === "workspace" ? "workspace" : "admin"),
}));
vi.mock("drizzle-orm", () => ({ eq: (table: string, id: string) => ({ table, id }) }));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthUsers: { id: "user" },
  betterAuthOrganizations: { id: "organization" },
  readTeamForOrg: async (id: string, organizationId: string) =>
    state.teams[id] === organizationId ? { id, organizationId } : null,
  readProjectOrganizationFacts: async (ids: string[]) =>
    ids.flatMap((id) => (state.projects[id] ? [{ id, ...state.projects[id] }] : [])),
  betterAuthDb: {
    select: () => ({
      from: () => ({
        where: ({ table, id }: { table: string; id: string }) => ({
          limit: async () => ((table === "user" ? id in state.people : id === "org-1") ? [{ id }] : []),
        }),
      }),
    }),
  },
}));
vi.mock("@/lib/auth-session", () => ({
  resolveUserContextForUserId: async (userId: string, { activeOrganizationId }: { activeOrganizationId: string }) => {
    state.whilePersonIsRead();
    return {
      actorContext: {
        principalType: "HumanUser",
        principalId: userId,
        organizationId: activeOrganizationId,
        authSource: "ui",
        policyVersion: "v2",
        ...state.people[userId],
      } as ActorContext,
    };
  },
}));

const mayUseConnector: HostConnectorAccessService["mayUseConnector"] = async (question) =>
  (await import("../connector-use-access")).mayUseConnector(question);

type InstalledRow = {
  id: string;
  package_name: string;
  owner_level: string;
  owner_id: string | null;
  organization_id: string | null;
  access_declaration: unknown;
  status: string;
  has_policy: boolean;
  policy: unknown;
  installed_by_user_id: string | null;
  co_owner_user_ids: string[];
};

const declaration = (mode: string, scope: string) => ({ formatVersion: 1, mode, scope, source: "declared" });
const WORKSPACE = { owner_level: "workspace", owner_id: "__platform__", organization_id: null };
// The record that the boot step writes for a connector that ships with the image.
const SHIPPED = { owner_level: "platform", owner_id: "__platform__", organization_id: null };

/** One installed record; without tokens no access rule is stored for it. */
function rule(tokens: string[] | null, over: Partial<InstalledRow> = {}): InstalledRow[] {
  return [
    {
      id: "install-1",
      package_name: PKG,
      owner_level: "organization",
      owner_id: ORG,
      organization_id: ORG,
      access_declaration: declaration("default", "admin"),
      status: "active",
      has_policy: tokens !== null,
      policy: tokens && {
        runListVisibility: tokens,
        runDataVisibility: tokens,
        runExecuteVisibility: tokens,
        allowRunSharing: false,
      },
      installed_by_user_id: null,
      co_owner_user_ids: [],
      ...over,
    },
  ];
}

const person = (userId: string): ConnectorUseSubject => ({ kind: "person", userId });
const organization: ConnectorUseSubject = { kind: "organization" };
const team = (teamId: string): ConnectorUseSubject => ({ kind: "team", teamId });
const project = (projectId: string): ConnectorUseSubject => ({ kind: "project", projectId });
const ask = (subject: ConnectorUseSubject) => mayUseConnector({ packageName: PKG, orgId: ORG, subject });

beforeEach(() => {
  Object.assign(state, { installed: [], older: null, shipped: null, statements: [], databaseDown: false });
  state.whilePersonIsRead = () => {};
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
    state.installed = rule(null);
    expect(await ask(person("member"))).toEqual({
      allowed: false,
      reason: "administrators_only",
      accessGivenBy: "organization_admin",
    });
    expect(await ask(person("admin"))).toEqual({ allowed: true });
  });

  it("an administrator's stored rule opens it to the members", async () => {
    state.installed = rule(["workspace"]);
    expect(await ask(person("member"))).toEqual({ allowed: true });
  });

  it("a rule for a team or a project admits its people and nobody else", async () => {
    for (const [open, closed] of [
      ["team:sales", "team:support"],
      ["project:launch", "project:other"],
    ] as const) {
      state.installed = rule([open]);
      expect(await ask(person("member"))).toEqual({ allowed: true });
      state.installed = rule([closed]);
      expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_open" });
    }
  });

  it("someone who is not in the organization is refused, also with a rule open to all", async () => {
    state.installed = rule(["workspace"], WORKSPACE);
    for (const userId of ["outsider", "deleted"]) {
      expect(await ask(person(userId))).toMatchObject({ allowed: false, reason: "not_a_member" });
    }
    expect(await ask(person("operator"))).toEqual({ allowed: true });
  });

  it("a connector fixed to administrators stays closed whatever is stored, and nobody can open it", async () => {
    state.installed = rule(["workspace"], { access_declaration: declaration("only", "admin") });
    for (const subject of [person("member"), organization, team("sales"), project("launch")]) {
      expect(await ask(subject)).toEqual({ allowed: false, reason: "administrators_only", accessGivenBy: null });
    }
    expect(await ask(person("admin"))).toEqual({ allowed: true });
  });
});

describe("mayUseConnector: everyone in an area", () => {
  it("a rule for the whole organization covers its teams and projects", async () => {
    for (const token of ["workspace", "org", `org:${ORG}`]) {
      state.installed = rule([token]);
      for (const subject of [organization, team("sales"), project("launch")]) {
        expect(await ask(subject)).toEqual({ allowed: true });
      }
    }
  });

  it("a rule for one team or project covers only that one", async () => {
    state.installed = rule(["team:sales"]);
    expect(await ask(team("sales"))).toEqual({ allowed: true });
    for (const subject of [organization, team("support"), project("sales")]) {
      expect(await ask(subject)).toEqual({ allowed: false, reason: "not_open", accessGivenBy: "organization_admin" });
    }
    state.installed = rule(["project:launch"]);
    expect(await ask(project("launch"))).toEqual({ allowed: true });
    for (const subject of [organization, project("other"), team("launch")]) {
      expect(await ask(subject)).toMatchObject({ allowed: false, reason: "not_open" });
    }
  });

  it("a rule for administrators, one owner or another organization opens no area", async () => {
    for (const token of ["admin", "owner", "org:org-2"]) {
      state.installed = rule([token], { installed_by_user_id: "member", co_owner_user_ids: ["member"] });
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
      for (const token of ["workspace", "team:foreign", "project:stored"]) {
        state.installed = rule([token]);
        await expect(ask(subject)).rejects.toThrow("does not belong to the organization");
      }
    }
  });

  it("an older project without a stored organization counts by its owner", async () => {
    state.projects = { "by-owner": older("organization", ORG), "by-team": older("team", "sales") };
    state.installed = rule(["workspace"]);
    for (const id of Object.keys(state.projects)) expect(await ask(project(id))).toEqual({ allowed: true });
  });
});

describe("mayUseConnector: without a rule to read", () => {
  it("names the platform administrator for a connector installed for the whole system", async () => {
    state.installed = rule(null, WORKSPACE);
    expect(await ask(team("sales"))).toEqual({
      allowed: false,
      reason: "administrators_only",
      accessGivenBy: "platform_admin",
    });
  });

  it("says that a connector is not installed", async () => {
    state.installed = [];
    expect(await ask(person("admin"))).toMatchObject({ allowed: false, reason: "not_installed" });
  });

  it("rejects when the rule cannot be read, and never answers", async () => {
    state.databaseDown = true;
    for (const subject of [person("admin"), organization]) {
      await expect(ask(subject)).rejects.toThrow("could not be read");
    }
  });

  it("rejects a stored rule that is not one, and does not take it for no rule", async () => {
    const everyone = declaration("default", "workspace");
    state.installed = rule(null, { access_declaration: everyone });
    expect(await ask(person("member"))).toEqual({ allowed: true });
    for (const policy of [{ runDataVisibility: ["admin"] }, { runDataVisibility: "nobody" }, {}, [], null, "no json"]) {
      for (const over of [{}, SHIPPED]) {
        state.installed = rule(null, { ...over, access_declaration: everyone, has_policy: true, policy });
        for (const subject of [person("member"), person("admin"), organization]) {
          await expect(ask(subject)).rejects.toThrow("could not be read");
        }
      }
    }
  });

  it("rejects an organization that is not known, also with a connector open to all", async () => {
    state.installed = rule(["workspace"], WORKSPACE);
    for (const subject of [organization, person("operator"), team("sales")]) {
      await expect(mayUseConnector({ packageName: PKG, orgId: "org-unknown", subject })).rejects.toThrow(
        "the organization is not known",
      );
    }
  });

  it("rejects without an organization", async () => {
    await expect(mayUseConnector({ packageName: PKG, orgId: "", subject: organization })).rejects.toThrow("orgId");
  });
});

describe("mayUseConnector: only a live record counts", () => {
  const everybody = [person("member"), person("admin"), person("operator"), organization, team("sales"), project("launch")];

  it("a removed connector is not installed, whoever asks and whatever rule it left", async () => {
    for (const over of [{}, WORKSPACE, SHIPPED]) {
      state.installed = rule(["workspace"], over);
      expect(await ask(organization)).toEqual({ allowed: true });
      state.installed = rule(["workspace"], { ...over, status: "archived" });
      state.older = "workspace";
      state.shipped = declaration("default", "workspace");
      for (const subject of everybody) {
        expect(await ask(subject)).toMatchObject({ allowed: false, reason: "not_installed" });
      }
      Object.assign(state, { older: null, shipped: null });
    }
  });

  it("a locked record is live, and a live record is not hidden by a removed one", async () => {
    state.installed = rule(["workspace"], { status: "locked" });
    expect(await ask(organization)).toEqual({ allowed: true });
    state.installed = [...rule(["admin"], { ...WORKSPACE, status: "archived" }), ...rule(["workspace"])];
    expect(await ask(organization)).toEqual({ allowed: true });
    state.installed = [...rule(["workspace"], { status: "archived" }), ...rule(["admin"], WORKSPACE)];
    expect(await ask(organization)).toMatchObject({ allowed: false, reason: "administrators_only" });
  });

  it("what an organization removed does not come back through the copy in the image", async () => {
    state.installed = [...rule(["workspace"], { status: "archived" }), ...rule(null, SHIPPED)];
    state.shipped = declaration("default", "workspace");
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_installed" });
  });

  it("the record that was read decides, also when it disappears before the person is read", async () => {
    state.shipped = declaration("default", "workspace");
    state.whilePersonIsRead = () => {
      state.installed = [];
    };
    state.installed = rule(["admin"]);
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "administrators_only" });
    expect(state.statements).toHaveLength(1);
  });
});

describe("mayUseConnector: a connector that ships with the image", () => {
  const subjects = [person("member"), organization, team("sales"), project("launch")];

  it("follows its declaration, with the record of the boot step and without any record", async () => {
    for (const recorded of [true, false]) {
      const ship = (mode: string, scope: string) => {
        state.shipped = declaration(mode, scope);
        state.installed = recorded ? rule(null, { ...SHIPPED, access_declaration: state.shipped }) : [];
      };
      ship("default", "workspace");
      for (const subject of subjects) expect(await ask(subject)).toEqual({ allowed: true });
      expect(await ask(person("outsider"))).toMatchObject({ allowed: false, reason: "not_a_member" });
      ship("default", "admin");
      state.older = "workspace"; // the older table opens nothing
      for (const subject of subjects) {
        expect(await ask(subject)).toEqual({
          allowed: false,
          reason: "administrators_only",
          accessGivenBy: "platform_admin",
        });
      }
      ship("only", "admin");
      for (const subject of subjects) {
        expect(await ask(subject)).toEqual({ allowed: false, reason: "administrators_only", accessGivenBy: null });
      }
      expect(await ask(person("admin"))).toEqual({ allowed: true });
      state.older = null;
    }
  });

  it("stays with the administrators when the organization stored that, also beside a wider rule", async () => {
    state.shipped = declaration("default", "workspace");
    state.older = "admin";
    for (const installed of [[], rule(null, SHIPPED), rule(["workspace"], SHIPPED)]) {
      state.installed = installed;
      for (const subject of subjects) {
        expect(await ask(subject)).toMatchObject({ allowed: false, reason: "administrators_only" });
      }
      expect(await ask(person("admin"))).toEqual({ allowed: true });
    }
  });

  it("obeys a rule stored for its record", async () => {
    state.shipped = declaration("default", "workspace");
    state.installed = rule(["admin"], { ...SHIPPED, access_declaration: state.shipped });
    for (const subject of subjects) {
      expect(await ask(subject)).toMatchObject({ allowed: false, reason: "administrators_only" });
    }
  });
});
