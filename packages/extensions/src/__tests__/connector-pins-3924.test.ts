// cinatra#3924: the Drupal connector pin tracks the merged commit that reads a node through
// the Cinatra module reader when the endpoint serves only the module tools
// (drupal-mcp-connector#105), on top of the node language hand-over (#104) and the save
// through the host's owner binding (#101).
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

// cinatra#3828: the pin moved to the commit that carries the enforcing conformance caller; it still contains this change.
// cinatra#5317: it moves again to the commit that declares the connector tool prefixes and connection.
// cinatra#5317: it moves again to the commit that declares its connection keys and its setup page.
// cinatra#6747: it moves again to the commit whose small rows keep their own corner.
// cinatra#7458: it moves again to the commit that takes a protected draft's earlier values as JSON text.
// cinatra#7749: it moves again to the commit whose reading tools ask whether the person may use the site.
// cinatra#7789: it moves again to the commit that starts no agent.
// cinatra#5374: the pin moves again to the commit that declares the demo site of the connector.
describe("the Drupal connector pin for the module reader fallback (cinatra#3924)", () => {
  it("pins drupal-mcp-connector in the dev lock to its merged commit", () => {
    expect(shaOf(readLock("cinatra-dev-extensions.lock.json"), "@cinatra-ai/drupal-mcp-connector")).toBe(
      "9dc8dd9b033df9b344fb5e4c9770e33cc1f55166",
    );
  });

  it("keeps drupal-mcp-connector out of the required lock", () => {
    expect(shaOf(readLock("cinatra-required-extensions.lock.json"), "@cinatra-ai/drupal-mcp-connector")).toBeUndefined();
  });
});
