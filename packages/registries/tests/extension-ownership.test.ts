// red-first-expect: extensionOwnership) is not a function
// The one rule that says whose content an extension is.
import { describe, expect, it } from "vitest";
import { extensionOwnership } from "../src/index";

const installed = (packageName: string | null, instanceNamespace: string | null) =>
  extensionOwnership({ packageName, madeByPeople: false, instanceNamespace });

describe("extensionOwnership", () => {
  it.each([
    ["a package of the instance's vendor", "@acme/offer-letter-agent", "acme", "own"],
    ["a repository of the instance's vendor", "acme/meeting-skills", "acme", "own"],
    ["another case in the name", "Acme/meeting-skills", "acme", "own"],
    ["another case in the namespace", "@acme/offer-letter-agent", "ACME", "own"],
    ["a delivered package", "@cinatra-ai/notes-skill", "acme", "third-party"],
    ["a delivered package where its vendor is the instance's", "@cinatra-ai/notes-skill", "cinatra-ai", "own"],
    ["a repository of another owner", "other/meeting-skills", "acme", "third-party"],
    ["a vendor that starts with the namespace", "@acme-labs/notes", "acme", "third-party"],
    ["a vendor that the namespace starts with", "@acme/notes", "acme-labs", "third-party"],
    ["the namespace in the second part only", "@other/acme", "acme", "third-party"],
    ["a name without a first part", "acme", "acme", "third-party"],
    ["an empty first part", "@/notes", "acme", "third-party"],
    ["a first part without a name", "@acme/", "acme", "third-party"],
    ["no known name", null, "acme", "third-party"],
  ] as const)("%s", (_case, name, namespace, expected) => {
    expect(installed(name, namespace)).toBe(expected);
  });

  it.each([null, "", " "])("in an instance without a namespace (%j) no package is its own", (namespace) => {
    for (const name of ["@cinatra-ai/notes-skill", "@acme/notes", "acme/notes", " / ", null]) {
      expect(installed(name, namespace)).toBe("third-party");
    }
  });

  it.each([null, "acme"])("what a person wrote is made by people (namespace %j)", (instanceNamespace) => {
    expect(extensionOwnership({ packageName: "@other/notes", madeByPeople: true, instanceNamespace })).toBe("made-by-people");
  });
});
