// cinatra#4248: the three LinkedIn/Nango connector pins track their merged commits.
// cinatra#4515: the linkedin-connector pin moves to a later commit whose
// linkedin_post_publish registration declares that it acts outward.
// cinatra#5102: it moves again to the commit whose registration declares its chat step.
// cinatra#3828: the nango and linkedin-oauth pins move to the commits that carry the conformance caller.
// cinatra#5500: the nango pin moves to the commit that registers its connection-service setup step.
// cinatra#5317: the linkedin and linkedin-oauth pins move to the commits that declare their tool prefixes and connection.
// cinatra#5317: they move again to the commits that declare their connection keys and setup pages.
// cinatra#4520: the linkedin pin moves to the commit whose publish says whether the post went out.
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
    // cinatra#4517: this commit ships the vendor's own logo.
    // cinatra#7095: and it keeps each person's saved connection.
    // cinatra#5067: and it ships the connect window.
    expect(shaOf(readLock("cinatra-required-extensions.lock.json"), "@cinatra-ai/nango-connector")).toBe(
      "0e424b1fab4d6b0325ecd9435fcb1ba6d6ca7394",
    );
  });

  it("pins linkedin-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/linkedin-connector")).toBe(
      "e3f8bc2d26b034252ad1ba107b3107e0576f9bf3",
    );
  });

  it("pins linkedin-oauth-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/linkedin-oauth-connector")).toBe(
      "1e424234f4aa303a8f3b602751674d3d79edfa1f",
    );
  });
});
