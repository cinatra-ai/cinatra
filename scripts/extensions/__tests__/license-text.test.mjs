// The license file of a package is compared as a whole with the standard text of a license (cinatra#7704).
// Each test compares everything the check reports: the package around the file is a conforming one.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";
import { runConformanceGate } from "../conformance-gate.mjs";

const REFUSED = "manifest.license-text-of-another-license";
const HINT = "manifest.license-text-not-confirmed";
const APACHE = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
const END = "END OF TERMS AND CONDITIONS";
const TERMS = APACHE.slice(0, APACHE.indexOf(END) + END.length);
const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
const MIT = `MIT License\n\nCopyright (c) 2026 Example Org\n\n${MIT_BODY}`;

/** `text` with `from` replaced; the test fails when `from` is not there exactly once. */
function changed(text, from, to) {
  expect(text.split(from), String(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

const README = `# Made-up connector

This package lets a workspace store a short report and open it again later. Each report includes a title and a summary of the latest changes.

## Capabilities

- Save a report with a title and a summary for the team.
- Open a saved report and review the changes since the last update.
`;
/** A connector in which the check finds nothing, with the fields of `license` and `files` added. */
const packageOf = (license, files) => ({
  "README.md": README,
  "package.json": JSON.stringify({
    name: "@example-org/made-up-connector", version: "0.1.0", ...license, files: ["src", "cinatra"],
    cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", sdkAbiRange: "^2" },
  }),
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  "src/index.ts": "export const made = 1;\n",
  ...files,
});
const found = (license, files) => checkExtensionFiles(Object.entries(packageOf(license, files)).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings;
/** Every finding, in short. Nothing is left out. */
const brief = (license, files) => found({ license }, files).map((f) => [f.rule, f.file, f.severity]);
const refused = (file = "LICENSE") => [[REFUSED, file, undefined]];
const hinted = (file = "LICENSE") => [[HINT, file, "advisory"]];

// Each way in which a whole file is the standard text of a license.
const STANDARD = {
  MIT: [
    ["as a title, a copyright line and the text", MIT],
    ["without a title", `Copyright 2026 Example Org\n\n${MIT_BODY}`],
    ["without a title and a copyright line", MIT_BODY],
    ["with two copyright lines", `The MIT License (MIT)\n\nCopyright (c) 2025 Example Org\nCopyright (c) 2026 Müller & Söhne\n\n${MIT_BODY}`],
    ["with an ampersand in the name of the owner", `(The MIT License)\n\nCopyright (c) 2026 AT&T\n\n${MIT_BODY}`],
    ["with each title", ...["MIT", "MIT License", "MIT License (MIT)", "The MIT License", "The MIT License (MIT)", "(The MIT License)"].map((title) => `${title}\n${MIT_BODY}`)],
    ["with other line breaks and indents", MIT.replace(/\n(?!\n)/g, "\r\n   "), MIT.replaceAll("\n", "\r"), `\uFEFF${MIT}`, `MIT License\n\n${MIT_BODY.replace(/\s+/g, " ")}`],
  ],
  "Apache-2.0": [
    ["with the appendix", APACHE],
    ["with the open copyright line of the official text", changed(APACHE, /^ *Copyright \d.*$/m, "   Copyright [yyyy] [name of copyright owner]")],
    ["without the appendix", TERMS],
    ["with other line breaks and indents", APACHE.replaceAll("\n", "\r\n"), APACHE.replace(/^ +/gm, "")],
  ],
};
const ROWS = Object.entries(STANDARD).flatMap(([name, rows]) => rows.map(([how, ...texts]) => [name, how, texts]));
const OTHER = { MIT: "Apache-2.0", "Apache-2.0": "MIT" };

describe("a file that is as a whole a standard text", () => {
  it.each(ROWS)("%s %s is refused under the other name", (name, _, texts) => {
    for (const text of texts) expect(brief(OTHER[name], { LICENSE: text }), text.slice(0, 80)).toEqual(refused());
  });

  // red-first-pin: is accepted under its own name
  it("is accepted under its own name", () => {
    for (const [name, how, texts] of ROWS) for (const text of texts) expect(brief(name, { LICENSE: text }), `${name} ${how}`).toEqual([]);
  });

  it("is refused in each file name that is read, with how to correct it", () => {
    for (const file of ["LICENSE", "LICENSE.md", "license.txt", "COPYING"]) expect(brief("Apache-2.0", { [file]: MIT }), file).toEqual(refused(file));
    expect(found({ license: "Apache-2.0" }, { LICENSE: MIT })[0].detail).toContain("Put the text of Apache-2.0 in the file, or name MIT in package.json");
  });
});

// Texts that are no standard text as a whole. Each gets the same hint, under both names.
const NOT_STANDARD = [
  ["a blank file", " \n"],
  ["the short notice of Apache-2.0", 'Licensed under the Apache License, Version 2.0 (the "License");\n'],
  ["the text of a third license", "Permission to use, copy, modify, and/or distribute this software for any purpose is hereby granted.\n"],
  ["MIT without its last word", changed(MIT, "DEALINGS IN THE\nSOFTWARE.", "DEALINGS IN THE")],
  ["MIT with one other word", changed(MIT, "free of charge", "for a fee")],
  ["MIT in other capitals", changed(MIT, MIT_BODY, MIT_BODY.toLowerCase())],
  ["MIT with another dash", changed(MIT, "NONINFRINGEMENT", "NON\u2014INFRINGEMENT")],
  ["MIT with a word split by a page break", changed(MIT, "hereby", "here\fby")],
  ["MIT with a tag", changed(MIT, "hereby", "<b>hereby</b>")],
  ["MIT with a sentence below it", `${MIT}\nAll rights reserved\u2014no redistribution permitted.\n`],
  ["MIT with a sentence above it", `All rights reserved\u2014no redistribution permitted.\n${MIT}`],
  ["MIT with a sentence between its title and its text", changed(MIT, "Permission is", "For evaluation only.\n\nPermission is")],
  ["MIT below another title", changed(MIT, "MIT License\n", "The Made-up License\n")],
  ["MIT below a title with further words", changed(MIT, "MIT License\n", "MIT License with a made-up condition\n")],
  ["MIT below words before its title", changed(MIT, "MIT License\n", "Not the MIT License\n")],
  ["Apache-2.0 without one section", APACHE.replace(/^ {3}6\. [\s\S]*?(?=^ {3}7\. )/m, "")],
  ["Apache-2.0 with a sentence below it", `${APACHE}\nThe software may not be sold.\n`],
  ["Apache-2.0 with a sentence below its terms", `${TERMS}\nThe software may not be sold.\n`],
  ["Apache-2.0 with a copyright line above it", `Copyright 2026 Example Org\n\n${APACHE}`],
  ["both texts in one file", `${APACHE}\n${MIT}`],
];

describe("a file that is no standard text", () => {
  it.each(NOT_STANDARD)("%s gets the one hint and is not refused", (_, text) => {
    expect([MIT, APACHE]).not.toContain(text);
    for (const name of ["MIT", "Apache-2.0"]) expect(brief(name, { LICENSE: text }), name).toEqual(hinted());
  });

  it("the hint gives no reason and says that nothing is refused", () => {
    const [hint] = found({ license: "MIT" }, { LICENSE: MIT.toLowerCase() });
    expect(hint.detail).toContain("is not the standard text of MIT, so the check cannot confirm the license. It can when a file named LICENSE holds the unchanged text of MIT. This is a hint and refuses nothing.");
  });

  it("bytes of another encoding get the hint", () => {
    expect(brief("MIT", { LICENSE: Buffer.from(MIT, "utf16le") })).toEqual(hinted());
  });
});

describe("more than one license file", () => {
  // red-first-pin: one file with the text of the named license is enough
  it("one file with the text of the named license is enough", () => {
    expect(brief("MIT", { COPYING: APACHE, "LICENSE.md": MIT })).toEqual([]);
    expect(brief("MIT", { COPYING: "made up", LICENSE: MIT })).toEqual([]);
  });

  it("a file that is no standard text beside the other text gives the hint for that file", () => {
    expect(brief("MIT", { COPYING: APACHE, "LICENSE.md": "made up" })).toEqual(hinted("LICENSE.md"));
  });

  it("the other text in each file is refused once", () => {
    expect(brief("MIT", { COPYING: APACHE, "LICENSE.md": TERMS })).toEqual(refused("COPYING"));
  });

  it("the other text beside a file named like a license file gives the hint", () => {
    for (const file of ["LICENSE-MIT", "LICENSE.mit", "LICENCE", "licence.txt", "COPYING.MIT", "MIT-LICENSE", "mit-license.txt"]) expect(brief("MIT", { LICENSE: APACHE, [file]: MIT }), file).toEqual(hinted());
  });

  it("the other text beside a file with another name or in a folder is refused", () => {
    for (const file of ["MIT.txt", "src/LICENSE-MIT", "licenses/MIT.txt", "LICENSE-MIT/readme.txt"]) expect(brief("MIT", { LICENSE: APACHE, [file]: MIT }), file).toEqual(refused());
  });
});

describe("not read", () => {
  // red-first-pin: a package without a license file at the top level gets no finding
  it("a package without a license file at the top level gets no finding", () => {
    expect(brief("MIT", { "src/LICENSE": APACHE, "LICENSE-NOTES": APACHE, "MY-LICENSE": APACHE })).toEqual([]);
  });

  // red-first-pin: another name, an expression and the old field get no finding
  it("another name, an expression and the old field get no finding", () => {
    for (const license of ["ISC", " MIT ", "mit", "MIT OR Apache-2.0", "SEE LICENSE IN LICENSE", "toString", { type: "MIT" }]) {
      expect(brief(license, { LICENSE: APACHE }), JSON.stringify(license)).toEqual([]);
    }
    expect(found({ licenses: "MIT" }, { LICENSE: APACHE })).toEqual([]);
  });
});

// red-first-pin: the installation and the check of a repository do not run this rule
it("the installation and the check of a repository do not run this rule", async () => {
  const root = mkdtempSync(join(tmpdir(), "license-text-"));
  try {
    for (const [rel, text] of Object.entries(packageOf({ license: "MIT" }, { LICENSE: APACHE }))) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    expect(await readKindRoleFindingsFromStore(root, "connector")).toEqual([]);
    const { blocking, advisory } = runConformanceGate({ packageDir: root, sdkRoot: fileURLToPath(new URL("../../../", import.meta.url)), baseline: {} });
    expect({ blocking, advisory }).toEqual({ blocking: [], advisory: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
