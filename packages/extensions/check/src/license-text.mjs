// The license file of a package is compared as a whole with the standard text of a license.
//
// Read: `license` of package.json when it is exactly a name of STANDARD, and each file at the
// top level named LICENSE, LICENSE.md, LICENSE.txt or COPYING, in any case. Every run of white
// space counts as one space, every quotation mark as the same one, and a copyright line ends
// where its line ends; nothing else is evened out. A file that is as a whole the text of
// another license of STANDARD is refused, unless another file at the top level has "license" or
// "copying" in its name: that one is not read and can hold the named license. A file that is no standard text
// gets one hint, and the check does not say why it differs. A package without a file that is
// read gets no finding.

import { APACHE_APPENDIX, APACHE_TERMS, BSD_2_CLAUSE_TEXT, BSD_3_CLAUSE_TEXT, ISC_TEXT, MIT_TEXT } from "./license-standard-texts.mjs";

const LICENSE_FILE = /^(?:license(?:\.md|\.txt)?|copying)$/i;
// Such as LICENSE-MIT and MIT-LICENSE. These are not read.
const LIKE_A_LICENSE_FILE = /^[^/]*(?:licen[cs]e|copying)[^/]*$/i;

// "Any variation of quotations (single, double, curly, etc.) should be considered equivalent":
// SPDX specification 3.0.1, annex C, license list matching guidelines. The marks are those of the
// Unicode property, the apostrophe among them, and five signs that people type as one: the
// backtick, the acute accent, the modifier letter apostrophe and the two primes.
const QUOTATION_MARKS = /[\p{Quotation_Mark}`\u00b4\u02bc\u2032\u2033]+/gu;

/** The text with every run of white space as one space, and with one kind of quotation mark. */
const oneSpaced = (text) => text.replace(QUOTATION_MARKS, '"').split(/\s+/).filter(Boolean).join(" ");

// Every character that ends a line, those that editors seldom show included.
const LINE_END = /[\n\v\f\r\x1c-\x1e\x85\u2028\u2029]/;
/** The same, with the line breaks kept: a free copyright line ends at its own. No line is empty. */
const inLines = (text) => text.split(LINE_END).map(oneSpaced).filter(Boolean).join("\n");

/** A pattern of the words of a standard text. Each space of it can be a line break in the file. */
const words = (text) => oneSpaced(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "[ \\n]");

/** A free line: the word "Copyright" and what follows in the same line, up to its end. */
const COPYRIGHT_LINE = "Copyright .*\\n";

const OPEN_COPYRIGHT = "Copyright [yyyy] [name of copyright owner]";
const [ABOVE_COPYRIGHT, BELOW_COPYRIGHT] = APACHE_APPENDIX.split(OPEN_COPYRIGHT);
/** The appendix can be left out. Its one copyright line is free, at its place and nowhere else. */
const APACHE = new RegExp(
  `^${words(APACHE_TERMS)}(?:[ \\n]${words(ABOVE_COPYRIGHT)}[ \\n](?:${words(OPEN_COPYRIGHT)}[ \\n]|${COPYRIGHT_LINE})${words(BELOW_COPYRIGHT)})?$`,
);

const MIT_TITLES = ["The MIT License (MIT)", "The MIT License", "(The MIT License)", "MIT License (MIT)", "MIT License", "MIT"];
const ISC_TITLES = ["The ISC License", "ISC License (ISC)", "ISC License"];
const BSD_2_CLAUSE_TITLES = ["The 2-Clause BSD License", "BSD 2-Clause License", 'BSD 2-Clause "Simplified" License'];
const BSD_3_CLAUSE_TITLES = ["The 3-Clause BSD License", "BSD 3-Clause License", 'BSD 3-Clause "New" or "Revised" License'];
/** Above the text can stand one of its titles, and below the title any number of copyright lines. */
const titled = (titles, text) =>
  new RegExp(`^(?:(?:${titles.map(words).join("|")})[ \\n])?(?:${COPYRIGHT_LINE})*${words(text)}$`);

/** For each license, the pattern of its standard text as a whole file (`inLines`). */
const STANDARD = {
  "Apache-2.0": APACHE,
  MIT: titled(MIT_TITLES, MIT_TEXT),
  ISC: titled(ISC_TITLES, ISC_TEXT),
  "BSD-2-Clause": titled(BSD_2_CLAUSE_TITLES, BSD_2_CLAUSE_TEXT),
  "BSD-3-Clause": titled(BSD_3_CLAUSE_TITLES, BSD_3_CLAUSE_TEXT),
};

/** The name of the license whose standard text the file is as a whole, or undefined. */
function standardName(file) {
  const text = inLines(file);
  return Object.keys(STANDARD).find((name) => STANDARD[name].test(text));
}

export function licenseTextFindings(pkg, paths, readText) {
  const name = pkg.license;
  if (typeof name !== "string" || !Object.hasOwn(STANDARD, name)) return [];
  const files = paths.filter((path) => LICENSE_FILE.test(path)).map((path) => ({ path, holds: standardName(readText(path)) }));
  if (files.length === 0 || files.some((file) => file.holds === name)) return [];
  const unknown = files.find((file) => file.holds === undefined);
  if (unknown || paths.some((path) => LIKE_A_LICENSE_FILE.test(path) && !LICENSE_FILE.test(path))) {
    return [{
      rule: "manifest.license-text-not-confirmed",
      file: (unknown ?? files[0]).path,
      severity: "advisory",
      detail: `package.json names the license ${name}. This file is not the standard text of ${name}, so the check cannot confirm the license. It can when a file named LICENSE holds the unchanged text of ${name}. This is a hint and refuses nothing.`,
    }];
  }
  return [{
    rule: "manifest.license-text-of-another-license",
    file: files[0].path,
    detail: `package.json names the license ${name}, but this file is the text of ${files[0].holds}. Put the text of ${name} in the file, or name ${files[0].holds} in package.json.`,
  }];
}
