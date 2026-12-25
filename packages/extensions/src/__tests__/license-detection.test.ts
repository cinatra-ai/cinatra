// SPDX license detection tests.

import { describe, it, expect, vi } from "vitest";
import { licenseTextFileNames, packageLicenseFileNames } from "@cinatra-ai/extension-types";
import { detectSpdxLicense, LicenseDetectionRejectedError, type LicenseDetectionResult } from "@cinatra-ai/extensions/license-detection";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

function createPackageDir(
  license: string | undefined,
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

// cinatra#6986: every type of license is accepted; only a missing one is refused.
describe("detectSpdxLicense - any other declared license", () => {
  it.each(["BUSL-1.1", "Proprietary-Closed", "Acme Commercial License 2.0", "LicenseRef-Acme", "Free for personal use (ask us)"])(
    "passes %s as declared",
    async (license) => {
      expect(await detectSpdxLicense(createPackageDir(license))).toEqual({ tier: "declared", license });
    },
  );

  it.each([
    ["MIT OR Apache-2.0", "permissive"],
    ["(MIT AND ISC)", "permissive"],
    ["MIT OR GPL-3.0", "permissive"],
    ["Apache-2.0 WITH LLVM-exception", "permissive"],
    ["MIT AND GPL-3.0", "copyleft"],
    ["GPL-3.0-only OR AGPL-3.0-only", "copyleft"],
    ["(MIT OR GPL-3.0) AND LGPL-2.1", "copyleft"],
    ["GPL-2.0 WITH Classpath-exception-2.0", "copyleft"],
    ["BUSL-1.1 AND GPL-3.0", "copyleft"],
  ])("reads the expression %s as %s", async (license, tier) => {
    expect(await detectSpdxLicense(createPackageDir(license))).toEqual({ tier, spdxId: license });
  });

  it.each(["BUSL-1.1 OR GPL-3.0", "MIT AND", "(GPL-3.0", "GPL-3.0 (see file)"])(
    "passes %s as declared: one choice needs no acknowledgement, or it is no expression",
    async (license) => {
      expect(await detectSpdxLicense(createPackageDir(license))).toEqual({ tier: "declared", license });
    },
  );

  it("reads the deprecated object and array forms", async () => {
    const withLicense = (license: unknown) =>
      createPackageDir(undefined, { "package.json": JSON.stringify({ name: "x", version: "1.0.0", license }) });
    expect(await detectSpdxLicense(withLicense({ type: "MIT", url: "https://example.com" }))).toEqual({ tier: "permissive", spdxId: "MIT" });
    expect(await detectSpdxLicense(withLicense([{ type: "MIT" }, { type: "GPL-3.0" }]))).toEqual({
      tier: "permissive",
      spdxId: "(MIT OR GPL-3.0)",
    });
    expect(await detectSpdxLicense(withLicense({}))).toEqual({ tier: "reject", reason: "missing" });
    expect(await detectSpdxLicense(withLicense("  "))).toEqual({ tier: "reject", reason: "missing" });
  });

  it("asks UNLICENSED and SEE LICENSE IN for the license text", async () => {
    const see = "SEE LICENSE IN EULA.txt";
    expect(await detectSpdxLicense(createPackageDir("UNLICENSED"))).toEqual({ tier: "reject", reason: "text-missing", license: "UNLICENSED" });
    expect(await detectSpdxLicense(createPackageDir("UNLICENSED", { "License.txt": "All rights reserved." }))).toEqual({
      tier: "declared",
      license: "UNLICENSED",
    });
    expect(await detectSpdxLicense(createPackageDir("UNLICENSED", { LICENSE: " \n" }))).toMatchObject({ reason: "text-missing" });
    expect(await detectSpdxLicense(createPackageDir(see, { LICENSE: "Another text." }))).toEqual({
      tier: "reject",
      reason: "text-missing",
      license: see,
      file: "EULA.txt",
    });
    expect(await detectSpdxLicense(createPackageDir("SEE LICENSE IN ./EULA.txt", { "EULA.txt": "Terms." }))).toEqual({
      tier: "declared",
      license: "SEE LICENSE IN ./EULA.txt",
    });
  });

  it("takes everything after SEE LICENSE IN as one file name", async () => {
    for (const file of ["Terms and Conditions.txt", "TERMS AND CONDITIONS.txt"]) {
      const license = `See Licence in ${file}`;
      expect(await detectSpdxLicense(createPackageDir(license, { [file]: "Terms." }))).toEqual({ tier: "declared", license });
      expect(await detectSpdxLicense(createPackageDir(license, { [file.split(" ")[0]]: "Terms." }))).toMatchObject({ reason: "text-missing", file });
    }
  });

  it("reads a SEE LICENSE IN declaration across a line break, and names no file with one inside", async () => {
    const files = { "EULA.txt": "Terms." };
    expect(await detectSpdxLicense(createPackageDir("SEE LICENSE IN\nEULA.txt", files))).toMatchObject({ tier: "declared" });
    expect(await detectSpdxLicense(createPackageDir("SEE LICENSE IN EULA.txt\nEULA.txt", files))).toMatchObject({
      reason: "text-missing",
      file: null,
    });
  });

  it("never follows a license file name out of the package folder", async () => {
    const outside = createPackageDir("MIT", { "outside.txt": "Text outside." });
    for (const file of [`../${basename(outside)}/outside.txt`, join(outside, "outside.txt"), "a/../../x", ".env"]) {
      expect(await detectSpdxLicense(createPackageDir(`SEE LICENSE IN ${file}`))).toMatchObject({ reason: "text-missing", file: null });
    }
    const linked = createPackageDir("SEE LICENSE IN EULA.txt");
    symlinkSync(join(outside, "outside.txt"), join(linked, "EULA.txt"));
    expect(await detectSpdxLicense(linked)).toMatchObject({ reason: "text-missing", file: "EULA.txt" });
  });

  it("never splits a text that holds UNLICENSED or SEE LICENSE IN: it passes as unclear", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const license of ["MIT OR(UNLICENSED)", "MIT and UNLICENCED", "MIT AND SEE LICENSE IN LICENSE.txt", "(SEE LICENSE IN EULA.txt)"]) {
      expect(await detectSpdxLicense(createPackageDir(license))).toEqual({ tier: "declared", license, unclear: true });
    }
    expect(warn).toHaveBeenCalledTimes(4);
    const listed = createPackageDir(undefined, {
      "package.json": JSON.stringify({ name: "x", version: "1.0.0", licenses: [{ type: "MIT" }, { type: "SEE LICENSE IN EULA.txt" }] }),
    });
    expect(await detectSpdxLicense(listed)).toMatchObject({ license: "(MIT OR SEE LICENSE IN EULA.txt)", unclear: true });
    const copyleft = "GPL-3.0 AND SEE LICENSE IN X.txt";
    expect(await detectSpdxLicense(createPackageDir(copyleft))).toEqual({ tier: "copyleft", spdxId: copyleft });
    warn.mockRestore();
    expect(await detectSpdxLicense(createPackageDir("Unlicense"))).toEqual({ tier: "permissive", spdxId: "Unlicense" });
  });

  it("reads a declaration without a visible character as none", async () => {
    for (const license of ["\u3164", "\u200b\u2060", "\u00a0"]) {
      expect(await detectSpdxLicense(createPackageDir(license))).toEqual({ tier: "reject", reason: "missing" });
    }
  });

  it("reads at most eight spellings of the license file name", () => {
    const names = Array.from({ length: 128 }, (_, n) => [..."license"].map((c, i) => (n & (1 << i) ? c.toUpperCase() : c)).join(""));
    expect(licenseTextFileNames([...names, ...names])).toHaveLength(8);
    expect(packageLicenseFileNames([...names, ".spdx", "EULA.txt"], { license: "SEE LICENSE IN EULA.txt" })).toHaveLength(10);
  });

  it("counts a file as license text only when a person can see something in it", async () => {
    const see = "SEE LICENSE IN EULA.txt";
    const withText = (content: string | Buffer) => {
      const dir = createPackageDir(see);
      writeFileSync(join(dir, "EULA.txt"), content);
      return detectSpdxLicense(dir);
    };
    for (const blank of ["", " \n\t", "\ufeff", "\u00a0\u2003\u3000", "\u200b\u2060\ufeff", "\u3164", Buffer.from([0xff, 0xfe, 0x20, 0x00])]) {
      expect(await withText(blank)).toMatchObject({ reason: "text-missing", file: "EULA.txt" });
    }
    expect(await withText(Buffer.from([0xa9, 0x20, 0x4d, 0xfc]))).toEqual({ tier: "declared", license: see });
    expect(await withText("a".repeat(1024 * 1024 + 1))).toEqual({ tier: "reject", reason: "text-too-large", license: see, file: "EULA.txt" });
  });

  it("names a file at the top level of the package only", async () => {
    for (const file of ["terms/EULA.txt", "cinatra/LICENSE", "./cinatra/oas.json", "terms\\EULA.txt", "/EULA.txt", "package.json", "./package.json", ""]) {
      const dir = createPackageDir(`SEE LICENSE IN ${file}`, { "EULA.txt": "Terms." });
      for (const folder of ["terms", "cinatra"]) {
        mkdirSync(join(dir, folder));
        for (const name of ["EULA.txt", "LICENSE", "oas.json"]) writeFileSync(join(dir, folder, name), "Terms.");
      }
      expect(await detectSpdxLicense(dir), file).toMatchObject({ reason: "text-missing", file: null });
    }
    const see = "SEE LICENSE IN eula.txt";
    expect(await detectSpdxLicense(createPackageDir(see, { "EULA.txt": "Terms." }))).toMatchObject({ reason: "text-missing", file: "eula.txt" });
  });

  it("does not count a symlink as a license text, also inside the package", async () => {
    for (const [license, name] of [["UNLICENSED", "LICENSE"], ["SEE LICENSE IN EULA.txt", "EULA.txt"]]) {
      const dir = createPackageDir(license, { "terms.txt": "Terms." });
      symlinkSync("terms.txt", join(dir, name));
      expect(await detectSpdxLicense(dir)).toMatchObject({ tier: "reject", reason: "text-missing" });
    }
  });

  it("calls a declaration above 1,000 characters unclear, and still asks for the acknowledgement", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const of = (length: number) => "Acme ".padEnd(length, "x");
    expect(await detectSpdxLicense(createPackageDir(of(1000)))).toEqual({ tier: "declared", license: of(1000) });
    expect(warn).not.toHaveBeenCalled();
    expect(await detectSpdxLicense(createPackageDir(of(1001)))).toEqual({ tier: "declared", license: of(1001), unclear: true });
    expect(await detectSpdxLicense(createPackageDir(`SEE LICENSE IN ${of(1001)}`))).toMatchObject({ tier: "declared", unclear: true });
    expect(await detectSpdxLicense(createPackageDir(`MIT${" ".repeat(998)}`))).toMatchObject({ tier: "declared", unclear: true });
    const mit = Array(200).fill("MIT").join(" OR ");
    expect(await detectSpdxLicense(createPackageDir(mit))).toMatchObject({ tier: "declared", unclear: true });
    const gpl = Array(80).fill("GPL-3.0-only").join(" OR ");
    expect(await detectSpdxLicense(createPackageDir(gpl))).toEqual({ tier: "copyleft", spdxId: gpl.slice(0, 1000) });
    warn.mockRestore();
  });

  it("judges a long declaration of blanks in linear time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blanks = " \t\u00a0".repeat(300_000);
    for (const license of [`a${blanks}b`, `SEE${blanks}LICENSE`, `SEE LICENSE IN ${blanks}x`]) {
      const started = performance.now();
      const dir = createPackageDir(undefined, { "package.json": JSON.stringify({ license: license.slice(0, 500_000) }) });
      expect(await detectSpdxLicense(dir)).toMatchObject({ tier: "declared", unclear: true });
      expect(performance.now() - started).toBeLessThan(2_000);
    }
    warn.mockRestore();
  });

  it("asks for the acknowledgement when invisible characters stand in a copyleft identifier", async () => {
    expect(await detectSpdxLicense(createPackageDir("GPL-\u200b3.0\u2060"))).toMatchObject({ tier: "copyleft" });
  });

  it("takes only known identifiers from the header line of a license file", async () => {
    const header = (value: string, files: Record<string, string> = {}) =>
      detectSpdxLicense(createPackageDir(undefined, { LICENSE: `SPDX-License-Identifier:${value}`, ...files }));
    expect(await header(" MIT OR GPL-3.0-only\nText")).toEqual({ tier: "permissive", spdxId: "MIT OR GPL-3.0-only" });
    expect(await header(" MIT AND GPL-3.0")).toEqual({ tier: "copyleft", spdxId: "MIT AND GPL-3.0" });
    for (const value of [
      "\nCopyright 2026 Acme",
      " \r\nMIT",
      " Acme Commercial License",
      " BUSL-1.1",
      " GPL-3.0 AND Acme",
      " MIT OR",
      " UNLICENSED",
      " SEE LICENSE IN EULA.txt",
    ]) {
      // The first header line decides, as before: a later file does not overrule it.
      expect(await header(value, { "EULA.txt": "Terms.", COPYING: "SPDX-License-Identifier: MIT" }), value).toEqual({ tier: "reject", reason: "missing" });
    }
    const cut = `${"x".repeat(10 * 1024 - 28)}\nSPDX-License-Identifier: MIT AND GPL-3.0`;
    expect(await detectSpdxLicense(createPackageDir(undefined, { LICENSE: cut }))).toEqual({ tier: "reject", reason: "missing" });
  });

  it("reads package.json whole, and refuses one above 1 MiB", async () => {
    const manifest = (license: string, size: number) =>
      createPackageDir(undefined, {
        "package.json": JSON.stringify({ name: "x", version: "1.0.0", description: "d".repeat(size), license }),
        LICENSE: "SPDX-License-Identifier: MIT",
      });
    expect(await detectSpdxLicense(manifest("GPL-3.0", 20_000))).toEqual({ tier: "copyleft", spdxId: "GPL-3.0" });
    expect(await detectSpdxLicense(manifest("Acme", 20_000))).toEqual({ tier: "declared", license: "Acme" });
    const tooLarge = { tier: "reject", reason: "manifest-too-large" } as const;
    expect(await detectSpdxLicense(manifest("MIT", 1024 * 1024))).toEqual(tooLarge);
    expect(new LicenseDetectionRejectedError(tooLarge).message).toMatch(/package\.json is larger than 1 MiB/);
  });

  it("says what is missing", () => {
    expect(new LicenseDetectionRejectedError({ tier: "reject", reason: "missing" }).message).toMatch(/names no license/);
    expect(
      new LicenseDetectionRejectedError({ tier: "reject", reason: "text-missing", license: "SEE LICENSE IN EULA.txt", file: "EULA.txt" }).message,
    ).toContain('holds no file "EULA.txt"');
  });
});
