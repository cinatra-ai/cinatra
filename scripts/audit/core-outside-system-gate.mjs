#!/usr/bin/env node
// CI gate: CORE DEPENDS ON NO VENDOR SDK (cinatra#5059, part of cinatra#5056).
//
// The host rule (core names no outside host) is not part of this check yet; it is
// open on cinatra#5059 and comes back in another form. The script and file names stay
// for that reason.
//
// THE RULE. Talking to an outside system is connector work. Core may depend only on
// the packages its committed allow list holds; everything else fails. The check holds
// that line without any list of vendors or words: it lists what core MAY depend on, so
// it holds for any vendor and any extension. The vendor SDKs that are on main today are
// recorded once, each with its manifest and the issue that removes it, and that record
// only shrinks.
//
// DATA (beside this script):
//   core-outside-system-gate.allow.json     what core may depend on: `dependencies` (package ->
//                                           category); every category is named in `categories`
//   core-outside-system-gate.recorded.json  what is on main today and goes away: `dependencies`
//                                           ({ name, manifest, issue })
//
// WHAT THE CHECK READS (the stated scope):
//   - Files: the root `package.json` and every `packages/<name>/package.json`.
//   - Positions: the keys of `dependencies`. A workspace package is named by its package
//     name there (its value is `workspace:*`), so it is judged like any other name and is on
//     the allow list under the category `workspace`.
//   - A dependency that is neither on the allow list nor recorded for that manifest fails.
//     A recorded dependency that is no longer in its manifest fails (remove it). An allowed
//     dependency that no manifest declares fails.
//   - The recorded list only shrinks against the base branch: a new recorded dependency fails
//     (scripts/audit/lib/floor-base-guard.mjs, the same base guard the other floors use:
//     CORE_OUTSIDE_SYSTEM_BASE, else the pull request's base branch, fetched one commit deep
//     when the checkout lacks it; no base on a push, a merge group or a local run). A base
//     that holds neither this script nor the recorded list is the change that introduces the
//     check: nothing is compared. A base that holds the script but not the list fails closed.
//     The allow list is not guarded against the base: adding a dependency of core's own is a
//     reviewed change in the pull request that needs it.
//
// WHAT THE CHECK DOES NOT READ (stated limits, not gaps):
//   - `devDependencies`, `peerDependencies`, `optionalDependencies` and every other field.
//     No core manifest lists a vendor SDK there today; reading them is a next stage;
//   - an alias (`"name": "npm:other@1"`, or a `git:`, `file:` or URL value): the check
//     judges the key, which is the name the code imports; the package behind an alias is not
//     read;
//   - what a dependency pulls in transitively (the lockfile);
//   - manifests outside `packages/<name>/package.json` and the root (the extension packages
//     under `extensions/` are held by the extension gates), and a manifest nested deeper;
//   - the host rule (see the top);
//   - deliberate evasion.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
const TAG = "[core-outside-system]";

export const ALLOW_REL = "scripts/audit/core-outside-system-gate.allow.json";
export const RECORDED_REL = "scripts/audit/core-outside-system-gate.recorded.json";
export const BASE_VAR = "CORE_OUTSIDE_SYSTEM_BASE";
export const GATE_REL = "scripts/audit/core-outside-system-gate.mjs";

/** The core manifests the dependency rule reads (repo-relative). */
export function listCoreManifests(repoRoot) {
  const out = [];
  if (existsSync(join(repoRoot, "package.json"))) out.push("package.json");
  const pkgs = join(repoRoot, "packages");
  if (existsSync(pkgs)) {
    for (const entry of readdirSync(pkgs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (existsSync(join(pkgs, entry.name, "package.json"))) out.push(`packages/${entry.name}/package.json`);
    }
  }
  return out;
}

/** The runtime dependencies of core: `{ manifest, name }[]`. */
export function scanDependencies(repoRoot) {
  const out = [];
  for (const manifest of listCoreManifests(repoRoot)) {
    const json = JSON.parse(readFileSync(join(repoRoot, manifest), "utf8"));
    const deps = json && typeof json.dependencies === "object" && json.dependencies ? json.dependencies : {};
    for (const name of Object.keys(deps).sort()) out.push({ manifest, name });
  }
  return out;
}

export const depKey = (name, manifest) => `${name} @ ${manifest}`;

/** The recorded list as a map: `{ dependencies: { "name @ manifest": 1 } }`. */
export function recordedCounts(recorded) {
  const dependencies = {};
  for (const r of Array.isArray(recorded?.dependencies) ? recorded.dependencies : []) dependencies[depKey(r.name, r.manifest)] = 1;
  return { dependencies };
}

/** Problems in the shape of the two data files (one line each). */
export function dataProblems(allow, recorded) {
  const problems = [];
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!isObj(allow?.dependencies)) problems.push(`${ALLOW_REL}: "dependencies" must be an object of package -> category`);
  const categories = isObj(allow?.categories) ? allow.categories : {};
  for (const [k, v] of Object.entries(allow?.dependencies ?? {})) {
    if (typeof v !== "string" || !Object.hasOwn(categories, v)) problems.push(`${ALLOW_REL}: dependency "${k}" has no category named in "categories"`);
  }
  if (!Array.isArray(recorded?.dependencies)) problems.push(`${RECORDED_REL}: "dependencies" must be an array`);
  const seen = new Set();
  for (const r of Array.isArray(recorded?.dependencies) ? recorded.dependencies : []) {
    if (typeof r?.name !== "string" || typeof r?.manifest !== "string" || typeof r?.issue !== "string" || r.issue === "") {
      problems.push(`${RECORDED_REL}: dependency entry ${JSON.stringify(r)} needs name, manifest and issue`);
      continue;
    }
    const k = depKey(r.name, r.manifest);
    if (seen.has(k)) problems.push(`${RECORDED_REL}: dependency entry "${k}" is recorded twice`);
    seen.add(k);
    if (Object.hasOwn(allow?.dependencies ?? {}, r.name)) problems.push(`${RECORDED_REL}: dependency "${r.name}" is recorded and also on the allow list`);
  }
  return problems;
}

/**
 * Judge a scan against the two lists. Returns
 * `{ newDeps, goneDeps, unusedDepAllow, counts }` (string lines and counts).
 */
export function judge({ dependencies, allow, recorded }) {
  const allowDeps = allow?.dependencies ?? {};
  const rec = recordedCounts(recorded);

  const liveDeps = new Set();
  const usedDepAllow = new Set();
  const newDeps = [];
  let allowedDeps = 0;
  let recordedDeps = 0;
  for (const d of dependencies) {
    if (Object.hasOwn(allowDeps, d.name)) {
      usedDepAllow.add(d.name);
      allowedDeps += 1;
      continue;
    }
    const k = depKey(d.name, d.manifest);
    liveDeps.add(k);
    if (Object.hasOwn(rec.dependencies, k)) recordedDeps += 1;
    else newDeps.push(k);
  }
  const goneDeps = Object.keys(rec.dependencies)
    .filter((k) => !liveDeps.has(k))
    .sort();

  const unusedDepAllow = Object.keys(allowDeps)
    .filter((k) => !usedDepAllow.has(k))
    .sort();

  return {
    newDeps,
    goneDeps,
    unusedDepAllow,
    counts: {
      dependenciesRead: dependencies.length,
      dependenciesAllowed: allowedDeps,
      dependenciesRecorded: recordedDeps,
    },
  };
}

/** Growth of the recorded list against a base copy (the floor guard's `grown`). */
export function recordedGrowth(base, head) {
  const out = [];
  const b = recordedCounts(base);
  const h = recordedCounts(head);
  for (const k of Object.keys(h.dependencies)) {
    if (!Object.hasOwn(b.dependencies, k)) out.push(`dependency ${k} (new)`);
  }
  return out.sort();
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Run the whole check on one tree. Returns `{ ok, lines, counts }`; `lines` are
 * the printed lines (failures start with `FAIL`).
 */
export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  const fail = (title, items, mark) => {
    if (!items.length) return;
    lines.push(`${TAG} FAIL — ${title}:`);
    for (const i of items) lines.push(`  ${mark} ${i}`);
  };
  const allowPath = join(repoRoot, ALLOW_REL);
  const recordedPath = join(repoRoot, RECORDED_REL);
  if (!existsSync(allowPath) || !existsSync(recordedPath)) {
    return { ok: false, lines: [`${TAG} FAIL — ${ALLOW_REL} and ${RECORDED_REL} must both exist.`], counts: null };
  }
  let allow;
  let recorded;
  try {
    allow = readJson(allowPath);
    recorded = readJson(recordedPath);
  } catch (err) {
    return { ok: false, lines: [`${TAG} FAIL — a data file does not parse: ${err.message}`], counts: null };
  }
  const shape = dataProblems(allow, recorded);
  if (shape.length) {
    fail("the data files are not well formed", shape, "!");
    return { ok: false, lines, counts: null };
  }

  const guard = compareFloorWithBase({
    gate: "core-outside-system",
    envVar: BASE_VAR,
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => JSON.parse(text),
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  let guardOk = guard.ok;
  if (!guard.ok && guard.status === "unreadable" && guard.ref) {
    // The change that introduces this check: neither the check nor its recorded
    // list is on the base (the base itself resolved). Nothing to compare yet. A
    // base that holds the check but not its list still fails closed.
    const notOnBase = (path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    };
    if (notOnBase(GATE_REL) && notOnBase(RECORDED_REL)) {
      guardOk = true;
      lines.push(
        `${TAG} floor base guard: the base "${guard.ref}" holds neither ${GATE_REL} nor ${RECORDED_REL} ` +
          "(the change that introduces the check); the recorded list is not compared on this run.",
      );
    }
  }
  if (guard.ok || !guardOk) lines.push(...guard.lines);

  const verdict = judge({ dependencies: scanDependencies(repoRoot), allow, recorded });
  fail(
    "a core package depends on a package that is not on the allow list (a vendor SDK belongs to its connector; " +
      `a dependency of core's own goes on ${ALLOW_REL} with its category)`,
    verdict.newDeps,
    "+",
  );
  fail(`a recorded dependency is gone (remove its entry from ${RECORDED_REL})`, verdict.goneDeps, "-");
  fail(`an allowed dependency is declared by no core package any more (remove it from ${ALLOW_REL})`, verdict.unusedDepAllow, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const c = verdict.counts;
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — dependencies read ${c.dependenciesRead}, allowed ${c.dependenciesAllowed}, ` +
      `recorded ${c.dependenciesRecorded}. See scripts/audit/core-outside-system-gate.md (cinatra#5059).`,
  );
  return { ok, lines, counts: c };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--census")) {
    for (const d of scanDependencies(REPO_ROOT)) console.log(depKey(d.name, d.manifest));
    return;
  }
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

