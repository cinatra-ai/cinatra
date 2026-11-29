// vendor-token-core-gate tests (cinatra#5060).
//
// The gate's word checks are removed; the entry the CI step "Vendor-token core
// gate" calls now runs the known domain modules check
// (scripts/audit/known-domain-modules-gate.mjs, tested in
// known-domain-modules-gate.test.mjs). This file is the test that step pins.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { envWithoutBase } from "./floor-base-fixture.mjs";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const ENTRY = join(REPO_ROOT, "scripts", "audit", "vendor-token-core-gate.mjs");

describe("vendor-token core gate entry (cinatra#5060)", () => {
  it("runs the known domain modules check over the real tree and passes", () => {
    const out = execFileSync(process.execPath, [ENTRY], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(out).toMatch(/^\[known-domain-modules\] OK — \d+ known domain module\(s\)/m);
  });

  it("honours VENDOR_TOKEN_BASE, the variable the CI step sets: a base that does not resolve fails closed", () => {
    const run = (extra) =>
      spawnSync(process.execPath, [ENTRY], { cwd: REPO_ROOT, encoding: "utf8", env: { ...envWithoutBase(), ...extra } });
    const bad = run({ VENDOR_TOKEN_BASE: "origin/no-such-branch-5060" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/cannot be compared with the base[\s\S]*did not resolve/);
    const none = run({});
    expect(none.status).toBe(0);
    expect(none.stdout).toMatch(/not compared with a base/);
  });

  it("reads no word list: it imports only the known domain modules check, and its word baseline is gone", () => {
    const source = readFileSync(ENTRY, "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]).sort();
    expect(imports).toEqual(["./known-domain-modules-gate.mjs", "node:url"]);
    expect(existsSync(join(REPO_ROOT, "scripts", "audit", "vendor-token-core-gate.baseline.json"))).toBe(false);
  });
});
