// cinatra#7704: the import of an agent file (detectSpdxLicense) refuses a folder exactly
// where the check reports the license of an agent with the same files, but for one stated
// limit. The table says the import's answer beside each case, and every pairing of an entry
// with a kind of license file is compared as well.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { LICENSE_CASES } from "../../../../scripts/extensions/__tests__/agent-license-cases.mjs";
import { checkExtensionFiles } from "../../check/src/index.mjs";
import { detectSpdxLicense } from "../license-detection";

const root = mkdtempSync(join(tmpdir(), "license-check-parity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Does the check report the license of these files? The file name rule looks up the file an entry names. */
function reportsLicense(files: Record<string, string>): boolean {
  const found = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings;
  return found.some((f: { rule: string }) => f.rule === "manifest.file-name-case" || (f.rule.startsWith("manifest.license-") && !f.rule.startsWith("manifest.license-text")));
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
