// cinatra#7661 — run owner and optional limit at creation.
// red-first-expect: deriveRunOwner) is not a function
import { expect, it } from "vitest";
import { deriveRunOwner } from "../obo-ceiling";

const workspace = { v: 1, kind: "workspace" };
const organization = { v: 1, kind: "organization", id: "other-org" };
const team = { v: 1, kind: "team", id: "t" };
const otherTeam = { v: 1, kind: "team", id: "t2" };
const project = { v: 1, kind: "project", id: "p" };
const otherProject = { v: 1, kind: "project", id: "p2" };
const user = { v: 1, kind: "user", id: "u" };
const none = { ownerLevel: null, ownerId: null, limitLevel: null, limitId: null };

const cases = [
  ["workspace", "w", workspace, null, null, null, null],
  ["workspace", null, organization, "organization", "other-org", null, null],
  ["workspace", null, team, "team", "t", null, null],
  ["workspace", null, project, "project", "p", null, null],
  ["workspace", null, user, "user", "u", null, null],
  ["organization", "org", workspace, "organization", "org", null, null],
  ["organization", "org", organization, "organization", "org", null, null],
  ["organization", "org", team, "team", "t", null, null],
  ["organization", "org", project, "project", "p", null, null],
  ["organization", "org", user, "user", "u", null, null],
  ["team", "t", workspace, "team", "t", null, null],
  ["team", "t", organization, "team", "t", null, null],
  ["team", "t", team, "team", "t", null, null],
  ["team", "t", otherTeam, "team", "t", null, null],
  ["team", "t", project, "project", "p", "team", "t"],
  ["team", "t", user, "user", "u", null, null],
  ["project", "p", workspace, "project", "p", null, null],
  ["project", "p", organization, "project", "p", null, null],
  ["project", "p", team, "project", "p", null, null],
  ["project", "p", project, "project", "p", null, null],
  ["project", "p", otherProject, "project", "p", null, null],
  ["project", "p", user, "user", "u", null, null],
  ["user", "installed", workspace, "user", "installed", null, null],
  ["user", "installed", organization, "user", "installed", null, null],
  ["user", "installed", team, "user", "installed", null, null],
  ["user", "installed", project, "user", "installed", null, null],
  ["user", "installed", user, "user", "installed", null, null],
  [null, "org", workspace, "organization", "org", null, null],
  [null, null, organization, "organization", "run-org", null, null],
  ["organization", "", workspace, "organization", "run-org", null, null],
  ["organization", null, JSON.stringify({ ...team, id: " t " }), "team", "t", null, null],
] as const;

for (const [ownerLevel, ownerId, startPlace, level, id, limitLevel, limitId] of cases) {
  it(`installed at ${ownerLevel}/${ownerId} from ${JSON.stringify(startPlace)}`, () => {
    const forAdmins = ownerLevel === "workspace" && level;
    const input = { ownerLevel, ownerId, orgId: "run-org", startPlace };
    expect(deriveRunOwner({ ...input, adminsOnly: false })).toEqual({
      ownerLevel: level, ownerId: id, limitLevel, limitId,
    });
    expect(deriveRunOwner({ ...input, adminsOnly: true })).toEqual({
      ownerLevel: level, ownerId: id,
      limitLevel: forAdmins ? "workspace_admins" : limitLevel, limitId: forAdmins ? null : limitId,
    });
  });
}

it("leaves all four fields null without a valid start place", () => {
  for (const startPlace of [
    null, undefined, [], "{", "null", 1, {}, { ...team, v: 2 }, { ...team, v: "1" },
    { ...team, kind: "unknown" }, { v: 1, kind: "project" }, { ...team, id: " " },
    { ...team, id: 1 }, { ...team, id: "__workspace__" },
    { ...workspace, id: null }, { ...workspace, id: "t" },
  ]) {
    for (const adminsOnly of [false, true]) {
      expect(deriveRunOwner({
        ownerLevel: "team", ownerId: "t", orgId: "org", startPlace, adminsOnly,
      })).toEqual(none);
    }
  }
});

it("leaves unsupported installations and missing owner ids unowned", () => {
  for (const [ownerLevel, ownerId] of [
    ["unknown", "x"], ["team", null], ["project", ""], ["user", null],
  ] as const) {
    for (const adminsOnly of [false, true]) {
      expect(deriveRunOwner({
        ownerLevel, ownerId, orgId: "org", startPlace: user, adminsOnly,
      })).toEqual(none);
    }
  }
});
