// cinatra#7121: one question for every caller, "may this person, or everyone in
// this area, use this connector?". The database rows are made up; what is read
// from them, the person who comes out, and the decision itself are the real ones.
// The same question on real rows: install-semantics-connector-use.integration.test.ts.
//
// The module is new and is loaded inside the tests, so the file itself loads
// without it and every test then says what is missing.
// red-first-expect: Cannot find module '/src/lib/connector-use-access'

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorUseSubject, HostConnectorAccessService } from "@cinatra-ai/sdk-extensions";

vi.mock("server-only", () => ({}));

const ORG = "org-1";
// Not in the connectors catalog, like a provider that has no page of its own.
const PKG = "@example/provider-connector";

const state = vi.hoisted(() => ({
  installed: [] as InstalledRow[],
  // The older table: what an organization stored for a connector without a record of its own.
  older: null as string | null,
  // What the image ships for the connector, as the file of the package states it.
  shipped: null as unknown,
  statements: [] as string[],
  databaseDown: false,
  whilePersonIsRead: () => {},
  users: {} as Record<string, { role: string | null; teams: string[]; projects: string[] }>,
  members: [] as Array<{ userId: string; organizationId: string; role: string }>,
  teams: {} as Record<string, string>,
  projects: {} as Record<string, { organizationId: string | null; ownerLevel: string; ownerId: string }>,
}));

vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "test",
}));
vi.mock("@/lib/postgres-async", () => ({
  runPostgresQueriesAsync: async ({ queries }: { queries: Array<{ text: string; values: string[] }> }) =>
    queries.map(({ text, values: [packageName, orgId] }) => {
      if (state.databaseDown) throw new Error("the database does not answer");
      state.statements.push(text);
      if (text.includes('"connector_access_policy"')) return { rows: state.older ? [{ visibility: state.older }] : [] };
      return {
        rows: state.installed.filter(
          (row) => row.package_name === packageName && [orgId, null].includes(row.organization_id),
        ),
      };
    }),
}));
// Not used by the question itself; the module of the pages loads it.
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: vi.fn() }));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {
    get "@example/provider-connector"() {
      return state.shipped === null ? undefined : { kind: "connector", accessConfig: state.shipped };
    },
  },
}));
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", () => ({ getConnectorDescriptorByPackageId: vi.fn() }));
// A lookup that React keeps for a page render answers the same all through it.
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cache: (lookup: (...args: unknown[]) => unknown) => {
    const kept = new Map<string, unknown>();
    return (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (!kept.has(key)) kept.set(key, lookup(...args));
      return kept.get(key);
    };
  },
}));
vi.mock("drizzle-orm", () => ({
  eq: (column: string, value: string) => [[column, value]],
  and: (...conditions: string[][][]) => conditions.flat(),
}));
vi.mock("@/lib/better-auth-db", () => {
  type Conditions = Array<[string, string]>;
  type Values = Record<string, unknown>;
  const matches = (row: Values, conditions: Conditions) =>
    conditions.every(([column, value]) => row[column] === (value in row ? row[value] : value));
  return {
    betterAuthUsers: { id: "user.id", role: "user.role" },
    betterAuthMembers: { userId: "member.userId", organizationId: "member.organizationId", role: "member.role" },
    betterAuthOrganizations: { id: "organization.id" },
    readTeamForOrg: async (id: string, organizationId: string) =>
      state.teams[id] === organizationId ? { id, organizationId } : null,
    readProjectOrganizationFacts: async (ids: string[]) =>
      ids.flatMap((id) => (state.projects[id] ? [{ id, ...state.projects[id] }] : [])),
    readTeamsForUser: async (userId: string, orgId: string) =>
      state.users[userId].teams.filter((id) => state.teams[id] === orgId).map((id) => ({ id, name: id })),
    readProjectGrantsForUser: async (userId: string) =>
      state.users[userId].projects.map((projectId) => ({ projectId, effectiveRole: "read", accessSource: "user" })),
    betterAuthDb: {
      select: (columns: Record<string, string>) => ({
        from: (table: { id: string }) => {
          const people = table.id === "user.id";
          let rows: Values[] = people
            ? Object.entries(state.users).map(([id, { role }]) => ({ "user.id": id, "user.role": role }))
            : [{ "organization.id": "org-1" }, { "organization.id": "org-2" }];
          const chain = {
            leftJoin: (_table: unknown, on: Conditions) => {
              rows = rows.flatMap((row) => {
                const joined = state.members
                  .map((m) => ({
                    ...row,
                    "member.userId": m.userId,
                    "member.organizationId": m.organizationId,
                    "member.role": m.role,
                  }))
                  .filter((candidate) => matches(candidate, on));
                return joined.length > 0 ? joined : [row];
              });
              return chain;
            },
            where: (conditions: Conditions) => ({
              limit: async (count: number) => {
                if (people) state.whilePersonIsRead();
                return rows
                  .filter((row) => matches(row, conditions))
                  .slice(0, count)
                  .map((row) =>
                    Object.fromEntries(Object.entries(columns).map(([name, column]) => [name, row[column] ?? null])),
                  );
              },
            }),
          };
          return chain;
        },
      }),
    },
  };
});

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
  is_default: boolean;
  has_policy: boolean;
  policy: unknown;
  installed_by_user_id: string | null;
  co_owner_user_ids: string[];
};

const declaration = (mode: string, scope: string) => ({ formatVersion: 1, mode, scope, source: "declared" });
const ships = (mode: string, scope: string) => ({ formatVersion: 1, access: { scope: { [mode]: scope } } });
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
      is_default: true,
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
  const nobody = { role: null, teams: [], projects: [] };
  state.users = {
    member: { ...nobody, teams: ["sales", "foreign"], projects: ["launch"] },
    admin: nobody,
    owner: nobody,
    operator: { ...nobody, role: "user,admin" },
    outsider: nobody,
    former: nobody,
  };
  state.members = [
    { userId: "member", organizationId: ORG, role: "member" },
    { userId: "admin", organizationId: ORG, role: "admin" },
    { userId: "owner", organizationId: ORG, role: "owner" },
    // A user of the installation who belongs to another organization only.
    { userId: "outsider", organizationId: "org-2", role: "owner" },
  ];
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
    for (const userId of ["outsider", "former", "deleted"]) {
      expect(await ask(person(userId))).toMatchObject({ allowed: false, reason: "not_a_member" });
    }
    expect(await ask(person("operator"))).toEqual({ allowed: true });
  });

  it("someone who leaves the organization, or its administration, between two questions is refused at the second", async () => {
    state.installed = rule(["workspace"]);
    expect(await ask(person("member"))).toEqual({ allowed: true });
    state.members = state.members.filter(({ userId }) => userId !== "member");
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_a_member" });

    state.installed = rule(["admin"]);
    for (const userId of ["admin", "owner"]) {
      expect(await ask(person(userId))).toEqual({ allowed: true });
      state.members = state.members.map((m) => (m.userId === userId ? { ...m, role: "member" } : m));
      expect(await ask(person(userId))).toMatchObject({ allowed: false, reason: "administrators_only" });
    }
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
    const text = JSON.stringify(rule(["workspace"])[0].policy);
    for (const policy of [{ runDataVisibility: ["admin"] }, { runDataVisibility: "nobody" }, {}, [], null, "no json", text]) {
      for (const over of [{}, SHIPPED]) {
        state.installed = rule(null, { ...over, access_declaration: everyone, has_policy: true, policy });
        for (const subject of [person("member"), person("admin"), organization]) {
          await expect(ask(subject)).rejects.toThrow("could not be read");
        }
      }
    }
  });

  it("rejects when the declaration in the image is not one, and does not take it for none", async () => {
    for (const shipped of [ships("only", "nobody"), { access: "admin" }, "admin", {}]) {
      state.shipped = shipped;
      for (const installed of [[], rule(["workspace"]), rule(["workspace"], SHIPPED)]) {
        state.installed = installed;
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
      state.shipped = ships("default", "workspace");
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
    state.shipped = ships("default", "workspace");
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "not_installed" });
  });

  it("the record that was read decides, also when it disappears before the person is read", async () => {
    state.shipped = ships("default", "workspace");
    state.whilePersonIsRead = () => {
      state.installed = [];
    };
    state.installed = rule(["admin"]);
    expect(await ask(person("member"))).toMatchObject({ allowed: false, reason: "administrators_only" });
    expect(state.statements.filter((text) => text.includes('"installed_extension"'))).toHaveLength(1);
  });
});

// A second version of a connector is installed beside the default one. It has its
// own declaration, and no access rule is stored for it.
describe("mayUseConnector: two live versions of one connector", () => {
  const OPEN = { id: "install-2", is_default: false, access_declaration: declaration("default", "workspace") };
  const inBothOrders = async (rows: InstalledRow[], check: () => Promise<void>) => {
    for (const installed of [rows, [...rows].reverse()]) {
      state.installed = installed;
      await check();
    }
  };

  it("the default one answers, whichever row comes first", async () => {
    for (const over of [{}, WORKSPACE, SHIPPED]) {
      await inBothOrders([...rule(["team:support"], over), ...rule(null, { ...over, ...OPEN })], async () => {
        for (const subject of [person("member"), organization, team("sales"), project("launch")]) {
          expect(await ask(subject)).toMatchObject({ allowed: false, reason: "not_open" });
        }
        expect(await ask(team("support"))).toEqual({ allowed: true });
      });
      await inBothOrders([...rule(["workspace"], over), ...rule(["admin"], { ...over, is_default: false })], async () => {
        expect(await ask(person("member"))).toEqual({ allowed: true });
      });
    }
  });

  it("without exactly one default, each of them must admit", async () => {
    for (const is_default of [true, false]) {
      await inBothOrders([...rule(["team:sales"], { is_default }), ...rule(null, { ...OPEN, is_default })], async () => {
        expect(await ask(organization)).toMatchObject({ allowed: false, reason: "not_open" });
        for (const subject of [team("sales"), person("member")]) expect(await ask(subject)).toEqual({ allowed: true });
      });
      await inBothOrders([...rule(["admin"], { is_default }), ...rule(null, { ...OPEN, is_default })], async () => {
        for (const subject of [team("sales"), person("member")]) {
          expect(await ask(subject)).toMatchObject({ allowed: false, reason: "administrators_only" });
        }
        expect(await ask(person("admin"))).toEqual({ allowed: true });
      });
    }
  });

  it("a removed version does not count", async () => {
    await inBothOrders([...rule(["admin"], { ...OPEN, status: "archived" }), ...rule(["workspace"])], async () => {
      expect(await ask(organization)).toEqual({ allowed: true });
    });
  });
});

describe("mayUseConnector: a connector that ships with the image", () => {
  const subjects = [person("member"), organization, team("sales"), project("launch")];

  it("follows its declaration, with the record of the boot step and without any record", async () => {
    for (const recorded of [true, false]) {
      const ship = (mode: string, scope: string) => {
        state.shipped = ships(mode, scope);
        state.installed = recorded ? rule(null, { ...SHIPPED, access_declaration: declaration(mode, scope) }) : [];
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
    state.shipped = ships("default", "workspace");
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
    state.shipped = ships("default", "workspace");
    state.installed = rule(["admin"], { ...SHIPPED, access_declaration: declaration("default", "workspace") });
    for (const subject of subjects) {
      expect(await ask(subject)).toMatchObject({ allowed: false, reason: "administrators_only" });
    }
  });
});

// Every source of the answer in every value, against the one simple rule: each
// source can only narrow, never open, and what is unreadable rejects. The
// expected answer is written down here on its own and uses no product code.
describe("mayUseConnector: every combination of what can be stored", () => {
  const DECLARED = {
    none: null,
    open: declaration("default", "workspace"),
    closed: declaration("default", "admin"),
    "only administrators": declaration("only", "admin"),
  };
  const SHIPS = {
    none: null,
    open: ships("default", "workspace"),
    closed: ships("default", "admin"),
    "only administrators": ships("only", "admin"),
    unreadable: ships("only", "nobody"),
  };
  const POLICIES = {
    none: null,
    workspace: ["workspace"],
    admin: ["admin"],
    unreadable: { runDataVisibility: "nobody" },
    "a string": JSON.stringify(rule(["workspace"])[0].policy),
  };
  const OWNERS = { organization: {}, workspace: WORKSPACE, platform: SHIPPED };
  type Declared = keyof typeof DECLARED;
  type Combination = {
    record: "absent" | "live" | "archived" | "error";
    owner: keyof typeof OWNERS;
    cached: Declared;
    shipped: keyof typeof SHIPS;
    policy: keyof typeof POLICIES;
    older: "admin" | "workspace" | null;
  };
  const keys = <T extends object>(values: T) => Object.keys(values) as Array<keyof T>;
  const PEOPLE = ["member", "admin", "operator"] as const;
  const AREAS = [organization, team("sales"), project("launch")];

  const all: Combination[] = [];
  for (const record of ["absent", "live", "archived", "error"] as const)
    for (const owner of keys(OWNERS))
      for (const cached of keys(DECLARED))
        for (const shipped of keys(SHIPS))
          for (const policy of keys(POLICIES))
            for (const older of [null, "admin", "workspace"] as const) {
              // Without a record there is nothing that hangs off one.
              if (record === "absent" && (owner !== "platform" || cached !== "none" || policy !== "none")) continue;
              all.push({ record, owner, cached, shipped, policy, older });
            }

  /** What the rule says: who is let in, or why nobody is. */
  function expected(c: Combination): "rejects" | "not installed" | { people: string[]; areas: boolean } {
    if (c.record === "error" || c.shipped === "unreadable") return "rejects";
    if (c.record === "archived") return "not installed";
    const live = c.record === "live";
    if (!live && c.shipped === "none") return "not installed";
    if (live && (c.policy === "unreadable" || c.policy === "a string")) return "rejects";

    const everybody = { people: [...PEOPLE] as string[], areas: true };
    const administrators = { people: ["admin", "operator"], areas: false };
    const operators = { people: ["operator"], areas: false };
    // Who a stored "admin" means: the administrators of what the record belongs to.
    const ofRecord = c.owner === "organization" ? administrators : operators;

    // The start: the stored rule, else the declaration (the record's own first).
    const start = live && c.cached !== "none" ? c.cached : c.shipped;
    const answers = [
      live && c.policy !== "none"
        ? c.policy === "workspace"
          ? everybody
          : ofRecord
        : start === "open"
          ? everybody
          : live && c.owner !== "platform"
            ? ofRecord
            : administrators,
    ];
    // What narrows it.
    if (c.shipped === "only administrators" || (live && c.cached === "only administrators")) answers.push(administrators);
    if (c.older === "admin" && (!live || c.owner === "platform")) answers.push(administrators);
    // A connector fixed to administrators and without a stored rule has "admin"
    // as its rule, of whatever the record belongs to.
    if (live && c.policy === "none" && c.owner !== "platform" && c.shipped === "only administrators") {
      answers.push(ofRecord);
    }
    return {
      people: PEOPLE.filter((who) => answers.every(({ people }) => people.includes(who))),
      areas: answers.every(({ areas }) => areas),
    };
  }

  function store(c: Combination): void {
    const tokens = POLICIES[c.policy];
    state.databaseDown = c.record === "error";
    state.shipped = SHIPS[c.shipped];
    state.older = c.older;
    state.installed =
      c.record === "absent"
        ? []
        : rule(Array.isArray(tokens) ? tokens : null, {
            ...OWNERS[c.owner],
            access_declaration: DECLARED[c.cached],
            status: c.record === "archived" ? "archived" : "active",
            ...(tokens && !Array.isArray(tokens) ? { has_policy: true, policy: tokens } : {}),
          });
  }

  async function answered(subject: ConnectorUseSubject): Promise<string> {
    try {
      const answer = await ask(subject);
      return answer.allowed ? "allowed" : answer.reason === "not_installed" ? "not installed" : "refused";
    } catch (error) {
      return String(error).includes("could not be read") ? "rejects" : String(error);
    }
  }

  it("follows the rule in each one, for each person and each area", async () => {
    expect(all).toHaveLength(2715);
    const wrong: unknown[] = [];
    for (const c of all) {
      store(c);
      const want = expected(c);
      for (const who of PEOPLE) {
        const is = await answered(person(who));
        const should = typeof want === "string" ? want : want.people.includes(who) ? "allowed" : "refused";
        if (is !== should) wrong.push({ ...c, who, is, should });
      }
      for (const area of AREAS) {
        const is = await answered(area);
        const should = typeof want === "string" ? want : want.areas ? "allowed" : "refused";
        if (is !== should) wrong.push({ ...c, area: area.kind, is, should });
      }
    }
    expect(wrong).toEqual([]);
  });
});
