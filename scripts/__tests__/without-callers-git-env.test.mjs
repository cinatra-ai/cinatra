// The tests start without the Git variables of the caller. Each suite whose tests make
// a repository of their own has its config loaded here under a GIT_DIR and a GIT_INDEX_FILE
// that name another one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const callers = [];
afterEach(() => {
  delete process.env.GIT_DIR;
  delete process.env.GIT_INDEX_FILE;
  for (const dir of callers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

for (const suite of ["", "packages/cli", "packages/extensions"]) {
  it(`a test of ${suite || "the root suite"} that makes a repository leaves the caller's alone`, async () => {
    const [caller, own] = ["caller-", "own-"].map((name) => mkdtempSync(path.join(tmpdir(), name)));
    callers.push(caller, own);
    execFileSync("git", ["init", "-q", caller]);
    process.env.GIT_DIR = path.join(caller, ".git");
    process.env.GIT_INDEX_FILE = path.join(caller, ".git/index");
    vi.resetModules();
    await import(path.join(ROOT, suite, "vitest.config.ts"));
    execFileSync("git", ["init", "-q"], { cwd: own });
    expect(execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: own, encoding: "utf8" })).toContain(path.basename(own));
    // What the test stages goes into its own index; the caller's is never written.
    writeFileSync(path.join(own, "file.txt"), "x");
    execFileSync("git", ["add", "file.txt"], { cwd: own });
    expect(existsSync(path.join(own, ".git/index"))).toBe(true);
    expect(existsSync(path.join(caller, ".git/index"))).toBe(false);
  });
}
