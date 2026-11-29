#!/usr/bin/env node
// Known domain modules in core (cinatra#5060, epic cinatra#5056).
//
// THE LIST. scripts/audit/known-domain-modules.json names, by path, the files
// and folders in core that hold one extension's domain or vendor code today
// (for example `src/lib/blog`). Each entry has its `path` (a file or a folder,
// repo-relative), its `ceiling` (its line count when it was listed) and the
// `issue` that removes it. The list came from the records of the removed word
// checks (cinatra#5060): what those word lists found that is real domain code.
//
// WHAT THIS CHECK REFUSES:
//   - a listed path that no longer exists (remove its entry: the list only
//     shrinks);
//   - a listed path whose line count is above its ceiling (the module only
//     shrinks until its issue removes it);
//   - an entry that is not well formed (a path that is not a plain
//     repo-relative path, a path listed twice, a ceiling that is not a
//     non-negative integer, an issue that is not `cinatra#<number>`).
// A path below its ceiling passes; lower the ceiling in the same change when
// you like, it is not required.
//
// THE LIST IS ALSO COMPARED WITH THE BASE BRANCH (the floor base guard,
// scripts/audit/lib/floor-base-guard.mjs, as the other ratchet gates do), so a
// pull request cannot raise a ceiling or add a path in its own change. Against
// the base copy of the list:
//   - no entry's ceiling may rise;
//   - no path may be added;
//   - an entry may be removed only when its path no longer exists at the head.
// The base comes from VENDOR_TOKEN_BASE (the variable the CI step sets), else
// from the pull request's base branch (GITHUB_BASE_REF), else there is no base
// (a push, a local run) and only the tree is checked. A base that cannot be
// read fails closed. The ONE exception is the introducing change: a base that
// holds neither the list nor this check has nothing to compare.
//
// WHAT THIS CHECK DOES NOT DO. It reads no word and no name. It does not find
// a new domain module: that is not its job (the structural border checks of
// epic cinatra#5056 are).
//
// LINE COUNT. A file's line count is its number of newline characters, plus
// one when the file is not empty and does not end with a newline. A folder's
// line count is the sum over every file below it, `node_modules` excluded.
//
// Usage:
//   node scripts/audit/known-domain-modules-gate.mjs
// Exit 0 = clean, 1 = findings or a malformed list.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
export const LIST_REL = "scripts/audit/known-domain-modules.json";
export const GATE_REL = "scripts/audit/known-domain-modules-gate.mjs";
/** The base variable the CI step "Vendor-token core gate" sets. */
export const BASE_VAR = "VENDOR_TOKEN_BASE";
const TAG = "[known-domain-modules]";

const PATH_FORM = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\\\0]+[^/]$/;
const ISSUE_FORM = /^cinatra#[1-9][0-9]*$/;

/** The line count of one file's text. */
export function countLines(text) {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return text.endsWith("\n") ? n : n + 1;
}

/** The line count of a file, or of every file below a folder (`node_modules` excluded). */
export function linesOfPath(abs) {
  const st = statSync(abs);
  if (st.isFile()) return countLines(readFileSync(abs, "utf8"));
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const entry of readdirSync(abs).sort()) {
    if (entry === "node_modules") continue;
    total += linesOfPath(join(abs, entry));
  }
  return total;
}

/** Problems with the list's form, as lines (empty when well formed). */
export function listFormProblems(doc) {
  const problems = [];
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.modules)) {
    return [`${LIST_REL} must be an object with a \`modules\` array`];
  }
  const seen = new Set();
  doc.modules.forEach((entry, i) => {
    const at = `modules[${i}]`;
    if (!entry || typeof entry !== "object") {
      problems.push(`${at} is not an object`);
      return;
    }
    const { path, ceiling, issue } = entry;
    if (typeof path !== "string" || !PATH_FORM.test(path)) {
      problems.push(`${at}: path ${JSON.stringify(path ?? null)} is not a plain repo-relative path`);
    } else if (seen.has(path)) {
      problems.push(`${at}: path ${path} is listed twice`);
    } else {
      seen.add(path);
    }
    if (!Number.isInteger(ceiling) || ceiling < 0) {
      problems.push(`${at}: ceiling ${JSON.stringify(ceiling ?? null)} is not a non-negative integer`);
    }
    if (typeof issue !== "string" || !ISSUE_FORM.test(issue)) {
      problems.push(`${at}: issue ${JSON.stringify(issue ?? null)} is not cinatra#<number>`);
    }
  });
  return problems;
}

/**
 * Check the list against the tree under `repoRoot`. Returns
 * `{ problems, checked }`: `problems` are failure lines, `checked` the
 * `{ path, lines, ceiling }` of every entry that exists.
 */
export function checkKnownDomainModules(repoRoot, doc) {
  const problems = listFormProblems(doc);
  if (problems.length) return { problems, checked: [] };
  const checked = [];
  for (const { path, ceiling, issue } of doc.modules) {
    const abs = join(repoRoot, path);
    if (!existsSync(abs)) {
      problems.push(`${path} no longer exists: remove its entry (${issue}); the list only shrinks`);
      continue;
    }
    const lines = linesOfPath(abs);
    checked.push({ path, lines, ceiling });
    if (lines > ceiling) {
      problems.push(
        `${path} has ${lines} lines, above its ceiling of ${ceiling}: a known domain module only shrinks ` +
          `until ${issue} removes it`,
      );
    }
  }
  return { problems, checked };
}

/** The list as `{ path: ceiling }`; throws when the text is not a well formed list. */
export function parseList(text) {
  const doc = JSON.parse(text);
  const problems = listFormProblems(doc);
  if (problems.length) throw new Error(problems[0]);
  return Object.fromEntries(doc.modules.map((m) => [m.path, m.ceiling]));
}

/**
 * The growth of the head list against the base list, as lines: a raised
 * ceiling, an added path, an entry removed while its path still exists at the
 * head (`pathExists(path)`). A lowered ceiling or an entry removed with its
 * path is never growth.
 */
export function listGrowth(base, head, pathExists) {
  const lines = [];
  for (const [path, ceiling] of Object.entries(head)) {
    if (!(path in base)) lines.push(`${path}: a path added to the list (ceiling ${ceiling})`);
    else if (ceiling > base[path]) lines.push(`${path}: ceiling ${base[path]} -> ${ceiling}`);
  }
  for (const path of Object.keys(base)) {
    if (!(path in head) && pathExists(path)) lines.push(`${path}: the entry is removed but the path still exists`);
  }
  return lines;
}

/**
 * The head list compared with its copy on the base branch. A base that holds
 * neither the list nor this check is the introducing change: nothing to
 * compare. Any other base that cannot be read fails closed.
 */
export function checkListAgainstBase({ repoRoot = REPO_ROOT, env = process.env, headDoc }) {
  const result = compareFloorWithBase({
    gate: "known-domain-modules",
    envVar: BASE_VAR,
    floorPath: LIST_REL,
    headFloor: parseList(JSON.stringify(headDoc)),
    parse: parseList,
    grown: (base, head) => listGrowth(base, head, (path) => existsSync(join(repoRoot, path))),
    repoRoot,
    env,
  });
  if (result.status === "unreadable" && result.ref && !readFileAtBase(repoRoot, result.ref, LIST_REL).ok) {
    const gateAtBase = readFileAtBase(repoRoot, result.ref, GATE_REL);
    if (!gateAtBase.ok && /is not on the base/.test(gateAtBase.reason)) {
      return {
        status: "introducing",
        ok: true,
        ref: result.ref,
        lines: [
          `${TAG} floor base guard: the base "${result.ref}" holds neither ${LIST_REL} nor the check — the introducing change; nothing to compare.`,
        ],
      };
    }
  }
  return result;
}

/** The whole check over `repoRoot`: `{ ok, lines }` (the lines are what to print). */
export function runGate({ root = REPO_ROOT, env = process.env } = {}) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(join(root, LIST_REL), "utf8"));
  } catch (err) {
    return { ok: false, lines: [`${TAG} FAIL — ${LIST_REL} cannot be read: ${err?.message ?? err}`] };
  }
  const { problems, checked } = checkKnownDomainModules(root, doc);
  if (listFormProblems(doc).length) {
    return { ok: false, lines: [`${TAG} FAIL — ${problems.length} problem(s) in ${LIST_REL}:`, ...problems.map((p) => `  ! ${p}`)] };
  }
  const guard = checkListAgainstBase({ repoRoot: root, env, headDoc: doc });
  const lines = [...guard.lines];
  if (problems.length) lines.push(`${TAG} FAIL — ${problems.length} problem(s) in ${LIST_REL}:`, ...problems.map((p) => `  ! ${p}`));
  const ok = guard.ok && problems.length === 0;
  if (ok) {
    const n = checked.reduce((a, c) => a + c.lines, 0);
    const ceilings = checked.reduce((a, c) => a + c.ceiling, 0);
    lines.push(
      `${TAG} OK — ${checked.length} known domain module(s), ${n} line(s) under ${ceilings} ceiling line(s); ` +
        `none grew, none is gone (cinatra#5060).`,
    );
  }
  return { ok, lines };
}

/** Run the check under `repoRoot` and print the result. Returns the exit code. */
export function main(repoRoot = REPO_ROOT, env = process.env) {
  const { ok, lines } = runGate({ root: repoRoot, env });
  for (const line of lines) (ok ? console.log : console.error)(line);
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
