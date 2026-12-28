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

const MIT_TITLE = /^(?:MIT|(?:The )?MIT License(?: \(MIT\))?|\(The MIT License\))$/;

/** The text of MIT stands below its title and its copyright lines, which are free. */
function belowCopyright(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const first = lines.map((line) => line.trim()).findIndex((line) => line !== "" && !MIT_TITLE.test(line) && !line.startsWith("Copyright "));
  return first === -1 ? "" : lines.slice(first).join("\n");
}

/** The copyright line in the appendix of Apache-2.0 is free. */
const withoutCopyrightLine = (text) => text.replace(/^[\t ]*Copyright .*$/m, "Copyright");

// The standard texts, and what leaves out the part that is free in each.
const STANDARD = {
  "Apache-2.0": { fixedPart: withoutCopyrightLine, texts: [`${APACHE_TERMS}\n${APACHE_APPENDIX}`, APACHE_TERMS] },
  MIT: { fixedPart: belowCopyright, texts: [MIT_TEXT] },
};

/** Whether the whole file is one of the standard texts of the license `name`. */
function isStandardText(name, file) {
  const { fixedPart, texts } = STANDARD[name];
  return texts.some((text) => oneSpaced(fixedPart(text)) === oneSpaced(fixedPart(file)));
}

/** The name of the license whose standard text the file is as a whole, or undefined. */
const standardName = (file) => Object.keys(STANDARD).find((name) => isStandardText(name, file));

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
