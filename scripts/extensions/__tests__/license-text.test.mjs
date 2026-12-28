// The license file of a package holds the text of the license that package.json names (cinatra#7704).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const RULE = "manifest.license-text-differs";
const HINT = "manifest.license-text-not-compared";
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
// The heading and the first words of each section, as the official text writes them.
const HEADINGS = [
  'Definitions. "License" shall mean',
  "Grant of Copyright License. Subject to the terms",
  "Grant of Patent License. Subject to the terms",
  "Redistribution. You may reproduce",
  "Submission of Contributions. Unless You explicitly state",
  "Trademarks. This License does not grant",
  "Disclaimer of Warranty. Unless required by applicable law",
  "Limitation of Liability. In no event and under no legal theory",
  "Accepting Warranty or Additional Liability. While redistributing",
];
const oneLine = (text) => text.replace(/\s+/g, " ").trim();
/** Each copy of `text` in which one word of `passage` is left out. */
function withoutEachWord(text, passage) {
  expect(text.split(passage)).toHaveLength(2);
  const list = passage.split(" ");
  return list.map((word, i) => [`${i} ${word}`, text.replace(passage, () => list.filter((_, n) => n !== i).join(" "))]);
}
const NOTICE = 'Licensed under the Apache License, Version 2.0 (the "License");\nyou may not use this file except in compliance with the License.\n';

function found(license, files) {
  const pkg = { name: "@example-org/made-up-artifact", version: "0.1.0", ...license, cinatra: { kind: "artifact" } };
  return checkExtensionFiles(Object.entries({ "package.json": JSON.stringify(pkg), ...files })
    .map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings.filter((f) => f.rule.startsWith("manifest.license-text-"));
}

describe("reported", () => {
  it.each([
    ["the text of another license under the name MIT", "MIT", APACHE],
    ["the text of another license under the name Apache-2.0", "Apache-2.0", MIT],
    ["only the short notice of the license", "Apache-2.0", NOTICE],
    ["a text with two sections in the other order", "Apache-2.0", swapped],
    ["a blank file", "MIT", " \n"],
    ["another text with the usual typographic marks", "Apache-2.0", `\u2022 \u201CExample\u201D \u2014 it\u2019s \u2018made up\u2019\u2026\nCopyright \u00A9 2024\u20132026 M\u00FCller & S\u00F6hne\n\n${MIT}`],
  ])("%s", (_, license, text) => {
    const [first, ...rest] = found({ license }, { LICENSE: text });
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ rule: RULE, file: "LICENSE" });
    expect(first.severity).toBeUndefined();
    expect(first.detail).toContain(`Put the full text of ${license} in the file`);
  });

  it("the text of Apache-2.0 without any one of its sections", () => {
    expect(PARTS).toHaveLength(10);
    for (let n = 1; n < PARTS.length; n += 1) expect(found({ license: "Apache-2.0" }, { LICENSE: without(n) }).map((f) => f.rule), `section ${n}`).toEqual([RULE]);
  });

  it("the text of MIT without any one of its sentences", () => {
    for (const sentence of SENTENCES) expect(found({ license: "MIT" }, { LICENSE: MIT.replace(sentence, "") }).map((f) => f.rule), sentence).toEqual([RULE]);
  });

  it("the text of MIT without any one word of its sentences", () => {
    // Who is not liable is free, so these words are not among them.
    const passages = SENTENCES.map(oneLine).flatMap((sentence) => sentence.split(" THE AUTHORS OR COPYRIGHT HOLDERS "));
    expect(passages).toHaveLength(5);
    for (const passage of passages) {
      for (const [word, text] of withoutEachWord(oneLine(MIT), passage)) {
        expect(found({ license: "MIT" }, { LICENSE: text }).map((f) => f.rule), word).toEqual([RULE]);
      }
    }
  });

  it("the text of Apache-2.0 without any one of the first words of a section", () => {
    for (const heading of HEADINGS) {
      for (const [word, text] of withoutEachWord(oneLine(APACHE), heading)) {
        expect(found({ license: "Apache-2.0" }, { LICENSE: text }).map((f) => f.rule), `${heading}: ${word}`).toEqual([RULE]);
      }
    }
  });

  it.each(["LICENSE.md", "license.txt", "COPYING"])("another text in the file %s", (file) => {
    expect(found({ license: "MIT" }, { [file]: APACHE }).map((f) => [f.rule, f.file])).toEqual([[RULE, file]]);
  });
});

describe("a text that is not plain is not judged", () => {
  const linked = MIT.replace("this software", "this [software](#software)");
  it.each([
    ["a tag", MIT.replace("hereby", '<strong title="a > b">hereby</strong>')],
    ["a comment", MIT.replace("hereby", "<!-- a comment -->hereby")],
    ["a link", linked],
    ["a link with its address below", MIT.replace("this software", "this [software][1]")],
    ["the address of a link", MIT.replace("subject to", "\n\n[1]: #software\n\nsubject to")],
    ["a named character reference", MIT.replace("hereby", "here&shy;by")],
    ["a numbered character reference", MIT.replace("hereby", "&#104;ereby")],
    ["a backslash", MIT.replace("hereby", "here\\by")],
    ["a soft hyphen", MIT.replace("hereby", "here\u00ADby")],
    ["a mark of the byte order inside a word", MIT.replace("hereby", "here\uFEFFby")],
    ["a joined letter", MIT.replace("FITNESS", "\uFB01tness")],
    ["another hyphen", MIT.replace("hereby", "here\u2010by")],
    ["a styled part", MIT.replace("this software", "this [software]{.example}")],
    ["a footnote", MIT.replace("this software", "this software[^1]")],
    ["bytes of another encoding", MIT.replace("hereby", "here\uFFFDby")],
    ["a word split before a mark of a comment", MIT.replace("hereby", "here-\n# by")],
    ["a word split before a mark of a comment, with other line ends", MIT.replace("hereby", "here-\r# by")],
    ["a word split before a mark of a comment, with a space before the line end", MIT.replace("hereby", "here- \n# by")],
    ["a word split by a short dash", MIT.replace("NONINFRINGEMENT", "NON\u2013INFRINGEMENT")],
    ["a word split by a long dash", MIT.replace("NONINFRINGEMENT", "NON\u2014INFRINGEMENT")],
    ["a word split by a page break", MIT.replace("hereby", "here-\fby")],
  ])("%s gives a hint and no refusal", (_, text) => {
    expect(text).not.toBe(MIT);
    const [first, ...rest] = found({ license: "MIT" }, { "LICENSE.md": text });
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ rule: HINT, file: "LICENSE.md", severity: "advisory" });
    expect(first.detail).toContain("could not be compared");
  });

  it("the hint names the file that is not plain beside a plain one with another text", () => {
    expect(found({ license: "MIT" }, { COPYING: APACHE, "LICENSE.md": linked }).map((f) => [f.rule, f.file])).toEqual([[HINT, "LICENSE.md"]]);
  });

  // red-first-pin: gives no hint when the words are all there
  it("gives no hint when the words are all there", () => {
    expect(found({ license: "MIT" }, { "LICENSE.md": `${MIT}\n[Example Org](https://example.org) <mail@example.org>\n` })).toEqual([]);
  });
});

describe("accepted", () => {
  // red-first-pin: accepts the text of Apache-2.0
  it("accepts the text of Apache-2.0", () => expect(found({ license: "Apache-2.0" }, { LICENSE: APACHE })).toEqual([]));

  // red-first-pin: accepts the text of MIT
  it("accepts the text of MIT", () => expect(found({ license: "MIT" }, { LICENSE: MIT })).toEqual([]));

  // red-first-pin: accepts the text with other line breaks, headings, emphasis and capitals
  it("accepts the text with other line breaks, headings, emphasis and capitals", () => {
    expect(found({ license: "MIT" }, { "LICENSE.md": `# MIT\n\n${MIT.replace(/\n(?!\n)/g, " ").replace("hereby", "here**by**").replace("granted", "__gran__ted").replace("charge", "ch`arge`").replace("person", "per~~son~~").replace('"AS IS"', "**“as is”**")}` })).toEqual([]);
    expect(found({ license: "Apache-2.0" }, { "LICENSE.md": APACHE.replace(/^ +(\d\. [A-Z][A-Za-z ]+)\./gm, "## $1\n\n") })).toEqual([]);
  });

  // red-first-pin: accepts the words that the official text of MIT marks as optional or replaceable
  it("accepts the words that the official text of MIT marks as optional or replaceable", () => {
    for (const [from, to] of [
      ["permission notice shall", "permission notice (including the next paragraph) shall"],
      ["THE\nAUTHORS OR COPYRIGHT HOLDERS", "EXAMPLE ORG"],
      ["limitation the rights", "limitation on the rights"],
      ["software and associated documentation files", "source file"],
      ["SOFTWARE IS PROVIDED", "MATERIALS ARE PROVIDED"],
    ]) {
      const text = MIT.replace(from, to);
      expect(text, to).not.toBe(MIT);
      expect(found({ license: "MIT" }, { LICENSE: text }), to).toEqual([]);
    }
    const materials = MIT.replace("SOFTWARE IS", "MATERIALS ARE").replace(/Software/g, "Materials").replace(/SOFTWARE/g, "MATERIALS");
    expect(materials).not.toMatch(/Software|SOFTWARE/);
    expect(found({ license: "MIT" }, { LICENSE: materials })).toEqual([]);
  });

  // red-first-pin: accepts the equal spellings and a word split at the end of a line
  it("accepts the equal spellings and a word split at the end of a line", () => {
    for (const [from, to] of [
      ["sublicense", "sub-license"], ["sublicense", "sub license"], ["sublicense", "sublicence"], ["MERCHANTABILITY", "MERCHANTIBILITY"],
      ["NONINFRINGEMENT", "NON-INFRINGEMENT"], ["AS IS", "AS-IS"], ["and/or", "&/or"], ["hereby", "here-\nby"], ["hereby", "here- \r\n  by"],
    ]) {
      const text = MIT.replace(from, to);
      expect(text, to).not.toBe(MIT);
      expect(found({ license: "MIT" }, { LICENSE: text }), to).toEqual([]);
    }
    const apache = APACHE.replace("While redistributing", "Whilst redistributing").replace(/License/g, "Licence");
    expect(found({ license: "Apache-2.0" }, { LICENSE: apache })).toEqual([]);
  });

  // red-first-pin: accepts Apache-2.0 without its title and its numbers
  it("accepts Apache-2.0 without its title and its numbers", () => {
    expect(found({ license: "Apache-2.0" }, { LICENSE: PARTS.slice(1).join("").replace(/^ {3}\d\. /gm, "") })).toEqual([]);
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
