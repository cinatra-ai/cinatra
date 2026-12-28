// The license file of a package holds the text of the license that package.json names.
//
// Read: `license` of package.json when it is exactly one name of LICENSE_WORDING, and each
// file at the top level named LICENSE, LICENSE.md, LICENSE.txt or COPYING, in any case. The
// words of a plain text are compared, so line breaks, headings, emphasis and capitals make no
// difference. One file with the words is enough. When the words differ and the text holds more
// than plain words (PLAIN, MARKUP), the check gives a hint and never a refusal. A package
// without such a file, another name, an expression and the old `licenses` field get no finding.

const LICENSE_FILE = /^(?:license(?:\.md|\.txt)?|copying)$/i;

const SOFTWARE = "(?:software|materials)";

/**
 * Parts of each license text in their order, as words. Text between two parts is not read. The
 * alternatives are those that the SPDX template of the license marks as optional or replaceable.
 */
const LICENSE_WORDING = {
  // The heading and the first words of each section, without its number.
  "Apache-2.0": [
    "definitions license shall mean",
    "grant of copyright license subject to the terms",
    "grant of patent license subject to the terms",
    "redistribution you may reproduce",
    "submission of contributions unless you explicitly state",
    "trademarks this license does not grant",
    "disclaimer of warranty unless required by applicable law",
    "limitation of liability in no event and under no legal theory",
    "accepting warranty or additional liability while redistributing",
  ],
  // The four sentences in full, apart from the name of who is not liable.
  MIT: [
    `permission is hereby granted free of charge to any person obtaining a copy of this (?:software and associated
    documentation files|source file) the ${SOFTWARE} to deal in the ${SOFTWARE} without restriction including without
    limitation (?:on )?the rights to use copy modify merge publish distribute sublicense and or sell copies of the
    ${SOFTWARE} and to permit persons to whom the ${SOFTWARE} is furnished to do so subject to the following conditions`,
    "the above copyright notice and this permission notice",
    `shall be included in all copies or substantial portions of the ${SOFTWARE}`,
    `the (?:software is|materials are) provided as ?is without warranty of any kind express or implied including but not
    limited to the warranties of merchantability fitness for a particular purpose and noninfringement in no event shall`,
    `be liable for any claim damages or other liability whether in an action of contract tort or otherwise arising from
    out of or in connection with the ${SOFTWARE} or the use or other dealings in the ${SOFTWARE}`,
  ],
};

// The characters of a plain text: ASCII, Latin letters and the usual typographic marks.
const PLAIN = /^[\t\n\f\r -~\u00A0-\u00AC\u00AE-\u024F\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026]*$/;
// What can be markup in it: a tag, a reference, a link, a footnote, or a split word.
const MARKUP = /[<>\\^]|&(?=[\w#])|\](?=[([:{])|[a-z](?:-\s*[\n\r\f]|[\u2013\u2014])/i;

function words(text) {
  const read = text
    .toLowerCase()
    .replace(/[*_`~]/g, "") // Emphasis can stand inside a word.
    .replace(/(?<=[a-z])-(?:[\t ]*[\n\r]\s*)?(?=[a-z])/g, "") // "sub-license", and a word split at the end of a line.
    .replace(/&/g, " and ")
    .match(/[\p{L}\p{Nd}]+/gu) ?? [];
  // The equal spellings of the SPDX matching guidelines that concern the words above.
  return ` ${read.join(" ")} `
    .replaceAll("licence", "license")
    .replaceAll(" sub license ", " sublicense ")
    .replaceAll(" merchantibility ", " merchantability ")
    .replaceAll(" whilst ", " while ");
}

function holdsInOrder(text, parts) {
  const read = words(text);
  let from = 0;
  for (const part of parts) {
    const wanted = new RegExp(` ${part.replace(/\s+/g, " ")}(?= )`, "g");
    wanted.lastIndex = from;
    if (!wanted.test(read)) return false;
    from = wanted.lastIndex;
  }
  return true;
}

export function licenseTextFindings(pkg, paths, readText) {
  const name = pkg.license;
  if (typeof name !== "string" || !Object.hasOwn(LICENSE_WORDING, name)) return [];
  const files = paths.filter((path) => LICENSE_FILE.test(path));
  if (files.length === 0 || files.some((file) => holdsInOrder(readText(file), LICENSE_WORDING[name]))) return [];
  const unclear = files.find((file) => !PLAIN.test(readText(file)) || MARKUP.test(readText(file)));
  if (unclear !== undefined) {
    return [{
      rule: "manifest.license-text-not-compared",
      file: unclear,
      severity: "advisory",
      detail: `package.json names the license ${name}. This file could not be compared with its text, because it holds more than plain words, for example a tag, a link or an address in angle brackets. A file with the plain text of ${name} can be compared.`,
    }];
  }
  return [{
    rule: "manifest.license-text-differs",
    file: files[0],
    detail: `package.json names the license ${name}, but this file does not hold its text. Put the full text of ${name} in the file, or name the license that the file holds.`,
  }];
}
