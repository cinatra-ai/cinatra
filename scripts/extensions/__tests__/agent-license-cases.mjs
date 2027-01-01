// The license cases of cinatra#7704: what the import of an agent file refuses and the other
// rules of the check pass. The check test and the parity test with the import read this one
// table. Every package is made up.

const LICENSE_TEXT = "Terms of the made-up license.\n";
const HEADER = "SPDX-License-Identifier: MIT\n";

/**
 * [case, the license fields of package.json, further files, the rules the check reports for an agent, and for a connector,
 * the answer of the import of an agent file: "takes", "refuses", or "takes, the check asks for the entry" (a stated limit)]
 * @type {Array<[string, Record<string, unknown>, Record<string, string>, string[], string[], string]>}
 */
export const LICENSE_CASES = [
  ["a short expression", { license: "MIT OR Apache-2.0" }, {}, [], [], "takes"],
  ["the old object form", { license: { type: "MIT" } }, {}, [], [], "takes"],
  ["the old object form without a name", { license: { type: "" } }, {}, ["manifest.license-missing"], ["manifest.license-missing"], "refuses"],
  ["SEE LICENSE IN a file in other capitals", { license: "SEE LICENSE IN Terms.txt" }, { "terms.txt": LICENSE_TEXT }, ["manifest.file-name-case", "manifest.license-file-missing"], ["manifest.file-name-case", "manifest.license-file-missing"], "refuses"],
  ["another license name", { license: "Made Up Commercial License" }, {}, [], [], "takes"],
  ["255 bytes", { license: "A".repeat(255) }, {}, [], [], "takes"],
  ["256 bytes", { license: "A".repeat(256) }, {}, ["manifest.license-entry-refused"], [], "refuses"],
  ["SEE LICENSE IN among other words", { license: "MIT or SEE LICENSE IN terms.txt" }, { "terms.txt": LICENSE_TEXT }, ["manifest.license-entry-refused"], [], "refuses"],
  ["UNLICENSED among other words", { license: "UNLICENSED for now" }, {}, ["manifest.license-entry-refused"], [], "refuses"],
  ["a name of letters nobody sees", { license: "\u200b\u200b" }, {}, ["manifest.license-entry-refused"], [], "refuses"],
  ["SEE LICENSE IN a folder", { license: "SEE LICENSE IN docs/terms.txt" }, { "docs/terms.txt": LICENSE_TEXT }, ["manifest.license-entry-refused"], ["manifest.license-file-missing"], "refuses"],
  ["SEE LICENSE IN with a letter nobody sees", { license: "SEE\u200bLICENSE IN terms.txt" }, {}, ["manifest.license-file-missing"], [], "refuses"],
  ["SEE LICENSE IN a file that is there", { license: "SEE LICENSE IN terms.txt" }, { "terms.txt": LICENSE_TEXT }, [], [], "takes"],
  ["SEE LICENSE IN a file that is not there", { license: "SEE LICENSE IN terms.txt" }, {}, ["manifest.license-file-missing"], ["manifest.license-file-missing"], "refuses"],
  ["SEE LICENSE IN a blank file", { license: "SEE LICENSE IN terms.txt" }, { "terms.txt": " \n\n" }, ["manifest.license-file-missing"], ["manifest.license-file-missing"], "refuses"],
  ["SEE LICENSE IN a file that never holds the text", { license: "SEE LICENSE IN .gitignore" }, { ".gitignore": LICENSE_TEXT }, ["manifest.license-file-missing"], [], "refuses"],
  ["UNLICENSED with a LICENSE file", { license: "UNLICENSED" }, { LICENSE: LICENSE_TEXT }, [], [], "takes"],
  ["UNLICENSED with a text in capitals", { license: "UNLICENSED" }, { "COPYING": LICENSE_TEXT }, [], [], "takes"],
  ["UNLICENSED with a blank LICENSE file", { license: "UNLICENSED" }, { LICENSE: " \n\n" }, ["manifest.license-file-missing"], ["manifest.license-file-missing"], "refuses"],
  ["UNLICENSED with a LICENSE file of control bytes", { license: "UNLICENSED" }, { LICENSE: "\u0000\u0000 \n" }, ["manifest.license-file-missing"], [], "refuses"],
  ["SEE LICENSE IN a file of control bytes", { license: "SEE LICENSE IN terms.txt" }, { "terms.txt": "\u0000\u0000 \n" }, ["manifest.license-file-missing"], [], "refuses"],
  ["UNLICENSED with a LICENSE file of a no-break space", { license: "UNLICENSED" }, { LICENSE: "\u00a0" }, [], ["manifest.license-file-missing"], "takes"],
  ["UNLICENSED with a LICENSE file of a byte order mark", { license: "UNLICENSED" }, { LICENSE: "\ufeff" }, ["manifest.license-file-missing"], ["manifest.license-file-missing"], "refuses"],
  ["UNLICENSED with a text below the top level only", { license: "UNLICENSED" }, { "docs/LICENSE": LICENSE_TEXT }, ["manifest.license-file-missing"], ["manifest.license-file-missing"], "refuses"],
  ["a copyleft license", { license: "GPL-3.0-only" }, {}, [], [], "takes"],
  ["UNLICENSED without a text", { license: "UNLICENSED" }, {}, ["manifest.license-file-missing"], ["manifest.license-file-missing"], "refuses"],
  ["a list", { license: ["MIT"] }, {}, ["manifest.license-list"], ["manifest.license-list"], "refuses"],
  ["no license at all", {}, {}, ["manifest.license-missing"], ["manifest.license-missing"], "refuses"],
  ["an empty license", { license: "" }, {}, ["manifest.license-missing"], ["manifest.license-missing"], "refuses"],
  ["only the old field licenses", { licenses: "MIT" }, {}, ["manifest.license-missing"], [], "refuses"],
  ["the old field beside a header the import reads", { licenses: "MIT" }, { LICENSE: "SPDX-License-Identifier: MIT\n" }, [], [], "takes"],
  ["the old field beside a header in .spdx", { licenses: "MIT" }, { ".spdx": "SPDX-License-Identifier: Apache-2.0\n" }, [], [], "takes"],
  ["the old field beside a header of an unknown license", { licenses: "MIT" }, { LICENSE: "SPDX-License-Identifier: Made-Up\n" }, ["manifest.license-missing"], [], "refuses"],
  ["an empty license beside the old field and a header the import reads", { license: "", licenses: "MIT" }, { LICENSE: HEADER }, [], ["manifest.license-missing"], "takes"],
  ["an empty license beside the old field and no header", { license: "", licenses: "MIT" }, {}, ["manifest.license-missing"], ["manifest.license-missing"], "refuses"],
  ["a null license beside the old field and a header", { license: null, licenses: "MIT" }, { LICENSE: HEADER }, [], [], "takes"],
  ["the old field as a list beside a header", { licenses: ["MIT"] }, { LICENSE: HEADER }, [], ["manifest.license-list"], "takes"],
  ["the old field naming a file that is not there beside a header", { licenses: "SEE LICENSE IN terms.txt" }, { LICENSE: HEADER }, [], ["manifest.license-file-missing"], "takes"],
  ["the old field UNLICENSED beside a header in .spdx", { licenses: "UNLICENSED" }, { ".spdx": HEADER }, [], ["manifest.license-file-missing"], "takes"],
  ["the old field naming a header file in other capitals beside that header", { license: null, licenses: "SEE LICENSE IN license" }, { LICENSE: HEADER }, [], ["manifest.file-name-case", "manifest.license-file-missing"], "takes"],
  ["the old field naming a text file in other capitals beside a header", { licenses: "SEE LICENSE IN Terms.txt" }, { "terms.txt": LICENSE_TEXT, LICENSE: HEADER }, [], ["manifest.file-name-case", "manifest.license-file-missing"], "takes"],
  ["the old field beside a .spdx file without a header", { licenses: "MIT" }, { ".spdx": LICENSE_TEXT }, ["manifest.license-missing"], [], "refuses"],
  ["a null license beside the old field and no header", { license: null, licenses: "MIT" }, {}, ["manifest.license-missing"], [], "refuses"],
  ["the old field as a list and no header", { licenses: ["MIT"] }, {}, ["manifest.license-missing"], ["manifest.license-list"], "refuses"],
  ["the old field naming a file that is not there and no header", { licenses: "SEE LICENSE IN terms.txt" }, {}, ["manifest.license-missing"], ["manifest.license-file-missing"], "refuses"],
  ["the old field UNLICENSED and no header", { licenses: "UNLICENSED" }, {}, ["manifest.license-missing"], ["manifest.license-file-missing"], "refuses"],
  ["the old field naming a file in other capitals and no header", { licenses: "SEE LICENSE IN Terms.txt" }, { "terms.txt": LICENSE_TEXT }, ["manifest.license-missing"], ["manifest.file-name-case", "manifest.license-file-missing"], "refuses"],
  ["the old field beside a header of a copyleft license", { licenses: "MIT" }, { LICENSE: "SPDX-License-Identifier: GPL-3.0-only\n" }, [], [], "takes"],
  ["a header of an unknown license before one the import accepts", { licenses: "MIT" }, { LICENSE: "SPDX-License-Identifier: Made-Up\n", COPYING: HEADER }, ["manifest.license-missing"], [], "refuses"],
  ["a header in a later license file", { licenses: "MIT" }, { LICENSE: LICENSE_TEXT, COPYING: HEADER }, [], [], "takes"],
  ["a header beyond the part of the file the import reads", { licenses: "MIT" }, { LICENSE: `${"x".repeat(10240)}\n${HEADER}` }, ["manifest.license-missing"], [], "refuses"],
  ["an empty license beside a header and no old field", { license: "" }, { LICENSE: HEADER }, [], ["manifest.license-missing"], "takes"],
  ["a null license beside a header and no old field", { license: null }, { LICENSE: HEADER }, [], ["manifest.license-missing"], "takes"],
  ["no license at all beside a header", {}, { LICENSE: HEADER }, ["manifest.license-missing"], ["manifest.license-missing"], "takes, the check asks for the entry"],
];
