// cinatra#7704: the import of an agent file (detectSpdxLicense) refuses a folder exactly
// where the check reports the license of an agent with the same files, but for one stated
// limit. Both take one decision; the table says the import's answer beside each case, every
// pairing of an entry with a kind of license file is compared as well, and a file that cannot
// be read ends both.

import { mkdirSync, mkdtempSync, promises, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { LICENSE_CASES } from "../../../../scripts/extensions/__tests__/agent-license-cases.mjs";
import { checkExtensionFiles } from "../../check/src/index.mjs";
import { licenseDeclarationFindings } from "../../check/src/license-declaration.mjs";
import { detectSpdxLicense } from "../license-detection";

const root = mkdtempSync(join(tmpdir(), "license-check-parity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * Does the check report the license of these files? Only the findings of the license rules count: a finding
 * about the capitals of a name can stand beside them, and would hide that the license finding is missing.
 */
function reportsLicense(files: Record<string, string>): boolean {
  const found = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings;
  return found.some((f: { rule: string }) => f.rule.startsWith("manifest.license-") && !f.rule.startsWith("manifest.license-text"));
}

function folderOf(files: Record<string, string>): string {
  const folder = mkdtempSync(join(root, "agent-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  }
  return folder;
}

// The stated limit: the import reads an SPDX header when package.json names no license at all;
// the check asks for the entry there, as it did before.
describe.each(LICENSE_CASES)("%s", (_case, license, more, _agent, _connector, answer) => {
  it("gets from the import the answer beside it, and from the check the same but for the stated limit", async () => {
    const files: Record<string, string> = { "package.json": JSON.stringify({ name: "@example-org/made-up-agent", version: "0.1.0", ...license, cinatra: { kind: "agent" } }), ...more };
    const folder = folderOf(files);
    expect((await detectSpdxLicense(folder)).tier === "reject").toBe(answer === "refuses");
    expect(reportsLicense(files)).toBe(answer !== "takes");
  });
});

// Every form an entry can take beside every kind of license file. A check with a looser or a
// narrower reading than the import's disagrees with it on one of these pairs.
const TERMS = "Terms of the made-up license.\n";
const HEADER = "SPDX-License-Identifier: MIT\n";
const TEXTS = [
  "", "  ", "MIT", "MIT OR Apache-2.0", "GPL-3.0-only", "Made Up", "A".repeat(255), "A".repeat(256), `${"\u00e4".repeat(127)}a`, "\u00e4".repeat(128),
  "\u200b\u200b", "LicenseRef-Unlicensed", "UNLICENSED", "Unlicenced", " unlicensed ", "UNLICENSED for now", "SEE LICENSE IN terms.txt", "SEE LICENCE IN terms.txt",
  "SEE LICENSE IN ./terms.txt", "SEE LICENSE IN docs/terms.txt", "SEE LICENSE IN docs\\terms.txt", "SEE LICENSE IN .gitignore", "SEE LICENSE IN", "SEE LICENSE IN ..", "SEE LICENSE IN .",
  "MIT or SEE LICENSE IN terms.txt", "UNLI\u200bCENSED for now", "SEE\u200bLICENSE IN terms.txt", "SEE LICENSE IN manifest.json", "SEE LICENSE IN agent.json", "SEE LICENSE IN package.json",
  "SEE LICENSE IN .env", "SEE LICENSE IN .cinatra-marker",
];
const ENTRIES: unknown[] = [undefined, null, ...TEXTS, ...TEXTS.map((type) => ({ type })), ["MIT"], [], {}, 0, false, true];
const FILE_SETS: Record<string, string>[] = [
  {}, { LICENSE: TERMS }, { "LICENSE.md": TERMS }, { "license.txt": TERMS }, { COPYING: TERMS }, { "terms.txt": TERMS }, { "Terms.txt": TERMS }, { "docs/terms.txt": TERMS },
  { "docs/LICENSE": TERMS }, { ".gitignore": TERMS }, { LICENSE: TERMS, "terms.txt": " " }, { LICENSE: " \n" }, { LICENSE: "\u0000\u0000 \n" }, { LICENSE: "\u00a0" },
  { LICENSE: "\ufeff" }, { "terms.txt": "\u0000" }, { LICENSE: HEADER }, { "LICENSE.md": HEADER }, { COPYING: HEADER }, { ".spdx": HEADER }, { "license.txt": HEADER },
  { LICENSE: "SPDX-License-Identifier: Made-Up\n" }, { LICENSE: "SPDX-License-Identifier: MIT OR ISC\n" }, { LICENSE: `// ${HEADER}` },
  { LICENSE: `${"x".repeat(10240)}\n${HEADER}` }, { LICENSE: "SPDX-License-Identifier: Made-Up\n", COPYING: HEADER }, { LICENSE: TERMS, COPYING: HEADER },
  { "License.MD": TERMS }, { "manifest.json": TERMS }, { "agent.json": TERMS }, { ".env": TERMS }, { ".cinatra-marker": TERMS }, { LICENSE: `\ufeff${HEADER}` },
  { LICENSE: "SPDX-License-Identifier: MIT\r\n" }, { LICENSE: `${TERMS}${HEADER}` }, { LICENSE: `${"x".repeat(10200)}\n${HEADER}` }, { LICENSE: `${"\u00e4".repeat(6000)}\n${HEADER}` },
  { LICENSE: "SPDX-License-Identifier: LGPL-2.1-or-later\n" }, { "LICENSE.md": "SPDX-License-Identifier: Made-Up\n", COPYING: HEADER }, { COPYING: "SPDX-License-Identifier: Made-Up\n", ".spdx": HEADER },
  { COPYING: " \n", LICENSE: TERMS }, { LICENSE: " \n", COPYING: TERMS },
];
const OLD_FIELDS: unknown[] = ["MIT", ["MIT"], "SEE LICENSE IN terms.txt", "UNLICENSED", "", null, [], { type: "MIT" }];

describe("every form of an entry beside every kind of license file", () => {
  it("is reported by the check exactly where the import refuses it, but for the stated limit", async () => {
    const pairs: [unknown, unknown][] = [
      ...ENTRIES.map((entry): [unknown, unknown] => [entry, undefined]),
      ...[undefined, null, "", "MIT", "UNLICENSED for now"].flatMap((entry) => OLD_FIELDS.map((old): [unknown, unknown] => [entry, old])),
    ];
    const differing: string[] = [];
    const answers = new Set<boolean>();
    for (const [license, licenses] of pairs) {
      for (const more of FILE_SETS) {
        const files = { "package.json": JSON.stringify({ name: "@example-org/made-up-agent", version: "0.1.0", license, licenses, cinatra: { kind: "agent" } }), ...more };
        const folder = folderOf(files);
        const refused = (await detectSpdxLicense(folder)).tier === "reject";
        rmSync(folder, { recursive: true, force: true });
        answers.add(refused);
        // The stated limit: a package without any license field is asked for one, header or not.
        const expected = refused || (license === undefined && licenses === undefined);
        if (reportsLicense(files) !== expected) differing.push(`${JSON.stringify(license)} ${JSON.stringify(licenses)} ${Object.keys(more).join(" ")}: import ${refused ? "refuses" : "takes"}`);
      }
    }
    expect([...answers].sort()).toEqual([false, true]);
    expect(differing.slice(0, 10)).toEqual([]);
  }, 120_000);
});

// A file that cannot be read is never taken for a missing one, and a file that the import does
// not open is not opened by the check either. The check throws where a read fails, so its run
// does not pass; the import answers "unreadable".
const HEADER_TEXT = "SPDX-License-Identifier: MIT\n";
const UNREADABLE: [string, Record<string, unknown>, Record<string, string>, string, string[], "takes" | "refuses"][] = [
  ["a good text before one that cannot be read", { license: "UNLICENSED" }, { COPYING: TERMS, LICENSE: TERMS }, "LICENSE", ["COPYING", "LICENSE"], "refuses"],
  ["the one text", { license: "UNLICENSED" }, { LICENSE: TERMS }, "LICENSE", ["LICENSE"], "refuses"],
  ["the named file beside a header", { license: "SEE LICENSE IN EULA.txt" }, { "EULA.txt": TERMS, LICENSE: HEADER_TEXT }, "EULA.txt", ["EULA.txt"], "refuses"],
  ["a license file beside the named one", { license: "SEE LICENSE IN terms.txt" }, { LICENSE: TERMS, "terms.txt": TERMS }, "LICENSE", ["terms.txt"], "takes"],
  ["a file that only the old field names", { license: null, licenses: "SEE LICENSE IN terms.txt" }, { LICENSE: HEADER_TEXT, "terms.txt": TERMS }, "terms.txt", ["LICENSE"], "takes"],
  ["a file after the header the old field UNLICENSED stands beside", { licenses: "UNLICENSED" }, { COPYING: TERMS, LICENSE: HEADER_TEXT }, "COPYING", ["LICENSE"], "takes"],
  ["a license file before a good header", { licenses: "MIT" }, { LICENSE: TERMS, COPYING: HEADER_TEXT }, "LICENSE", ["LICENSE"], "refuses"],
  ["a license file before a good header, without any license field", {}, { LICENSE: TERMS, COPYING: HEADER_TEXT }, "LICENSE", ["LICENSE"], "refuses"],
  ["a license file behind a good header", { licenses: "MIT" }, { LICENSE: HEADER_TEXT, "LICENSE.md": TERMS }, "LICENSE.md", ["LICENSE"], "takes"],
  ["a license file beside an entry that needs none", { license: "MIT" }, { LICENSE: TERMS }, "LICENSE", [], "takes"],
];

describe("a license file that cannot be read", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(UNREADABLE)("%s: both read the same files in the same order", async (_case, license, more, unreadable, reads, answer) => {
    const manifest = { name: "@example-org/made-up-agent", version: "0.1.0", ...license, cinatra: { kind: "agent" } };

    const checked: string[] = [];
    const readBytes = (path: string) => {
      checked.push(path);
      if (path === unreadable) throw new Error("EACCES");
      return Buffer.from(more[path]);
    };
    let found: unknown[] | undefined;
    const check = () => (found = licenseDeclarationFindings(manifest, ["package.json", ...Object.keys(more)], readBytes));
    if (answer === "refuses") expect(check).toThrow("EACCES");
    else expect((check(), found)).toEqual([]);
    expect(checked).toEqual(reads);

    const folder = folderOf({ "package.json": JSON.stringify(manifest), ...more });
    const imported: string[] = [];
    const real = promises.readFile as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(promises, "readFile").mockImplementation(((file: string, ...rest: unknown[]) => {
      if (basename(file) === "package.json") return real.call(promises, file, ...rest);
      imported.push(basename(file));
      return basename(file) === unreadable
        ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
        : real.call(promises, file, ...rest);
    }) as never);
    const result = await detectSpdxLicense(folder);
    expect(result.tier === "reject" ? result.reason : "takes").toBe(answer === "refuses" ? "unreadable" : "takes");
    expect(imported).toEqual(reads);
  });
});
