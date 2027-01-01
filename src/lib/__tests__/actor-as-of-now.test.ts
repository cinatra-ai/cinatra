/**
 * The person of a turn with the rights of this moment: every right is read
 * anew, none is more than the turn began with. Doubles: the user directory.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActorContext } from "@/lib/authz/actor-context";

const now = vi.hoisted(() => ({
  orgRole: "member" as string | undefined,
  teams: [] as { id: string; role?: string }[],
  projects: [] as { projectId: string; effectiveRole: string; accessSource: string }[],
  platformAdmin: false,
  broken: false,
  /** The reading of the platform role fails. */
  platformBroken: false,
  /** Every reading waits for this. */
  held: undefined as Promise<void> | undefined,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: {} }));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  betterAuthDb: {
    transaction: async (read: (tx: unknown) => unknown) => read({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => {
        await now.held;
        if (now.broken) throw new Error("the database is down");
        return now.orgRole ? [{ role: now.orgRole }] : [];
      } }) }) }),
    }),
  },
  readTeamsForUser: async () => now.teams,
  readProjectGrantsForUser: async () => now.projects,
  // The two answers of the product: one takes a failed reading for a "no", the other tells it.
  readUserIsPlatformAdmin: async () => now.platformAdmin && !now.platformBroken,
  readUserIsPlatformAdminStrict: async () => {
    if (now.platformBroken) throw new Error("the platform role was not read");
    return now.platformAdmin;
  },
}));

async function asOfNow(actor: ActorContext): Promise<ActorContext | undefined> {
  const session = (await import("@/lib/auth-session")) as { actorAsOfNow?: (actor: ActorContext) => Promise<ActorContext | undefined> };
  expect(session.actorAsOfNow, "the person is read anew").toBeTypeOf("function");
  return session.actorAsOfNow!(actor);
}
const grant = (projectId: string, effectiveRole = "read") => ({ projectId, effectiveRole, accessSource: "user" });
const person = (over: object = {}) =>
  ({
    principalType: "HumanUser",
    principalId: "usr-1",
    organizationId: "org-1",
    teamIds: ["t1", "t2"],
    teamRoles: { t1: "team_admin", t2: "member" },
    projectGrants: [grant("p1", "write"), grant("p2")],
    projectIds: ["p1", "p2"],
    platformRole: "member",
    orgRole: "org_admin",
    authSource: "ui",
    policyVersion: "v",
    ...over,
  }) as unknown as ActorContext;

beforeEach(() => {
  now.orgRole = "admin";
  now.teams = [{ id: "t1", role: "admin" }, { id: "t2", role: "member" }];
  now.projects = [grant("p1", "write"), grant("p2")];
  now.platformAdmin = false;
  now.broken = false;
  now.platformBroken = false;
  now.held = undefined;
});

describe("the person of a turn, as of now", () => {
  it("is the same person while nothing changes", async () => {
    expect(await asOfNow(person())).toEqual(person());
  });

  it("loses a team, a project and every role that is taken away", async () => {
    now.orgRole = "member";
    now.teams = [{ id: "t1", role: "member" }];
    now.projects = [grant("p1")];
    expect(await asOfNow(person())).toEqual(
      person({ orgRole: "member", teamIds: ["t1"], teamRoles: { t1: "member" }, projectGrants: [grant("p1")], projectIds: ["p1"] }),
    );
  });

  it("gets nothing that is given during the turn", async () => {
    const start = person({ orgRole: "member", teamIds: ["t2"], teamRoles: { t2: "member" }, projectGrants: [grant("p2")], projectIds: ["p2"] });
    now.teams = [{ id: "t1", role: "admin" }, { id: "t2", role: "admin" }];
    now.projects = [grant("p1", "owner"), grant("p2", "admin")];
    now.platformAdmin = true;
    expect(await asOfNow(start)).toEqual(start);
  });

  it("stays as narrow as a website hands it over", async () => {
    const website = person({ orgRole: "member", teamIds: [], teamRoles: undefined, projectGrants: [], projectIds: [], authSource: "a2a" });
    expect(await asOfNow(website)).toEqual(website);
  });

  it("is no one after leaving the organization", async () => {
    now.orgRole = undefined;
    now.teams = [];
    now.projects = [];
    expect(await asOfNow(person())).toBeUndefined();
  });

  it("keeps a platform administrator without a membership, until that role ends", async () => {
    now.orgRole = undefined;
    now.platformAdmin = true;
    const admin = person({ platformRole: "platform_admin", orgRole: undefined });
    expect((await asOfNow(admin))?.platformRole).toBe("platform_admin");
    now.platformAdmin = false;
    expect(await asOfNow(admin)).toBeUndefined();
    // A membership given during the turn does not take its place.
    now.orgRole = "member";
    expect(await asOfNow(admin)).toBeUndefined();
  });

  it("tells a failed reading of the platform role, and does not take it for a role that has ended", async () => {
    now.orgRole = undefined;
    now.platformAdmin = true;
    now.platformBroken = true;
    await expect(asOfNow(person({ platformRole: "platform_admin", orgRole: undefined }))).rejects.toThrow("the platform role was not read");
  });

  it("leaves a platform administrator no role in an organization that this person has left", async () => {
    now.orgRole = undefined;
    now.platformAdmin = true;
    expect(await asOfNow(person({ platformRole: "platform_admin", orgRole: "org_admin" }))).toEqual(
      person({ platformRole: "platform_admin", orgRole: undefined }),
    );
  });

  it("is no one for an actor that is no person, or of no organization", async () => {
    expect(await asOfNow(person({ principalType: "ServiceAccount" }))).toBeUndefined();
    expect(await asOfNow(person({ organizationId: undefined }))).toBeUndefined();
  });
});

describe("the person of a turn, from its start to each file", () => {
  /** Starts a turn, and gives back who is the person at each later moment. */
  async function turnOf(actor: ActorContext) {
    const session = (await import("@/lib/auth-session")) as { personOfTurn?: (actor: ActorContext) => Promise<() => Promise<ActorContext | undefined>> };
    expect(session.personOfTurn, "the rights are read when the turn starts").toBeTypeOf("function");
    return session.personOfTurn!(actor);
  }

  it("is the same person while nothing changes, and no one from the moment of leaving the organization", async () => {
    const ask = await turnOf(person());
    expect(await ask()).toEqual(person());
    now.orgRole = undefined;
    expect(await ask()).toBeUndefined();
  });

  it("is no one in an organization that this person joins during the turn, whatever role the turn was handed", async () => {
    now.orgRole = undefined;
    const ask = await turnOf(person({ orgRole: "member" }));
    now.orgRole = "member";
    expect(await ask()).toBeUndefined();
  });

  it("lets the turn go on only after its first reading, however long that takes", async () => {
    now.orgRole = undefined;
    let release = () => {};
    now.held = new Promise((done) => (release = done));
    let goesOn = false;
    const turn = turnOf(person({ orgRole: "member" })).finally(() => (goesOn = true));
    await new Promise((done) => setTimeout(done, 50));
    expect(goesOn).toBe(false);
    release();
    const ask = await turn;
    now.orgRole = "member";
    expect(await ask()).toBeUndefined();
  });

  it("is no one when a platform administrator without a membership loses that role and joins during the turn", async () => {
    now.orgRole = undefined;
    now.platformAdmin = true;
    const ask = await turnOf(person({ platformRole: "platform_admin", orgRole: "member" }));
    expect((await ask())?.platformRole).toBe("platform_admin");
    now.platformAdmin = false;
    now.orgRole = "member";
    expect(await ask()).toBeUndefined();
  });

  it("tells a failed reading at the start to each file, and to nobody else", async () => {
    now.broken = true;
    const ask = await turnOf(person());
    now.broken = false;
    await expect(ask()).rejects.toThrow("the database is down");
    await expect(ask()).rejects.toThrow("the database is down");
  });
});
