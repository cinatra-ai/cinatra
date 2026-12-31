// The license cases of cinatra#7704: what the import of an agent file refuses and the other
// rules of the check pass. The check test and the parity test with the import read this one
// table. Every package is made up.

const LICENSE_TEXT = "Terms of the made-up license.\n";

/**
 * [case, the license fields of package.json, further files, the rules the check reports for an agent, and for a connector]
 * @type {Array<[string, Record<string, unknown>, Record<string, string>, string[], string[]]>}
 */
export const LICENSE_CASES = [
  ["a short expression", { license: "MIT OR Apache-2.0" }, {}, [], []],
  ["the old object form", { license: { type: "MIT" } }, {}, [], []],
  ["another license name", { license: "Made Up Commercial License" }, {}, [], []],
  ["255 bytes", { license: "A".repeat(255) }, {}, [], []],
  ["256 bytes", { license: "A".repeat(256) }, {}, ["manifest.license-entry-refused"], []],
  ["SEE LICENSE IN among other words", { license: "MIT or SEE LICENSE IN terms.txt" }, { "terms.txt": LICENSE_TEXT }, ["manifest.license-entry-refused"], []],
  ["UNLICENSED among other words", { license: "UNLICENSED for now" }, {}, ["manifest.license-entry-refused"], []],
  ["a name of letters nobody sees", { license: "\u200b\u200b" }, {}, ["manifest.license-entry-refused"], []],
  ["SEE LICENSE IN a folder", { license: "SEE LICENSE IN docs/terms.txt" }, { "docs/terms.txt": LICENSE_TEXT }, ["manifest.license-entry-refused"], ["manifest.license-file-missing"]],
  ["SEE LICENSE IN with a letter nobody sees", { license: "SEE\u200bLICENSE IN terms.txt" }, {}, ["manifest.license-file-missing"], []],
  ["SEE LICENSE IN a file that is there", { license: "SEE LICENSE IN terms.txt" }, { "terms.txt": LICENSE_TEXT }, [], []],
  ["SEE LICENSE IN a file that is not there", { license: "SEE LICENSE IN terms.txt" }, {}, ["manifest.license-file-missing"], ["manifest.license-file-missing"]],
  ["SEE LICENSE IN a blank file", { license: "SEE LICENSE IN terms.txt" }, { "terms.txt": " \n\n" }, ["manifest.license-file-missing"], ["manifest.license-file-missing"]],
  ["SEE LICENSE IN a file that never holds the text", { license: "SEE LICENSE IN .gitignore" }, { ".gitignore": LICENSE_TEXT }, ["manifest.license-file-missing"], []],
  ["UNLICENSED with a LICENSE file", { license: "UNLICENSED" }, { LICENSE: LICENSE_TEXT }, [], []],
  ["UNLICENSED with a text in capitals", { license: "UNLICENSED" }, { "COPYING": LICENSE_TEXT }, [], []],
  ["UNLICENSED without a text", { license: "UNLICENSED" }, {}, ["manifest.license-file-missing"], ["manifest.license-file-missing"]],
  ["a list", { license: ["MIT"] }, {}, ["manifest.license-list"], ["manifest.license-list"]],
  ["no license at all", {}, {}, ["manifest.license-missing"], ["manifest.license-missing"]],
  ["an empty license", { license: "" }, {}, ["manifest.license-missing"], ["manifest.license-missing"]],
  ["only the old field licenses", { licenses: "MIT" }, {}, ["manifest.license-missing"], []],
  ["the old field beside a header the import reads", { licenses: "MIT" }, { LICENSE: "SPDX-License-Identifier: MIT\n" }, [], []],
  ["the old field beside a header in .spdx", { licenses: "MIT" }, { ".spdx": "SPDX-License-Identifier: Apache-2.0\n" }, [], []],
  ["the old field beside a header of an unknown license", { licenses: "MIT" }, { LICENSE: "SPDX-License-Identifier: Made-Up\n" }, ["manifest.license-missing"], []],
];
