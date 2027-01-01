// cinatra#7661: whom a run belongs to and its second limit, one test per row of the table.
import { describe, expect, it } from "vitest";
import { NO_RUN_OWNER, deriveRunOwner, readRunStartPlace } from "../obo-ceiling";

const workspace = { v: 1, kind: "workspace" };
const organization = { v: 1, kind: "organization", id: "org" };
const team = { v: 1, kind: "team", id: "team" };
const otherTeam = { v: 1, kind: "team", id: "team-2" };
const project = { v: 1, kind: "project", id: "project" };
const otherProject = { v: 1, kind: "project", id: "project-2" };
const person = { v: 1, kind: "user", id: "person" };

/** The agent is installed in "org"; `startOrgId` is the organization of the start place. */
const decide = (level: string, id: string | null, start: unknown, startOrgId: string | null = "org") =>
  deriveRunOwner({ installedFor: { level, id }, installedOrgId: "org", startPlace: readRunStartPlace(start), startOrgId });
const belongsTo = (ownerLevel: string, ownerId: string, limitLevel: string | null = null, limitId: string | null = null) =>
  ({ ownerLevel, ownerId, limitLevel, limitId });

describe("whom a run belongs to (cinatra#7661)", () => {
  // installed for, its id, started from, belongs to, id, second limit, id
  // red-first-expect: readRunStartPlace) is not a function
  it.each([
    ["organization", "org", workspace, "organization", "org", null, null],
    ["organization", "org", organization, "organization", "org", null, null],
    ["organization", "org", team, "team", "team", null, null],
    ["organization", "org", project, "project", "project", null, null],
    ["organization", "org", person, "user", "person", null, null],
    ["team", "team", workspace, "team", "team", null, null],
    ["team", "team", organization, "team", "team", null, null],
    ["team", "team", team, "team", "team", null, null],
    ["team", "team", otherTeam, "team", "team", null, null],
    ["team", "team", project, "project", "project", "team", "team"],
    ["team", "team", person, "user", "person", null, null],
    ["project", "project", workspace, "project", "project", null, null],
    ["project", "project", organization, "project", "project", null, null],
    ["project", "project", team, "project", "project", null, null],
    ["project", "project", project, "project", "project", null, null],
    ["project", "project", otherProject, "project", "project", null, null],
    ["project", "project", person, "user", "person", null, null],
    ["user", "owner", workspace, "user", "owner", null, null],
    ["user", "owner", organization, "user", "owner", null, null],
    ["user", "owner", team, "user", "owner", null, null],
    ["user", "owner", project, "user", "owner", null, null],
    ["user", "owner", person, "user", "owner", null, null],
  ] as const)("installed for %s %s, started from %o", (level, id, start, ownerLevel, ownerId, limitLevel, limitId) => {
    expect(decide(level, id, start)).toEqual({ ownerLevel, ownerId, limitLevel, limitId });
  });

  // red-first-expect: readRunStartPlace) is not a function
  it.each([organization, team, project, person])(
    "an agent of the workspace, started from %o: with and without the limit to administrators", (start) => {
      const level = start.kind;
      expect(decide("workspace", null, start)).toEqual(belongsTo(level, start.id));
      expect(decide("admin", null, start)).toEqual(belongsTo(level, start.id, "workspace_admins"));
    });

  // red-first-expect: readRunStartPlace) is not a function
  it("an agent of the workspace, started from the workspace, has no owner yet", () => {
    expect(decide("workspace", null, workspace)).toEqual(NO_RUN_OWNER);
    expect(decide("admin", null, workspace)).toEqual(NO_RUN_OWNER);
  });

  // red-first-expect: readRunStartPlace) is not a function
  it.each(["org-2", null])("a place in another organization, or in an unknown one (%s), lies outside", (startOrgId) => {
    for (const start of [{ ...organization, id: "org-2" }, otherTeam, otherProject, person]) {
      for (const [level, id] of [["organization", "org"], ["team", "team"], ["project", "project"]] as const) {
        expect(decide(level, id, start, startOrgId)).toEqual(belongsTo(level, id));
      }
    }
  });

  // red-first-expect: readRunStartPlace) is not a function
  it("no owner without a start place that can be read", () => {
    for (const start of [
      null, undefined, "", "team", 1, [], {}, { ...team, v: 2 }, { ...team, kind: "unit" },
      { v: 1, kind: "team" }, { ...team, id: " " }, { ...team, id: 7 },
    ]) {
      for (const level of ["admin", "organization", "team"]) expect(decide(level, "x", start)).toEqual(NO_RUN_OWNER);
    }
  });

  // red-first-expect: readRunStartPlace) is not a function
  it("no owner for an installed place that names no one", () => {
    for (const [level, id] of [["organization", null], ["team", null], ["project", ""], ["user", null], ["unit", "x"]] as const) {
      for (const start of [workspace, project, person]) expect(decide(level, id, start)).toEqual(NO_RUN_OWNER);
    }
  });
});
