// One function says who administers a scope (cinatra#7761). The table below is
// its whole rule: one row per person, one column per scope.
// red-first-expect: administersScope) is not a function
import { describe, expect, it } from "vitest";

import {
  WORKSPACE_SCOPE_SENTINEL,
  administersScope,
  type AssignmentScopeKind,
  type ScopePerson,
} from "@/lib/assignment-scope";
import type { ActorContext } from "@/lib/authz/actor-context";
import { resolveAssignmentWriteAuthority } from "@/lib/authz/assignment-authority";

const SCOPES = {
  workspace: { scopeKind: "workspace", scopeId: WORKSPACE_SCOPE_SENTINEL },
  organization: { scopeKind: "organization", scopeId: "org-1" },
  team: { scopeKind: "team", scopeId: "team-1" },
  project: { scopeKind: "project", scopeId: "project-1" },
  user: { scopeKind: "user", scopeId: "person-1" },
} as const;

/** A member of everything who administers nothing. */
const member: ScopePerson = {
  principalId: "person-2",
  platformRole: "member",
  organizationId: "org-1",
  orgRole: "member",
  teamRoles: { "team-1": "member" },
  projectGrants: [{ projectId: "project-1", effectiveRole: "write" }],
};

const PEOPLE: [who: string, person: ScopePerson, administers: AssignmentScopeKind[]][] = [
  ["a member of every scope", member, []],
  ["an administrator of the workspace", { ...member, platformRole: "platform_admin" }, ["workspace"]],
  ["an owner of the organization", { ...member, orgRole: "org_owner" }, ["organization"]],
  ["an administrator of the organization", { ...member, orgRole: "org_admin" }, ["organization"]],
  ["an administrator of another organization", { ...member, organizationId: "org-2", orgRole: "org_admin" }, []],
  ["an administrator of the team", { ...member, teamRoles: { "team-1": "team_admin" } }, ["team"]],
  ["an administrator of another team", { ...member, teamRoles: { "team-1": "member", "team-2": "team_admin" } }, []],
  ["an owner of the project", { ...member, projectGrants: [{ projectId: "project-1", effectiveRole: "owner" }] }, ["project"]],
  ["an administrator of the project", { ...member, projectGrants: [{ projectId: "project-1", effectiveRole: "admin" }] }, ["project"]],
  ["an administrator of another project", { ...member, projectGrants: [{ projectId: "project-2", effectiveRole: "admin" }] }, []],
  ["the person", { ...member, principalId: "person-1" }, ["user"]],
  ["somebody whose roles were not read", {}, []],
  ["somebody whose roles are null", { principalId: null, platformRole: null, organizationId: null, orgRole: null, teamRoles: null, projectGrants: null }, []],
];

describe("who administers a scope", () => {
  for (const [who, person, administers] of PEOPLE) {
    it(`${who}: ${administers.join(", ") || "none"}`, () => {
      const answer = Object.values(SCOPES)
        .filter((scope) => administersScope(person, scope))
        .map((scope) => scope.scopeKind);
      expect(answer).toEqual(administers);
    });
  }

  it("a space around the id of a scope changes nothing", () => {
    const admin = { ...member, orgRole: "org_admin" };
    expect(administersScope(admin, { scopeKind: "organization", scopeId: " org-1 " })).toBe(true);
  });

  it("nobody administers a scope that does not exist", () => {
    // Holds every role, each on the id that the malformed scopes carry.
    const holding = (id: string): ScopePerson => ({
      principalId: id, platformRole: "platform_admin", organizationId: id, orgRole: "org_owner",
      teamRoles: { [id]: "team_admin" }, projectGrants: [{ projectId: id, effectiveRole: "owner" }],
    });
    for (const scopeKind of ["organization", "team", "project", "user"]) {
      for (const id of ["", " ", WORKSPACE_SCOPE_SENTINEL]) {
        expect(administersScope(holding(id), { scopeKind, scopeId: id }), `${scopeKind} "${id}"`).toBe(false);
      }
    }
    expect(administersScope(holding("org-1"), { scopeKind: "workspace", scopeId: "org-1" })).toBe(false);
    expect(administersScope(holding("g-1"), { scopeKind: "galaxy", scopeId: "g-1" })).toBe(false);
  });

  it("the write of an assignment follows it, except for the workspace, which stays refused", () => {
    for (const [who, person, administers] of PEOPLE) {
      const allowed = Object.values(SCOPES)
        .filter((scope) => resolveAssignmentWriteAuthority(person as ActorContext, scope).allowed)
        .map((scope) => scope.scopeKind);
      expect(allowed, who).toEqual(administers.filter((kind) => kind !== "workspace"));
    }
  });
});
