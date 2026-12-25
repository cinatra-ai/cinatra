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
// excluded, a name nobody knows included.
describe("the license entry of package.json", () => {
  const answerFor = async (fields: Record<string, unknown>, files: Record<string, string> = {}) => {
    const manifest = JSON.stringify({ name: "x", version: "0.0.0", ...fields });
    const result = await detectSpdxLicense(createPackageDir(undefined, { "package.json": manifest, ...files }));
    return result.tier === "reject" ? result.reason : result.tier;
  };
  const read = (license: unknown, files?: Record<string, string>) => answerFor({ license }, files);
  const seeFile = (name: string) => `SEE LICENSE IN ${name}`;

  // The whole table by which the marketplace judges a submission, row by row,
  // with its answer: what it accepts must not be refused at the installation.
  // "file" is a refusal for the files of the archive, which nothing here reads.
  type Answer = "accepted" | "missing" | "too long" | "unclear" | "file";
  const table: Array<[name: string, entry: unknown, marketplace: Answer]> = [
    ["null", null, "missing"],
    ["number", 5, "missing"],
    ["true", true, "missing"],
    ["false", false, "missing"],
    ["empty object or list", [], "missing"],
    ["object without a type", { url: "https://example.com" }, "missing"],
    ["object, type is a list", { type: ["MIT"] }, "missing"],
    ["tab and line break", "\t\n", "missing"],
    ["no-break and zero-width space", "\u00a0\u200b\ufeff", "missing"],
    ["Hangul filler", "\u3164", "missing"],
    ["other filler letters", "\u115f\u1160\uffa0\u2800", "missing"],
    ["a combining mark alone", "\u0301", "missing"],

    ["MIT", "MIT", "accepted"],
    ["blanks around it", " MIT\n", "accepted"],
    ["object form", { type: "MIT", url: "x" }, "accepted"],
    ["expression", "(MIT OR(Apache-2.0)) AND ISC", "accepted"],
    ["Unlicense is a licence", "Unlicense", "accepted"],
    ["The Unlicense, in an expression", "MIT OR Unlicense", "accepted"],
    ["a reference with the word in it", "LicenseRef-Unlicensed OR MIT", "accepted"],
    ["prose", "Freeware; see the licence on our site", "accepted"],
    ["words that begin alike", "See license information; UNLICENSEDX", "accepted"],
    ["not Latin", "\u041b\u0438\u0446\u0435\u043d\u0437\u0438\u044f Acme", "accepted"],
    ["255 bytes", "a".repeat(255), "accepted"],
    ["256 bytes", "a".repeat(256), "too long"],
    ["128 letters of two bytes", "\u00e4".repeat(128), "too long"],
    ["blanks do not count as length", `${" ".repeat(300)}MIT`, "accepted"],

    ["OR", "MIT OR UNLICENSED", "unclear"],
    ["OR and a bracket, no space", "MIT OR(UNLICENSED)", "unclear"],
    ["bracket around it", "(UNLICENSED)", "unclear"],
    ["quotes around it", '"UNLICENSED"', "unclear"],
    ["slash", "MIT/UNLICENCED", "unclear"],
    ["tab and line break as separators", "MIT\tOR\nunlicensed", "unclear"],
    ["no-break space as separator", "MIT\u00a0OR\u00a0UNLICENSED", "unclear"],
    ["full stop", "UNLICENSED.", "unclear"],
    ["invisible letter inside", "UNLI\u200bCENSED", "unclear"],
    ["filler behind it", "UNLICENSED\u3164", "unclear"],
    ["file phrase behind OR", "MIT OR SEE LICENSE IN EULA.txt", "unclear"],
    ["file phrase in brackets", "(SEE LICENSE IN EULA.txt)", "unclear"],
    ["file phrase in prose", "Commercial, see licence in EULA.txt", "unclear"],
    ["reference beside the whole value", "LicenseRef-A OR(UNLICENSED)", "unclear"],

    ["UNLICENCED, no file", "UNLICENCED", "file"],
    ["small letters, no file", "unlicensed", "file"],
    ["UNLICENCED, LICENSE", "UNLICENCED", "accepted"],
    ["zero-width space behind it", "UNLICENSED\u200b", "accepted"],

    ["other spelling, small letters", "see licence in EULA.txt", "accepted"],
    ["tab and line break in the phrase", "SEE\tLICENSE  IN\nEULA.txt", "accepted"],
    ["no file named", "SEE LICENSE IN", "unclear"],
    ['name with "and", whole', seeFile("Terms and Conditions.txt"), "accepted"],
    ['name with "and", only a part', seeFile("Terms and Conditions.txt"), "file"],
    ["text behind the name", seeFile("EULA.txt OR MIT"), "file"],
    ["two phrases", seeFile("EULA.txt OR SEE LICENSE IN B"), "file"],
    ["name with brackets", seeFile("EULA (EU).txt"), "accepted"],
    ["name in <>", seeFile("<EULA.txt>"), "file"],
    ["name in quotes", seeFile('"./EULA.txt"'), "unclear"],
    ["one quote only", seeFile('"EULA.txt'), "file"],
    ["name with an apostrophe", seeFile("Acme's terms"), "accepted"],
    ["file called UNLICENSED", seeFile("UNLICENSED"), "accepted"],
    ["folder", seeFile("legal/EULA.txt"), "unclear"],
    ["the folder itself", seeFile("legal"), "file"],
    ["path out of the package", seeFile("../EULA.txt"), "unclear"],
    ["path from the root", seeFile("/EULA.txt"), "unclear"],
    ["wrong case", seeFile("eula.txt"), "file"],
    ["web address", seeFile("https://example.com"), "unclear"],
    ["the name with ./", seeFile("./EULA.txt"), "accepted"],
    ["twice ./", seeFile("././EULA.txt"), "unclear"],
    ["a dot segment inside", seeFile("legal/./EULA.txt"), "unclear"],
    ["backslash", seeFile("legal\\EULA.txt"), "unclear"],
    ["only a dot", seeFile("."), "unclear"],
    ["only two dots", seeFile(".."), "unclear"],
    ["package.json", seeFile("package.json"), "file"],
    ["package.json in a folder", seeFile("docs/package.json"), "unclear"],
    [".env", seeFile(".env.local"), "file"],
    ["a name of digits", seeFile("2026"), "accepted"],
    [".env in a folder", seeFile("config/.env.local"), "unclear"],
    ["Package.json", seeFile("Package.json"), "file"],
    ["cinatra/oas.json", seeFile("cinatra/oas.json"), "unclear"],

    // Rows of one entry each that differ only in the files of the archive.
    ...[
      "UNLICENSED, LICENSE", "License.TXT", "copying", "./LICENSE in the archive", "filler letters only",
      "byte order mark and text", "UTF-16 mark and text", "Windows-1252 text", "byte order mark, old encoding",
      "half a UTF-16 character", "UTF-16 text", "old encoding", "exactly 1 MiB", "over 1 MiB, and a good one",
      "twice, and a good one",
    ].map((name): [string, string, Answer] => [name, "UNLICENSED", "accepted"]),
    ...[
      "UNLICENSED, no file", "LICENCE is no known name", "LICENSE in a folder", "LICENSE outside package/",
      "LICENSE is a symbolic link", "LICENSE is a hard link", "LICENSE is a folder", "empty file",
      "UTF-8 byte order mark only", "UTF-16 byte order mark only", "the other UTF-16 mark only",
      "byte order mark and blanks", "UTF-16 mark and blanks", "over 1 MiB", "the same path twice",
      "the same path twice, other name", "broken archive",
    ].map((name): [string, string, Answer] => [name, "UNLICENSED", "file"]),
    ...["named file, mark and text", "named file present"].map((name): [string, string, Answer] => [name, seeFile("EULA.txt"), "accepted"]),
    ...[
      "named file, mark only", "named file absent", "named file is a link", "named file is blank", "named file twice",
      "named file over 1 MiB", "NUL bytes only",
    ].map((name): [string, string, Answer] => [name, seeFile("EULA.txt"), "file"]),
  ];

  it("gives every entry of the marketplace's table its answer, apart from the files", async () => {
    const here: Record<string, string> = {};
    for (const [name, entry] of table) {
      const answer = await read(entry);
      // Any other refusal stays visible under its own name.
      here[name] =
        { permissive: "accepted", copyleft: "accepted", other: "accepted", "no-name": "missing", "too-long": "too long" }[answer] ?? answer;
    }
    expect(here).toEqual(Object.fromEntries(table.map(([name, , answer]) => [name, answer === "file" ? "accepted" : answer])));
    expect(Object.keys(here)).toHaveLength(table.length);
  });

  // The old `licenses` field counts as no entry, here and at the marketplace.
  const lists: Array<[name: string, fields: Record<string, unknown>]> = [
    ["no field", {}],
    ["null, and a list", { license: null, licenses: ["MIT"] }],
    ["empty, and a list", { license: "", licenses: ["MIT"] }],
    ["list, second entry invisible", { licenses: ["MIT", "\u3164"] }],
    ["list, nested list", { licenses: ["MIT", ["MIT"]] }],
    ["list, all entries empty", { licenses: ["", null] }],
    ["list over 255 bytes in all", { licenses: ["a".repeat(130), "b".repeat(130)] }],
    ["list, one entry is unclear", { licenses: ["MIT", "ISC OR UNLICENSED"] }],
    ["list, both whole values", { licenses: ["UNLICENSED", { type: "SEE LICENSE IN EULA.txt" }] }],
    ["list, the second file absent", { licenses: ["UNLICENSED", "SEE LICENSE IN EULA.txt"] }],
    ["list, UNLICENSED without a text", { licenses: ["SEE LICENSE IN EULA.txt", "UNLICENSED"] }],
    ["the list as one string", { licenses: "MIT" }],
    ["the list as one object", { licenses: { type: "UNLICENSED" } }],
  ];

  // red-first-pin: a package with only the old list has no license entry, as before
  it("a package with only the old list has no license entry, as before", async () => {
    for (const [name, fields] of lists) expect(await answerFor(fields), name).toBe("missing");
  });

  // The class and the acknowledgement of an accepted entry.
  it("asks for the acknowledgement for a copyleft license that no choice avoids, listed or not", async () => {
    const expected: Record<string, string> = {
      "apache-2.0": "permissive",
      "(MIT OR Apache-2.0)": "permissive",
      "MIT AND (ISC OR (GPL-3.0-only OR MPL-2.0))": "permissive",
      "GPL-3.0-only AND MIT OR MIT": "permissive",
      "GPL-2.0": "copyleft",
      "GPL-2.0+": "copyleft",
      "gpl-3.0-only": "copyleft",
      "MIT AND GPL-3.0": "copyleft",
      "GPL-3.0-only OR (MIT AND LGPL-2.1-only)": "copyleft",
      "GPL-2.0-only WITH Classpath-exception-2.0": "copyleft",
      // One name that begins like a copyleft license, listed or not.
      "GPL-3": "copyleft",
      "GPL-v3": "copyleft",
      "gpl-3": "copyleft",
      "AGPL-3": "copyleft",
      "LGPL-3": "copyleft",
      "GPL-3.0.": "copyleft",
      "GPL-fictional": "copyleft",
      "MPL-2.0-fictional": "copyleft",
      "GPL-2.0++": "copyleft",
      "GPL-3.0-only and MIT": "copyleft",
      "GPL-3.0-only with Classpath-exception-2.0": "copyleft",
      "GPL-2.0-only WITH fictional": "copyleft",
      "Apache-2.0+": "other",
      "BUSL-1.1": "other",
      "CC0-1.0": "other",
      "LicenseRef-Acme": "other",
      "MIT OR LicenseRef-Acme": "other",
      UNLICENSED: "other",
      "SEE LICENSE IN EULA.txt": "other",
      // Not a known expression: the name of another license.
      Freeware: "other",
      Proprietary: "other",
      "Apache 2.0": "other",
      "MIT OR GPL-fictional": "other",
      "MIT AND GPL-fictional": "other",
      // Blanks and tabs separate; one letter outside ASCII makes the text no expression.
      "MIT  OR\tISC": "permissive",
      "MIT OR ISC\u00e4": "other",
      "MIT AND GPL-3.0-only\u00e4": "other",
      "(GPL-3": "other",
      "GPL 3": "other",
      GPLv3: "other",
      "(MIT": "other",
      "MIT)": "other",
      "MIT ISC": "other",
      "MIT OR": "other",
      "MIT or ISC": "other",
      "()": "other",
      "\u212anuth-CTAN": "other",
      constructor: "other",
      ["(".repeat(255)]: "other",
    };
    const answers: Record<string, string> = {};
    for (const entry of Object.keys(expected)) answers[entry] = await read(entry);
    expect(answers).toEqual(expected);
  });

  it("never expands a list and never reads a license header beside an entry", async () => {
    const files = { LICENSE: "SPDX-License-Identifier: MIT\n" };
    for (const entry of [["MIT"], Array(100_000).fill("MIT"), 5, false, "\t"]) {
      expect(await read(entry, files)).toBe("no-name");
    }
    expect(await read("(".repeat(100_000), files)).toBe("too-long");
    expect(await read({ type: "MIT OR UNLICENSED" }, files)).toBe("unclear");
  });

  it("carries the declared text on", async () => {
    for (const entry of ["Acme  Commercial License", { type: "Acme  Commercial License" }]) {
      expect(await detectSpdxLicense(createPackageDir(entry))).toEqual({ tier: "other", spdxId: "Acme  Commercial License" });
    }
  });

  it("tells the author of a refused entry what a valid one looks like", async () => {
    const outcomes: unknown[] = [];
    for (const entry of [["MIT"], "x".repeat(256), "MIT OR UNLICENSED"]) {
      const result = await detectSpdxLicense(createPackageDir(entry));
      const message = result.tier === "reject" ? result.message : undefined;
      outcomes.push(message);
      expect(message).toContain('"MIT OR Apache-2.0"');
      expect(message).toContain('"SEE LICENSE IN <file>"');
      if (result.tier === "reject") expect(new LicenseDetectionRejectedError(result.reason).message).toBe(message);
    }
    expect(outcomes).toEqual([
      expect.stringContaining("does not name one license"),
      expect.stringContaining("longer than 255 bytes"),
      expect.stringContaining("is unclear"),
    ]);
  });

  it("judges the entry of a manifest above 10 KiB", async () => {
    const dir = createPackageDir(undefined, {
      "package.json": JSON.stringify({ name: "x", notes: "n".repeat(20_000), license: "MIT OR UNLICENSED" }),
      LICENSE: "SPDX-License-Identifier: MIT\n",
    });
    expect(await detectSpdxLicense(dir)).toMatchObject({ tier: "reject", reason: "unclear" });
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
