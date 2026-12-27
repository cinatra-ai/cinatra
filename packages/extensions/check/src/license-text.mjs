// The license file of a package holds the text of the license that package.json names.
//
// Read: `license` of package.json when it is exactly one name of LICENSE_WORDING, and each
// file at the top level named LICENSE, LICENSE.md, LICENSE.txt or COPYING, in any case. The
// words of a plain text are compared, so line breaks, headings, emphasis and capitals make no
// difference. One file with the words is enough. A text that is not plain (a tag, a link, a
// character reference, a hidden character, a word split at the end of a line) is not judged:
// when its words differ, the check gives a hint and never a refusal. A package without such a
// file, another name, an expression and the old `licenses` field get no finding here.

const LICENSE_FILE = /^(?:license(?:\.md|\.txt)?|copying)$/i;

/** Parts of each license text, in their order in it. */
const LICENSE_WORDING = {
  "Apache-2.0": [
    "Apache License",
    "Version 2.0, January 2004",
    "1. Definitions",
    "2. Grant of Copyright License",
    "3. Grant of Patent License",
    "4. Redistribution",
    "5. Submission of Contributions",
    "6. Trademarks",
    "7. Disclaimer of Warranty",
    "8. Limitation of Liability",
    "9. Accepting Warranty or Additional Liability",
  ],
  // The four sentences in full. Between two parts stand the words that the official text
  // marks as optional ("including the next paragraph") or as replaceable (who is not liable).
  MIT: [
    `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
    documentation files (the "Software"), to deal in the Software without restriction, including without limitation
    the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
    to permit persons to whom the Software is furnished to do so, subject to the following conditions:`,
    "The above copyright notice and this permission notice",
    "shall be included in all copies or substantial portions of the Software.",
    `THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
    THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE`,
    `BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
    ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
  ],
};

// What a plain text does not hold. A text with one of these is not judged by its words.
const NOT_PLAIN = /[^\P{C}\s]|[<>\\\uFFFD]|&(?=[\w#])|\](?=[([:])|\p{L}-\s*\n/u;
// Emphasis marks can stand inside a word, so they are taken out and split nothing.
const words = (text) => ` ${(text.replace(/[*_`~]/g, "").toLowerCase().match(/[\p{L}\p{Nd}]+/gu) ?? []).join(" ")} `;

function holdsInOrder(text, parts) {
  const read = words(text);
  let from = 0;
  for (const part of parts) {
    const wanted = words(part);
    const at = read.indexOf(wanted, from);
    if (at < 0) return false;
    // The space after this part is also the space before the next one.
    from = at + wanted.length - 1;
  }
  return true;
}

export function licenseTextFindings(pkg, paths, readText) {
  const name = pkg.license;
  if (typeof name !== "string" || !Object.hasOwn(LICENSE_WORDING, name)) return [];
  const files = paths.filter((path) => LICENSE_FILE.test(path));
  if (files.length === 0 || files.some((file) => holdsInOrder(readText(file), LICENSE_WORDING[name]))) return [];
  const notPlain = files.find((file) => NOT_PLAIN.test(readText(file)));
  if (notPlain !== undefined) {
    return [{
      rule: "manifest.license-text-not-compared",
      file: notPlain,
      severity: "advisory",
      detail: `package.json names the license ${name}. This file could not be compared with its text, because it is not plain text. A plain text file with the full text of ${name} can be compared.`,
    }];
  }
  return [{
    rule: "manifest.license-text-differs",
    file: files[0],
    detail: `package.json names the license ${name}, but this file does not hold its text. Put the full text of ${name} in the file, or name the license that the file holds.`,
  }];
}
