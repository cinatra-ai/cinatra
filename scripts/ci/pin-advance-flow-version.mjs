#!/usr/bin/env node
// THE PIN-ADVANCE FLOW-VERSION CHECK (cinatra#4903, one stage).
//
// An installation decides whether to take a package's newer flow by the package
// VERSION. When an extension's flow file (`cinatra/oas.json`) changes while the
// `version` in its `package.json` stays the same, installations never notice the
// change. This check closes that gap for the pins a pull request moves: for every
// package whose pin CHANGES between a base and this tree, it compares
// `cinatra/oas.json` at the old and at the new commit, and refuses a flow that
// differs while the package version is the same.
//
// What it reads, on purpose (a CI border rule landing in stages):
//   - the two lock files, `cinatra-dev-extensions.lock.json` and
//     `cinatra-required-extensions.lock.json`, at the base and in this tree (the
//     pin-diff of pin-advance-host-tools.mjs, imported, not copied);
//   - for each CHANGED pin, in the package's checkout `extensions/<scope>/<name>`:
//     the file `cinatra/oas.json` and the field `version` of `package.json`, both
//     at the old and at the new pinned commit. A commit the checkout does not hold
//     (a CI checkout is one commit deep) is fetched by its sha from the checkout's
//     origin at depth 1.
// Content is compared after JSON parsing, with object keys in sorted order, so a
// pure reformat (whitespace, key order) is not a flow change. A flow added or
// removed between the two commits is a change. A package with no flow at either
// commit, a new pin and a removed pin pass.
//
// Not read here (next stages): other files that define behaviour (skills,
// renderer declarations, `cinatra/config.json`); and an extension repository's
// own CI.
//
// It runs in the same step as the host-tool check: pin-advance-host-tools.mjs
// calls `runFlowVersionCheck` from its `--base` form, after its own check.
//
// Usage:
//   node scripts/ci/pin-advance-flow-version.mjs --base <rev>
// Exit 0: no finding. Exit 1: at least one finding. Exit 2: a lock or argument
// error, with its reason.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isNotOnBase, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";
import { SAFE_SCOPED_PKG_RE, SHA_RE, git, readPinMoves } from "./pin-advance-host-tools.mjs";

export const FLOW_FILE = "cinatra/oas.json";
export const PACKAGE_FILE = "package.json";
const PREFIX = "pin-advance flow-version check:";

// ---------------------------------------------------------------------------
// The comparison (pure).

/** A JSON value with every object's keys in sorted order, as one string. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseFlow(text) {
  if (text === null) return { absent: true };
  try {
    return { value: JSON.parse(text) };
  } catch (e) {
    return { invalid: e.message };
  }
}

function readVersion(text) {
  if (text === null) return null;
  try {
    const v = JSON.parse(text)?.version;
    return typeof v === "string" && v !== "" ? v : null;
  } catch {
    return null;
  }
}

/**
 * One pinned package's two commits compared. Each side is `{ flow, pkg }`: the
 * text of `cinatra/oas.json` and of `package.json` at that commit, or null when
 * the file is absent. Returns the finding line, or null when the package passes.
 */
export function flowVersionFinding({ packageName, from, to, before, after }) {
  const where = `${packageName} between ${from} and ${to}`;
  const next = parseFlow(after.flow);
  if (next.invalid) return `${PREFIX} ${where} — ${FLOW_FILE} at ${to} is not valid JSON (${next.invalid})`;
  const prev = parseFlow(before.flow);
  if (prev.absent && next.absent) return null;
  if (!prev.absent && !prev.invalid && !next.absent && canonical(prev.value) === canonical(next.value)) return null;
  const change = prev.absent ? "added" : next.absent ? "removed" : "changed";
  const oldVersion = readVersion(before.pkg);
  const newVersion = readVersion(after.pkg);
  if (oldVersion === null || newVersion === null) {
    return (
      `${PREFIX} ${where} — ${FLOW_FILE} ${change}, but ${PACKAGE_FILE} carries no readable version at ` +
      `${oldVersion === null ? from : to}, so the change cannot be tied to a version; ` +
      "give the package a version in its repository, then pin that commit"
    );
  }
  if (oldVersion !== newVersion) return null;
  return (
    `${PREFIX} ${where} — ${FLOW_FILE} ${change} while the version in ${PACKAGE_FILE} stays ${oldVersion}; ` +
    "installations take a newer flow only by a newer version: raise the package's version in its repository, " +
    "then pin that commit"
  );
}

// ---------------------------------------------------------------------------
// Reading the extension checkout at a commit.

function hasCommit(dir, sha) {
  try {
    git(["-C", dir, "cat-file", "-e", `${sha}^{commit}`], dir);
    return true;
  } catch {
    return false;
  }
}

function ensureCommit(dir, sha) {
  if (hasCommit(dir, sha)) return;
  try {
    git(["-C", dir, "fetch", "--quiet", "--depth", "1", "--no-tags", "origin", sha], dir);
  } catch {
    throw new Error(`the commit ${sha} is not in the checkout and could not be fetched from its origin`);
  }
  if (!hasCommit(dir, sha)) throw new Error(`the commit ${sha} is not in the checkout after the fetch`);
}

/**
 * The text of `file` at `sha` in the checkout `dir`, or null when the commit has
 * no such file. Throws when the commit has the file and it cannot be read.
 */
function fileAt(dir, sha, file) {
  const read = readFileAtBase(dir, sha, file);
  if (read.ok) return read.text;
  if (isNotOnBase(read)) return null;
  throw new Error(`${file} cannot be read at the commit ${sha}`);
}

function sideAt(dir, sha) {
  ensureCommit(dir, sha);
  return { flow: fileAt(dir, sha, FLOW_FILE), pkg: fileAt(dir, sha, PACKAGE_FILE) };
}

// ---------------------------------------------------------------------------
// The check over a tree.

/**
 * The finding lines for every pin this tree moves against `base`, one per
 * offending package, in package-name order. A moved pin whose checkout or commit
 * cannot be read is a finding too (the check never passes what it cannot read).
 */
export function flowVersionFindings(base, repoRoot) {
  const { changed, baseSha } = readPinMoves(base, repoRoot);
  const lines = [];
  for (const { packageName, from, to } of [...changed].sort((a, b) => a.packageName.localeCompare(b.packageName))) {
    if (!SAFE_SCOPED_PKG_RE.test(packageName)) throw new Error(`the lock names an invalid package ${packageName}`);
    if (!SHA_RE.test(from) || !SHA_RE.test(to)) throw new Error(`the lock pins ${packageName} at a value that is no 40-character sha`);
    const [scope, name] = packageName.slice(1).split("/");
    const dir = path.join(repoRoot, "extensions", scope, name);
    try {
      if (!existsSync(dir)) throw new Error(`there is no checkout extensions/${scope}/${name}`);
      const line = flowVersionFinding({ packageName, from, to, before: sideAt(dir, from), after: sideAt(dir, to) });
      if (line !== null) lines.push(line);
    } catch (e) {
      lines.push(`${PREFIX} ${packageName} between ${from} and ${to} — refused: ${FLOW_FILE} cannot be compared (${e.message})`);
    }
  }
  return { baseSha, moved: changed.length, lines };
}

/** Run the check, log one line per finding and one summary line; returns the exit code. */
export function runFlowVersionCheck(base, repoRoot, log = console.log) {
  const { baseSha, moved, lines } = flowVersionFindings(base, repoRoot);
  for (const line of lines) log(line);
  log(`${PREFIX} ${moved} moved pin(s) since ${baseSha}; ${lines.length} finding(s)`);
  return lines.length === 0 ? 0 : 1;
}

export function main(argv, { repoRoot = fileURLToPath(new URL("../..", import.meta.url)), log = console.log } = {}) {
  try {
    if (argv.length !== 2 || argv[0] !== "--base" || argv[1].startsWith("--")) throw new Error("usage: --base <rev>");
    return runFlowVersionCheck(argv[1], repoRoot, log);
  } catch (e) {
    console.error(`${PREFIX} error — ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
