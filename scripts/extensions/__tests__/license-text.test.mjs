// The license file of a package holds the text of the license that package.json names (cinatra#7704).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const RULE = "manifest.license-text-differs";
const APACHE = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
const MIT = `MIT License

Copyright (c) 2026 Example Org

Permission is hereby granted, free of charge, to any person obtaining a copy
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
// The four sentences of the license, and the numbered sections with the text around them.
const SENTENCES = [
  MIT.slice(MIT.indexOf("Permission"), MIT.indexOf("The above")),
  MIT.slice(MIT.indexOf("The above"), MIT.indexOf("THE SOFTWARE IS")),
  MIT.slice(MIT.indexOf("THE SOFTWARE IS"), MIT.indexOf("IN NO EVENT")),
  MIT.slice(MIT.indexOf("IN NO EVENT")),
];
const PARTS = APACHE.split(/^(?= {3}\d\. )/m);
const without = (n) => PARTS.filter((_, i) => i !== n).join("");
const swapped = [...PARTS.slice(0, 3), PARTS[4], PARTS[3], ...PARTS.slice(5)].join("");
const NOTICE = 'Licensed under the Apache License, Version 2.0 (the "License");\nyou may not use this file except in compliance with the License.\n';

function found(license, files) {
  const pkg = { name: "@example-org/made-up-artifact", version: "0.1.0", ...license, cinatra: { kind: "artifact" } };
  return checkExtensionFiles(Object.entries({ "package.json": JSON.stringify(pkg), ...files })
    .map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings.filter((f) => f.rule === RULE);
}

describe("reported", () => {
  it.each([
    ["the text of another license under the name MIT", "MIT", APACHE],
    ["the text of another license under the name Apache-2.0", "Apache-2.0", MIT],
    ["only the short notice of the license", "Apache-2.0", NOTICE],
    ["a text with two sections in the other order", "Apache-2.0", swapped],
    ["a blank file", "MIT", " \n"],
  ])("%s", (_, license, text) => {
    const [first, ...rest] = found({ license }, { LICENSE: text });
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ rule: RULE, file: "LICENSE" });
    expect(first.detail).toContain(`Put the full text of ${license} in the file`);
  });

  it("the text of Apache-2.0 without any one of its sections", () => {
    expect(PARTS).toHaveLength(10);
    for (let n = 1; n < PARTS.length; n += 1) expect(found({ license: "Apache-2.0" }, { LICENSE: without(n) }), `section ${n}`).toHaveLength(1);
  });

  it("the text of MIT without any one of its sentences", () => {
    for (const sentence of SENTENCES) expect(found({ license: "MIT" }, { LICENSE: MIT.replace(sentence, "") }), sentence).toHaveLength(1);
  });

  it("the text of MIT with a word of a sentence left out", () => {
    for (const word of ["sublicense, ", "substantial ", "EXPRESS OR\n", "TORT "]) {
      expect(MIT).toContain(word);
      expect(found({ license: "MIT" }, { LICENSE: MIT.replace(word, "") }), word).toHaveLength(1);
    }
  });

  it.each(["LICENSE.md", "license.txt", "COPYING"])("another text in the file %s", (file) => {
    expect(found({ license: "MIT" }, { [file]: APACHE }).map((f) => f.file)).toEqual([file]);
  });
});

describe("accepted", () => {
  // red-first-pin: accepts the text of Apache-2.0
  it("accepts the text of Apache-2.0", () => expect(found({ license: "Apache-2.0" }, { LICENSE: APACHE })).toEqual([]));

  // red-first-pin: accepts the text of MIT
  it("accepts the text of MIT", () => expect(found({ license: "MIT" }, { LICENSE: MIT })).toEqual([]));

  // red-first-pin: accepts the text with other line breaks, markup and capitals
  it("accepts the text with other line breaks, markup and capitals", () => {
    expect(found({ license: "MIT" }, { "LICENSE.md": `# MIT\n\n${MIT.replace(/\n(?!\n)/g, " ").replace('"AS IS"', "**“as is”**")}` })).toEqual([]);
    expect(found({ license: "Apache-2.0" }, { "LICENSE.md": APACHE.replace(/^ +(\d\. [A-Z][A-Za-z ]+)\./gm, "## $1\n\n") })).toEqual([]);
  });

  // red-first-pin: accepts the text with tags, comments and character references in it
  it("accepts the text with tags, comments and character references in it", () => {
    const html = `<p class="x">${MIT.replace("hereby", "<strong>hereby</strong>").replace("obtaining a", "obtaining<br/>a <!-- a <b>comment</b> of two\nlines -->").replace('"AS IS"', "&quot;AS&#160;IS&quot;")}</p>`;
    expect(found({ license: "MIT" }, { "LICENSE.md": html })).toEqual([]);
  });

  // red-first-pin: accepts the optional and the replaced words of the official text of MIT
  it("accepts the optional and the replaced words of the official text of MIT", () => {
    const text = MIT.replace("permission notice shall", "permission notice (including the next paragraph) shall").replace("AUTHORS OR COPYRIGHT HOLDERS", "EXAMPLE ORG");
    expect(text).toContain("EXAMPLE ORG BE LIABLE");
    expect(found({ license: "MIT" }, { LICENSE: text })).toEqual([]);
  });

  // red-first-pin: accepts a package whose second license file holds the text
  it("accepts a package whose second license file holds the text", () => {
    expect(found({ license: "MIT" }, { COPYING: APACHE, "LICENSE.md": MIT })).toEqual([]);
  });

  // red-first-pin: accepts a package without a license file at the top level
  it("accepts a package without a license file at the top level", () => {
    expect(found({ license: "MIT" }, { "src/LICENSE": APACHE, "LICENSE-NOTES": APACHE })).toEqual([]);
  });

  // red-first-pin: gives no finding for a license whose text is not read
  it("gives no finding for a license whose text is not read", () => {
    for (const license of ["ISC", " MIT ", "mit", "MIT OR Apache-2.0", "SEE LICENSE IN LICENSE", "toString", { type: "MIT" }]) {
      expect(found({ license }, { LICENSE: APACHE }), JSON.stringify(license)).toEqual([]);
    }
    expect(found({ licenses: "MIT" }, { LICENSE: APACHE })).toEqual([]);
  });
});
