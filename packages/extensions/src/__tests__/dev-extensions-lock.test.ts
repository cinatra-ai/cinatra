// Dev-extensions clone-back lock ↔ cinatra.devExtensions consistency
// (cinatra#141 — the pinning half of the reproducible-CI contract).
//
// CI materializes the companion extension repos DETACHED at committed shas
// (scripts/ci/sync-dev-extensions.mjs --pinned). The pin set is PARTITIONED:
// cinatra-required-extensions.lock.json is the single authority for the prod
// bootable set; cinatra-dev-extensions.lock.json pins every OTHER
// `cinatra.devExtensions` entry. This suite is the gate of record that the
// partition stays exact:
//   - disjoint: no package pinned in both locks;
//   - complete: every cinatra.devExtensions entry has exactly one pin across
//     the two locks (the pinned clone-back would fail closed at run time,
//     but THIS catches it at PR time, before 15 jobs each discover it);
//   - no stale pins: every dev-lock entry is a cinatra.devExtensions entry;
//   - shape-valid + sorted (deterministic diffs) + repo slug matches the
//     committed config URL (a retargeted repo requires a re-pin).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "..", "..", "..", "..");
const DEV_LOCK_PATH = resolve(REPO_ROOT, "cinatra-dev-extensions.lock.json");
const REQUIRED_LOCK_PATH = resolve(REPO_ROOT, "cinatra-required-extensions.lock.json");

type DevLockEntry = {
  packageName: string;
  repo: string;
  resolvedSha: string;
};

function readDevConfig(): Record<string, unknown> {
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  return pkg?.cinatra?.devExtensions ?? {};
}

function readDevLock(): DevLockEntry[] {
  return JSON.parse(readFileSync(DEV_LOCK_PATH, "utf8")).packages as DevLockEntry[];
}

function readRequiredLockNames(): Set<string> {
  const doc = JSON.parse(readFileSync(REQUIRED_LOCK_PATH, "utf8"));
  return new Set((doc.packages as { packageName: string }[]).map((p) => p.packageName));
}

function configUrlOf(spec: unknown): string {
  return spec && typeof spec === "object" ? String((spec as { url?: unknown }).url ?? "") : String(spec);
}

describe("dev-extensions clone-back lock (pinned CI universe)", () => {
  it("partitions the universe with the required lock: disjoint + complete", () => {
    const config = readDevConfig();
    const requiredNames = readRequiredLockNames();
    const devNames = readDevLock().map((p) => p.packageName);

    // disjoint: the required lock is the single authority for its packages
    expect(devNames.filter((n) => requiredNames.has(n))).toEqual([]);

    // complete: every declared dev extension is pinned in exactly one lock
    const pinned = new Set([...devNames, ...requiredNames]);
    const unpinned = Object.keys(config).filter((n) => !pinned.has(n));
    expect(unpinned).toEqual([]);

    // no stale pins: the dev lock carries nothing undeclared
    const stale = devNames.filter((n) => !(n in config));
    expect(stale).toEqual([]);

    // no duplicate dev-lock entries
    expect(new Set(devNames).size).toBe(devNames.length);
  });

  it("entries are shape-valid and sorted by packageName", () => {
    const lock = readDevLock();
    expect(lock.length).toBeGreaterThan(0);
    for (const p of lock) {
      expect(p.packageName).toMatch(/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/);
      expect(p.repo).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(p.resolvedSha).toMatch(/^[0-9a-f]{40}$/);
      // The git commit sha IS the content pin for a clone-back; tarball
      // integrity fields (packageVersion/treeSha256) are prod-acquisition-only
      // and must NOT leak into this lock (two authorities would drift).
      expect(p).not.toHaveProperty("treeSha256");
      expect(p).not.toHaveProperty("packageVersion");
    }
    const names = lock.map((p) => p.packageName);
    expect(names).toEqual([...names].sort());
  });

  it("every pin's repo slug matches the committed config URL (retarget requires re-pin)", () => {
    const config = readDevConfig();
    for (const p of readDevLock()) {
      const url = configUrlOf(config[p.packageName]);
      const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/);
      expect(m, `${p.packageName}: config URL "${url}" must be a github https URL`).not.toBeNull();
      expect(p.repo.toLowerCase()).toBe(m![1].toLowerCase());
    }
  });
});

// Companion commits whose fixes the application relies on. A re-pin of one of
// these packages is a deliberate change: move the expected commit together
// with its lock entry.
const PINNED_FIXES: Record<string, string> = {
  // The ids of the CRM Connector carry the CRM and the workspace they came
  // from, and it queues the pointer repair job under its neutral name.
  "@cinatra-ai/crm-connector": "c51c051fd17bbd6cdcca0ceb90c3ba11de6a77fb",
  // The Twenty connector reads the event-stream response frame that answers
  // its own request, so the list picker can read the CRM lists.
  "@cinatra-ai/twenty-connector": "852e24db07118b0557ffe4c3fe17d5d5d8ad73ca",
};

describe("dev-extensions clone-back lock (pinned fixes)", () => {
  it("pins each companion package to the commit that carries its fix", () => {
    const pins = new Map(readDevLock().map((p) => [p.packageName, p.resolvedSha]));
    for (const [packageName, sha] of Object.entries(PINNED_FIXES)) {
      expect(pins.get(packageName), `${packageName} resolvedSha`).toBe(sha);
    }
  });
});
