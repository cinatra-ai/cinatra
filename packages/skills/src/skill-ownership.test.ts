// red-first-expect: skillOwnership is not a function
// Whether a stored skill was installed or written by a person, for each way a
// skill gets into the catalog, and whose package it is.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { skillOwnership } from "./agent-skill-assignability";
import { registerSkillsPrimitives } from "./mcp/registry";

type Row = Parameters<typeof skillOwnership>[0];
const extension = { origin: "extension", scope: null, packageRef: null, revision: { kind: "digest", value: "x" }, relativePath: null } as const;
const row = (over: Partial<Row>): Row => ({ id: "custom:notes:outline", packageId: "custom:notes", packageName: "Notes", ...over });

describe("skillOwnership in the instance acme", () => {
  it.each<[string, Partial<Row>, string]>([
    ["a skill of an own extension", { id: "@acme/notes:outline", packageId: "custom:acme-notes", packageName: "@acme/notes", source: extension }, "own"],
    ["a skill of another vendor's extension", { id: "@other/notes:outline", packageId: "custom:other-notes", packageName: "@other/notes", source: extension }, "third-party"],
    // Both packages share the id custom:acme-notes-pack, and so one package row.
    ["another vendor's extension in a package row that has an own name", { id: "@acme-notes/pack:outline", packageId: "custom:acme-notes-pack", packageName: "@acme/notes-pack", source: extension }, "third-party"],
    ["another vendor's extension with the mark of a personal skill", { id: "@other/notes:outline", packageName: "@other/notes", source: extension, isCustomSkill: true }, "third-party"],
    ["an extension's skill that is registered under its agent", { packageName: "@acme/notes", agentId: "@other/notes-agent", source: extension }, "third-party"],
    ["an own registry package", { id: "@acme/notes:outline", packageId: "verdaccio:@acme/notes", packageName: "@acme/notes" }, "own"],
    ["a registry package of another vendor", { id: "@other/notes:outline", packageId: "verdaccio:@other/notes", packageName: "@other/notes" }, "third-party"],
    ["an uploaded own package", { id: "@acme/notes:outline", packageId: "local:@acme/notes", packageName: "@acme/notes" }, "own"],
    ["an own repository", { id: "github:Acme/notes:outline", packageId: "github:Acme/notes", packageName: "notes" }, "own"],
    ["a repository of another owner", { id: "github:other/notes:outline", packageId: "github:other/notes", packageName: "acme/notes" }, "third-party"],
    ["a repository skill of another owner that an earlier save filed under a custom package", { id: "github:other/notes:outline", packageId: "custom:notes", packageName: "acme/notes" }, "third-party"],
    ["the same when the save marked it as personal", { id: "github:other/notes:outline", packageId: "custom:personal-skills", isCustomSkill: true }, "third-party"],
    ["another vendor's extension skill that an earlier save filed under a custom package", { id: "@other/notes:outline", packageId: "custom:acme-notes", packageName: "@acme/notes" }, "third-party"],
    ["an own extension skill that an earlier save filed under a custom package", { id: "@acme/notes:outline", packageId: "custom:other-notes", packageName: "@other/notes" }, "own"],
    ["a folder on disk without a package name", { id: "installed:acme:outline", packageId: "installed:acme", packageName: "acme" }, "third-party"],
    ["a folder on disk with an own package name", { id: "@acme/notes:outline", packageId: "@acme/notes", packageName: "notes" }, "own"],
    ["a skill of an own agent package", { level: "agent", agentId: "@acme/notes-agent", packageName: "@acme/notes-agent" }, "own"],
    ["a skill of another vendor's agent package", { level: "agent", agentId: "@other/notes-agent", packageName: "@other/notes-agent" }, "third-party"],
    ["the same after it was shared with a team", { level: "team", agentId: "@other/notes-agent", packageName: "@other/notes-agent", sourcePath: "/store/workspace/~agents/other/notes-agent/outline/SKILL.md" }, "third-party"],
    ["the same after a save in another folder", { level: "team", agentId: "@other/notes-agent", packageName: "@acme/notes-agent", sourcePath: "/store/workspace/acme-notes-agent/outline/SKILL.md" }, "third-party"],
    ["a personal skill for another vendor's agent", { packageId: "custom:personal-skills", packageName: "Custom Skills", isCustomSkill: true, level: "personal", agentId: "@other/notes-agent" }, "made-by-people"],
    ["a personal skill that is shared", { packageId: "custom:personal-skills", packageName: "Custom Skills", isCustomSkill: true, level: "workspace", agentId: "@other/notes-agent" }, "made-by-people"],
    ["a team's skill made from another vendor's skill", { id: "custom:other-notes:mine", packageId: "custom:other-notes", packageName: "@other/notes", level: "team" }, "made-by-people"],
  ])("%s", (_case, over, expected) => {
    expect(skillOwnership(row(over), "acme")).toBe(expected);
  });
});

describe("the description of skills_installed_upsert", () => {
  let description = "";
  registerSkillsPrimitives({
    registerTool: (name: string, config: { description: string }) => {
      if (name === "skills_installed_upsert") description = config.description;
    },
  } as never);

  it("says that another vendor's skill is not changed, and what to do instead", () => {
    expect(description).toContain("A skill of an extension from another vendor is not changed here; to change it, create your own extension from it.");
  });

  it("says that a skill of an extension is changed in the extension, and how long a change here stays", () => {
    expect(description).toContain("A skill of an extension is changed in the extension itself: a change made here lasts at most until the next start or the next version of the extension.");
  });
});
