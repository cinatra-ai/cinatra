// vendor-token-core-gate tests (cinatra#5060).
//
// Every rule of the gate read words and is retired. The entry stays because
// the CI step "Vendor-token core gate" calls it: it prints that its word rules
// are retired and exits 0, whatever arguments and base variable it gets.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const ENTRY = join(REPO_ROOT, "scripts", "audit", "vendor-token-core-gate.mjs");

describe("vendor-token core gate entry (cinatra#5060)", () => {
  it("states that its word rules are retired and exits 0, ignoring arguments and VENDOR_TOKEN_BASE", () => {
    for (const [args, env] of [
      [[], {}],
      [["--write-baseline"], { VENDOR_TOKEN_BASE: "origin/no-such-branch-5060" }],
    ]) {
      const run = spawnSync(process.execPath, [ENTRY, ...args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
      expect(run.stdout.trim()).toBe(
        "[vendor-token-core-gate] retired: its word rules are removed (cinatra#5060); nothing to check.",
      );
      expect(run.status).toBe(0);
    }
  });

  it("has no baseline any more", () => {
    expect(existsSync(join(REPO_ROOT, "scripts", "audit", "vendor-token-core-gate.baseline.json"))).toBe(false);
  });
});
