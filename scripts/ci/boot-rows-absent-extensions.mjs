#!/usr/bin/env node
// Boot-row check: a boot with only the required extensions writes no database
// row named after an extension that is not installed (cinatra#5362, stage 1).
//
// The prod-boot e2e (scripts/ci/prod-boot-e2e.sh, the `image` job) boots the
// image that carries ONLY the required extension set against a FRESH database:
// `cinatra setup prod`, then the app start. Right after the start-log check it
// dumps every row of every ordinary table of that database, one line per row,
// `<schema>.<table><TAB><the row as JSON>`, and pipes the dump here.
//
// WHAT THE CHECK READS: those rows. Every string value (at any depth of a json
// or jsonb column, and inside a text value that itself parses as a JSON object
// or array) and every JSON object key, judged by the border gate's own leaf
// reading (scripts/ci/lib/pack-leaf-reading.mjs: a package's leaf, ending in a
// kind suffix, as a whole part of the value; the leaf of a scoped name is a
// part). A row value naming an ABSENT extension is a finding.
//
// THE ABSENT SET is data, no names in code: every packageName of the two
// committed locks (cinatra-required-extensions.lock.json and
// cinatra-dev-extensions.lock.json) minus those of the required lock (the set
// the image carries). A value naming a REQUIRED extension is fine.
//
// ANTI-VACUITY: a dump with no row, or one in which the same reading finds no
// REQUIRED extension (the boot's lifecycle anchor rows name each), is an error:
// the check then read nothing.
//
// THE LIST (boot-rows-absent-extensions.list.json, next to this file) records
// the findings known today, each with the issue that removes it. It only
// shrinks: a key added against the base branch fails (floor-base-guard.mjs,
// base from BOOT_ROWS_LIST_BASE, else the pull request's base branch), and a
// listed key the boot no longer writes fails until it leaves the list. A new
// finding fails and is printed as the list line to record.
//
// A finding's key: `<schema>.<table> <JSON Pointer of the token in the row>
// [(key)] -> <package(s)>`, array indexes written `*` (row order and array
// order are not identities). No row value is printed.
//
// STATED LIMITS: a package in neither lock is not read (as in
// boot-log-extension-imports.mjs); a package whose leaf has no kind suffix is
// not read (as in the border gate); a leaf joined to other characters inside a
// value (prose, `<leaf>.`) is not a part; numbers, booleans and null are not
// read; a row the boot writes after the dump (a later request, a timer) is not
// read; views, sequences and the schemas pg_catalog, information_schema and
// pg_toast* are not read.
//
// CLI: node scripts/ci/boot-rows-absent-extensions.mjs --repo-root <dir> < rows
//   exit 0: no unlisted finding, no stale entry, the list does not grow;
//   exit 1: findings or list defects, printed; exit 2: unreadable input or lock.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareFloorWithBase, newKeys, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";
import { DEV_LOCK, REQUIRED_LOCK, readLockPackages } from "./boot-log-extension-imports.mjs";
import { jsonLeafOccurrences, jsonPointer, packLeafNames } from "./lib/pack-leaf-reading.mjs";

export const TAG = "[boot-rows-absent-extensions]";
export const LIST_REL = "scripts/ci/boot-rows-absent-extensions.list.json";
export const SCRIPT_REL = "scripts/ci/boot-rows-absent-extensions.mjs";
export const BASE_VAR = "BOOT_ROWS_LIST_BASE";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;

/** `{ required, absent }` package-name sets from the two locks; throws when a lock is missing or empty. */
export function lockSets(repoRoot) {
  const required = readLockPackages(repoRoot, REQUIRED_LOCK);
  const absent = new Set([...readLockPackages(repoRoot, DEV_LOCK)].filter((p) => !required.has(p)));
  return { required, absent };
}

/** The dump as `[{ table, row }]`; throws on a line that is not `<schema>.<table><TAB><JSON object>`. */
export function parseRows(text) {
  const rows = [];
  for (const [i, line] of String(text).split("\n").entries()) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    const table = tab > 0 ? line.slice(0, tab) : "";
    if (!/^[^.\s]+\.[^\s]+$/.test(table)) throw new Error(`line ${i + 1} does not start with <schema>.<table> and a tab`);
    let row;
    try {
      row = JSON.parse(line.slice(tab + 1));
    } catch (e) {
      throw new Error(`line ${i + 1} (${table}) is not a JSON row: ${e.message}`);
    }
    if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error(`line ${i + 1} (${table}) is not a JSON object`);
    rows.push({ table, row });
  }
  return rows;
}

/** A text value that is itself a JSON object or array is read as that document (recursively). */
export function expandJsonText(v) {
  if (typeof v === "string") {
    const t = v.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        const doc = JSON.parse(t);
        if (doc !== null && typeof doc === "object") return expandJsonText(doc);
      } catch {
        /* not JSON: read as text */
      }
    }
    return v;
  }
  if (Array.isArray(v)) return v.map(expandJsonText);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandJsonText(x)]));
  return v;
}

/** The finding keys (sorted, distinct) of the rows that name a package of `packs`. */
export function rowFindings(rows, packs) {
  const leaves = packLeafNames(packs);
  const keys = new Set();
  for (const { table, row } of rows) {
    for (const { leaf, path, isKey } of jsonLeafOccurrences(expandJsonText(row), leaves)) {
      const pointer = jsonPointer(path.map((p) => (typeof p === "number" ? "*" : p))) || "/";
      keys.add(`${table} ${pointer}${isKey ? " (key)" : ""} -> ${leaves.get(leaf).join(", ")}`);
    }
  }
  return [...keys].sort();
}

/** The list as `{ key: issue }`; throws on a list that is not one. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!doc?.findings || typeof doc.findings !== "object" || Array.isArray(doc.findings)) throw new Error("the list has no `findings` object");
  for (const [key, issue] of Object.entries(doc.findings)) {
    if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of "${key}" is not of the form repo#N`);
  }
  return doc.findings;
}

/** The list compared with its copy on the base; a base that holds neither the list nor a script naming it is the introducing change. */
export function checkBase({ repoRoot, env, listed }) {
  const result = compareFloorWithBase({
    gate: "boot-rows-absent-extensions",
    envVar: BASE_VAR,
    floorPath: LIST_REL,
    headFloor: listed,
    parse: parseList,
    grown: (base, head) => newKeys(Object.keys(base), Object.keys(head)),
    repoRoot,
    env,
  });
  if (result.status === "unreadable" && result.ref && !readFileAtBase(repoRoot, result.ref, LIST_REL).ok) {
    const scriptAtBase = readFileAtBase(repoRoot, result.ref, SCRIPT_REL);
    const introducing = scriptAtBase.ok ? !scriptAtBase.text.includes(LIST_REL) : /is not on the base/.test(scriptAtBase.reason);
    if (introducing) {
      return { ok: true, lines: [`${TAG} the base "${result.ref}" holds neither ${LIST_REL} nor a script that names it: the introducing change; nothing to compare.`] };
    }
  }
  return result;
}

/**
 * The verdict on one dump against the list: `{ ok, lines, findings, unlisted, stale }`.
 * Throws (exit 2) when the dump reads nothing.
 */
export function judge({ rows, required, absent, listed }) {
  if (rows.length === 0) throw new Error("the dump holds no row; the check read nothing");
  const named = rowFindings(rows, required);
  if (named.length === 0) throw new Error(`no row of the ${rows.length} read names a required extension; the reading reads nothing`);
  const findings = rowFindings(rows, absent);
  const unlisted = findings.filter((k) => !Object.hasOwn(listed, k));
  const stale = Object.keys(listed).filter((k) => !findings.includes(k)).sort();
  const lines = [];
  if (unlisted.length) {
    lines.push(
      `${TAG} FAIL — ${unlisted.length} row place(s) the required-only boot wrote name an extension that is not installed.`,
      `${TAG} Remove the write, or record each in ${LIST_REL} under "findings" with the issue that removes it:`,
      ...unlisted.map((k) => `    ${JSON.stringify(k)}: "<repo#N>",`),
    );
  }
  if (stale.length) lines.push(`${TAG} FAIL — ${stale.length} listed place(s) the boot no longer writes; REMOVE them from ${LIST_REL}:`, ...stale.map((k) => `  - ${k}`));
  const tables = new Set(rows.map((r) => r.table)).size;
  if (!unlisted.length && !stale.length) {
    lines.push(`${TAG} OK — ${rows.length} rows of ${tables} tables read; ${findings.length} place(s) name an absent extension, all listed; ${named.length} place(s) name a required one.`);
  }
  return { ok: unlisted.length === 0 && stale.length === 0, lines, findings, unlisted, stale };
}

function main(argv) {
  const at = argv.indexOf("--repo-root");
  const repoRoot = at >= 0 && argv[at + 1] ? argv[at + 1] : process.cwd();
  let sets;
  let listed;
  let rows;
  try {
    sets = lockSets(repoRoot);
    const p = join(repoRoot, LIST_REL);
    if (!existsSync(p)) throw new Error(`${LIST_REL} is missing; an absent list is not an empty one`);
    listed = parseList(readFileSync(p, "utf8"));
    rows = parseRows(readFileSync(0, "utf8"));
  } catch (err) {
    console.error(`${TAG} cannot read its input: ${err.message}`);
    return 2;
  }
  const guard = checkBase({ repoRoot, env: process.env, listed });
  for (const line of guard.lines) (guard.ok ? console.log : console.error)(line);
  let verdict;
  try {
    verdict = judge({ rows, ...sets, listed });
  } catch (err) {
    console.error(`${TAG} ${err.message}`);
    return 2;
  }
  for (const line of verdict.lines) (verdict.ok ? console.log : console.error)(line);
  return guard.ok && verdict.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
