#!/usr/bin/env node
// Start-log check: core starts, and nothing it needs at start is an optional
// extension (cinatra#5305).
//
// The prod-boot e2e (scripts/ci/prod-boot-e2e.sh, the `image` job) boots the
// image that carries ONLY the required extension set (acquired from
// cinatra-required-extensions.lock.json). This module reads that boot's log and
// returns the lines that show an extension import failing at start:
//
//   1. a RAW module-not-found (Node "Cannot find module|package '<x>'", bundler
//      "Can't resolve '<x>'") whose quoted specifier belongs to an extension:
//      an import that did not go through the extension load guard;
//   2. a load-guard "optional extension module "<x>" is absent" line whose
//      specifier belongs to a REQUIRED extension.
//
// A guard line for an extension OUTSIDE the required set is NOT a failure: it is
// the guard working as designed (src/lib/extension-load-guard.ts,
// guardedExtensionImport: an absent optional module resolves to the degraded
// result, with exactly that console.error, and the surface degrades per entry).
//
// Everything is data, no names in code: the extension universe is every
// packageName of the required lock plus the dev lock (the same two locks the
// border gate's loadPackUniverse reads); the required set is the required lock.
// A specifier is mapped to its package (bare `@scope/name/sub`, a path under
// `/node_modules/<pkg>/`, or a path under `extensions/<scope>/<name>/`).
//
// LIMIT: a specifier whose package is in neither lock is ignored by this check
// (it is not known to be an extension). An extension that ships outside both
// locks is therefore not seen here.
//
// CLI: node scripts/ci/boot-log-extension-imports.mjs --repo-root <dir> < log
//   exit 0: no such line; exit 1: the offending lines are printed;
//   exit 2: a lock is missing or names no package (fail closed).

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
export const DEV_LOCK = "cinatra-dev-extensions.lock.json";

const GUARD_MARKER = '[extension-load-guard] optional extension module "';
const NOT_FOUND_RES = [/cannot find (?:module|package) '([^']+)'/gi, /can't resolve '([^']+)'/gi];

/** The package a quoted specifier belongs to, or null when it names none. */
export function packageOfSpecifier(spec) {
  const s = String(spec ?? "");
  const nm = s.lastIndexOf("/node_modules/");
  if (nm >= 0) return packageOfSpecifier(s.slice(nm + "/node_modules/".length));
  const ex = s.startsWith("extensions/") ? 0 : s.lastIndexOf("/extensions/");
  if (ex >= 0) {
    const rest = s.slice(ex === 0 ? "extensions/".length : ex + "/extensions/".length).split("/");
    return rest.length >= 2 && rest[0] && rest[1] ? `@${rest[0]}/${rest[1]}` : null;
  }
  if (s.startsWith("@")) {
    const parts = s.split("/");
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  if (!s || s.startsWith(".") || s.startsWith("/") || s.startsWith("[")) return null;
  return s.split("/")[0];
}

/**
 * The start-log lines that show an extension import failing at start.
 * @param {string} logText the whole start log
 * @param {{ required: Set<string>, universe: Set<string> }} sets package names
 * @returns {{ kind: "raw-not-found" | "guard-required-absent", packageName: string, line: string }[]}
 */
export function findExtensionImportFailures(logText, { required, universe }) {
  const out = [];
  for (const line of String(logText ?? "").split("\n")) {
    const g = line.indexOf(GUARD_MARKER);
    if (g >= 0) {
      const start = g + GUARD_MARKER.length;
      const end = line.indexOf('"', start);
      const pkg = packageOfSpecifier(end > start ? line.slice(start, end) : "");
      if (pkg && required.has(pkg)) out.push({ kind: "guard-required-absent", packageName: pkg, line });
      continue;
    }
    for (const re of NOT_FOUND_RES) {
      let hit = null;
      for (const m of line.matchAll(re)) {
        const pkg = packageOfSpecifier(m[1]);
        if (pkg && universe.has(pkg)) {
          hit = pkg;
          break;
        }
      }
      if (hit) {
        out.push({ kind: "raw-not-found", packageName: hit, line });
        break;
      }
    }
  }
  return out;
}

/** The packageName set of one committed lock; throws when it is missing or names none. */
export function readLockPackages(repoRoot, lockFile) {
  const p = join(repoRoot, lockFile);
  if (!existsSync(p)) throw new Error(`${lockFile} not found under ${repoRoot}`);
  const names = new Set();
  for (const row of JSON.parse(readFileSync(p, "utf8")).packages ?? []) {
    if (row?.packageName) names.add(String(row.packageName));
  }
  if (names.size === 0) throw new Error(`${lockFile} names no package`);
  return names;
}

function main(argv) {
  const at = argv.indexOf("--repo-root");
  const repoRoot = at >= 0 && argv[at + 1] ? argv[at + 1] : process.cwd();
  let required;
  let universe;
  try {
    required = readLockPackages(repoRoot, REQUIRED_LOCK);
    universe = new Set([...required, ...readLockPackages(repoRoot, DEV_LOCK)]);
  } catch (err) {
    console.error(`[boot-log-extension-imports] cannot read the extension locks: ${err.message}`);
    return 2;
  }
  const failures = findExtensionImportFailures(readFileSync(0, "utf8"), { required, universe });
  for (const f of failures) console.log(`${f.kind} ${f.packageName}: ${f.line}`);
  return failures.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
