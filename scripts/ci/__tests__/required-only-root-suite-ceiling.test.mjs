// The ceiling of the required-only root suite list (cinatra#5058, cinatra#4853).
// It caps how many core test files may stand on that list at all, on top of the
// list's own shrink-only rule. The number is data: the list file records it as
// `ceiling`, so a rise is a reviewed change of that file. A change that moves a
// proof out of core (cinatra#4853) removes its file from the list and lowers
// `ceiling` in the same change.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const LIST = join(dirname(fileURLToPath(import.meta.url)), "..", "required-only-root-suite.list.json");

describe("required-only root suite list ceiling", () => {
  it("holds at most the number of files its list records as its ceiling", () => {
    const { ceiling, files } = JSON.parse(readFileSync(LIST, "utf8"));
    expect(ceiling, "the list records its ceiling as a number").toBeTypeOf("number");
    expect(Number.isInteger(ceiling), "the ceiling is a whole number").toBe(true);
    expect(Object.keys(files).length).toBeLessThanOrEqual(ceiling);
  });
});
