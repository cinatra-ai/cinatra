// The license file of a package holds the text of the license that package.json names.
//
// Read: `license` of package.json when it is exactly one name of LICENSE_WORDING, and each
// file at the top level named LICENSE, LICENSE.md, LICENSE.txt or COPYING, in any case. The
// text is compared by its words, so line breaks, markup and capitals make no difference. One
// file with the text is enough. A package without such a file, another name, an expression
// and the old `licenses` field get no finding here.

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

// Markup is no word of the text: a tag, a comment and a character reference count as a space.
const MARKUP = /<!--.*?-->|<\/?[a-z][^<>]*>|&(?:[a-z]+|#\d+|#x[\da-f]+);/gis;
const words = (text) => ` ${(text.replace(MARKUP, " ").toLowerCase().match(/[\p{L}\p{Nd}]+/gu) ?? []).join(" ")} `;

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
  return [{
    rule: "manifest.license-text-differs",
    file: files[0],
    detail: `package.json names the license ${name}, but this file does not hold its text. Put the full text of ${name} in the file, or name the license that the file holds.`,
  }];
}
