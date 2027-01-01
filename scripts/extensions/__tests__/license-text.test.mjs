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
const ISC_BODY = `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`;
const THIRD_CONDITION = `3. Neither the name of the copyright holder nor the names of its contributors
may be used to endorse or promote products derived from this software without
specific prior written permission.

`;
const BSD_3_BODY = `Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
this list of conditions and the following disclaimer in the documentation
and/or other materials provided with the distribution.

${THIRD_CONDITION}THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
`;
const BSD_2_BODY = BSD_3_BODY.replace(THIRD_CONDITION, "");
const COPYRIGHT = "Copyright (c) 2026 Example Org";
/** For each license that can stand below a title, its titles and its text. The first title is used in the rows below. */
const TITLED = {
  ISC: [["ISC License", "The ISC License", "ISC License (ISC)"], ISC_BODY],
  "BSD-2-Clause": [["BSD 2-Clause License", "The 2-Clause BSD License", 'BSD 2-Clause "Simplified" License'], BSD_2_BODY],
  "BSD-3-Clause": [["BSD 3-Clause License", "The 3-Clause BSD License", 'BSD 3-Clause "New" or "Revised" License'], BSD_3_BODY],
};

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
    cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", sdkAbiRange: "^2", serverEntry: "./src/index.ts" },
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

// The same words with other white space. A copyright line keeps its own line, because it ends there.
const spaced = (text) => [text.replaceAll(" ", "  "), text.replaceAll(" ", "\t"), text.replace(/\n+/g, "\n\n\n"), text.replace(/ +/g, " \u00a0")];
/** The words of `text` in lines of at most each width, from one word in a line to one line. */
const folded = (text) =>
  [1, 12, 16, 20, 24, 28, 33, 40, 47, 55, 64, 72, 79, 100, 160, Infinity].map((width) => {
    const lines = [""];
    for (const word of text.split(/\s+/).filter(Boolean)) {
      if (lines.at(-1) && lines.at(-1).length + word.length >= width) lines.push(word);
      else lines.push(`${lines.pop()} ${word}`.trim());
    }
    return lines.join("\n");
  });
/** `text` with a line break before each place of `word`, one place at a time. */
const brokenBefore = (text, word) => text.split(word).slice(1).map((_, i) => text.split(word).reduce((all, part, at) => all + (at === i + 1 ? "\n" : "") + word + part));
const OPEN = APACHE.replace(/^ *Copyright \d.*$/m, "   Copyright [yyyy] [name of copyright owner]");
// Every character that ends a line.
const LINE_ENDS = ["\n", "\r\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"];
const withEnds = (text) => LINE_ENDS.map((end) => text.replaceAll("\n", end));
const SENTENCE = "The software may not be sold.";
// Each character that Unicode lists as a quotation mark, but the straight double one of the standard texts, and five more that people type as one.
const MARKS = "'\u00ab\u00bb\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f\u2039\u203a\u2e42\u300c\u300d\u300e\u300f\u301d\u301e\u301f\ufe41\ufe42\ufe43\ufe44\uff02\uff07\uff62\uff63" + "`\u00b4\u02bc\u2032\u2033";
/** `text` with other quotation marks around the same words: common pairs, and each character on both sides. */
const quoted = (text) => {
  expect(text).toContain('"');
  const pairs = ["\u201c\u201d", "\u2018\u2019", "\u201e\u201c", "\u201a\u2018", "\u00ab\u00bb", "\u00bb\u00ab", "\u2039\u203a", "\u300c\u300d", "`'", "`\u00b4", ...[...MARKS].map((mark) => mark + mark)].map((pair) => [...pair]);
  return [...pairs, ["''", "''"], ["``", "''"]].map(([open, close]) => text.replace(/"([^"]*)"/g, (_, words) => open + words + close));
};
const ONE_LINE = (text) => text.replace(/\s+/g, " ");
/** `text` with each condition of BSD behind the sign that `sign` gives for its place, or behind none. */
const signed = (text, sign) => {
  let at = 0;
  const lines = text.replace(/^\d\. /gm, () => sign(at++));
  expect(at).toBeGreaterThan(1);
  return lines;
};
// Bullets, and numbers and letters in the forms of a list. The last form leaves out a number, as a text does that dropped a condition.
const LIST_SIGNS = [
  ...["*", "-", "+", "\u2022", "\u00b7", "\u25e6", "\u25aa", "\u2013", "\u2014"].map((bullet) => () => `${bullet} `),
  (at) => `${at + 1}) `, (at) => `(${at + 1}) `, (at) => `${"abc"[at]}. `, (at) => `${"abc"[at]}) `, (at) => `(${"abc"[at]}) `, (at) => `${"ABC"[at]}. `,
  (at) => `  ${at + 1}.  `, () => " * ", () => "*\n",
  (at) => `${[1, 2, 4][at]}. `,
];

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
    ["with other spaces, in its title and its copyright line too", ...spaced(MIT), ...spaced(`The MIT License (MIT)\n\nCopyright (c) 2026 Example Org\n\n${MIT_BODY}`)],
    ["with other quotation marks", ...quoted(MIT)],
    ["in lines of any width", ...folded(`The MIT License (MIT) ${MIT_BODY}`), ...folded(MIT_BODY).map((body) => `MIT License\nCopyright (c) 2026 Example Org\n${body}`)],
    ["with its copyright line in the line of its title", `MIT License Copyright 2026 Example Org\n${MIT_BODY}`, `MIT\nLicense Copyright 2026 Example Org\n${ONE_LINE(MIT_BODY)}`],
    ["with each character that ends a line", ...withEnds(MIT)],
  ],
  "Apache-2.0": [
    ["with the appendix", APACHE],
    ["with the open copyright line of the official text", changed(APACHE, /^ *Copyright \d.*$/m, "   Copyright [yyyy] [name of copyright owner]")],
    ["without the appendix", TERMS],
    ["with other line breaks and indents", APACHE.replaceAll("\n", "\r\n"), APACHE.replace(/^ +/gm, "")],
    ["with other spaces, in its copyright line too", ...spaced(APACHE), ...spaced(TERMS)],
    ["with other quotation marks and apostrophes", ...quoted(APACHE), APACHE.replaceAll("'", "\u2019")],
    ["in lines of any width", ...folded(OPEN), ...folded(TERMS)],
    ["with each character that ends a line", ...withEnds(APACHE)],
    ["with a line that begins with the word Copyright in its terms", ...brokenBefore(ONE_LINE(OPEN), "Copyright "), ...brokenBefore(ONE_LINE(TERMS), "Copyright ")],
  ],
  ...Object.fromEntries(Object.entries(TITLED).map(([name, [titles, body]]) => {
    const whole = `${titles[0]}\n\n${COPYRIGHT}\n\n${body}`;
    return [name, [
      ["as a title, a copyright line and the text", whole],
      ["without a title", `${COPYRIGHT}\n\n${body}`],
      ["without a title and a copyright line", body],
      ["with two copyright lines", `${titles[0]}\n\nCopyright (c) 2025 AT&T\n${COPYRIGHT}\n\n${body}`],
      ["with an old copyright line", `Copyright (c) 2026, Example Org. All rights reserved.\n\n${body}`],
      ["with each title", ...titles.map((title) => `${title}\n${body}`)],
      ["with other spaces, in its title and its copyright line too", ...spaced(whole)],
      ["with other quotation marks, in its title too", ...quoted(whole), ...titles.flatMap((title) => (title.includes('"') ? quoted(`${title}\n${body}`) : []))],
      ["in lines of any width", ...folded(`${titles[0]} ${body}`), ...folded(body).map((lines) => `${titles[0]}\n${COPYRIGHT}\n${lines}`)],
      ["with each character that ends a line", ...withEnds(whole)],
      ...(name === "ISC" ? [] : [
        ["with other signs before its conditions", ...LIST_SIGNS.map((sign) => signed(whole, sign)), ...withEnds(signed(whole, () => "* "))],
        ["without a sign before its conditions", signed(whole, () => ""), signed(body, () => "")],
      ]),
    ]];
  })),
};
const NAMES = Object.keys(STANDARD);
const ROWS = Object.entries(STANDARD).flatMap(([name, rows]) => rows.map(([how, ...texts]) => [name, how, texts]));

describe("a file that is as a whole a standard text", () => {
  it.each(ROWS)("%s %s is refused under the other name", (name, _, texts) => {
    for (const other of NAMES.filter((one) => one !== name)) {
      for (const text of texts) expect(brief(other, { LICENSE: text }), `${other}: ${text.slice(0, 80)}`).toEqual(refused());
    }
  });

  it("is accepted under its own name", () => {
    for (const [name, how, texts] of ROWS) for (const text of texts) expect(brief(name, { LICENSE: text }), `${name} ${how}`).toEqual([]);
  });

  // red-first-expect: LICENCE
  it("is refused in each file name of a license, with how to correct it", () => {
    for (const file of ["LICENSE", "LICENSE.md", "license.txt", "COPYING", "LICENCE", "LICENCE.md", "licence.md", "LICENCE.txt", "Licence.txt"]) {
      expect(brief("Apache-2.0", { [file]: MIT }), file).toEqual(refused(file));
      expect(found({ license: "Apache-2.0" }, { [file]: MIT }).map((f) => f.detail), file).toEqual([
        "package.json names the license Apache-2.0, but this file is the text of MIT. Put the text of Apache-2.0 in the file, or name MIT in package.json.",
      ]);
    }
  });

  it("is refused with the names of both licenses", () => {
    for (const name of NAMES) {
      for (const other of NAMES.filter((one) => one !== name)) {
        expect(found({ license: name }, { LICENSE: STANDARD[other][0][1] })[0].detail).toBe(
          `package.json names the license ${name}, but this file is the text of ${other}. Put the text of ${name} in the file, or name ${other} in package.json.`,
        );
      }
    }
  });
});

// Texts that are no standard text as a whole. Each gets the same hint, under each name.
const NOT_STANDARD = [
  ["a blank file", " \n"],
  ["a title and a copyright line without a text", "MIT License\n\nCopyright (c) 2026 Example Org\n"],
  ["the short notice of Apache-2.0", 'Licensed under the Apache License, Version 2.0 (the "License");\n'],
  ["the text of a third license", "Permission to use, copy, modify, and/or distribute this software for any purpose is hereby granted.\n"],
  ["MIT without its last word", changed(MIT, "DEALINGS IN THE\nSOFTWARE.", "DEALINGS IN THE")],
  ["MIT with one other word", changed(MIT, "free of charge", "for a fee")],
  ["MIT in other capitals", changed(MIT, MIT_BODY, MIT_BODY.toLowerCase())],
  ["MIT with another dash", changed(MIT, "NONINFRINGEMENT", "NON\u2014INFRINGEMENT")],
  ["MIT with a word split by a page break", changed(MIT, "hereby", "here\fby")],
  ["MIT without its quotation marks", MIT.replaceAll('"', "")],
  ["MIT with quotation marks around another word", changed(MIT, "hereby", '"hereby"'), changed(MIT, "hereby", "'hereby'")],
  ["MIT with spaces inside its quotation marks", MIT.replaceAll('"Software"', "\u00ab\u00a0Software\u00a0\u00bb")],
  ["MIT with one quotation mark left out", changed(MIT, '"AS IS"', '"AS IS')],
  ["MIT with one other word and other quotation marks", ...quoted(changed(MIT, "free of charge", "for a fee"))],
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
  ["Apache-2.0 with a sentence below its copyright line", APACHE.replace(/^ *Copyright \d.*$/m, "$&\n   The software may not be sold.")],
  ["Apache-2.0 with a sentence in place of its copyright line", APACHE.replace(/^ *Copyright \d.*$/m, "   The software may not be sold.")],
  ["Apache-2.0 without its copyright line", APACHE.replace(/^ *Copyright \d.*$/m, "")],
  ["Apache-2.0 with other words where its terms name the copyright license", changed(APACHE, "2. Grant of Copyright License.", "2. Grant of\nCopyright made up.")],
  ["MIT with a sentence below its copyright line", changed(MIT, "Example Org\n", "Example Org\nThe software may not be sold.\n")],
  ["MIT with a sentence below its copyright line and old line breaks", changed(MIT, "Example Org\n", "Example Org\nThe software may not be sold.\n").replaceAll("\n", "\r")],
  ["MIT with its title joined to its text", `MIT License${MIT_BODY}`],
  ["MIT with the word Copyrighted above it", `Copyrighted by nobody\n${MIT_BODY}`],
  ["MIT with the name of the owner in two lines", changed(MIT, "Example Org", "Example\nOrg")],
  ["both texts in one file", `${APACHE}\n${MIT}`, `${MIT}\n${APACHE}`],
  // A copyright line is free only up to the end of its own line.
  ["MIT with a sentence below its copyright line, for each character that ends a line", ...LINE_ENDS.map((end) => changed(MIT, "Example Org\n", `Example Org${end}${SENTENCE}\n`))],
  ["Apache-2.0 with a sentence below its copyright line, for each character that ends a line", ...LINE_ENDS.map((end) => APACHE.replace(/^ *Copyright \d.*$/m, `$&${end}${SENTENCE}`))],
  ["MIT with the word Copyright alone in its line", `Copyright\n${SENTENCE}\n${MIT_BODY}`, `Copyright\n2026 Example Org\n${MIT_BODY}`, `Copyright\n${MIT_BODY}`],
  ["Apache-2.0 with the word Copyright alone in its line", ...[SENTENCE, "2026 Example Org", ""].map((next) => APACHE.replace(/^ *Copyright \d.*$/m, `Copyright\n${next}`))],
  ["MIT with its copyright line and its text in one line", ONE_LINE(MIT), `Copyright 2026 Example Org ${SENTENCE} ${MIT_BODY}`],
  ["Apache-2.0 with its copyright line and its text in one line", ONE_LINE(APACHE), ONE_LINE(APACHE.replace(/^ *Copyright \d.*$/m, `$& ${SENTENCE}`))],
  // Nothing but the copyright lines of MIT can stand more than once.
  ["MIT with two titles", `MIT License\n${MIT}`, `MIT License MIT License\n${MIT_BODY}`, `The MIT License (MIT)\n\nMIT License\n${MIT_BODY}`, `MIT\nMIT\n${MIT_BODY}`],
  ["MIT with a title below its copyright line", `Copyright 2026 Example Org\nMIT License\n${MIT_BODY}`, changed(MIT, "Example Org\n", "Example Org\nMIT License\n")],
  ["MIT with its text twice", `${MIT}\n${MIT_BODY}`, `${MIT}\n${MIT}`],
  ["Apache-2.0 with a part twice", `${APACHE}\n${APACHE}`, `${TERMS}\n${APACHE}`, `${APACHE}\n${APACHE.slice(TERMS.length)}`, APACHE.replace(/^ *Copyright \d.*$/m, "$&\n$&"), changed(APACHE, END, `${END}\n${END}`)],
  ["Apache-2.0 below a title of MIT", `MIT License\n${APACHE}`],
  ["ISC with one other word", changed(ISC_BODY, "and/or", "and"), changed(ISC_BODY, "with or without fee", "without fee")],
  ["ISC with the name of its owner in place of the author", ISC_BODY.replaceAll("THE AUTHOR", "ISC")],
  ["BSD-3-Clause without its third condition below its own title", `BSD 3-Clause License\n\n${COPYRIGHT}\n\n${BSD_2_BODY}`],
  ["BSD-3-Clause with the name of the holder in its third condition", changed(BSD_3_BODY, "the name of the copyright holder", "the name of Example Org")],
  // A sign counts only once, alone before a condition and at the beginning of its line.
  ["BSD-3-Clause with a sign that is none of a list", ...["Not ", "No. ", "1 ", "100. ", "ab. ", "1.1. ", "# ", "> ", "x ", "*", "1.", "* * ", "* 1. ", "1. 1. "].map((sign) => signed(BSD_3_BODY, () => sign))],
  ["BSD-3-Clause with a sign before another line", changed(BSD_3_BODY, "modification, are", "* modification, are"), changed(BSD_3_BODY, "THIS SOFTWARE IS PROVIDED", "* THIS SOFTWARE IS PROVIDED"), `* ${BSD_3_BODY}`],
  ["BSD-3-Clause with other signs, or none, inside a line", ONE_LINE(signed(BSD_3_BODY, () => "* ")), ONE_LINE(signed(BSD_3_BODY, () => ""))],
  ["BSD-3-Clause with bullets and one other word", changed(signed(BSD_3_BODY, () => "* "), "must retain", "need not retain")],
  ["MIT with a bullet before its condition", changed(MIT, "The above copyright", "* The above copyright")],
  ["BSD-2-Clause with one other word", changed(BSD_2_BODY, "are permitted", "are not permitted")],
  ["BSD-3-Clause with another third condition", changed(BSD_3_BODY, "specific prior written permission", "permission"), changed(BSD_3_BODY, "Neither the name", "The name")],
  ["BSD-3-Clause with its third condition twice", changed(BSD_3_BODY, THIRD_CONDITION, THIRD_CONDITION + THIRD_CONDITION)],
  ["BSD-3-Clause with a fourth condition", changed(BSD_3_BODY, THIRD_CONDITION, `${THIRD_CONDITION}4. ${SENTENCE}\n\n`)],
  ...Object.entries(TITLED).flatMap(([name, [titles, body]]) => {
    const whole = `${titles[0]}\n\n${COPYRIGHT}\n\n${body}`;
    return [
      [`${name} without one of its words`, ...body.trim().split(/\s+/).map((_, i, all) => all.toSpliced(i, 1).join(" "))],
      [`${name} with a sentence below it`, `${whole}\n${SENTENCE}\n`],
      [`${name} with a sentence above it`, `${SENTENCE}\n${whole}`, `${SENTENCE}\n${body}`],
      [`${name} with a sentence below its copyright line, for each character that ends a line`, ...LINE_ENDS.map((end) => changed(whole, `${COPYRIGHT}\n`, `${COPYRIGHT}${end}${SENTENCE}\n`))],
      [`${name} with the line "All rights reserved." below its copyright line`, `${COPYRIGHT}\nAll rights reserved.\n\n${body}`],
      [`${name} below a line that does not begin with the word Copyright`, `(c) 2026 Example Org\n\n${body}`, `\u00a9 2026 Example Org\n\n${body}`],
      [`${name} below a title that is not known`, ...["BSD License", "New BSD License", "ISC", "ISC LICENSE", `# ${titles[0]}`].map((title) => `${title}\n\n${body}`)],
      [`${name} with its copyright line and its text in one line`, ONE_LINE(whole)],
      [`${name} with two titles`, `${titles[0]}\n${whole}`, `${titles[1]}\n${titles[0]}\n${body}`],
      [`${name} with a title below its copyright line`, `${COPYRIGHT}\n${titles[0]}\n${body}`],
      [`${name} below the title of another license`, ...["MIT License", ...Object.values(TITLED).flatMap(([others]) => others).filter((title) => !titles.includes(title))].map((title) => `${title}\n${body}`)],
      [`${name} with its text twice`, `${whole}\n${body}`, `${whole}\n${whole}`],
      [`${name} and the text of another license in one file`, ...[MIT_BODY, ISC_BODY, BSD_2_BODY, BSD_3_BODY].map((other) => `${whole}\n${other}`)],
    ];
  }),
];

describe("a file that is no standard text", () => {
  it.each(NOT_STANDARD.map(([what, ...texts]) => [what, texts]))("%s gets the one hint and is not refused", (_, texts) => {
    for (const text of texts) {
      expect([MIT, APACHE, ISC_BODY, BSD_2_BODY, BSD_3_BODY]).not.toContain(text);
      for (const name of NAMES) expect(brief(name, { LICENSE: text }), `${name}: ${JSON.stringify(text.slice(0, 80))}`).toEqual(hinted());
    }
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

  it("one file with the named text beside two other texts is enough, and without it the first is refused", () => {
    expect(brief("BSD-3-Clause", { COPYING: ISC_BODY, LICENSE: BSD_2_BODY, "LICENSE.md": BSD_3_BODY })).toEqual([]);
    expect(brief("BSD-3-Clause", { COPYING: ISC_BODY, LICENSE: BSD_2_BODY })).toEqual(refused("COPYING"));
    // The sentence names the text of the file that the finding names.
    expect(found({ license: "BSD-3-Clause" }, { COPYING: ISC_BODY, LICENSE: BSD_2_BODY })[0].detail).toContain("this file is the text of ISC.");
  });

  it("the other text in each file is refused once", () => {
    expect(brief("MIT", { COPYING: APACHE, "LICENSE.md": TERMS })).toEqual(refused("COPYING"));
  });

  it("the other text beside a file that is named like a license file and not read gives the hint", () => {
    for (const file of ["LICENSE-MITX", "LICENSE-NOTES", "LICENSE-MIT.html", "COPYING.txt", "MIT-LICENSE", "mit-license.txt"]) expect(brief("MIT", { LICENSE: APACHE, [file]: MIT }), file).toEqual(hinted());
  });

  it("the other text beside a file with another name or in a folder is refused", () => {
    for (const file of ["MIT.txt", "src/LICENSE-MIT", "licenses/MIT.txt", "LICENSE-MIT/readme.txt"]) expect(brief("MIT", { LICENSE: APACHE, [file]: MIT }), file).toEqual(refused());
  });
});

/** The whole sentence of each finding, for a package that names MIT and a file with the text of Apache-2.0 or no standard text. */
const SENTENCES = {
  [REFUSED]: "package.json names the license MIT, but this file is the text of Apache-2.0. Put the text of MIT in the file, or name Apache-2.0 in package.json.",
  [HINT]: "package.json names the license MIT. This file is not the standard text of MIT, so the check cannot confirm the license. It can when a file named LICENSE holds the unchanged text of MIT. This is a hint and refuses nothing.",
};
/** What the check reports for a package that names MIT: the text of LICENSE, or undefined for no such file, the text of `file`, and every finding, with its sentence. */
const expectEach = (file, rows) => {
  for (const [license, text, findings] of rows) {
    const files = { ...(license === undefined ? {} : { LICENSE: license }), [file]: text };
    const which = JSON.stringify(Object.entries(files).map(([path, all]) => [path, all.trim().slice(0, 20)]));
    expect(brief("MIT", files), which).toEqual(findings);
    expect(found({ license: "MIT" }, files).map((f) => f.detail), which).toEqual(findings.map(([rule]) => SENTENCES[rule]));
  }
};

// Both files count the same. Of two, the finding names the one that is no standard text, or else the first by name.
describe("a file with the other spelling of LICENSE", () => {
  it.each(["LICENCE", "LICENCE.md", "LICENCE.txt"])("%s is read like LICENSE, alone and beside it", (file) =>
    expectEach(file, [
      [undefined, MIT, []],
      [undefined, APACHE, refused(file)],
      [undefined, "made up", hinted(file)],
      [MIT, MIT, []],
      [MIT, APACHE, []],
      [MIT, "made up", []],
      [APACHE, MIT, []],
      [APACHE, APACHE, refused(file)],
      [APACHE, "made up", hinted(file)],
      ["made up", MIT, []],
      ["made up", APACHE, hinted("LICENSE")],
      ["made up", "made up", hinted(file)],
    ]));
});

// The other names that are read. Such a file can hold the license of bundled code, so its text alone refuses nothing.
const NAMED_AFTER_A_LICENSE = ["LICENSE-MIT", "LICENSE.mit", "LICENSE-MIT.txt", "licence-mit.md", "COPYING.MIT", "LICENSE-ISC", "LICENSE.BSD", "LICENSE-BSD-2-Clause", "LICENSE-BSD-3-Clause.txt", "LICENSE-APACHE", "LICENSE-Apache-2.0"];

describe("a file named after a license", () => {
  it.each(NAMED_AFTER_A_LICENSE)("%s is read, and its text counts and not its name", (file) =>
    expectEach(file, [
      [undefined, MIT, []],
      [undefined, APACHE, hinted(file)],
      [undefined, "made up", hinted(file)],
      [MIT, MIT, []],
      [MIT, APACHE, []],
      [MIT, "made up", []],
      [APACHE, MIT, []],
      [APACHE, APACHE, hinted("LICENSE")],
      [APACHE, "made up", hinted(file)],
      ["made up", MIT, []],
      ["made up", APACHE, hinted("LICENSE")],
      ["made up", "made up", hinted("LICENSE")],
    ]));
});

describe("not read", () => {
  // red-first-pin: a package without a license file at the top level gets no finding
  it("a package without a license file at the top level gets no finding", () => {
    expect(brief("MIT", { "src/LICENSE": APACHE, "LICENSE-NOTES": APACHE, "MY-LICENSE": APACHE })).toEqual([]);
  });

  // red-first-pin: another name, an expression and the old field get no finding
  it("another name, an expression and the old field get no finding", () => {
    for (const license of ["Unlicense", "0BSD", "BSD", "BSD-3-Clause-Clear", "BSD-4-Clause", "isc", "MIT OR ISC", " MIT ", "mit", "MIT OR Apache-2.0", "SEE LICENSE IN LICENSE", "toString", { type: "MIT" }]) {
      expect(brief(license, { LICENSE: APACHE }), JSON.stringify(license)).toEqual([]);
    }
    expect(found({ licenses: "MIT" }, { LICENSE: APACHE })).toEqual([]);
  });
});

// red-first-pin: the installation and the check of a repository do not run this rule
it("the installation and the check of a repository do not run this rule", async () => {
  const root = mkdtempSync(join(tmpdir(), "license-text-"));
  try {
    for (const [rel, text] of Object.entries(packageOf({ license: "MIT" }, { LICENSE: BSD_3_BODY }))) {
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
