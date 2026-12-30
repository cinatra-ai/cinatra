// cinatra#8270: a test run that goes silent names the test files that are still
// open. The reporter every run of required-only-root-suite.mjs names prints them,
// so the names stand in the log when the time limit of the step ends the run.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import RunErrorsReporter from "../required-only-root-suite.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const REPORTER = path.resolve(HERE, "..", "required-only-root-suite.mjs");
const VITEST = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");

/**
 * The reports printed after the runner said that the quick file had finished,
 * once there are two of them, or "". The reports of a file come a second apart
 * here, so the second one comes after the quick file would have been named.
 */
function laterReports(output) {
  const done = /✓[^\n]*quick\.test\.mjs[^\n]*\n/.exec(output);
  if (!done) return "";
  const reports = output.slice(done.index).match(/\[open test files\][^\n]*\n(?: {2}[^\n]*\n)+/g);
  return reports?.length >= 2 ? reports.join("") : "";
}

/** Runs the fixture files until there are later reports, then ends the run. */
async function runUntilLaterReports(files, limitMs) {
  const dir = mkdtempSync(path.join(tmpdir(), "open-files-"));
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(dir, name), source);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  const child = spawn(
    process.execPath,
    [VITEST, "run", "--root", dir, "--globals", "--maxWorkers=2", "--reporter=default", `--reporter=${REPORTER}`],
    { cwd: dir, detached: true, env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0", CINATRA_REQUIRED_ONLY_OPEN_FILES_AFTER_MS: "1000" } },
  );
  let output = "";
  try {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, limitMs);
      const read = (chunk) => {
        output += chunk;
        if (!laterReports(output)) return;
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
    const output = await runUntilLaterReports(
      { "never-ends.test.mjs": source, "quick.test.mjs": 'it("passes", () => {});\n' },
      40_000,
    );
    const report = laterReports(output);
    expect(report, output).toContain("never-ends.test.mjs");
    expect(report, output).not.toContain("quick.test.mjs");
  }, 60_000);

  it("first names a file three minutes after it was opened, then every minute", () => {
    vi.useFakeTimers();
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const reports = () => write.mock.calls.map(([text]) => String(text)).filter((text) => text.startsWith("[open test files]"));
    try {
      const reporter = new RunErrorsReporter();
      reporter.onTestRunStart?.();
      vi.advanceTimersByTime(90_000);
      reporter.onTestModuleQueued({ moduleId: path.resolve("late.test.mjs") });
      vi.advanceTimersByTime(179_999);
      expect(reports()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(reports()).toEqual(["[open test files] still running:\n  late.test.mjs (open for 180 s)\n"]);
      vi.advanceTimersByTime(60_000);
      expect(reports()[1]).toContain("late.test.mjs (open for 240 s)");
      reporter.onTestModuleEnd({ moduleId: path.resolve("late.test.mjs") });
      vi.advanceTimersByTime(600_000);
      expect(reports()).toHaveLength(2);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  });
});
