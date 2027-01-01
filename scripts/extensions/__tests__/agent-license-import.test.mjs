// cinatra#7704: the check says of an agent's license what the import of an agent file
// refuses, by the functions that import uses. Other kinds are judged as before.

import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";
import { LICENSE_CASES } from "./agent-license-cases.mjs";

// The file name rule is counted too: it looks up the file a license entry names.
const RULES = ["manifest.file-name-case", "manifest.license-list", "manifest.license-missing", "manifest.license-file-missing", "manifest.license-entry-refused"];
const filesOf = (kind, license, more) =>
  [["package.json", JSON.stringify({ name: "@example-org/made-up-package", version: "0.1.0", ...license, cinatra: { kind } })], ...Object.entries(more)].map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const licenseRules = (findings) => findings.filter((f) => RULES.includes(f.rule)).map((f) => f.rule);
const said = (kind, license, more) => licenseRules(checkExtensionFiles(filesOf(kind, license, more)).findings);

describe("the license of an agent", () => {
  it.each(LICENSE_CASES)("%s", (_case, license, more, agent, connector) => {
    expect(said("agent", license, more)).toEqual(agent);
    for (const kind of ["connector", "skill", "artifact"]) expect(said(kind, license, more), kind).toEqual(connector);
  });

  it.each([
    ["a file that never counts as the text", "SEE LICENSE IN .gitignore", { ".gitignore": "Terms.\n" }, 'package.json declares "SEE LICENSE IN .gitignore"'],
    ["a file of control bytes", "SEE LICENSE IN terms.txt", { "terms.txt": "\u0000" }, 'package.json declares "SEE LICENSE IN terms.txt"'],
  ])("names the file of the entry for %s", (_case, license, more, says) => {
    const found = checkExtensionFiles(filesOf("agent", { license }, more)).findings.filter((f) => f.rule === "manifest.license-file-missing");
    expect(found.map((f) => f.detail)).toEqual([expect.stringContaining(`The import of an agent file refuses this package. ${says}`)]);
  });

  // Where package.json names no license, the import opens a license file by its exact name, and a
  // system that ignores capitals gives it a file written otherwise.
  it.each(["license", "License.md", "Copying", ".SPDX"])("reports %s, whose capitals the import cannot rely on", (name) => {
    const more = { [name]: "SPDX-License-Identifier: MIT\n" };
    expect(said("agent", { license: null }, more)).toEqual(["manifest.file-name-case", "manifest.license-missing"]);
    expect(said("agent", { license: "MIT" }, more)).toEqual([]);
    expect(said("connector", { license: null }, more)).toEqual(["manifest.license-missing"]);
  });

  it("says why the import refuses it, and how to correct it, in a submission", async () => {
    const found = (await findingsOf({ files: filesOf("agent", { license: "A".repeat(256) }, {}) })).filter((f) => RULES.includes(f.rule));
    expect(found).toEqual([
      { rule: "manifest.license-entry-refused", file: "package.json", detail: expect.stringMatching(/^The import of an agent file refuses this package\. The "license" entry of package\.json is longer than 255 bytes\./) },
    ]);
    expect(FIXES["manifest.license-entry-refused"]).toContain("SPDX");
  });
});
