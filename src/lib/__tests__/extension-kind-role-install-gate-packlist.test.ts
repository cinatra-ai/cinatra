// cinatra#6387 — the install road reads the manifest rules with the rules it does
// not judge named, so the logo rule's dry-run pack (its finding is not judged at
// install) is not started there; the agent rule, whose findings the install
// judges, keeps its packlist reading. The package manager is a made-up script on
// PATH inside the test's temp folder that records each run.

import { afterAll, afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";

const ORIGINAL_PATH = process.env.PATH;
const temps: string[] = [];

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
});
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function storeDir(files: Record<string, string>): string {
  const dir = tempDir("install-packlist-pkg-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// The made-up `npm`: a fixed text. It prints the report in `fake-npm.json`
// beside it and appends a line to `runs.txt` beside it.
const FAKE_NPM = [
  "#!/usr/bin/env node",
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'fs.appendFileSync(path.join(__dirname, "runs.txt"), "run\\n");',
  'process.stdout.write(JSON.parse(fs.readFileSync(path.join(__dirname, "fake-npm.json"), "utf8")).report);',
  "",
].join("\n");

/** A made-up `npm` first on PATH; returns how many times it ran. */
function fakeNpm(ships: string[]): () => number {
  const bin = tempDir("install-packlist-bin-");
  const record = join(bin, "runs.txt");
  writeFileSync(join(bin, "fake-npm.json"), JSON.stringify({ report: JSON.stringify([{ files: ships.map((path) => ({ path })) }]) }));
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  process.env.PATH = `${bin}${delimiter}${ORIGINAL_PATH}`;
  return () => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean).length : 0);
}

describe("install road: the packlist reading (cinatra#6387)", () => {
  it("does not start the dry-run pack for the logo rule", async () => {
    const runs = fakeNpm(["package.json"]);
    const pkg = { name: "@example-org/made-up-skill", version: "1.0.0", files: ["src"], cinatra: { kind: "skill", logo: "./assets/logo.svg" } };
    const dir = storeDir({ "package.json": JSON.stringify(pkg), "assets/logo.svg": "<svg/>", "src/index.js": "" });

    const findings = await readKindRoleFindingsFromStore(dir);

    expect(runs()).toBe(0);
    expect(findings.filter((f) => f.rule.startsWith("manifest.logo"))).toEqual([]);
  });

  it("keeps the packlist reading for an agent, whose findings it judges", async () => {
    const runs = fakeNpm(["package.json", "cinatra/oas.json"]);
    const pkg = { name: "@example-org/made-up-agent", version: "1.0.0", files: ["cinatra"], cinatra: { kind: "agent" } };
    const dir = storeDir({ "package.json": JSON.stringify(pkg), "cinatra/oas.json": "{}\n" });

    const findings = await readKindRoleFindingsFromStore(dir);

    expect(runs()).toBe(1);
    expect(findings.filter((f) => f.rule.startsWith("manifest."))).toEqual([]);
  });
});
