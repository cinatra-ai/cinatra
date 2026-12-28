// A git fixture for the floor base guard tests (cinatra#3832): a temporary
// repository with a BASE commit (published as the remote branch origin/main,
// the way a pull request's checkout sees its base) and a HEAD commit on top.
//
// Node builtins only, so the node:test suites can use it as well as the
// vitest ones. Every git call runs with the user's hooks and signing switched
// off, so the fixture never depends on the machine's git configuration.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(root, args) {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args],
    { cwd: root, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
}

/**
 * Build the fixture. `base` and `head` map repo-relative paths to file
 * contents (a string, or a value written as JSON). The head commit holds the
 * base files overlaid by `head`. Returns `{ root, cleanup }`.
 */
export function makeFloorRepo({ base, head }) {
  const root = mkdtempSync(join(tmpdir(), "floor-base-guard-"));
  git(root, ["init", "-q"]);
  writeFiles(root, base);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  writeFiles(root, head);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "head"]);
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A checkout of ONE commit, the way a workflow's default checkout sees a pull
 * request: a temporary BARE repository is the remote (`origin`), its `main`
 * holds the base files and its `pr` branch the head files on top; the checkout
 * is `git clone --depth=1 --single-branch --branch pr` of it, so `origin/main`
 * is NOT in the checkout and the guard has to fetch its base. Returns
 * `{ root, bare, cleanup }` (`root` is the checkout).
 */
export function makeOneCommitCheckout({ base, head }) {
  const top = mkdtempSync(join(tmpdir(), "floor-base-remote-"));
  const work = join(top, "work");
  const bare = join(top, "remote.git");
  const root = join(top, "checkout");
  mkdirSync(work);
  git(work, ["init", "-q"]);
  writeFiles(work, base);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "base"]);
  git(work, ["checkout", "-q", "-b", "pr"]);
  writeFiles(work, head);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "--allow-empty", "-m", "head"]);
  git(top, ["init", "-q", "--bare", bare]);
  git(work, ["push", "-q", bare, "main", "pr"]);
  git(top, ["clone", "-q", "--depth=1", "--single-branch", "--branch", "pr", pathToFileURL(bare).href, root]);
  return { root, bare, cleanup: () => rmSync(top, { recursive: true, force: true }) };
}

/** The last line git prints when a lock file is in its way (the wording differs between git versions). */
export const LOCK_REFUSAL_RE = /remove the file manually to continue|the lock file may be stale/;

/**
 * A one-commit checkout whose FIRST fetch stalls: the remote's upload-pack is a
 * wrapper that passes everything through, except that once it withholds the
 * pack for `stallMs`. By then git holds .git/shallow.lock. Returns
 * `{ root, sha, other, stalled, expired, cleanup }`: `sha` and `other` are
 * commits the checkout does not hold; `stalled` is a file that exists once a
 * fetch was held; `expired` is a file that exists when the wrapper gave up by
 * itself, that is, when no time limit ended the held fetch before `stallMs`.
 * `lockWhileStalled(seconds)` sets up one more stall: the next fetch waits that
 * long while another process takes .git/shallow.lock, and every fetch after it
 * is served as usual.
 */
export function makeStallingCheckout({ stallMs }) {
  const top = mkdtempSync(join(tmpdir(), "floor-base-stall-"));
  const work = join(top, "work");
  const bare = join(top, "remote.git");
  const root = join(top, "checkout");
  const stalled = join(top, "stalled");
  const wrapper = join(top, "upload-pack.cjs");
  mkdirSync(work);
  git(work, ["init", "-q"]);
  for (const n of ["1", "2", "3", "4"]) {
    writeFiles(work, { "n.json": { n } });
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", n]);
  }
  const sha = git(work, ["rev-parse", "HEAD~1"]).trim();
  const other = git(work, ["rev-parse", "HEAD~2"]).trim();
  git(top, ["init", "-q", "--bare", bare]);
  git(work, ["push", "-q", bare, "HEAD:refs/heads/main"]);
  git(top, ["clone", "-q", "--depth=1", "--single-branch", "--branch", "main", pathToFileURL(bare).href, root]);
  writeFileSync(
    wrapper,
    `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const [flag, stallMs, ...args] = process.argv.slice(2);
const child = spawn("git", ["upload-pack", ...args], { stdio: ["pipe", "pipe", "ignore"] });
process.stdin.pipe(child.stdin);
child.stdin.on("error", () => {});
process.stdout.on("error", () => process.exit(0));
let seen = Buffer.alloc(0);
let held = false;
child.stdout.on("data", (chunk) => {
  if (held) return;
  seen = Buffer.concat([seen, chunk]);
  const at = seen.indexOf("packfile\\n");
  if (at === -1 || fs.existsSync(flag)) return void process.stdout.write(chunk);
  held = true;
  fs.writeFileSync(flag, "");
  process.stdout.write(chunk.subarray(0, Math.max(0, at + 9 - (seen.length - chunk.length))));
  setTimeout(() => {
    try {
      fs.writeFileSync(flag + "-expired", "");
    } catch {} // the test is over and its folder is gone
    child.kill();
    process.exit(0);
  }, Number(stallMs));
});
child.on("close", () => { if (!held) process.stdout.end(); });
`,
  );
  const command = [process.execPath, wrapper, stalled, String(stallMs)].map((part) => `"${part}"`).join(" ");
  git(root, ["config", "remote.origin.uploadpack", command]);
  const lockWhileStalled = (seconds) => {
    const taken = join(top, "taken");
    const lock = join(root, ".git", "shallow.lock");
    const serve = `if [ -e "${taken}" ]; then git upload-pack "$@"; else : > "${taken}"; : > "${lock}"; sleep ${seconds}; fi`;
    git(root, ["config", "remote.origin.uploadpack", `h() { ${serve}; }; h`]);
  };
  return { root, sha, other, stalled, expired: `${stalled}-expired`, lockWhileStalled, cleanup: () => rmSync(top, { recursive: true, force: true }) };
}

/** Run git in a fixture directory (the fixture's own configuration). */
export function fixtureGit(root, args) {
  return git(root, args);
}

/** Take the content of `path` at the base out of the fixture: git still lists the file, and cannot read it. */
export function dropContentAtBase(root, path, ref = "origin/main") {
  const blob = git(root, ["rev-parse", `${ref}:${path}`]).trim();
  rmSync(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
}

/**
 * Count the git processes a call starts: a `git` on the front of PATH logs
 * its arguments (one line per process) and runs the real git. `fn` runs with
 * that PATH; returns `{ result, calls }` where `calls` are the logged lines.
 */
export function withGitSpy(fn) {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "floor-base-git-spy-"));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const spy = join(dir, "git");
  writeFileSync(spy, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
  chmodSync(spy, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
  try {
    const result = fn();
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { result, calls };
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A pull request's run against the fixture: its base branch is main. */
export const PULL_REQUEST_RUN = Object.freeze({ GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" });

/**
 * A pull request's run whose base branch cannot be read. The fetch is
 * switched off, so a test that runs a gate in the real checkout never reaches
 * the network; the base then fails closed as it did before the fetch.
 */
export const UNREADABLE_BASE_RUN = Object.freeze({
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_BASE_REF: "no-such-base-3832",
  FLOOR_BASE_FETCH: "0",
});

/** A run that is no pull request (a push to the default branch, a local run). */
export const NO_PULL_REQUEST_RUN = Object.freeze({ GITHUB_EVENT_NAME: "push" });

/** The environment without any base variable, for spawning a gate on a synthetic floor. */
export function envWithoutBase(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (k === "GITHUB_BASE_REF" || k === "GITHUB_EVENT_NAME" || /_BASE$/.test(k)) delete out[k];
  }
  return out;
}
