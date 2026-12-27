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
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
`;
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
    ["a text with one section left out", "Apache-2.0", APACHE.replace("6. Trademarks.", "")],
    ["a text with its sections in another order", "Apache-2.0", APACHE.replace("3. Grant of Patent License", "X").replace("8. Limitation of Liability", "3. Grant of Patent License. 8. Limitation of Liability")],
    ["a blank file", "MIT", " \n"],
  ])("%s", (_, license, text) => {
    const [first, ...rest] = found({ license }, { LICENSE: text });
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ rule: RULE, file: "LICENSE" });
    expect(first.detail).toContain(`Put the full text of ${license} in the file`);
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
    for (const license of ["ISC", "MIT OR Apache-2.0", "SEE LICENSE IN LICENSE", "toString", { type: "MIT" }]) {
      expect(found({ license }, { LICENSE: APACHE }), JSON.stringify(license)).toEqual([]);
    }
    expect(found({ licenses: "MIT" }, { LICENSE: APACHE })).toEqual([]);
  });
});
