// cinatra#4248: the three LinkedIn/Nango connector pins track their merged commits.
// cinatra#4515: the linkedin-connector pin moves to a later commit whose
// linkedin_post_publish registration declares that it acts outward.
// cinatra#5102: it moves again to the commit whose registration declares its chat step.
// cinatra#3828: the nango and linkedin-oauth pins move to the commits that carry the conformance caller.
// cinatra#5500: the nango pin moves to the commit that registers its connection-service setup step.
// cinatra#5317: the linkedin and linkedin-oauth pins move to the commits that declare their tool prefixes and connection.
// cinatra#5317: they move again to the commits that declare their connection keys and setup pages.
// cinatra#4520: the linkedin pin moves to the commit whose publish says whether the post went out.
// cinatra#7395: both linkedin pins move to the commits that declare their secret settings fields.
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
    // cinatra#4526: and it never deletes an integration to create it again.
    // cinatra#5114: and a late save does not overwrite a newer change.
    // cinatra#7324: and a new A2A server connection can be saved.
    // cinatra#7395: and it declares its secret settings field.
    expect(shaOf(readLock("cinatra-required-extensions.lock.json"), "@cinatra-ai/nango-connector")).toBe(
      "d69363c452a9cf294aec2fa026b03ba09a538019",
    );
  });

  it("pins linkedin-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/linkedin-connector")).toBe(
      "2c9460c82b82474268c8eb4ed6cc58032406a1e9",
    );
  });

  it("pins linkedin-oauth-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/linkedin-oauth-connector")).toBe(
      "05d3b652ef2337400f66468611ab498128972923",
    );
  });
});

describe("Nango server image pin", () => {
  it("keeps exactly one matching image line in docker-compose.yml", () => {
    // cinatra#7324: The connector's recorded auth kind names were read from
    // this image (version 0.71.4). This test does not compare the names themselves.
    const recordedLine =
      "image: nangohq/nango-server:hosted@sha256:d37c3d60d5114658865ade5e1dc243e0bf994c27e9938935386dc9174d7c43f7";
    const imageLines = readFileSync(resolve(REPO_ROOT, "docker-compose.yml"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("image: nangohq/nango-server"));

    expect(
      imageLines,
      "Check the list of auth kind names the nango-connector sends against the new image's auth kinds, then change the recorded line in this test.",
    ).toEqual([recordedLine]);
  });
});
