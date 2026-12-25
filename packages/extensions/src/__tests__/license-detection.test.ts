// SPDX license detection tests.

import { describe, it, expect } from "vitest";
import { detectSpdxLicense, LicenseDetectionRejectedError, type LicenseDetectionResult } from "@cinatra-ai/extensions/license-detection";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function createPackageDir(
  license: unknown,
  files: Record<string, string> = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "license-test-"));
  const pkg = license !== undefined
    ? { name: "x", version: "0.0.0", license }
    : { name: "x", version: "0.0.0" };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

describe("detectSpdxLicense - permissive", () => {
  for (const id of ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Unlicense", "0BSD"]) {
    it(`returns tier: 'permissive' for ${id}`, async () => {
      const dir = createPackageDir(id);
      const result = await detectSpdxLicense(dir);
      expect(result).toEqual<LicenseDetectionResult>({ tier: "permissive", spdxId: id });
    });
  }
});

describe("detectSpdxLicense - copyleft", () => {
  for (const id of ["GPL-2.0", "GPL-3.0", "AGPL-3.0", "LGPL-2.1", "LGPL-3.0", "MPL-2.0"]) {
    it(`returns tier: 'copyleft' for ${id}`, async () => {
      const dir = createPackageDir(id);
      const result = await detectSpdxLicense(dir);
      expect(result).toEqual<LicenseDetectionResult>({ tier: "copyleft", spdxId: id });
    });
  }
});

describe("detectSpdxLicense - reject", () => {
  it("returns tier: 'reject' reason: 'missing' when license absent", async () => {
    const dir = createPackageDir(undefined);
    const result = await detectSpdxLicense(dir);
    expect(result).toEqual({ tier: "reject", reason: "missing" });
  });

  it("falls back to LICENSE file with SPDX header when package.json#license is absent", async () => {
    const dir = createPackageDir(undefined, {
      LICENSE: "SPDX-License-Identifier: MIT\n\nMIT License text here.",
    });
    const result = await detectSpdxLicense(dir);
    expect(result).toEqual<LicenseDetectionResult>({ tier: "permissive", spdxId: "MIT" });
  });
});

// cinatra#6986: the `license` entry of package.json. No type of license is
// excluded; the entry has to say in a known form which one it is.
describe("the license entry of package.json", () => {
  const read = async (license: unknown, files: Record<string, string> = {}) => {
    const result = await detectSpdxLicense(createPackageDir(license, files));
    return result.tier === "reject" ? result.reason : result.tier;
  };

  // The marketplace judges the same entries at submission. The rows are its
  // table, without those that differ only in the files of the archive. `differs`
  // is the marketplace's answer where it is not the same: it takes any text as
  // the name of a license, and it has seen the files.
  type Row = [name: string, entry: unknown, answer: string, differs?: string];
  const seeFile = (name: string) => `SEE LICENSE IN ${name}`;
  const rows: Row[] = [
    // nothing that a person can see
    ["number", 5, "unclear", "refused as missing"],
    ["true", true, "unclear", "refused as missing"],
    ["false", false, "unclear", "refused as missing"],
    ["empty object", {}, "unclear", "refused as missing"],
    ["empty list", [], "unclear", "refused as missing"],
    ["object without a type", { url: "https://example.com" }, "unclear", "refused as missing"],
    ["object, type is a list", { type: ["MIT"] }, "unclear", "refused as missing"],
    ["tab and line break", "\t\n", "invalid", "refused as missing"],
    ["no-break and zero-width space", "\u00a0\u200b\ufeff", "invalid", "refused as missing"],
    ["Hangul filler", "\u3164", "invalid", "refused as missing"],
    ["a combining mark alone", "\u0301", "invalid", "refused as missing"],

    // SPDX expressions
    ["MIT", "MIT", "permissive"],
    ["blanks around it", " MIT\n", "permissive"],
    ["case does not matter", "apache-2.0", "permissive"],
    ["deprecated identifier", "GPL-2.0", "copyleft"],
    ["deprecated identifier with +", "GPL-2.0+", "copyleft"],
    ["copyleft in small letters", "gpl-3.0-only", "copyleft"],
    ["choice of two", "(MIT OR Apache-2.0)", "permissive"],
    ["brackets without blanks", "(MIT OR(Apache-2.0)) AND ISC", "permissive"],
    ["nested", "MIT AND (ISC OR (GPL-3.0-only OR MPL-2.0))", "permissive"],
    ["copyleft in every choice", "GPL-3.0-only OR (MIT AND LGPL-2.1-only)", "copyleft"],
    ["AND binds before OR", "GPL-3.0-only AND MIT OR MIT", "permissive"],
    ["copyleft that must be kept", "MIT AND GPL-3.0", "copyleft"],
    ["exception", "GPL-2.0-only WITH Classpath-exception-2.0", "copyleft"],
    ["or a later version", "Apache-2.0+", "other"],
    ["Unlicense is a license", "Unlicense", "permissive"],
    ["Unlicense in an expression", "MIT OR Unlicense", "permissive"],
    ["source-available", "BUSL-1.1", "other"],
    ["on the list, not open source", "CC0-1.0", "other"],
    ["own license", "LicenseRef-Acme", "other"],
    ["own license as a choice", "MIT OR LicenseRef-Acme", "other"],
    ["own license with the word in it", "LicenseRef-Unlicensed OR MIT", "other"],
    ["exactly 255 bytes", `LicenseRef-${"a".repeat(244)}`, "other"],
    ["blanks do not count as length", `${" ".repeat(300)}MIT`, "permissive"],
    ["256 bytes", `LicenseRef-${"a".repeat(245)}`, "too-long"],
    ["128 letters of two bytes", "\u00e4".repeat(128), "too-long"],
    ["a very long text", "(".repeat(100_000), "too-long"],
    ["255 open brackets", "(".repeat(255), "invalid", "accepted as another license"],

    // whole values
    ["UNLICENSED", "UNLICENSED", "other"],
    ["UNLICENCED", "UNLICENCED", "other"],
    ["unlicensed", "unlicensed", "other"],
    ["named file", seeFile("EULA.txt"), "other"],
    ["other spelling, small letters", "see licence in EULA.txt", "other"],
    ["tab and line break in the phrase", "SEE\tLICENSE  IN\nEULA.txt", "other"],
    ["name with blanks", seeFile("Terms and Conditions.txt"), "other"],
    ["name with brackets", seeFile("EULA (EU).txt"), "other"],
    ["name with an apostrophe", seeFile("Acme's terms"), "other"],
    ["file called UNLICENSED", seeFile("UNLICENSED"), "other"],
    ["a name of digits", seeFile("2026"), "other"],
    ["the name with ./", seeFile("./EULA.txt"), "other"],
    ["text behind the name", seeFile("EULA.txt OR MIT"), "other", "refused: no such file"],
    ["name in <>", seeFile("<EULA.txt>"), "other", "refused: no such file"],
    ["one quote only", seeFile('"EULA.txt'), "other", "refused: no such file"],
    ["package.json", seeFile("package.json"), "other", "refused: never a license text"],
    [".env.local", seeFile(".env.local"), "other", "refused: never a license text"],
    ["zero-width space behind it", "UNLICENSED\u200b", "invalid", "accepted"],
    ["no file named", "SEE LICENSE IN", "invalid"],
    ["name in quotes", seeFile('"./EULA.txt"'), "invalid"],
    ["folder", seeFile("legal/EULA.txt"), "invalid"],
    ["path out of the package", seeFile("../EULA.txt"), "invalid"],
    ["path from the root", seeFile("/EULA.txt"), "invalid"],
    ["web address", seeFile("https://example.com"), "invalid"],
    ["twice ./", seeFile("././EULA.txt"), "invalid"],
    ["backslash", seeFile("legal\\EULA.txt"), "invalid"],
    ["only a dot", seeFile("."), "invalid"],
    ["only two dots", seeFile(".."), "invalid"],

    // a whole value inside another text
    ["OR", "MIT OR UNLICENSED", "invalid"],
    ["OR and a bracket, no blank", "MIT OR(UNLICENSED)", "invalid"],
    ["bracket around it", "(UNLICENSED)", "invalid"],
    ["quotes around it", '"UNLICENSED"', "invalid"],
    ["slash", "MIT/UNLICENCED", "invalid"],
    ["no-break space as separator", "MIT\u00a0OR\u00a0UNLICENSED", "invalid"],
    ["full stop", "UNLICENSED.", "invalid"],
    ["invisible letter inside", "UNLI\u200bCENSED", "invalid"],
    ["file phrase behind OR", "MIT OR SEE LICENSE IN EULA.txt", "invalid"],
    ["file phrase in brackets", "(SEE LICENSE IN EULA.txt)", "invalid"],
    ["file phrase in prose", "Commercial, see licence in EULA.txt", "invalid"],

    // every other text
    ["unbalanced", "(MIT", "invalid", "accepted as another license"],
    ["closing bracket behind it", "MIT)", "invalid", "accepted as another license"],
    ["two without an operator", "MIT ISC", "invalid", "accepted as another license"],
    ["operator without a license", "MIT OR", "invalid", "accepted as another license"],
    ["operator in small letters", "MIT or ISC", "invalid", "accepted as another license"],
    ["empty brackets", "()", "invalid", "accepted as another license"],
    ["name that is not the identifier", "Apache 2.0", "invalid", "accepted as another license"],
    ["unknown identifier with a known beginning", "GPL-fictional", "invalid", "accepted as another license"],
    ["the same in a choice", "MIT OR GPL-fictional", "invalid", "accepted as another license"],
    ["the same for MPL", "MPL-2.0-fictional", "invalid", "accepted as another license"],
    ["two plus signs", "GPL-2.0++", "invalid", "accepted as another license"],
    ["unknown exception", "GPL-2.0-only WITH fictional", "invalid", "accepted as another license"],
    ["exception without a name", "MIT WITH", "invalid", "accepted as another license"],
    ["name of an object member", "constructor", "invalid", "accepted as another license"],
    ["Kelvin sign for a K", "\u212anuth-CTAN", "invalid", "accepted as another license"],
    ["prose", "Freeware; see the licence on our site", "invalid", "accepted as another license"],
    ["words that begin alike", "See license information; UNLICENSEDX", "invalid", "accepted as another license"],
    ["not Latin", "\u041b\u0438\u0446\u0435\u043d\u0437\u0438\u044f Acme", "invalid", "accepted as another license"],
    ["255 letters", "a".repeat(255), "invalid", "accepted as another license"],

    // the old form
    ["object form", { type: "MIT", url: "x" }, "unclear", "accepted, read as MIT"],
    ["list", ["MIT", "ISC"], "unclear", "accepted, read as a choice"],
    ["list of 100,000 entries", Array(100_000).fill("MIT"), "unclear", "refused as too long"],
  ];

  it("gives every entry of the table one answer, also with a LICENSE header beside it", async () => {
    const answers: Record<string, string[]> = {};
    for (const [name, entry] of rows) {
      answers[name] = [await read(entry), await read(entry, { LICENSE: "SPDX-License-Identifier: MIT\n" })];
    }
    expect(answers).toEqual(Object.fromEntries(rows.map(([name, , answer]) => [name, [answer, answer]])));
    expect(Object.keys(answers)).toHaveLength(rows.length);
  });

  it("tells the author of a refused entry what a valid one looks like", async () => {
    const outcomes: unknown[] = [];
    for (const entry of ["Freeware", ["MIT"], "x".repeat(256)]) {
      const result = await detectSpdxLicense(createPackageDir(entry));
      const message = result.tier === "reject" ? result.message : undefined;
      outcomes.push(message);
      expect(message).toContain('"MIT OR Apache-2.0"');
      expect(message).toContain('"SEE LICENSE IN <file>"');
      if (result.tier === "reject") expect(new LicenseDetectionRejectedError(result.reason).message).toBe(message);
    }
    expect(outcomes).toEqual([
      expect.stringContaining("not a valid one"),
      expect.stringContaining("unclear"),
      expect.stringContaining("longer than 255 bytes"),
    ]);
  });

  it("judges the entry of a manifest above 10 KiB", async () => {
    const dir = createPackageDir(undefined, {
      "package.json": JSON.stringify({ name: "x", notes: "n".repeat(20_000), license: "Freeware" }),
      LICENSE: "SPDX-License-Identifier: MIT\n",
    });
    expect(await detectSpdxLicense(dir)).toMatchObject({ tier: "reject", reason: "invalid" });
  });

  // red-first-pin: a package without the entry is decided by its header, as before
  it("a package without the entry is decided by its header, as before", async () => {
    for (const none of [undefined, null, ""]) {
      const header = (value: string) => read(none, { LICENSE: `SPDX-License-Identifier: ${value}\n` });
      expect(await read(none)).toBe("missing");
      expect(await read(none, { LICENSE: "MIT License\n" })).toBe("missing");
      expect(await header("MIT")).toBe("permissive");
      expect(await header("GPL-3.0-only")).toBe("copyleft");
      expect(await header("BUSL-1.1")).toBe("unknown");
      expect(await header("MIT OR Apache-2.0")).toBe("multi-license");
    }
    expect(new LicenseDetectionRejectedError("missing").message).toBe(
      "License could not be determined (missing). Clarify the license upstream or use a different package.",
    );
  });
});
