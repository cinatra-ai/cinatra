// red-first-pin: a policy of org goes by the organization of the label
// red-first-pin: a policy of admin goes by the organization of the label
// red-first-pin: a policy of owner goes by the organization of the label
// red-first-pin: a team share keeps working in a limited run
import { describe, expect, it } from "vitest";
import { requireResourceAccess, type SkillResourceRef } from "../auth-policy";

// A run limited to an organization answers as before for every skill whose
// policy does not name that organization by its id.

type Actor = Parameters<typeof requireResourceAccess>[0];

const run = (organizationId: string, person: Partial<Actor> = {}) =>
  ({
    principalType: "HumanUser", principalId: "bea", organizationId, platformRole: "member", teamIds: [], projectIds: [],
    oboCeiling: [{ tier: "organization", id: organizationId }], ...person,
  }) as unknown as Actor;

const skill = (level: string, ownerId: string, ...policy: string[]) =>
  ({
    resourceType: "skill", resourceId: "s", level, ownerId, policy,
    organizationId: level === "organization" ? ownerId : undefined,
  }) as unknown as SkillResourceRef;

const reads = (actor: Actor, resource: SkillResourceRef) => {
  try {
    requireResourceAccess(actor, resource);
    return true;
  } catch {
    return false;
  }
};

describe("cinatra#8305: the other answers of a limited run", () => {
  const admin = { platformRole: "platform_admin" } as Partial<Actor>;

  it("an organization share decides before the label system", () => {
    expect(reads(run("studio", admin), skill("system", "", "org:studio"))).toBe(true);
    expect(reads(run("office", admin), skill("system", "", "org:studio"))).toBe(false);
  });

  it.each([
    ["org", {}],
    ["admin", admin],
    ["owner", admin],
  ])("a policy of %s goes by the organization of the label", (token, person) => {
    expect(reads(run("studio", person), skill("organization", "studio", token))).toBe(true);
    expect(reads(run("office", person), skill("organization", "studio", token))).toBe(false);
  });

  it("a team share keeps working in a limited run", () => {
    const member = { teamIds: ["studio-team"] } as Partial<Actor>;
    expect(reads(run("studio", member), skill("team", "studio-team", "team:studio-team"))).toBe(true);
    expect(reads(run("studio"), skill("team", "studio-team", "team:studio-team"))).toBe(false);
  });
});
