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
  MIT: [
    "Permission is hereby granted, free of charge, to any person obtaining a copy",
    "to deal in the Software without restriction",
    "The above copyright notice and this permission notice",
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND",
  ],
};

const words = (text) => ` ${(text.toLowerCase().match(/[\p{L}\p{Nd}]+/gu) ?? []).join(" ")} `;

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
  const name = typeof pkg.license === "string" ? pkg.license.trim() : "";
  if (!Object.hasOwn(LICENSE_WORDING, name)) return [];
  const files = paths.filter((path) => LICENSE_FILE.test(path));
  if (files.length === 0 || files.some((file) => holdsInOrder(readText(file), LICENSE_WORDING[name]))) return [];
  return [{
    rule: "manifest.license-text-differs",
    file: files[0],
    detail: `package.json names the license ${name}, but this file does not hold its text. Put the full text of ${name} in the file, or name the license that the file holds.`,
  }];
}
