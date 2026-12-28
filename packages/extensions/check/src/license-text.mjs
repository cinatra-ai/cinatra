// The license file of a package is compared as a whole with the standard text of a license.
//
// Read: `license` of package.json when it is exactly a name of STANDARD, and each file at the
// top level named LICENSE, LICENSE.md, LICENSE.txt or COPYING, in any case. Every run of white
// space counts as one space; nothing else is evened out. A file that is as a whole the text of
// the other license is refused, unless another file at the top level has "license" or
// "copying" in its name: that one is not read and can hold the named license. A file that is no standard text
// gets one hint, and the check does not say why it differs. A package without a file that is
// read gets no finding.

import { APACHE_APPENDIX, APACHE_TERMS, MIT_TEXT } from "./license-standard-texts.mjs";

const LICENSE_FILE = /^(?:license(?:\.md|\.txt)?|copying)$/i;
// Such as LICENSE-MIT and MIT-LICENSE. These are not read.
const LIKE_A_LICENSE_FILE = /^[^/]*(?:licen[cs]e|copying)[^/]*$/i;

/** The text with every run of white space as one space. */
const oneSpaced = (text) => text.split(/\s+/).filter(Boolean).join(" ");

/** The same, with the line breaks kept: the free lines end at theirs. No line is empty. */
const inLines = (text) => text.split(/\r\n|\r|\n/).map(oneSpaced).filter(Boolean).join("\n");

/** A pattern of the words of a standard text. Each space of it can be a line break in the file. */
const words = (text) => oneSpaced(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "[ \\n]");

const APACHE_COPYRIGHT = "Copyright [yyyy] [name of copyright owner]";
const [ABOVE_COPYRIGHT, BELOW_COPYRIGHT] = APACHE_APPENDIX.split(APACHE_COPYRIGHT);
/** The appendix can be left out. Its copyright line is free, at its place and nowhere else. */
const APACHE = new RegExp(
  `^${words(APACHE_TERMS)}(?:[ \\n]${words(ABOVE_COPYRIGHT)}[ \\n](?:${words(APACHE_COPYRIGHT)}|Copyright[ \\n].*)[ \\n]${words(BELOW_COPYRIGHT)})?$`,
);

const MIT = new RegExp(`(?:^|[ \\n])${words(MIT_TEXT)}$`);
const MIT_TITLES = ["The MIT License (MIT)", "The MIT License", "(The MIT License)", "MIT License (MIT)", "MIT License", "MIT"];
/** What can stand above the text of MIT: a title, or the word "Copyright" and the rest of its line. */
const ABOVE_MIT = new RegExp(`^(?:${MIT_TITLES.map(words).join("|")}|Copyright[ \\n].*)(?:[ \\n]|$)`);

function isMit(text) {
  const found = MIT.exec(text);
  if (found === null) return false;
  let above = text.slice(0, found.index);
  while (ABOVE_MIT.test(above)) above = above.replace(ABOVE_MIT, "");
  return above === "";
}

/** For each license, whether the whole text (`inLines`) is its standard text. */
const STANDARD = { "Apache-2.0": (text) => APACHE.test(text), MIT: isMit };

/** The name of the license whose standard text the file is as a whole, or undefined. */
function standardName(file) {
  const text = inLines(file);
  return Object.keys(STANDARD).find((name) => STANDARD[name](text));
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
