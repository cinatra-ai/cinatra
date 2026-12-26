// The contrast floors gate (cinatra#5874): the shape check and the comparison
// with the design source, on synthetic files, plus a live read of the baseline.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FLOORS_REL, shapeFindings, sourceFindings } from "../check-contrast-floors.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const role = (over = {}) => ({
  label: "Body text",
  kind: "contrast",
  pairs: [["foreground", "background"]],
  error: 4.5,
  warning: { light: 7, dark: 7 },
  ...over,
});

describe("the shape of the floors file", () => {
  it("passes a well-formed file", () => {
    expect(shapeFindings({ roles: { text: role(), mark: role({ error: null, warning: { light: 1.2, dark: 1.3 } }) } })).toEqual([]);
  });

  it("names a file with no roles", () => {
    expect(shapeFindings({})).toEqual(["the file has no `roles` object"]);
    expect(shapeFindings({ roles: {} })).toEqual(["the file has no `roles` object"]);
  });

  it("names each defect of a role", () => {
    expect(shapeFindings({ roles: { text: role({ kind: "ratio" }) } })).toEqual(["text: the kind must be one of contrast, difference"]);
    expect(shapeFindings({ roles: { text: role({ pairs: [] }) } })).toEqual(["text: the role lists no pair"]);
    expect(shapeFindings({ roles: { text: role({ pairs: [["--foreground", "background"]] }) } })[0]).toMatch(/is not an \[ink, ground\] pair/);
    expect(shapeFindings({ roles: { text: role({ error: "4.5" }) } })).toEqual(["text: the error floor must be a number or null"]);
    expect(shapeFindings({ roles: { text: role({ warning: { light: 7 } }) } })).toEqual(["text: the dark warning floor must be a number"]);
  });

  it("refuses a warning floor under the error floor of the role", () => {
    expect(shapeFindings({ roles: { text: role({ warning: { light: 4, dark: 7 } }) } })).toEqual([
      "text: the light warning floor (4) is under the error floor (4.5)",
    ]);
  });
});

describe("the comparison with the design source", () => {
  it("passes when the roles are equal, whatever the two files say about themselves", () => {
    expect(sourceFindings({ meta: { name: "copy" }, roles: { text: role() } }, { meta: { name: "source" }, roles: { text: role() } })).toEqual([]);
  });

  it("names a role that differs, is missing or is extra", () => {
    const copy = { roles: { text: role(), extra: role() } };
    const source = { roles: { text: role({ warning: { light: 6.5, dark: 7 } }), mark: role() } };
    expect(sourceFindings(copy, source)).toEqual([
      "text: the copy differs from the design source",
      "mark: the design source has this role, the copy does not",
      "extra: the copy has this role, the design source does not",
    ]);
  });
});

describe("the baseline in the working tree", () => {
  it("is well-formed and keeps WCAG AA as the only error floor", () => {
    const floors = JSON.parse(readFileSync(join(REPO_ROOT, FLOORS_REL), "utf8"));
    expect(shapeFindings(floors)).toEqual([]);
    const errors = Object.entries(floors.roles).filter(([, r]) => r.error !== null);
    expect(errors.map(([name]) => name)).toEqual(["text", "muted-text"]);
    for (const [, r] of errors) expect(r.error).toBe(4.5);
  });
});
