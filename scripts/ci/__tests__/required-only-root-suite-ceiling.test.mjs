// The ceiling of the required-only root suite list (cinatra#5058, cinatra#4853).
// A change that moves a proof out of core (cinatra#4853) removes its file from
// the list and lowers CEILING in the same change. Nothing raises it, except
// once: the change that counts a fully skipped file as not passing
// (cinatra#5058) raised it by the files that rule names.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CEILING = 59;
const LIST = join(dirname(fileURLToPath(import.meta.url)), "..", "required-only-root-suite.list.json");

describe("required-only root suite list ceiling", () => {
  it(`holds at most ${CEILING} files`, () => {
    const { files } = JSON.parse(readFileSync(LIST, "utf8"));
    expect(Object.keys(files).length).toBeLessThanOrEqual(CEILING);
  });
});
