// cinatra#6400 — ONE comparison of a recorded integrity with the integrity a
// registry lists, shared by the listing rule and the install pipeline.
//
// Before: the listing rule and the pipeline each compared by strict equality
// (`recorded !== null && recorded === presented`). The pipeline hands over the
// sha512 token it picked from the registry's value; the listing handed over
// the registry's value as it stands, so a registry listing several hashes
// (`sha512-... sha256-...`) never matched.
// After: `sha512SriMatchesRecord(recorded, presented)` picks the first sha512
// token of what the registry lists and requires it to equal the record exactly.
//
// This file pins two things: (1) every case the old comparison refused is still
// refused, and (2) the one case it wrongly refused (several hashes listed) is
// now taken. The module is imported inside each test, so the file loads on the
// code before the change.
// red-first-expect: is not a function
import { describe, expect, it } from "vitest";

const RECORD = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
const OTHER = "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==";

/** What both roads compared before: strict equality of the record and the listed value. */
function before(recorded: string | null, presented: string | null): boolean {
  return recorded !== null && recorded === presented;
}

async function after(recorded: string | null | undefined, presented: string | null | undefined): Promise<boolean> {
  const { sha512SriMatchesRecord } = await import("../src/verdaccio/registry-auth");
  return sha512SriMatchesRecord(recorded, presented);
}

describe("sha512SriMatchesRecord (cinatra#6400)", () => {
  // Every row is a case the strict comparison refused. Each must still be refused.
  const refusedBefore: Array<[string, string | null, string | null]> = [
    ["a missing listed integrity", RECORD, null],
    ["an empty listed integrity", RECORD, ""],
    ["a missing record", null, RECORD],
    ["a different digest", RECORD, OTHER],
    ["a different algorithm (sha256 listed)", RECORD, "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    ["a different algorithm (sha1 listed)", RECORD, "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    ["a different algorithm prefix on the same digest", RECORD, RECORD.replace("sha512-", "sha384-")],
    ["a different case in the algorithm", RECORD, RECORD.replace("sha512-", "SHA512-")],
    ["a different case in the digest", RECORD, RECORD.toLowerCase()],
    ["a different padding (the = removed)", RECORD, RECORD.replace(/=+$/, "")],
    ["a different padding (an = added)", RECORD, `${RECORD}=`],
  ];

  it.each(refusedBefore)("still refuses %s", async (_name, recorded, presented) => {
    expect(before(recorded, presented)).toBe(false);
    expect(await after(recorded, presented)).toBe(false);
  });

  it("also refuses what the strict comparison took only by accident: an equal pair that is no sha512 token", async () => {
    // Equal strings passed before, whatever they held; a record is a sha512 SRI, so these are refused now.
    expect(before("", "")).toBe(true);
    expect(before("sha256-AAAA", "sha256-AAAA")).toBe(true);
    expect(await after("", "")).toBe(false);
    expect(await after("sha256-AAAA", "sha256-AAAA")).toBe(false);
    expect(await after(undefined, undefined)).toBe(false);
    expect(await after(undefined, RECORD)).toBe(false);
  });

  it("still refuses a record that is not one sha512 token", async () => {
    expect(await after(`${RECORD} sha256-AAAA`, `${RECORD} sha256-AAAA`)).toBe(false);
    expect(await after("sha512-", "sha512-")).toBe(false);
  });

  it("takes exactly the same value, as before", async () => {
    expect(before(RECORD, RECORD)).toBe(true);
    expect(await after(RECORD, RECORD)).toBe(true);
  });

  it("takes the sha512 token out of several listed hashes (the one case the strict comparison refused)", async () => {
    expect(before(RECORD, `${RECORD} sha256-AAAA`)).toBe(false);
    expect(await after(RECORD, `${RECORD} sha256-AAAA`)).toBe(true);
    expect(await after(RECORD, `sha256-AAAA ${RECORD}`)).toBe(true);
    expect(await after(RECORD, `sha1-AAAA   ${RECORD}  `)).toBe(true);
  });

  it("with several hashes, the sha512 token must still be the recorded one", async () => {
    expect(await after(RECORD, `${OTHER} sha256-AAAA`)).toBe(false);
    // Only the first sha512 token counts (the value the pipeline resolves).
    expect(await after(RECORD, `${OTHER} ${RECORD}`)).toBe(false);
    expect(await after(RECORD, `sha256-AAAA sha1-BBBB`)).toBe(false);
    // The record is not found inside a longer token.
    expect(await after(RECORD, `x${RECORD}`)).toBe(false);
    expect(await after(RECORD, `${RECORD}x`)).toBe(false);
  });

  it("the pipeline's pick and the listing's comparison agree on every listed form", async () => {
    const { pickSha512Sri, sha512SriMatchesRecord } = await import("../src/verdaccio/registry-auth");
    for (const listed of [RECORD, `${RECORD} sha256-AAAA`, `sha256-AAAA ${RECORD}`, `${OTHER} ${RECORD}`, "sha256-AAAA", ""]) {
      const picked = pickSha512Sri(listed);
      // What the pipeline resolves is what the listing compares: the same token.
      expect(sha512SriMatchesRecord(RECORD, listed)).toBe(picked === RECORD);
    }
  });
});
