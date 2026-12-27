// SPDX license detection tests.

import { afterEach, describe, it, expect, vi } from "vitest";
import { detectSpdxLicense, LicenseDetectionRejectedError, type LicenseDetectionResult } from "@cinatra-ai/extensions/license-detection";
import { mkdirSync, mkdtempSync, promises, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readPackageManifest } from "@cinatra-ai/extensions/license-files";

/** A file of the package: its content, a folder (null) or a link to another file of the package. */
type Files = Record<string, string | Buffer | null | { link: string }>;

function createPackageDir(
  license: unknown,
  files: Files = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "license-test-"));
  const pkg = license !== undefined
    ? { name: "x", version: "0.0.0", license }
    : { name: "x", version: "0.0.0" };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    if (content === null) mkdirSync(join(dir, name));
    else if (typeof content === "object" && "link" in content) symlinkSync(content.link, join(dir, name));
    else writeFileSync(join(dir, name), content);
  }
  return dir;
}

it("readPackageManifest accepts a leading UTF-8 byte order mark", async () => {
  const manifest = { name: "x", license: "MIT" };
  const dir = createPackageDir(undefined, { "package.json": "\uFEFF" + JSON.stringify(manifest) });
  const outcome = await readPackageManifest(dir).catch((error: unknown) => error);
  expect(outcome).toEqual(manifest);
});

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
    expect(result).toEqual({
      tier: "reject",
      reason: "missing",
      message:
        'package.json names no license. Add a "license" entry with the name of the license, for example "MIT" or "Acme Commercial License".',
    });
  });

  it("falls back to LICENSE file with SPDX header when package.json#license is absent", async () => {
    const dir = createPackageDir(undefined, {
      LICENSE: "SPDX-License-Identifier: MIT\n\nMIT License text here.",
    });
    const result = await detectSpdxLicense(dir);
    expect(result).toEqual<LicenseDetectionResult>({ tier: "permissive", spdxId: "MIT" });
  });
});

// cinatra#6986: package.json can declare any license type, including an unknown
// name. Without an entry, only a known SPDX-License-Identifier header counts.
describe("the license entry of package.json", () => {
  const answerFor = async (fields: Record<string, unknown>, files: Files = {}) => {
    const manifest = JSON.stringify({ name: "x", version: "0.0.0", ...fields });
    const result = await detectSpdxLicense(createPackageDir(undefined, { "package.json": manifest, ...files }));
    return result.tier === "reject" ? result.reason : result.tier;
  };
  const read = (license: unknown, files?: Files) => answerFor({ license }, files);
  const bytes = (...values: number[]) => Buffer.from(values);
  const seeFile = (name: string) => `SEE LICENSE IN ${name}`;

  // The whole table by which the marketplace judges a submission, row by row,
  // with its answer: what it accepts must not be refused at the installation.
  // "file" is a refusal for the files of the archive, which are the last column.
  type Answer = "accepted" | "missing" | "too long" | "unclear" | "file";
  const TERMS: Files = { LICENSE: "Terms." };
  const EULA: Files = { "EULA.txt": "Terms." };
  const table: Array<[name: string, entry: unknown, marketplace: Answer, files?: Files]> = [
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
    ["UNLICENCED, LICENSE", "UNLICENCED", "accepted", TERMS],
    ["zero-width space behind it", "UNLICENSED\u200b", "accepted", TERMS],

    ["other spelling, small letters", "see licence in EULA.txt", "accepted", EULA],
    ["tab and line break in the phrase", "SEE\tLICENSE  IN\nEULA.txt", "accepted", EULA],
    ["no file named", "SEE LICENSE IN", "unclear"],
    ['name with "and", whole', seeFile("Terms and Conditions.txt"), "accepted", { "Terms and Conditions.txt": "Terms." }],
    ['name with "and", only a part', seeFile("Terms and Conditions.txt"), "file", { Terms: "Terms." }],
    ["text behind the name", seeFile("EULA.txt OR MIT"), "file", EULA],
    ["two phrases", seeFile("EULA.txt OR SEE LICENSE IN B"), "file", EULA],
    ["name with brackets", seeFile("EULA (EU).txt"), "accepted", { "EULA (EU).txt": "Terms." }],
    ["name in <>", seeFile("<EULA.txt>"), "file", EULA],
    ["name in quotes", seeFile('"./EULA.txt"'), "unclear"],
    ["one quote only", seeFile('"EULA.txt'), "file", EULA],
    ["name with an apostrophe", seeFile("Acme's terms"), "accepted", { "Acme's terms": "Terms." }],
    ["file called UNLICENSED", seeFile("UNLICENSED"), "accepted", { UNLICENSED: "Terms." }],
    ["folder", seeFile("legal/EULA.txt"), "unclear"],
    ["the folder itself", seeFile("legal"), "file", { legal: null }],
    ["path out of the package", seeFile("../EULA.txt"), "unclear"],
    ["path from the root", seeFile("/EULA.txt"), "unclear"],
    ["wrong case", seeFile("eula.txt"), "file", EULA],
    ["web address", seeFile("https://example.com"), "unclear"],
    ["the name with ./", seeFile("./EULA.txt"), "accepted", EULA],
    ["twice ./", seeFile("././EULA.txt"), "unclear"],
    ["a dot segment inside", seeFile("legal/./EULA.txt"), "unclear"],
    ["backslash", seeFile("legal\\EULA.txt"), "unclear"],
    ["only a dot", seeFile("."), "unclear"],
    ["only two dots", seeFile(".."), "unclear"],
    ["package.json", seeFile("package.json"), "file"],
    ["package.json in a folder", seeFile("docs/package.json"), "unclear"],
    [".env", seeFile(".env.local"), "file", { ".env.local": "Terms." }],
    ["a name of digits", seeFile("2026"), "accepted", { "2026": "Terms." }],
    [".env in a folder", seeFile("config/.env.local"), "unclear"],
    ["Package.json", seeFile("Package.json"), "file", { "Package.json": "Terms." }],
    ["cinatra/oas.json", seeFile("cinatra/oas.json"), "unclear"],

    ["UNLICENSED, no file", "UNLICENSED", "file"],
    ["UNLICENSED, LICENSE", "UNLICENSED", "accepted", TERMS],
    ["License.TXT", "UNLICENSED", "accepted", { "License.TXT": "Terms." }],
    ["copying", "UNLICENSED", "accepted", { copying: "Terms." }],
    ["LICENCE is no known name", "UNLICENSED", "file", { LICENCE: "Terms." }],
    ["LICENSE in a folder", "UNLICENSED", "file", { "docs/LICENSE": "Terms." }],
    ["LICENSE is a symbolic link", "UNLICENSED", "file", { "docs/terms": "Terms.", LICENSE: { link: "docs/terms" } }],
    ["LICENSE is a folder", "UNLICENSED", "file", { LICENSE: null }],
    ["empty file", "UNLICENSED", "file", { LICENSE: "" }],
    ["filler letters only", "UNLICENSED", "accepted", { LICENSE: "\u3164\n\u2800" }],
    ["UTF-8 byte order mark only", "UNLICENSED", "file", { LICENSE: bytes(0xef, 0xbb, 0xbf) }],
    ["UTF-16 byte order mark only", "UNLICENSED", "file", { LICENSE: bytes(0xff, 0xfe) }],
    ["the other UTF-16 mark only", "UNLICENSED", "file", { LICENSE: bytes(0xfe, 0xff) }],
    ["byte order mark and blanks", "UNLICENSED", "file", { LICENSE: "\ufeff \t\r\n" }],
    ["UTF-16 mark and blanks", "UNLICENSED", "file", { LICENSE: bytes(0xff, 0xfe, 0x20, 0, 0x0d, 0, 0x0a, 0) }],
    ["byte order mark and text", "UNLICENSED", "accepted", { LICENSE: "\ufeffTerms." }],
    ["UTF-16 mark and text", "UNLICENSED", "accepted", { LICENSE: bytes(0xff, 0xfe, 0x54, 0) }],
    ["Windows-1252 text", "UNLICENSED", "accepted", { LICENSE: Buffer.from("Lizenz f\u00fcr K\u00e4ufer", "latin1") }],
    ["byte order mark, old encoding", "UNLICENSED", "accepted", { LICENSE: bytes(0xef, 0xbb, 0xbf, 0xa0, 0x20) }],
    ["half a UTF-16 character", "UNLICENSED", "accepted", { LICENSE: bytes(0xff, 0xfe, 0, 0xd8, 0x20) }],
    ["UTF-16 text", "UNLICENSED", "accepted", { LICENSE: bytes(0xfe, 0xff, 4, 0x23) }],
    ["old encoding", "UNLICENSED", "accepted", { LICENSE: bytes(0xcb, 0xe8, 0xf6) }],
    ["exactly 1 MiB", "UNLICENSED", "accepted", { LICENSE: "T".padEnd(1024 * 1024) }],
    ["over 1 MiB, and a good one", "UNLICENSED", "accepted", { LICENSE: "T".padEnd(1024 * 1024 + 1), COPYING: "Terms." }],
    ["named file present", seeFile("EULA.txt"), "accepted", EULA],
    ["named file absent", seeFile("EULA.txt"), "file", TERMS],
    ["named file is a link", seeFile("EULA.txt"), "file", { "docs/terms": "Terms.", "EULA.txt": { link: "docs/terms" } }],
    ["named file is blank", seeFile("EULA.txt"), "file", { "EULA.txt": " \n" }],
    ["named file, mark only", seeFile("EULA.txt"), "file", { "EULA.txt": "\ufeff" }],
    ["named file, mark and text", seeFile("EULA.txt"), "accepted", { "EULA.txt": "\ufeffTerms." }],
    ["NUL bytes only", seeFile("EULA.txt"), "file", { "EULA.txt": "\0\0 \n" }],
    // Not here, because only an archive can hold them: a hard link, the same path
    // twice, a file outside package/ and a broken archive. The marketplace also
    // refuses a license text above 1 MiB; the app has no such limit.
  ];

  it("gives every entry of the marketplace's table its answer, with the same files", async () => {
    const here: Record<string, string> = {};
    for (const [name, entry, , files] of table) {
      const answer = await read(entry, files);
      // Any other refusal stays visible under its own name.
      here[name] =
        {
          permissive: "accepted", copyleft: "accepted", other: "accepted",
          "no-name": "missing", "too-long": "too long", "no-text": "file",
        }[answer] ?? answer;
    }
    expect(here).toEqual(Object.fromEntries(table.map(([name, , answer]) => [name, answer])));
    expect(Object.keys(here)).toHaveLength(table.length);
  });

  it("names the missing file, and says what counts for UNLICENSED", async () => {
    expect(await detectSpdxLicense(createPackageDir(seeFile("EULA.txt")))).toMatchObject({
      reason: "no-text", message: expect.stringContaining('"SEE LICENSE IN EULA.txt"'),
    });
    expect(await detectSpdxLicense(createPackageDir("UNLICENSED"))).toMatchObject({
      reason: "no-text", message: expect.stringContaining("LICENSE, LICENSE.md, LICENSE.txt or COPYING"),
    });
  });

  it("takes no license header from a link", async () => {
    const header = { "docs/terms": "SPDX-License-Identifier: MIT\n" };
    for (const name of ["LICENSE", "LICENSE.md", "COPYING", ".spdx"]) {
      expect(await read(undefined, { ...header, [name]: { link: "docs/terms" } }), name).toBe("missing");
    }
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
      "(GPL-3)": "copyleft",
      "MIT AND GPL-3": "copyleft",
      "GPL-3.0-only AND Commons-Clause": "copyleft",
      "MIT AND GPL-3.0-only WITH fictional": "copyleft",
      "GPL-3 OR (MIT AND AGPL-3)": "copyleft",
      "GPL-3-OR-later": "copyleft",
      "GPL-3 (or later)": "copyleft",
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
      // Not a known expression: the name of another license.
      Freeware: "other",
      Proprietary: "other",
      "Apache 2.0": "other",
      "MIT OR GPL-fictional": "other",
      "GPL-3 OR MIT": "other",
      "GPL-3 OR \u041b\u0438\u0446\u0435\u043d\u0437\u0438\u044f": "other",
      "GPL-3 OR (MIT": "other",
      "MIT AND Freeware": "other",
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

// cinatra#6986: a file that is there and cannot be read is not a missing one.
describe("license terms that cannot be read", () => {
  afterEach(() => vi.restoreAllMocks());

  const MIT = "SPDX-License-Identifier: MIT\n";
  const unreadable = (file: string) => ({
    tier: "reject",
    reason: "unreadable",
    message: `${file} of the package cannot be read, so its license is not known. Correct the file or its permissions, then try again.`,
  });
  /** `call` fails for the file `name` as it does without the permission. */
  function deny(call: "readFile" | "lstat" | "readdir", name: string) {
    const real = promises[call] as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(promises, call).mockImplementation(((file: string, ...rest: unknown[]) =>
      basename(file) === name
        ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, '${file}'`), { code: "EACCES" }))
        : real.call(promises, file, ...rest)) as never);
  }

  it("refuses the package instead of taking the terms of another file", async () => {
    deny("readFile", "EULA.txt");
    const dir = createPackageDir("SEE LICENSE IN EULA.txt", { "EULA.txt": "Terms.", LICENSE: MIT });
    expect(await detectSpdxLicense(dir)).toEqual(unreadable("EULA.txt"));
  });

  it("refuses UNLICENSED when one of its license files cannot be read", async () => {
    deny("readFile", "LICENSE");
    expect(await detectSpdxLicense(createPackageDir("UNLICENSED", { COPYING: "Terms.", LICENSE: "More terms." }))).toEqual(unreadable("LICENSE"));
  });

  it("reads no license header past a file or a manifest that cannot be read", async () => {
    const answers: unknown[] = [];
    deny("readFile", "LICENSE");
    answers.push(await detectSpdxLicense(createPackageDir(undefined, { LICENSE: "GPL-3.0", COPYING: MIT })));
    vi.restoreAllMocks();
    deny("lstat", "LICENSE");
    answers.push(await detectSpdxLicense(createPackageDir(undefined, { LICENSE: "GPL-3.0", COPYING: MIT })));
    vi.restoreAllMocks();
    answers.push(await detectSpdxLicense(createPackageDir(undefined, { "package.json": '{ "license": "UNLICENSED"', LICENSE: MIT })));
    expect(answers).toEqual([unreadable("LICENSE"), unreadable("LICENSE"), unreadable("package.json")]);
  });

  it("refuses a folder that cannot be listed", async () => {
    const dir = createPackageDir("UNLICENSED", { LICENSE: "Terms." });
    deny("readdir", basename(dir));
    expect(await detectSpdxLicense(dir)).toEqual(unreadable("The folder"));
  });
});

// cinatra#6986: a file that the app writes over later would lose the license text.
describe("a name that cannot hold the license text", () => {
  it("is refused with a sentence that says so, and is no license file; README.md can hold it", async () => {
    const reserved = [
      ".cinatra-published.json", ".Cinatra-Published.json", ".cinatra-in-progress.json", ".cinatra-store.json",
      ".cinatra-required-seed.json", ".cinatra-skill-source.json", "package.json", "manifest.json", "agent.json", ".env.example", ".gitignore",
    ];
    const dirs = [...reserved, "README.md"].map((name) =>
      createPackageDir(`SEE LICENSE IN ${name}`, name === "package.json" ? {} : { [name]: "Terms." }));
    const answers: Record<string, unknown> = {};
    for (const [at, name] of reserved.entries()) answers[name] = await detectSpdxLicense(dirs[at]);
    expect(answers).toEqual(Object.fromEntries(reserved.map((name) => [name, {
      tier: "reject",
      reason: "no-text",
      message:
        `package.json declares "SEE LICENSE IN ${name}", but a file with that name cannot hold the license text: ` +
        "publishing or installing the package replaces it or leaves it out. " +
        "Put the text in another file, for example LICENSE.txt, and name that file.",
    }])));
    const { listPackageLicenseFiles } = await import("@cinatra-ai/extensions/license-files");
    const listed: string[][] = [];
    for (const dir of dirs) listed.push(await listPackageLicenseFiles(dir));
    expect(listed).toEqual([...reserved.map(() => []), ["README.md"]]);
  });
});
