#!/usr/bin/env node
// Pre-install clone-back for the companion extension repos (CI + `make setup`).
//
// The bundled `extensions/<scope>/<name>/` source tree is not committed to this
// tree — it lives in the companion per-extension
// repos (cinatra-ai/<slug>). The host build/typecheck and the IoC gates still
// need that source on disk (tsconfig path aliases, next transpilePackages, and
// the extension-import-ban inventory scan). This script clones it back BEFORE
// `pnpm install` — in CI and in the dev path of `scripts/setup.sh` — because
// the root package.json declares `workspace:*` deps on the extension packages,
// so a fresh clone's install without the tree fails resolution outright
// (ERR_PNPM_WORKSPACE_PKG_NOT_FOUND; cinatra#109/#110).
//
// It is deliberately FOCUSED and pre-install-safe: pure git/fs (reuses
// `syncCinatraDevExtensions`), no DB / Nango / dev-app work (that's `setup dev`),
// and no workspace install required (relative .mjs + node builtins + `git`).
//
// FAIL-CLOSED, by design — the whole point is to keep the extension gates
// HONEST. If the `cinatra.devExtensions` manifest is empty, or fewer than the
// declared number of extension dirs materialize (or a materialized
// package.json names a different package), it exits non-zero. Without this
// the IoC gates would scan an empty tree and pass VACUOUSLY (a silent
// protection regression).
//
// Modes (cinatra#141): `--pinned` (what CI runs via
// .github/actions/clone-extensions) checks every repo out DETACHED at the sha
// committed in cinatra-required-extensions.lock.json /
// cinatra-dev-extensions.lock.json, so host CI validates a reproducible,
// committed extension universe. Without the flag (local `make setup`, the
// floating-HEAD canary) it tracks branch tips as before.
//
// The scan set (cinatra#3968): every package the required lock pins (what the
// product installs, packages/cli/src/prod-extension-acquisition.mjs) and every
// declared dev extension, by package name. This job clones the declared dev
// extensions, so a package the required lock pins with no dev mapping is not
// materialized here and fails by name. Each one's folder is the one the product
// resolves (destDirForExtension: `extensions/<scope>/<name>` for any scope, or
// the entry's own `path`). These modes sync nothing and fail, naming each, when
// a folder holds no package.json naming its package or its path holds a line
// break:
//   `--destinations-file <path>`  writes the folders, one per line and relative
//                                 to the working directory, to <path> with a
//                                 synchronous write, then prints their count;
//   `--count-scan-set`            prints the number of packages in the scan set;
//   `--print-destinations`        prints the folders.
// The extension conformance workflow scans exactly the file's folders and
// requires their number to equal both counts.
import path from "node:path";
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  destDirForExtension,
  syncCinatraDevExtensions,
  readDevExtensionsConfig,
} from "../../packages/cli/src/cinatra-dev-extensions.mjs";
import { LOCK_FILENAME, readRequiredExtensionsLock } from "../../packages/cli/src/prod-extension-acquisition.mjs";

/** Every package name the required lock pins, read by the product's own reader (it throws on a missing or invalid lock). */
export function requiredLockNames(repoRoot) {
  return readRequiredExtensionsLock(path.join(repoRoot, LOCK_FILENAME)).packages.map((p) => p.packageName);
}

/** The number of packages in the scan set: the declared dev extensions and the required lock's packages, by name. */
export function scanSetSize(config, requiredNames) {
  return new Set([...Object.keys(config ?? {}), ...requiredNames]).size;
}

/**
 * The folders to scan: one per package of the scan set, where the product
 * clones it, with every problem that keeps one from being scanned (`dirs` is
 * only complete when `problems` is empty).
 */
export function scanDestinations(config, requiredNames, repoRoot) {
  const problems = requiredNames
    .filter((name) => !Object.hasOwn(config ?? {}, name))
    .map((name) => `${name} (pinned by the required lock, not materialized here: cannot be scanned)`);
  problems.push(...missingExtensions(config, repoRoot));
  const dirs = [];
  for (const name of Object.keys(config ?? {})) {
    let dir;
    try {
      dir = path.relative(repoRoot, destDirForExtension(name, config[name], repoRoot));
    } catch {
      continue; // named by missingExtensions
    }
    if (/[\r\n]/.test(dir)) problems.push(`${name} (its folder path holds a line break: refused)`);
    else dirs.push(dir);
  }
  return { dirs, problems };
}

/** Writes `dirs`, one per line, to `file` with a synchronous write and returns their number. */
export function writeDestinationsFile(file, dirs) {
  writeFileSync(file, dirs.map((d) => `${d}\n`).join(""));
  return dirs.length;
}

/**
 * Whether the stale-checkout walk must leave `rel` (a folder relative to
 * extensions/) alone: it is a declared folder, holds one deeper down, or lies
 * inside one (a declared `path` at any depth under extensions/).
 */
export function isDeclaredOrRelated(rel, declaredDirs) {
  for (const d of declaredDirs) {
    if (rel === d || d.startsWith(`${rel}${path.sep}`) || rel.startsWith(`${d}${path.sep}`)) return true;
  }
  return false;
}

/**
 * The folder each declared extension of `config` (`cinatra.devExtensions`) is
 * cloned into, as the product resolves it (destDirForExtension, the function
 * the sync itself clones with): `{ name, dir }`, `dir` relative to `repoRoot`.
 * An entry the product refuses (an invalid name, a path outside the root)
 * throws.
 */
export function extensionDestinations(config, repoRoot) {
  return Object.keys(config ?? {}).map((name) => ({
    name,
    dir: path.relative(repoRoot, destDirForExtension(name, config[name], repoRoot)),
  }));
}

/**
 * Every declared extension that did not materialize where the product clones
 * it: no package.json there, an unreadable one, or one naming another package.
 * Returns one line per problem (empty when every one is present).
 */
export function missingExtensions(config, repoRoot) {
  const missing = [];
  for (const name of Object.keys(config ?? {})) {
    let dir;
    try {
      dir = destDirForExtension(name, config[name], repoRoot);
    } catch (err) {
      missing.push(`${name} (${err?.message ?? err})`);
      continue;
    }
    const manifestPath = path.join(dir, "package.json");
    if (!existsSync(manifestPath)) {
      missing.push(name);
      continue;
    }
    let manifestName;
    try {
      manifestName = JSON.parse(readFileSync(manifestPath, "utf8")).name;
    } catch {
      missing.push(`${name} (unreadable package.json)`);
      continue;
    }
    if (manifestName !== name) missing.push(`${name} (materialized package.json names "${manifestName}")`);
  }
  return missing;
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) await main();

async function main() {
const repoRoot = process.cwd();

const config = readDevExtensionsConfig(repoRoot);
const expected = config ? Object.keys(config).length : 0;
if (expected === 0) {
  console.error(
    "[ci sync-dev-extensions] FAIL: `cinatra.devExtensions` is empty/absent in package.json.\n" +
      "  CI must clone the companion extension repos so the build + IoC gates run against real\n" +
      "  source — refusing to continue (an empty extensions/ tree would pass the gates vacuously).",
  );
  process.exit(1);
}

const fileArg = process.argv.indexOf("--destinations-file");
if (fileArg !== -1 || process.argv.includes("--count-scan-set") || process.argv.includes("--print-destinations")) {
  const requiredNames = requiredLockNames(repoRoot);
  if (process.argv.includes("--count-scan-set")) {
    process.stdout.write(`${scanSetSize(config, requiredNames)}\n`);
    return;
  }
  const { dirs, problems } = scanDestinations(config, requiredNames, repoRoot);
  if (problems.length > 0) {
    console.error(
      `[ci sync-dev-extensions] FAIL: ${problems.length} extension(s) of the scan set cannot be scanned:\n  - ${problems.join("\n  - ")}`,
    );
    process.exitCode = 1;
    return;
  }
  if (fileArg !== -1) {
    const file = process.argv[fileArg + 1];
    if (!file || file.startsWith("--")) {
      console.error("[ci sync-dev-extensions] FAIL: --destinations-file needs a path.");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${writeDestinationsFile(file, dirs)}\n`);
  } else {
    process.stdout.write(dirs.map((d) => `${d}\n`).join(""));
  }
  return;
}

const res = await syncCinatraDevExtensions({
  repoRoot,
  targetRoot: repoRoot,
  argv: process.argv.slice(2),
  log: (m) => console.log(m),
});

if (res?.skipped) {
  console.error(`[ci sync-dev-extensions] FAIL: sync skipped (${res.reason}).`);
  process.exit(1);
}

// Verify every declared extension actually materialized with a package.json
// whose `name` matches the declared key — presence alone would let a
// mis-pinned/mis-targeted repo count as the package it isn't.
const extRoot = path.join(repoRoot, "extensions");
const missing = missingExtensions(config, repoRoot);

const present = expected - missing.length;
if (missing.length > 0) {
  console.error(
    `[ci sync-dev-extensions] FAIL: ${present}/${expected} extension repos present after sync. Missing:\n  - ${missing.join("\n  - ")}`,
  );
  process.exit(1);
}

// Prune-on-sync for REMOVED `cinatra.devExtensions` entries (cinatra#2090 S3).
// The sync above materializes declared repos but never deletes one that left
// the manifest — and both the skill resolver scan and the dev watcher walk
// every on-disk extension dir, so a stale checkout (e.g. the retired
// assistant-skills pack after its consolidation) keeps re-registering skills
// that no declared package ships. Fail-closed posture:
//   - a stale dir that is a CLEAN git checkout is removed (it is reproducible
//     from its remote — nothing local is lost);
//   - a stale dir with LOCAL modifications (or that is not a git checkout at
//     all) FAILS the sync by name, so a developer's in-progress work is never
//     deleted silently and a non-reproducible tree never survives unnoticed.
// The declared folders as the product resolves them (an entry's own `path`
// included), relative to extensions/.
const declaredDirs = new Set(
  extensionDestinations(config, repoRoot).map(({ dir }) => path.relative("extensions", dir)),
);
const stale = [];
const pruned = [];
if (existsSync(extRoot)) {
  for (const vendor of readdirSync(extRoot, { withFileTypes: true })) {
    if (!vendor.isDirectory() || vendor.name.startsWith(".") || vendor.name === "node_modules") continue;
    const vendorDir = path.join(extRoot, vendor.name);
    for (const pkg of readdirSync(vendorDir, { withFileTypes: true })) {
      if (!pkg.isDirectory() || pkg.name.startsWith(".") || pkg.name === "node_modules") continue;
      if (isDeclaredOrRelated(path.join(vendor.name, pkg.name), declaredDirs)) continue;
      const pkgDir = path.join(vendorDir, pkg.name);
      let clean = false;
      try {
        // The dir must be its OWN git checkout: `git -C <non-repo-dir>`
        // discovers the PARENT repository (the cinatra worktree), whose clean
        // status must never vouch for deleting a child that is not a repo at
        // all. Require the discovered toplevel to BE the extension dir.
        const toplevel = execFileSync("git", ["-C", pkgDir, "rev-parse", "--show-toplevel"], {
          encoding: "utf8",
          timeout: 60_000,
        }).trim();
        if (realpathSync(toplevel) === realpathSync(pkgDir)) {
          const status = execFileSync("git", ["-C", pkgDir, "status", "--porcelain"], {
            encoding: "utf8",
            timeout: 60_000,
          });
          clean = status.trim().length === 0;
        }
      } catch {
        clean = false; // not a git checkout / git failed → never auto-delete
      }
      if (clean) {
        rmSync(pkgDir, { recursive: true, force: true });
        pruned.push(path.join(vendor.name, pkg.name));
      } else {
        stale.push(path.join(vendor.name, pkg.name));
      }
    }
  }
}
for (const p of pruned) {
  console.log(`[ci sync-dev-extensions] pruned stale extension checkout extensions/${p} (no longer in cinatra.devExtensions).`);
}
if (stale.length > 0) {
  console.error(
    `[ci sync-dev-extensions] FAIL: stale extension dir(s) not in cinatra.devExtensions and NOT a clean git checkout — ` +
      `remove them manually (they would keep re-registering undeclared skills):\n  - ${stale.map((s) => `extensions/${s}`).join("\n  - ")}`,
  );
  process.exit(1);
}

console.log(`[ci sync-dev-extensions] OK: ${present}/${expected} extension repos cloned into extensions/.`);
}
