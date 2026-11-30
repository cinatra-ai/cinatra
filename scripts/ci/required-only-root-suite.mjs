#!/usr/bin/env node
// Core's root unit suite with only the required extensions present (cinatra#5058).
//
// The job "Presence-degraded build" (build-image.yml) removes every extension
// outside `cinatra.extensions` and regenerates the maps. This script then runs
// core's ROOT UNIT suite there: the exact command of `pnpm test:root` (the one
// "Perpetual core invariants" runs on the full tree), with the files of ONE list
// excluded.
//
// THE LIST (required-only-root-suite.list.json, next to this file) holds the
// core test FILES that cannot pass while the optional extensions are absent,
// each with the issue that moves that proof into the extension. It names test
// files, never extensions. It only shrinks:
//   - a file added against the base branch fails (lib/floor-base-guard.mjs, base
//     from REQUIRED_ONLY_LIST_BASE, else the pull request's base branch);
//   - a listed file that is not on disk fails;
//   - a listed file that PASSES with only the required extensions fails: the
//     listed files run in a second pass, which may fail per file, and every
//     file that passes there must leave the list.
//
// Modes:
//   --check   the list: readable, every file on disk, no growth against the base.
//   --run     pass 1: the root suite without the listed files (must pass);
//             pass 2: the listed files alone (each must still fail).
//             Each failure prints the exact file list to add or remove.
//   --derive  print a candidate list: every root-suite test file whose strings
//             name an optional extension (a pinned package outside
//             `cinatra.extensions`) by package name or by `extensions/` path,
//             read the way scripts/audit/core-pack-pin-gate.mjs reads them.
//             A static, conservative seed; the CI run of --run is the proof.
//
// Exit 0 ok, 1 failed, 2 error.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareFloorWithBase, newKeys, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SCRIPT_REL = "scripts/ci/required-only-root-suite.mjs";
export const LIST_REL = "scripts/ci/required-only-root-suite.list.json";
export const BASE_VAR = "REQUIRED_ONLY_LIST_BASE";
export const DEFAULT_ISSUE = "cinatra#4853";
const TAG = "[required-only-root-suite]";
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;
const NOTE =
  "Core test files that cannot pass with only the required extensions present (cinatra#5058), each with the issue that moves its proof into the extension. " +
  "Shrink-only: no file is added against the base branch, and a file that passes without the optional extensions must leave the list.";

/** The list as `{ file: issue }`; throws on a list that is not one. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!doc?.files || typeof doc.files !== "object" || Array.isArray(doc.files)) throw new Error("the list has no `files` object");
  for (const [file, issue] of Object.entries(doc.files)) {
    if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of ${file} is not of the form repo#N`);
    if (file.startsWith("/") || file.includes("\\") || file.split("/").includes("..")) throw new Error(`${file} is not a repository-relative path`);
  }
  return doc.files;
}

/** The list compared with its copy on the base; a base without the list and the script is the introducing change. */
export function checkBase({ root, env, files }) {
  const result = compareFloorWithBase({
    gate: "required-only-root-suite",
    envVar: BASE_VAR,
    floorPath: LIST_REL,
    headFloor: files,
    parse: parseList,
    grown: (base, head) => newKeys(Object.keys(base), Object.keys(head)),
    repoRoot: root,
    env,
  });
  if (result.status === "unreadable" && result.ref && !readFileAtBase(root, result.ref, LIST_REL).ok) {
    const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
    if (!scriptAtBase.ok && /is not on the base/.test(scriptAtBase.reason)) {
      return { ok: true, lines: [`${TAG} the base "${result.ref}" holds neither the list nor this script: the introducing change; nothing to compare.`] };
    }
  }
  return result;
}

/** --check: `{ ok, lines, files }`. */
export function runCheck({ root = REPO_ROOT, env = process.env } = {}) {
  const p = join(root, LIST_REL);
  if (!existsSync(p)) return { ok: false, lines: [`${TAG} FAIL — the list ${LIST_REL} is missing; an absent list is not an empty one.`] };
  let files;
  try {
    files = parseList(readFileSync(p, "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — the list ${LIST_REL} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files });
  const lines = [...guard.lines];
  const gone = Object.keys(files).filter((f) => !existsSync(join(root, f))).sort();
  if (gone.length) lines.push(`${TAG} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${LIST_REL}:`, ...gone.map((f) => `  - ${f}`));
  const ok = guard.ok && gone.length === 0;
  if (ok) lines.push(`${TAG} OK — ${Object.keys(files).length} listed file(s), all on disk, the list does not grow.`);
  return { ok, lines, files };
}

/** A path as a glob that matches only itself (vitest --exclude takes globs). */
export const literalGlob = (rel) => rel.replace(/[\\[\]{}()*?!+@]/g, "\\$&");

/** Per-file verdicts of a vitest JSON report: `Map<relPath, "passed" | "failed">`. */
export function fileStatuses(report, root) {
  const out = new Map();
  const real = existsSync(root) ? realpathSync(root) : root;
  for (const r of report?.testResults ?? []) {
    const name = String(r.name);
    const rel = relative(name.startsWith(real + sep) ? real : root, name).split(sep).join("/");
    out.set(rel, r.status === "passed" ? "passed" : "failed");
  }
  return out;
}

/** Pass 1 verdict: the files that did not pass are the ones to add (or fix). */
export function judgeFirstPass(statuses) {
  return [...statuses].filter(([, s]) => s !== "passed").map(([f]) => f).sort();
}

/** Pass 2 verdict: listed files that passed (remove) and listed files that did not run (not in the root suite). */
export function judgeSecondPass(listed, statuses) {
  const passed = [];
  const notRun = [];
  for (const f of listed) {
    if (!statuses.has(f)) notRun.push(f);
    else if (statuses.get(f) === "passed") passed.push(f);
  }
  return { passed: passed.sort(), notRun: notRun.sort() };
}

/** The `pnpm test:root` command as argv after `pnpm exec`; refuses a script that is not a plain `vitest run`. */
export function testRootArgv(root) {
  const script = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.scripts?.["test:root"];
  const argv = typeof script === "string" ? script.trim().split(/\s+/) : [];
  if (argv[0] !== "vitest" || argv[1] !== "run" || /[;&|<>$`]/.test(script)) {
    throw new Error(`package.json "test:root" is not a plain \`vitest run ...\` command (${JSON.stringify(script)})`);
  }
  return argv;
}

function vitest(root, argv, out) {
  const r = spawnSync("pnpm", ["exec", ...argv, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`], { cwd: root, stdio: "inherit" });
  let report = null;
  try {
    report = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    // no report: vitest died before writing it
  }
  return { status: r.status, report };
}

const snippet = (files, issue = DEFAULT_ISSUE) => files.map((f) => `    ${JSON.stringify(f)}: ${JSON.stringify(issue)},`);

/** --run: both passes. */
export function runSuite({ root = REPO_ROOT, env = process.env } = {}) {
  const check = runCheck({ root, env });
  if (!check.ok) return check;
  const listed = Object.keys(check.files).sort();
  const base = testRootArgv(root);
  const dir = mkdtempSync(join(tmpdir(), "required-only-"));
  const lines = [];
  let ok = true;

  console.log(`${TAG} pass 1: \`${base.join(" ")}\` without the ${listed.length} listed file(s)`);
  const first = vitest(root, [...base, ...listed.flatMap((f) => ["--exclude", literalGlob(f)])], join(dir, "pass1.json"));
  if (!first.report) {
    ok = false;
    lines.push(`${TAG} FAIL — pass 1 wrote no report (vitest exit ${first.status}).`);
  } else if (first.status !== 0) {
    ok = false;
    const add = judgeFirstPass(fileStatuses(first.report, root));
    lines.push(
      `${TAG} FAIL — pass 1 (vitest exit ${first.status}): ${add.length} file(s) fail with only the required extensions present.`,
      `${TAG} Fix them, or ADD them to ${LIST_REL} with the issue that moves the proof into the extension:`,
      ...snippet(add),
    );
  } else {
    lines.push(`${TAG} pass 1 OK — the root suite passes with only the required extensions, ${listed.length} listed file(s) excluded.`);
  }

  if (listed.length) {
    console.log(`${TAG} pass 2: the ${listed.length} listed file(s) alone; each must still fail`);
    const second = vitest(root, [...base, ...listed], join(dir, "pass2.json"));
    if (!second.report) {
      ok = false;
      lines.push(`${TAG} FAIL — pass 2 wrote no report (vitest exit ${second.status}).`);
    } else {
      const { passed, notRun } = judgeSecondPass(listed, fileStatuses(second.report, root));
      if (passed.length) {
        ok = false;
        lines.push(`${TAG} FAIL — ${passed.length} listed file(s) PASS without the optional extensions; REMOVE them from ${LIST_REL}:`, ...passed.map((f) => `  - ${f}`));
      }
      if (notRun.length) {
        ok = false;
        lines.push(`${TAG} FAIL — ${notRun.length} listed file(s) are not in the root suite (not run); REMOVE them from ${LIST_REL}:`, ...notRun.map((f) => `  - ${f}`));
      }
      if (!passed.length && !notRun.length) lines.push(`${TAG} pass 2 OK — every listed file still fails without the optional extensions.`);
    }
  }
  return { ok, lines: [...check.lines, ...lines] };
}

/** The optional extensions: every package the two locks pin that `cinatra.extensions` does not declare. */
export function optionalPackages(root) {
  const declared = new Set(
    (JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.cinatra?.extensions ?? []).map((e) => {
      const t = String(e).trim();
      const at = t.lastIndexOf("@");
      return at <= 0 ? t : t.slice(0, at);
    }),
  );
  if (declared.size === 0) throw new Error("cinatra.extensions is empty or absent");
  const all = new Set();
  for (const lock of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    for (const r of JSON.parse(readFileSync(join(root, lock), "utf8"))?.packages ?? []) if (r?.packageName) all.add(r.packageName);
  }
  return [...all].filter((n) => !declared.has(n)).sort();
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * True when a test file LOADS or READS an optional extension: a module
 * specifier (import / export from / import() / require() / require.resolve /
 * vi.importActual / vi.importMock) that is an optional package or a subpath of
 * it, or any string that STARTS with a relative `extensions/<scope>/<name>` or
 * `node_modules/@<scope>/<name>` path of one (`./` and `../` steps allowed: the
 * form a read through join(process.cwd(), ...) or path.resolve(__dirname, ...)
 * takes). Not counted: a type-only import (erased), vi.mock (a factory stands
 * in for the module), an absolute or URL path (a made-up path of a mocked file
 * system or an error message), and a package name used as a label.
 * Strings are read with the TypeScript parser, as core-pack-pin-gate.mjs does.
 */
export async function loadsOptional(rel, text, optional) {
  const { default: ts } = await import("typescript");
  const { stringsOfScript } = await import("../audit/core-pack-pin-gate.mjs");
  const lower = optional.map((n) => n.toLowerCase());
  const pathRe = lower.map((n) => {
    const [scope, short] = n.slice(1).split("/");
    return new RegExp(`^(?:\\.{1,2}[/\\\\])*(?:extensions[/\\\\]${esc(scope)}|node_modules[/\\\\]@${esc(scope)})[/\\\\]${esc(short)}(?![a-z0-9_-]|\\.[a-z0-9_-])`, "i");
  });
  const isOptionalSpecifier = (s) => {
    const t = s.toLowerCase();
    return lower.some((n) => t === n || t.startsWith(`${n}/`)) || pathRe.some((re) => re.test(s));
  };
  for (const s of stringsOfScript(rel, text)) if (pathRe.some((re) => re.test(s))) return true;
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
  let hit = false;
  const lit = (n) => n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && isOptionalSpecifier(n.text);
  const loader = (call) => {
    const e = call.expression;
    if (e.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(e)) return e.text === "require";
    if (ts.isPropertyAccessExpression(e)) {
      const head = e.expression;
      if (ts.isIdentifier(head) && head.text === "require") return true; // require.resolve
      return ts.isIdentifier(head) && (head.text === "vi" || head.text === "vitest") && /^import(?:Actual|Mock)$/.test(e.name.text);
    }
    return false;
  };
  const visit = (node) => {
    if (hit) return;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && lit(node.moduleSpecifier)) hit = true;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && lit(node.moduleSpecifier)) hit = true;
    else if (ts.isCallExpression(node) && loader(node) && lit(node.arguments[0])) hit = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hit;
}

/** --derive: the candidate list document. `files` are the root-suite test files (repo-relative). */
export async function derive({ root = REPO_ROOT, files } = {}) {
  const optional = optionalPackages(root);
  const out = {};
  for (const rel of files) {
    let loads;
    try {
      loads = await loadsOptional(rel, readFileSync(join(root, rel), "utf8"), optional);
    } catch {
      loads = true; // a file that cannot be read is listed: the CI run decides
    }
    if (loads) out[rel] = DEFAULT_ISSUE;
  }
  const sorted = Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
  return { note: NOTE, files: sorted };
}

function rootSuiteFiles(root) {
  const out = join(mkdtempSync(join(tmpdir(), "required-only-")), "files.json");
  const r = spawnSync("pnpm", ["exec", ...testRootArgv(root), "--filesOnly", `--json=${out}`].map((a) => (a === "run" ? "list" : a)), { cwd: root, stdio: "ignore" });
  if (r.status !== 0) throw new Error(`vitest list exited ${r.status}`);
  return JSON.parse(readFileSync(out, "utf8")).map((x) => relative(root, x.file).split(sep).join("/"));
}

async function main() {
  const mode = process.argv[2];
  if (mode === "--derive") {
    console.log(JSON.stringify(await derive({ files: rootSuiteFiles(REPO_ROOT) }), null, 2));
    return 0;
  }
  const result = mode === "--check" ? runCheck() : mode === "--run" ? runSuite() : null;
  if (!result) {
    console.error(`${TAG} usage: --check | --run | --derive`);
    return 2;
  }
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`${TAG} ${e?.message ?? e}`);
      process.exit(2);
    },
  );
}
