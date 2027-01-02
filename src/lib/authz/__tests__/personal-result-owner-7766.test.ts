/**
 * cinatra#7766: a result that belongs to a person and is not opened to others is
 * changed and deleted only by that person. A role does not replace the owner.
 * One row per kind of result, one column per actor; each row is the decision for
 * both changing and deleting. A result that is not personal keeps its decision.
 */
import { describe, expect, it } from "vitest";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

import {
  decideResourceAccessForActorContext,
  enforceResourceAccess,
  kernelActorForRead,
  type ResourceForAccessCheck,
} from "@/lib/authz/enforce-resource-access";
import type { AuthzError } from "@/lib/authz/errors";

const ORG = "org-A";
const OWNER = "user-owner";

const actor = (fields: Record<string, unknown>) =>
  ({ actorType: "human", source: "ui", orgId: ORG, ...fields }) as unknown as PrimitiveActorContext;
const person = (userId: string, ...roles: string[]) => actor({ userId, roles });

const actors = {
  owner: person(OWNER, "member"),
  member: person("user-member", "member"),
  organizationAdministrator: person("user-admin", "admin"),
  platformAdministrator: person("user-platform", "platform_admin", "member"),
  runForOwner: actor({
    actorType: "model",
    source: "a2a",
    userId: OWNER,
    roles: ["member"],
    oboCeiling: [{ tier: "organization", id: ORG }],
  }),
  programWithoutPerson: actor({ actorType: "system", source: "worker", roles: ["admin"] }),
};

const result = (facts: Partial<ResourceForAccessCheck> = {}): ResourceForAccessCheck => ({
  resourceType: "object",
  resourceId: "obj-1",
  organizationId: ORG,
  ownerLevel: "user",
  ownerId: OWNER,
  visibility: "private",
  projectId: null,
  ...facts,
});

async function outcome(
  facts: ResourceForAccessCheck,
  who: PrimitiveActorContext,
  op: "object.update" | "object.delete",
) {
  try {
    await enforceResourceAccess(facts, who, op);
    return "ok";
  } catch (err) {
    return (err as AuthzError).reason;
  }
}

async function expectRow(facts: ResourceForAccessCheck, expected: Record<keyof typeof actors, string>) {
  for (const op of ["object.update", "object.delete"] as const) {
    const row: Record<string, string> = {};
    for (const [name, who] of Object.entries(actors)) row[name] = await outcome(facts, who, op);
    expect(row, op).toEqual(expected);
  }
}

/** The decision of a result that is not personal, for the organization's roles. */
const AS_BEFORE = {
  owner: "forbidden",
  member: "forbidden",
  organizationAdministrator: "ok",
  platformAdministrator: "forbidden",
  runForOwner: "forbidden",
  programWithoutPerson: "ok",
};
/** The same, for a result that names the person as its owner. */
const AS_BEFORE_OWNED = { ...AS_BEFORE, owner: "ok", runForOwner: "ok" };

describe("who changes and deletes a result (cinatra#7766)", () => {
  it("a person's own result: only that person", async () => {
    await expectRow(result(), {
      owner: "ok",
      member: "hidden",
      organizationAdministrator: "hidden",
      platformAdministrator: "hidden",
      runForOwner: "ok",
      programWithoutPerson: "ok",
    });
    for (const roles of [["owner"], ["platform_admin", "admin"], ["platform_admin", "owner"]]) {
      expect(await outcome(result(), person("user-other", ...roles), "object.update")).toBe("hidden");
    }
  });

  it("a person's own result: the surfaces with an actor context ask the same rule", () => {
    const decide = (who: PrimitiveActorContext) =>
      decideResourceAccessForActorContext(result(), kernelActorForRead(who, ORG), "object.delete");
    expect(decide(actors.organizationAdministrator)).toMatchObject({ statusCode: 404, reason: "hidden" });
    expect(decide(actors.owner)).toBeNull();
  });

  it.each(["team", "organization", "public"] as const)(
    "a result its owner opened (%s): as before",
    async (visibility) => {
      await expectRow(result({ visibility }), AS_BEFORE_OWNED);
    },
  );

  it("a result of an organization: as before", async () => {
    await expectRow(
      result({ ownerLevel: "organization", ownerId: ORG, visibility: "organization" }),
      AS_BEFORE,
    );
  });

  it("a result of a team: as before", async () => {
    await expectRow(result({ ownerLevel: "team", ownerId: "team-A", visibility: "team" }), AS_BEFORE);
  });

  it("a result of a project, also one stored as private: as before", async () => {
    await expectRow(result({ projectId: "project-A" }), AS_BEFORE_OWNED);
  });

  it("a result of the workspace: as before", async () => {
    await expectRow(
      result({ ownerLevel: "workspace", ownerId: "workspace", visibility: "organization" }),
      AS_BEFORE,
    );
  });
});
