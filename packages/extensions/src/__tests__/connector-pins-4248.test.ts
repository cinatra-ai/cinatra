// cinatra#4248: the three LinkedIn/Nango connector pins track their merged commits.
// cinatra#4515: the linkedin-connector pin moves to a later commit whose
// linkedin_post_publish registration declares that it acts outward.
// cinatra#5102: it moves again to the commit whose registration declares its chat step.
// cinatra#3828: the nango and linkedin-oauth pins move to the commits that carry the conformance caller.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "..", "..", "..", "..");

type LockEntry = { packageName: string; resolvedSha: string };

function readLock(file: string): LockEntry[] {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, file), "utf8")).packages as LockEntry[];
}

function shaOf(entries: LockEntry[], packageName: string): string | undefined {
  return entries.find((p) => p.packageName === packageName)?.resolvedSha;
}

describe("connector pins for the Community Management change (cinatra#4248)", () => {
  it("pins nango-connector in the required lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-required-extensions.lock.json"), "@cinatra-ai/nango-connector")).toBe(
      "6ca1c1cbc1a3d19b6289bf5b8c71960171b69802",
    );
  });

  it("pins linkedin-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/linkedin-connector")).toBe(
      "312da4c32a1ed31b96dd9dc3186252c74a7c205f",
    );
  });

  it("pins linkedin-oauth-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/linkedin-oauth-connector")).toBe(
      "305ac044858bb9a662f2d3727aaff47399979374",
    );
  });
});
