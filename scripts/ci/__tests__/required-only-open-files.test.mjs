// cinatra#8270: a test run that goes silent names the test files that are still
// open. The reporter every run of required-only-root-suite.mjs names prints them,
// so the names stand in the log when the time limit of the step ends the run.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const REPORTER = path.resolve(HERE, "..", "required-only-root-suite.mjs");
const VITEST = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");

/** Runs the fixture files until the output holds `wanted`, then ends the run. */
async function runUntil(files, wanted, limitMs) {
  const dir = mkdtempSync(path.join(tmpdir(), "open-files-"));
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(dir, name), source);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  const child = spawn(
    process.execPath,
    [VITEST, "run", "--root", dir, "--globals", "--reporter=default", `--reporter=${REPORTER}`],
    { cwd: dir, detached: true, env: { ...env, CINATRA_REQUIRED_ONLY_OPEN_FILES_AFTER_MS: "1000" } },
  );
  let output = "";
  try {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, limitMs);
      const read = (chunk) => {
        output += chunk;
        if (!wanted.test(output)) return;
        clearTimeout(timer);
        resolve();
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // the run has ended by itself
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return output;
}

describe("a silent test run names the files that are still open (cinatra#8270)", () => {
  it.each([
    ["waits for good while it loads", "await new Promise(() => {});\n"],
    ["holds a test that never yields", 'it("never ends", () => { for (;;) {} });\n'],
  ])("names a file that %s, and no file that finished", async (_how, source) => {
    const output = await runUntil(
      { "never-ends.test.mjs": source, "quick.test.mjs": 'it("passes", () => {});\n' },
      /\[open test files\][^\n]*\n(?: {2}[^\n]*\n)+/,
      40_000,
    );
    const block = /\[open test files\][^\n]*\n(?: {2}[^\n]*\n)+/.exec(output)?.[0] ?? "";
    expect(block, output).toContain("never-ends.test.mjs");
    expect(block).not.toContain("quick.test.mjs");
  }, 60_000);
});
