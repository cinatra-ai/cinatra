// cinatra#6400 — ONE comparison of a recorded integrity with the integrity a
// registry lists, shared by the listing rule and the install pipeline.
//
// Before: the listing rule and the pipeline each compared by strict equality
// (`recorded !== null && recorded === presented`). The pipeline hands over the
// sha512 token it picked from the registry's value; the listing handed over
// the registry's value as it stands, so a registry listing several hashes
// (`sha512-... sha256-...`) never matched.
// After: `sha512SriMatchesRecord(recorded, presented)` reads BOTH sides the same
// way (the first sha512 token of each, `pickSha512Sri`) and needs the two
// tokens to be equal exactly. A record stored with several hashes therefore
// keeps matching what the registry lists.
//
// This file pins, row by row, what the strict comparison answered and what the
// shared one answers, and states why each difference exists. The functions are
// read inside each test, so the file loads on the code before the change.
// red-first-expect: is not a function
import { describe, expect, it } from "vitest";

const TOKEN = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
const OTHER = "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==";
const SHA256_A = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const SHA256_B = "sha256-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";
const MULTI = `${TOKEN} ${SHA256_A}`;

/** What both roads compared before: strict equality of the record and the listed value. */
function before(recorded: string | null, presented: string | null): boolean {
  return recorded !== null && recorded === presented;
}

async function after(recorded: string | null | undefined, presented: string | null | undefined): Promise<boolean> {
  const { sha512SriMatchesRecord } = await import("../src/verdaccio/registry-auth");
  return sha512SriMatchesRecord(recorded, presented);
}

describe("sha512SriMatchesRecord: which pairs match before and after (cinatra#6400)", () => {
  // [row, recorded, listed, matched before, matches now]
  const rows: Array<[string, string | null, string | null, boolean, boolean]> = [
    // one token = one token
    ["single record, same single listed", TOKEN, TOKEN, true, true],
    ["single record, different digest listed", TOKEN, OTHER, false, false],
    // several hashes
    ["several-hash record, the identical several-hash value listed (kept)", MULTI, MULTI, true, true],
    ["several-hash record, only its sha512 token listed (stated: same sha512 digest, same bytes)", MULTI, TOKEN, false, true],
    ["several-hash record, same sha512 and other sha256 listed (stated: same sha512 digest, same bytes)", MULTI, `${TOKEN} ${SHA256_B}`, false, true],
    ["several-hash record, other sha512 listed", MULTI, `${OTHER} ${SHA256_A}`, false, false],
    ["single record, several hashes listed (stated: the listing now reads what the pipeline reads)", TOKEN, MULTI, false, true],
    ["single record, several hashes listed with the sha512 token second", TOKEN, `${SHA256_A} ${TOKEN}`, false, true],
    ["single record, several hashes listed, another sha512 token first", TOKEN, `${OTHER} ${TOKEN}`, false, false],
    ["single record, several hashes listed, none of them sha512", TOKEN, `${SHA256_A} sha1-AAAA`, false, false],
    // not sha512
    ["equal non-sha512 pair (stated: the trust root is sha512; the writer never stores such a record)", SHA256_A, SHA256_A, true, false],
    ["a bare sha512- prefix on both sides (stated: no digest; the writer no longer stores it)", "sha512-", "sha512-", true, false],
    ["single record, sha256 listed", TOKEN, SHA256_A, false, false],
    ["single record, sha1 listed", TOKEN, "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=", false, false],
    ["single record, other algorithm prefix on the same digest", TOKEN, TOKEN.replace("sha512-", "sha384-"), false, false],
    // exactness
    ["different case in the algorithm", TOKEN, TOKEN.replace("sha512-", "SHA512-"), false, false],
    ["different case in the digest", TOKEN, TOKEN.toLowerCase(), false, false],
    ["padding removed", TOKEN, TOKEN.replace(/=+$/, ""), false, false],
    ["padding added", TOKEN, `${TOKEN}=`, false, false],
    ["record is a prefix of the listed token", TOKEN, `${TOKEN}x`, false, false],
    ["record is a suffix of the listed token", TOKEN, `x${TOKEN}`, false, false],
    // missing and empty
    ["no integrity listed", TOKEN, null, false, false],
    ["empty integrity listed", TOKEN, "", false, false],
    ["no record", null, TOKEN, false, false],
    ["empty record, empty listed (stated: nothing was recorded)", "", "", true, false],
    ["empty record, token listed", "", TOKEN, false, false],
    ["whitespace only on both sides", " ", " ", true, false],
  ];

  it.each(rows)("%s", async (_name, recorded, listed, matchedBefore, matchesNow) => {
    expect(before(recorded, listed)).toBe(matchedBefore);
    expect(await after(recorded, listed)).toBe(matchesNow);
  });

  it("never newly accepts a pair whose first sha512 tokens differ, and never refuses a pair strict equality took with a sha512 token", async () => {
    const values: Array<string | null> = [null, "", TOKEN, OTHER, MULTI, `${OTHER} ${SHA256_A}`, `${SHA256_A} ${TOKEN}`, `${OTHER} ${TOKEN}`, SHA256_A, "sha512-"];
    const { pickSha512Sri } = await import("../src/verdaccio/registry-auth");
    for (const recorded of values) {
      for (const listed of values) {
        const now = await after(recorded, listed);
        const recordedToken = recorded === null ? undefined : pickSha512Sri(recorded);
        const listedToken = listed === null ? undefined : pickSha512Sri(listed);
        // The answer is exactly: both sides have a sha512 token and the two are equal.
        expect(now).toBe(recordedToken !== undefined && recordedToken === listedToken);
        // Anything the strict comparison took and that carries a sha512 digest is still taken.
        if (before(recorded, listed) && recordedToken !== undefined) expect(now).toBe(true);
      }
    }
  });

  it("the pipeline's pick and the listing's comparison agree on every listed form", async () => {
    const { pickSha512Sri, sha512SriMatchesRecord } = await import("../src/verdaccio/registry-auth");
    for (const listed of [TOKEN, MULTI, `${SHA256_A} ${TOKEN}`, `${OTHER} ${TOKEN}`, SHA256_A, ""]) {
      // What the pipeline resolves is what the listing compares: the same token.
      expect(sha512SriMatchesRecord(TOKEN, listed)).toBe(pickSha512Sri(listed) === TOKEN);
    }
  });
});
