#!/usr/bin/env node
// CI gate: CORE TALKS TO NO OUTSIDE SYSTEM ITSELF (cinatra#5059, part of cinatra#5056).
// Product rules: core depends on no vendor SDK (the dependency rule), and core writes no
// fixed outside URL into a network call (the host rule, `fixed-outside-host-in-call`,
// stage 3). Connected systems' paths belong to their connectors.
//
// The connected-address-path rule (stage 4) checks untagged templates, + chains and
// new URL expressions for paths on instanceUrl, serverUrl or siteUrl, and on the
// addresses that core's record types name. It follows selected helpers, the left side
// of ?? and ||, and local constants. It also reads origin and pathname on any such
// address, with dots or brackets containing text, and the paths in a const's object.
// See “Connected system addresses” in core-outside-system-gate.md.
//
// THE DEPENDENCY RULE. Talking to an outside system is connector work. Core may depend
// only on the packages its committed allow list holds; everything else fails. The check
// holds that line without any list of vendors or words: it lists what core MAY depend on,
// so it holds for any vendor and any extension. The vendor SDKs that are on main today
// are recorded once, each with its manifest and the issue that removes it, and that
// record only shrinks.
//
// THE HOST RULE. A network call in core takes no fixed outside URL.
// outsideHostOf defines outside hosts. The product's own service endpoints (the
// instance's marketplace and registry) are exempt BY FILE: a URL held by a const declared
// in a file of the allow list's `first-party-endpoint-files` is not a finding.
//
// DATA (beside this script):
//   core-outside-system-gate.allow.json     what core may depend on: `dependencies` (package ->
//                                           category); every category is named in `categories`;
//                                           `first-party-endpoint-files` (file -> reason)
//   core-outside-system-gate.recorded.json  what is on main today and goes away: `dependencies`
//                                           ({ name, manifest, issue })
//                                           `fixed-outside-host-in-call` ({ file, name, issue })
//                                           `connected-address-path` ({ file, name, path, issue })
//
// WHAT THE DEPENDENCY RULE READS (the stated scope):
//   - Files: the root `package.json` and every `packages/<name>/package.json`.
//   - Positions: the keys of `dependencies`. A workspace package is named by its package
//     name there (its value is `workspace:*`), so it is judged like any other name and is on
//     the allow list under the category `workspace`.
//   - A dependency that is neither on the allow list nor recorded for that manifest fails.
//     A recorded dependency that is no longer in its manifest fails (remove it). An allowed
//     dependency that no manifest declares fails.
//
// WHAT THE HOST RULE READS (the stated scope, parsed with the TypeScript parser):
//   - Files: `.ts/.tsx/.mts/.js/.mjs` under `src/**` and `packages/*/src/**`, minus test
//     files, test/mock/fixture/stub folders, declarations, `src/lib/generated/**` and files
//     whose leading sequence of string-literal expression statements includes `"use client"`.
//   - Call positions: the first argument of `fetch` or `globalThis.fetch` (or of a same-file
//     alias: `const x = fetch` / `const x = a ?? fetch`, the same with `globalThis.fetch`,
//     and, since stage 2, a parameter or destructured field whose default is the global
//     fetch, as in `{ fetchImpl = globalThis.fetch } = {}`), of `http(s).request` /
//     `http(s).get`, the argument of the
//     `new URL(...)` passed straight to `new StreamableHTTPClientTransport(...)`, and of ONE
//     wrapper hop: a core function that passes its first parameter straight into one of
//     those calls, matched at a call site by its declared or imported name.
//   - The URL forms: a string literal; a template whose head holds the scheme and host; a
//     template that starts with a substitution of a name that resolves; a same-file const; a
//     const imported (relative or `@/`) from another core file where it is an exported const
//     with a string literal (one hop); a parameter or destructured-field default (also a
//     constructor parameter property read as `this.x`).
//   - A finding is recorded per file and name (the const that holds the URL, else the
//     enclosing function). A finding not recorded fails; a recorded entry without a finding
//     fails (remove it). The recorded list names the stage of the host rule
//     (`fixed-outside-host-in-call-stage`); it must equal HOST_RULE_STAGE in this script.
//
// SCRIPT RULE (`fixed-outside-host-in-script`). Under scripts/, read direct fetch
// calls only in files without a fetch binding. Check a literal, a template head,
// or one uniquely declared plain const with such an initializer. The key is
// file and name in project-tooling-calls or the recorded script list.
//
// SHELL RULE (`fixed-outside-host-in-shell-script`). Read fixed outside HTTP(S)
// hosts in scripts/**/*.sh except on comment lines. The key is file and host.
// Both script rules share project-tooling-calls and record { file, name, issue }.
//
// INSTALL RULE (`install-script-text`). Compare selected manifest scripts with
// install-scripts by exact text. See core-outside-system-gate.md for examples.
//
// ALL RECORDED LISTS only shrink against the base branch: a new recorded entry fails
//   (scripts/audit/lib/floor-base-guard.mjs, the same base guard the other floors use:
//   CORE_OUTSIDE_SYSTEM_BASE, else a merge group's base commit or the pull request's base
//   branch, fetched one commit deep when the checkout lacks it; no base on a push or a local
//   run). A base
//   that holds neither this script nor the recorded list is the change that introduces the
//   check: nothing is compared. A base that holds the script but not the list fails closed.
//   A base list without the `fixed-outside-host-in-call` key is the change that introduces
//   the host rule: its entries are not compared on that run (the key is required on the
//   head, so it cannot be dropped later). The same applies to each script rule.
//   A base list that names a lower host rule stage
//   (no stage key reads as stage 1) is the change that introduces the head's stage: its
//   host entries are not compared on that run either. The path rule skips its own
//   comparison when absent from the base or at a lower base stage (default 1).
//   The head must include the path array even when empty and name PATH_RULE_STAGE.
//   The allow list is not guarded against the base:
//   adding a dependency of core's own, or an endpoint file, is a reviewed change in the pull
//   request that needs it.
//
// WHAT THE PRODUCT RULES DO NOT READ (stated limits, not gaps; the host rule's are its next stage):
//   - `devDependencies`, `peerDependencies`, `optionalDependencies` and every other field.
//     No core manifest lists a vendor SDK there today; reading them is a next stage;
//   - an alias (`"name": "npm:other@1"`, or a `git:`, `file:` or URL value): the check
//     judges the key, which is the name the code imports; the package behind an alias is not
//     read;
//   - what a dependency pulls in transitively (the lockfile);
//   - manifests outside `packages/<name>/package.json` and the root (the extension packages
//     under `extensions/` are held by the extension gates), and a manifest nested deeper;
//   - host rule: a URL returned by a function; a URL in a config object or an environment
//     default read elsewhere; a host an SDK defaults to (the dependency rule's job);
//     child-process arguments; browser code; calls through a wrapper more than one hop away
//     or through other client libraries; a const re-exported or imported from a package name;
//   - deliberate evasion.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tsDefault from "typescript";

import { appDirWalk, appEntryReading } from "./lib/app-entry-file.mjs";
import { coreRoutes, readPaths, recordAddressNames } from "./lib/connected-address-paths.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
const TAG = "[core-outside-system]";
const PATH_RULE = "connected-address-path";
export const PATH_RULE_STAGE = 4;
export const PATH_STAGE_KEY = "connected-address-path-stage";
const pathKey = ({ name, file, path }) => `${name} @ ${file} ${path}`;

export const ALLOW_REL = "scripts/audit/core-outside-system-gate.allow.json";
export const RECORDED_REL = "scripts/audit/core-outside-system-gate.recorded.json";
export const BASE_VAR = "CORE_OUTSIDE_SYSTEM_BASE";
export const GATE_REL = "scripts/audit/core-outside-system-gate.mjs";
const SCRIPT_RULE = "fixed-outside-host-in-script";
const SHELL_RULE = "fixed-outside-host-in-shell-script";
const SCRIPT_RULES = [SCRIPT_RULE, SHELL_RULE];
const INSTALL_RULE = "install-script-text";
const INSTALL_SCRIPTS = "install-scripts";
const hooks = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"];
const installNames = manifest => manifest === "package.json" ? ["pnpm:devPreinstall", ...hooks] : hooks;
const TOOLING = "project-tooling-calls";
const scriptKey = ({ name, file }) => hostKey(name, file);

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

/**
 * Each recorded key counts once.
 * `hasHosts` is false when the list has no host rule key (a base from before the host rule).
 */
export function recordedCounts(recorded) {
  const dependencies = {};
  for (const r of Array.isArray(recorded?.dependencies) ? recorded.dependencies : []) dependencies[depKey(r.name, r.manifest)] = 1;
  const hosts = {};
  for (const r of Array.isArray(recorded?.[HOST_RULE]) ? recorded[HOST_RULE] : []) hosts[hostKey(r.name, r.file)] = 1;
  const stage = recorded?.[HOST_STAGE_KEY];
  const paths = {};
  for (const r of Array.isArray(recorded?.[PATH_RULE]) ? recorded[PATH_RULE] : []) paths[pathKey(r)] = 1;
  const pathStage = recorded?.[PATH_STAGE_KEY];
  return {
    dependencies, paths, hosts, hasHosts: Array.isArray(recorded?.[HOST_RULE]),
    hostStage: Number.isInteger(stage) ? stage : 1,
    pathStage: Number.isInteger(pathStage) ? pathStage : 1,
  };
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
  if (!isObj(allow?.[ENDPOINT_FILES_KEY])) problems.push(`${ALLOW_REL}: "${ENDPOINT_FILES_KEY}" must be an object of file -> reason`);
  for (const [k, v] of Object.entries(isObj(allow?.[ENDPOINT_FILES_KEY]) ? allow[ENDPOINT_FILES_KEY] : {})) {
    if (typeof v !== "string" || v === "") problems.push(`${ALLOW_REL}: endpoint file "${k}" needs a reason`);
  }
  if (!Array.isArray(recorded?.[HOST_RULE])) problems.push(`${RECORDED_REL}: "${HOST_RULE}" must be an array`);
  if (recorded?.[HOST_STAGE_KEY] !== HOST_RULE_STAGE) {
    problems.push(`${RECORDED_REL}: "${HOST_STAGE_KEY}" must be ${HOST_RULE_STAGE}, the stage of the host rule this script reads`);
  }
  const seenHosts = new Set();
  for (const r of Array.isArray(recorded?.[HOST_RULE]) ? recorded[HOST_RULE] : []) {
    if (typeof r?.file !== "string" || typeof r?.name !== "string" || typeof r?.issue !== "string" || r.issue === "") {
      problems.push(`${RECORDED_REL}: ${HOST_RULE} entry ${JSON.stringify(r)} needs file, name and issue`);
      continue;
    }
    const k = hostKey(r.name, r.file);
    if (seenHosts.has(k)) problems.push(`${RECORDED_REL}: ${HOST_RULE} entry "${k}" is recorded twice`);
    seenHosts.add(k);
  }
  const seenPaths = new Set();
  if (recorded?.[PATH_STAGE_KEY] !== PATH_RULE_STAGE) {
    problems.push(`${RECORDED_REL}: "${PATH_STAGE_KEY}" must be ${PATH_RULE_STAGE}, the stage of the path rule this script reads`);
  }
  if (!Array.isArray(recorded?.[PATH_RULE])) problems.push(`${RECORDED_REL}: "${PATH_RULE}" must be an array`);
  else for (const r of recorded[PATH_RULE]) {
    if (!["file", "name", "path", "issue"].every((key) => typeof r?.[key] === "string" && r[key].trim())) {
      problems.push(`${RECORDED_REL}: ${PATH_RULE} entry needs file, name, path and issue`);
      continue;
    }
    const key = pathKey(r);
    if (seenPaths.has(key)) problems.push(`${RECORDED_REL}: ${PATH_RULE} entry "${key}" is recorded twice`);
    seenPaths.add(key);
  }
  const tooling = new Set();
  function validate(path, rule, entries, fields, key, seenKeys) {
    if (!Array.isArray(entries)) {
      problems.push(`${path}: "${rule}" must be an array`);
      return;
    }
    for (const entry of entries) {
      if (!isObj(entry) || fields.some(f => typeof entry[f] !== "string" || !entry[f].trim())) {
        problems.push(`${path}: ${rule} entry ${JSON.stringify(entry)} needs valid ${fields.join(", ")}`);
        continue;
      }
      const k = key(entry);
      if (seenKeys.has(k)) problems.push(`${path}: ${rule} entry "${k}" appears twice`);
      seenKeys.add(k);
      if (SCRIPT_RULES.includes(rule) && tooling.has(k)) problems.push(`${path}: ${rule} entry "${k}" is recorded and also on the allow list`);
    }
  }
  validate(ALLOW_REL, TOOLING, allow?.[TOOLING], ["file", "name", "reason"], scriptKey, tooling);
  for (const rule of SCRIPT_RULES) {
    validate(RECORDED_REL, rule, recorded?.[rule], ["file", "name", "issue"], scriptKey, new Set());
  }
  const entries = allow?.[INSTALL_SCRIPTS];
  if (!Array.isArray(entries)) problems.push(`${ALLOW_REL}: "${INSTALL_SCRIPTS}" must be an array`);
  else {
    const seenScripts = new Set();
    for (const entry of entries) {
      const { manifest, script, text, starts, reason } = entry ?? {};
      if (!isObj(entry) || typeof manifest !== "string" || !manifest.trim() || !installNames(manifest).includes(script) ||
          typeof text !== "string" || !Array.isArray(starts) || !starts.every(file => typeof file === "string") ||
          typeof reason !== "string" || !reason.trim() || /[\r\n]/.test(reason)) {
        problems.push(`${ALLOW_REL}: invalid ${INSTALL_SCRIPTS} entry ${JSON.stringify(entry)}`);
        continue;
      }
      const key = depKey(script, manifest);
      if (seenScripts.has(key)) problems.push(`${ALLOW_REL}: ${INSTALL_SCRIPTS} entry "${key}" appears twice`);
      seenScripts.add(key);
    }
  }
  return problems;
}

/**
 * Judge a scan against the two lists. Returns
 * `{ newDeps, goneDeps, unusedDepAllow, counts }` (string lines and counts).
 */
export function judge({ dependencies, hosts = { findings: [], filesRead: 0, exempted: 0 }, paths = [], allow, recorded }) {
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

  // The host rule: every finding is recorded (file + name), every record still has a finding.
  const liveHosts = new Map();
  for (const f of hosts.findings) {
    const k = hostKey(f.name, f.file);
    if (!liveHosts.has(k)) liveHosts.set(k, []);
    liveHosts.get(k).push(f);
  }
  const newHosts = [];
  let recordedHostCalls = 0;
  for (const [k, list] of [...liveHosts].sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.hasOwn(rec.hosts, k)) recordedHostCalls += list.length;
    else for (const f of list) newHosts.push(`${f.file}:${f.line} ${f.name} (host ${f.host})`);
  }
  const goneHosts = Object.keys(rec.hosts)
    .filter((k) => !liveHosts.has(k))
    .sort();

  const livePaths = new Set(paths.map(pathKey));
  const newPaths = paths.filter((f) => !Object.hasOwn(rec.paths, pathKey(f)));
  return {
    newPaths: newPaths.map((f) => `${f.file}:${f.line} ${f.name} ${f.path}`),
    gonePaths: Object.keys(rec.paths).filter((k) => !livePaths.has(k)).sort(),
    newDeps,
    goneDeps,
    unusedDepAllow,
    newHosts,
    goneHosts,
    counts: {
      pathFindings: paths.length,
      pathRecorded: paths.length - newPaths.length,
      pathRecordedEntries: Object.keys(rec.paths).length,
      dependenciesRead: dependencies.length,
      dependenciesAllowed: allowedDeps,
      dependenciesRecorded: recordedDeps,
      hostFilesRead: hosts.filesRead,
      hostFindings: hosts.findings.length,
      hostRecordedCalls: recordedHostCalls,
      hostRecordedEntries: Object.keys(rec.hosts).length,
      hostEndpointExempted: hosts.exempted,
    },
  };
}

/** Growth of the recorded list against a base copy (the floor guard's `grown`). */
// A base whose recorded list has no host rule key is from before the host rule: the
// change that introduces it; its entries are not compared on that run. A base whose
// host rule stage is lower than the head's is the change that introduces the head's
// stage (the reader reads more places, and its findings are seeded): the host entries
// are not compared on that run either. The stage is a number in the script, so raising
// it is a change to the reader that the review sees.
export function recordedGrowth(base, head) {
  const out = [];
  const b = recordedCounts(base);
  const h = recordedCounts(head);
  for (const k of Object.keys(h.dependencies)) {
    if (!Object.hasOwn(b.dependencies, k)) out.push(`dependency ${k} (new)`);
  }
  if (b.hasHosts && b.hostStage >= h.hostStage) {
    for (const k of Object.keys(h.hosts)) {
      if (!Object.hasOwn(b.hosts, k)) out.push(`${HOST_RULE} ${k} (new)`);
    }
  }
  if (Object.hasOwn(base, PATH_RULE) && b.pathStage >= h.pathStage) {
    for (const k of Object.keys(h.paths)) {
      if (!Object.hasOwn(b.paths, k)) out.push(`${PATH_RULE} ${k} (new)`);
    }
  }
  for (const rule of SCRIPT_RULES) {
    if (!Object.hasOwn(base, rule)) continue;
    if (!Array.isArray(base[rule])) out.push(`${rule} must be an array on the base`);
    else {
      const previous = new Set(base[rule].map(scriptKey));
      for (const k of (head[rule] ?? []).map(scriptKey)) if (!previous.has(k)) out.push(`${rule} ${k} (new)`);
    }
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// THE HOST RULE (`fixed-outside-host-in-call`, stage 3): core writes no fixed
// outside URL into a network call. See the header and the documentation for what
// it reads and does not read.

export const HOST_RULE = "fixed-outside-host-in-call";
/** The stage of the host rule this script reads; the recorded list names it under HOST_STAGE_KEY. */
export const HOST_RULE_STAGE = 3;
export const HOST_STAGE_KEY = "fixed-outside-host-in-call-stage";
export const ENDPOINT_FILES_KEY = "first-party-endpoint-files";

const HOST_CODE_FILE_RE = /\.(?:ts|tsx|mts|js|mjs)$/;
const HOST_TEST_PATH_RE =
  /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__stubs__|tests?|mocks?|fixtures?)\/)/;
const HTTP_MODULES = new Set(["http", "https"]);
const HTTP_METHODS = new Set(["request", "get"]);
const TRANSPORT = "StreamableHTTPClientTransport";

/** Is `rel` a file the host rule reads (before the `"use client"` test)? */
export function isHostScanFile(rel) {
  const entry = appEntryReading(rel);
  if (entry) return entry === "read";
  if (!HOST_CODE_FILE_RE.test(rel) || /\.d\.[mc]?ts$/.test(rel)) return false;
  if (!(rel.startsWith("src/") || /^packages\/[^/]+\/src\//.test(rel))) return false;
  if (rel.startsWith("src/lib/generated/")) return false;
  return !HOST_TEST_PATH_RE.test(rel);
}

// `rel` is the repo-relative path of `dir`; the shared folder rule decides under src/app (cinatra#5363).
function walkFiles(dir, acc, rel, entriesOnly = false) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const pruned = e.name === "node_modules" || e.name === ".next" || e.name === "dist";
    const full = join(dir, e.name);
    const relPath = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      const how = appDirWalk(relPath, pruned);
      if (how !== "skip") walkFiles(full, acc, relPath, entriesOnly || how === "entries-only");
    } else if (e.isFile() && !pruned && (!entriesOnly || appEntryReading(relPath) === "read")) {
      acc.push(full);
    }
  }
  return acc;
}

/** The files the host rule reads: git's view when `repoRoot` is a checkout, else the file system. */
export function listHostScanFiles(repoRoot) {
  return listScanFiles(repoRoot, ["src", "packages"], isHostScanFile);
}

function isScriptFile(rel) {
  return rel.startsWith("scripts/") && /\.(?:[mc]?js|m?ts|sh)$/.test(rel) && !/\.d\.[mc]?ts$/.test(rel) &&
    !/\.(?:test|spec)\.sh$/.test(rel) && !HOST_TEST_PATH_RE.test(rel) && !/\/stubs?\//.test(rel);
}

function listScanFiles(repoRoot, roots, include) {
  let files;
  if (existsSync(join(repoRoot, ".git"))) {
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots.map(r => r + "/")], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean);
  } else {
    files = [];
    for (const top of roots) {
      for (const abs of walkFiles(join(repoRoot, top), [], top)) files.push(relative(repoRoot, abs).split("\\").join("/"));
    }
  }
  return files.filter(include).filter((rel) => existsSync(join(repoRoot, rel))).sort();
}

function scriptKind(rel) {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isUseClient(sf) {
  for (const statement of sf.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === "use client") return true;
  }
  return false;
}

function unwrap(e) {
  while (
    e &&
    (ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isTypeAssertionExpression(e) ||
      ts.isNonNullExpression(e))
  ) {
    e = e.expression;
  }
  return e;
}

const isConstList = (list) => (list.flags & ts.NodeFlags.Const) !== 0;

/** A binding element (or parameter) named `name` inside a binding name, or null. */
function findInBindingName(bindingName, name) {
  if (ts.isIdentifier(bindingName)) return null;
  for (const el of bindingName.elements) {
    if (ts.isOmittedExpression(el)) continue;
    if (ts.isIdentifier(el.name)) {
      if (el.name.text === name) return el;
    } else {
      const inner = findInBindingName(el.name, name);
      if (inner) return inner;
    }
  }
  return null;
}

/**
 * Where `name` is bound, seen from `node` (lexical walk up the tree). Returns
 * `{ kind: "const", decl }`, `{ kind: "default", init }` (a parameter or
 * destructured field with a default), `{ kind: "import", module, imported }`
 * or null (unbound, or bound in a form the rule does not resolve).
 */
function lookupBinding(name, node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) && cur.parameters) {
      for (const p of cur.parameters) {
        if (ts.isIdentifier(p.name)) {
          if (p.name.text === name) return p.initializer ? { kind: "default", init: p.initializer } : null;
        } else {
          const el = findInBindingName(p.name, name);
          if (el) return el.initializer ? { kind: "default", init: el.initializer } : null;
        }
      }
    }
    const statements = ts.isSourceFile(cur) || ts.isBlock(cur) || ts.isModuleBlock(cur) ? cur.statements : null;
    if (!statements) continue;
    for (const st of statements) {
      if (ts.isVariableStatement(st)) {
        const isConst = isConstList(st.declarationList);
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) {
            if (d.name.text === name) return isConst && d.initializer ? { kind: "const", decl: d } : null;
          } else {
            const el = findInBindingName(d.name, name);
            if (el) return isConst && el.initializer ? { kind: "default", init: el.initializer } : null;
          }
        }
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) {
        return null;
      } else if (ts.isImportDeclaration(st) && ts.isSourceFile(cur) && ts.isStringLiteral(st.moduleSpecifier)) {
        const nb = st.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const s of nb.elements) {
            if (s.name.text === name) return { kind: "import", module: st.moduleSpecifier.text, imported: (s.propertyName ?? s.name).text };
          }
        }
        if (st.importClause?.name?.text === name) return null;
        if (nb && ts.isNamespaceImport(nb) && nb.name.text === name) return null;
      }
    }
  }
  return null;
}

/** Finds the core file that a relative or `@/` import names, as TypeScript resolves it, or null. */
function makeImportResolver(repoRoot) {
  const root = resolve(repoRoot);
  const options = {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true,
    baseUrl: root, paths: { "@/*": ["./src/*"] },
  };
  const cache = ts.createModuleResolutionCache(root, (name) => name, options);
  return (fromRel, spec) => {
    if (!/^(?:\.\.?(?:\/|$)|@\/)/.test(spec)) return null;
    const found = ts.resolveModuleName(spec, join(root, fromRel), options, ts.sys, cache).resolvedModule;
    if (!found) return null;
    const rel = relative(root, found.resolvedFileName).split("\\").join("/");
    return isHostScanFile(rel) ? rel : null;
  };
}

/** The name of the function (or method) around `node`, or "(module)". */
function enclosingName(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur) || ts.isGetAccessor(cur) || ts.isSetAccessor(cur)) && cur.name) {
      return cur.name.getText();
    }
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
      const p = cur.parent;
      if ((ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name && ts.isIdentifier(p.name)) {
        return p.name.text;
      }
    }
    if (ts.isConstructorDeclaration(cur)) return "constructor";
  }
  return "(module)";
}

/** A reader of repo-relative files into parsed source files, with a cache (null when unreadable). */
function makeReader(repoRoot) {
  const cache = new Map();
  return (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    let sf = null;
    try {
      sf = ts.createSourceFile(rel, readFileSync(join(repoRoot, rel), "utf8"), ts.ScriptTarget.Latest, true, scriptKind(rel));
    } catch {
      sf = null;
    }
    cache.set(rel, sf);
    return sf;
  };
}

/** Is `e` the global fetch: `fetch` or `globalThis.fetch`? */
function isGlobalFetch(e) {
  const x = unwrap(e);
  if (!x) return false;
  if (ts.isIdentifier(x)) return x.text === "fetch";
  return ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "globalThis" && x.name.text === "fetch";
}

/** `e`, or the right side of `a ?? e` / `a || e`. */
function fallbackSide(e) {
  const x = unwrap(e);
  if (
    x &&
    ts.isBinaryExpression(x) &&
    (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return unwrap(x.right);
  }
  return x;
}

/**
 * The local names in `sf` that alias the global fetch: `const x = fetch`,
 * `const x = a ?? fetch` (stage 1), and (stage 2) the same with
 * `globalThis.fetch`, and a parameter or destructured field whose default is
 * the global fetch (`{ fetchImpl = globalThis.fetch } = {}`,
 * `fetchImpl: typeof fetch = fetch`). Matched by name in the file, like the
 * stage 1 aliases.
 */
function fetchAliases(sf) {
  const out = new Set();
  const visit = (n) => {
    if (ts.isVariableDeclarationList(n) && isConstList(n)) {
      for (const d of n.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && isGlobalFetch(fallbackSide(d.initializer))) out.add(d.name.text);
      }
    }
    if ((ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name) && n.initializer && isGlobalFetch(n.initializer)) {
      out.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * The URL argument of `node` when it is a call position, else null.
 * `callees` is the set of local names that take a URL first (fetch, its
 * aliases and, at call sites, the wrappers).
 */
function urlArgument(node, callees) {
  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression);
    if (ts.isIdentifier(callee) && callees.has(callee.text)) return node.arguments[0] ?? null;
    if (ts.isPropertyAccessExpression(callee) && isGlobalFetch(callee)) return node.arguments[0] ?? null;
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      HTTP_MODULES.has(callee.expression.text) &&
      HTTP_METHODS.has(callee.name.text)
    ) {
      return node.arguments[0] ?? null;
    }
    return null;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === TRANSPORT) {
    const a = unwrap(node.arguments?.[0]);
    if (a && ts.isNewExpression(a) && ts.isIdentifier(a.expression) && a.expression.text === "URL") return a.arguments?.[0] ?? null;
  }
  return null;
}

/** The functions in `sf` that pass their first parameter straight into a call position (one hop). */
function wrapperNames(sf) {
  const base = new Set(["fetch", ...fetchAliases(sf)]);
  const out = new Set();
  const consider = (name, fn) => {
    const first = fn.parameters[0];
    if (!name || !first || !ts.isIdentifier(first.name) || !fn.body) return;
    const param = first.name.text;
    let hit = false;
    const visit = (n) => {
      if (hit) return;
      const arg = unwrap(urlArgument(n, base));
      if (arg && ts.isIdentifier(arg) && arg.text === param) hit = true;
      else ts.forEachChild(n, visit);
    };
    visit(fn.body);
    if (hit) out.add(name);
  };
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n)) consider(n.name?.text, n);
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const init = unwrap(n.initializer);
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) consider(n.name.text, init);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const isThisProperty = (e) =>
  ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isIdentifier(e.name);

/** The constructor parameter property (`constructor(private readonly x = …)`) that `this.x` names, or null. */
function constructorParameterProperty(e) {
  let cls = e.parent;
  while (cls && !ts.isClassDeclaration(cls) && !ts.isClassExpression(cls)) cls = cls.parent;
  const ctor = cls?.members.find((m) => ts.isConstructorDeclaration(m));
  if (!ctor) return null;
  return (
    ctor.parameters.find(
      (p) => ts.isIdentifier(p.name) && p.name.text === e.name.text && ts.getModifiers(p)?.length,
    ) ?? null
  );
}

/**
 * Resolve a URL argument to its text, in the forms the rule reads. Returns
 * `{ text, hostComplete, origin }` or null. `origin` is `{ name, file }` of the
 * const that holds the text, when there is one.
 */
function resolveUrl(expr, ctx, rel, depth = 0) {
  const e = unwrap(expr);
  if (!e || depth > 6) return null;
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return { text: e.text, hostComplete: true, origin: null };
  if (ts.isTemplateExpression(e)) {
    if (e.head.text !== "") return { text: e.head.text, hostComplete: false, origin: null };
    const first = unwrap(e.templateSpans[0]?.expression);
    return first && (ts.isIdentifier(first) || isThisProperty(first)) ? resolveUrl(first, ctx, rel, depth + 1) : null;
  }
  if (isThisProperty(e)) {
    // `this.x` where `x` is a constructor parameter property of the enclosing class: its default.
    const p = constructorParameterProperty(e);
    return p?.initializer ? resolveUrl(p.initializer, ctx, rel, depth + 1) : null;
  }
  if (!ts.isIdentifier(e)) return null;
  const b = lookupBinding(e.text, e);
  if (!b) return null;
  if (b.kind === "const") {
    const r = resolveUrl(b.decl.initializer, ctx, rel, depth + 1);
    return r ? { ...r, origin: r.origin ?? { name: e.text, file: rel } } : null;
  }
  if (b.kind === "default") return resolveUrl(b.init, ctx, rel, depth + 1);
  // An import: one hop to an exported const with a string-literal initializer.
  const target = ctx.resolveImport(rel, b.module);
  const tsf = target ? ctx.read(target) : null;
  if (!tsf) return null;
  for (const st of tsf.statements) {
    if (!ts.isVariableStatement(st) || !isConstList(st.declarationList)) continue;
    if (!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== b.imported) continue;
      const init = unwrap(d.initializer);
      if (init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))) {
        return { text: init.text, hostComplete: true, origin: { name: b.imported, file: target } };
      }
    }
  }
  return null;
}

function isPrivateOrLoopbackIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    host === "0.0.0.0" || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
  );
}

/**
 * The outside host a resolved URL text names, or null. An absolute http(s) URL
 * whose host has a dot and is neither loopback nor a private IPv4 address.
 * Names ending in .localhost, .invalid or .internal are reserved.
 * A complete string can end at the host. A template head must end the host
 * with a slash, backslash, question mark, hash, or port colon before substitution.
 */
export function outsideHostOf(text, hostComplete = true) {
  let host;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!hostComplete) {
      const rest = text.slice(text.indexOf(":") + 1).replace(/^[\\/\t\r\n]*/, "");
      const hostAndPort = rest.slice(rest.lastIndexOf("@") + 1);
      if (!/[\\/?#]/.test(rest) && !hostAndPort.includes(":")) return null;
    }
    host = url.hostname.replace(/\.$/, "");
  } catch {
    return null;
  }
  if (!host.includes(".")) return null;
  if (/\.(localhost|invalid|internal)$/.test(host) || isPrivateOrLoopbackIpv4(host)) return null;
  return host;
}

/**
 * Scan core for the host rule. Returns `{ findings, filesRead, exempted }`:
 * `findings` are `{ file, name, host, line }`, one per call; `exempted` counts
 * the calls whose URL is a const of a first-party endpoint file.
 */
export function scanHosts(repoRoot, {
  endpointFiles = {}, files, read = makeReader(repoRoot), resolveImport = makeImportResolver(repoRoot),
} = {}) {
  const scan = files ?? listHostScanFiles(repoRoot);
  const ctx = { read, resolveImport };
  const texts = new Map();
  for (const rel of scan) {
    try {
      texts.set(rel, readFileSync(join(repoRoot, rel), "utf8"));
    } catch {
      /* gone */
    }
  }
  // Pass 1: the wrappers (one hop), by name.
  const wrappers = new Set();
  for (const [rel, text] of texts) {
    if (!text.includes("fetch") && !text.includes("http") && !text.includes(TRANSPORT)) continue;
    const sf = read(rel);
    if (!sf || isUseClient(sf)) continue;
    for (const w of wrapperNames(sf)) wrappers.add(w);
  }
  // Pass 2: the call positions and their URLs.
  const findings = [];
  let filesRead = 0;
  let exempted = 0;
  for (const [rel, text] of texts) {
    const sf0 = read(rel);
    if (!sf0 || isUseClient(sf0)) continue;
    filesRead += 1;
    const mayCall =
      text.includes("fetch") || text.includes("http") || text.includes(TRANSPORT) || [...wrappers].some((w) => text.includes(w));
    if (!mayCall) continue;
    const sf = sf0;
    const callees = new Set(["fetch", ...fetchAliases(sf), ...[...wrappers].filter((w) => text.includes(w))]);
    // A wrapper name counts only when this file declares it or imports it by that name.
    const local = new Set(["fetch", ...fetchAliases(sf)]);
    for (const w of wrapperNames(sf)) local.add(w);
    for (const st of sf.statements) {
      const nb = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : null;
      if (!nb || !ts.isNamedImports(nb)) continue;
      for (const s of nb.elements) if (wrappers.has((s.propertyName ?? s.name).text)) local.add(s.name.text);
    }
    for (const c of [...callees]) if (!local.has(c)) callees.delete(c);
    const visit = (n) => {
      const arg = urlArgument(n, callees);
      if (arg) {
        const r = resolveUrl(arg, ctx, rel);
        const host = r ? outsideHostOf(r.text, r.hostComplete) : null;
        if (host) {
          if (r.origin && Object.hasOwn(endpointFiles, r.origin.file)) exempted += 1;
          else {
            findings.push({
              file: rel,
              name: r.origin ? r.origin.name : enclosingName(n),
              host,
              line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { findings, filesRead, exempted };
}

export const hostKey = (name, file) => `${name} @ ${file}`;

function scanCode(repoRoot, endpointFiles) {
  const files = listHostScanFiles(repoRoot);
  const read = makeReader(repoRoot);
  const resolveImport = makeImportResolver(repoRoot);
  const hosts = scanHosts(repoRoot, { endpointFiles, files, read, resolveImport });
  const sources = files.map(read).filter((sf) => sf && !isUseClient(sf));
  const serves = coreRoutes(files);
  // A record type names its addresses in its own file and in each file that imports from it.
  const scanned = sources.filter((sf) => !Object.hasOwn(endpointFiles, sf.fileName));
  const recordNames = new Map(scanned.map((sf) => [sf.fileName, recordAddressNames(sf)]));
  const namesFor = (sf) => [sf.fileName, ...sf.statements.filter(ts.isImportDeclaration)
    .map((d) => resolveImport(sf.fileName, d.moduleSpecifier.text))]
    .flatMap((file) => [...(recordNames.get(file) ?? [])]);
  const paths = scanned.flatMap((sf) => readPaths(sf, serves, unwrap, enclosingName, namesFor(sf)));
  return { hosts, paths };
}

function scanScripts(repoRoot, files) {
  const read = makeReader(repoRoot);
  // AwaitUsing combines the Const and Using bits.
  const declarationKind = ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using;
  const findings = [];
  let filesRead = 0;
  for (const file of files) {
    const sf = read(file);
    if (!sf) continue;
    filesRead++;
    // Every binding reserves its name across the file. Only a unique plain const keeps its initializer.
    const bindings = new Map();
    const calls = [];
    function visit(n) {
      if (ts.isVariableDeclaration(n) || ts.isBindingElement(n) || ts.isParameter(n) ||
          ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isClassDeclaration(n) ||
          ts.isClassExpression(n) || ts.isImportClause(n) || ts.isImportSpecifier(n) ||
          ts.isNamespaceImport(n) || ts.isImportEqualsDeclaration(n) || ts.isEnumDeclaration(n) ||
          ts.isModuleDeclaration(n)) {
        if (n.name && ts.isIdentifier(n.name)) {
          const name = n.name.text;
          const uniqueConst = !bindings.has(name) && ts.isVariableDeclaration(n) &&
            ts.isVariableDeclarationList(n.parent) && (n.parent.flags & declarationKind) === ts.NodeFlags.Const;
          bindings.set(name, uniqueConst ? n.initializer : undefined);
        }
      }
      if (ts.isCallExpression(n)) {
        const callee = unwrap(n.expression);
        if (ts.isIdentifier(callee) && callee.text === "fetch") calls.push(n);
      }
      ts.forEachChild(n, visit);
    }
    visit(sf);
    if (bindings.has("fetch")) continue;
    for (const call of calls) {
      const arg = unwrap(call.arguments[0]);
      if (!arg) continue;
      const value = ts.isIdentifier(arg) ? unwrap(bindings.get(arg.text)) : arg;
      if (!value) continue;
      let host;
      if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) host = outsideHostOf(value.text);
      else if (ts.isTemplateExpression(value) && value.head.text) host = outsideHostOf(value.head.text, false);
      if (host) findings.push({
        file, name: ts.isIdentifier(arg) ? arg.text : enclosingName(call), host,
        line: sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1,
      });
    }
  }
  return { findings, filesRead };
}

function scanShell(repoRoot, files) {
  const findings = [];
  for (const file of files) {
    const lines = readFileSync(join(repoRoot, file), "utf8").split("\n");
    for (const [i, line] of lines.entries()) {
      if (/^[ \t]*#/.test(line)) continue;
      for (const [, run] of line.matchAll(/https?:\/\/(?=([a-z0-9][a-z0-9.-]*))/gi)) {
        const host = outsideHostOf(`https://${run}`);
        if (host) findings.push({ file, name: host, host, line: i + 1 });
      }
    }
  }
  return { findings, filesRead: files.length };
}

function scriptScans(repoRoot) {
  const files = listScanFiles(repoRoot, ["scripts"], isScriptFile);
  return {
    files,
    [SCRIPT_RULE]: scanScripts(repoRoot, files.filter(f => !f.endsWith(".sh"))),
    [SHELL_RULE]: scanShell(repoRoot, files.filter(f => f.endsWith(".sh"))),
  };
}

function readInstallScripts(repoRoot) {
  const out = [];
  for (const manifest of listCoreManifests(repoRoot)) {
    const scripts = readJson(join(repoRoot, manifest))?.scripts ?? {};
    for (const script of installNames(manifest)) {
      if (Object.hasOwn(scripts, script)) out.push({ manifest, script, text: scripts[script] });
    }
  }
  return out;
}

const scriptLine = f => `${f.file}:${f.line} ${f.name} (host ${f.host})`;

function judgeScripts(findings, entries, allowed) {
  const recorded = new Set(entries.map(scriptKey));
  const live = new Set(findings.map(scriptKey));
  const unused = keys => [...keys].filter(k => !live.has(k)).sort();
  const added = [];
  let allowedCalls = 0;
  for (const f of findings) {
    if (allowed.has(scriptKey(f))) allowedCalls++;
    else if (!recorded.has(scriptKey(f))) added.push(scriptLine(f));
  }
  return { added, gone: unused(recorded), allowedCalls };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Run the whole check on one tree. Returns `{ ok, lines, counts, shellFindings }` on a scan. `lines` are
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
  if (guard.baseFloor && !recordedCounts(guard.baseFloor).hasHosts) {
    lines.push(
      `${TAG} floor base guard: the base's ${RECORDED_REL} has no "${HOST_RULE}" key ` +
        "(the change that introduces the host rule); its entries are not compared on this run.",
    );
  } else if (guard.baseFloor && recordedCounts(guard.baseFloor).hostStage < recordedCounts(recorded).hostStage) {
    lines.push(
      `${TAG} floor base guard: the base's ${RECORDED_REL} names host rule stage ${recordedCounts(guard.baseFloor).hostStage}, ` +
        `the head stage ${HOST_RULE_STAGE} (the change that introduces that stage); the "${HOST_RULE}" entries are not compared on this run.`,
    );
  }

  const basePathStage = guard.baseFloor && recordedCounts(guard.baseFloor).pathStage;
  if (guard.baseFloor && basePathStage < PATH_RULE_STAGE) {
    lines.push(
      `${TAG} floor base guard: the base has path rule stage ${basePathStage}, the head stage ${PATH_RULE_STAGE}. ` +
        `The "${PATH_RULE}" entries are not compared on this run.`,
    );
  }

  for (const rule of SCRIPT_RULES) {
    if (!guard.baseFloor || Object.hasOwn(guard.baseFloor, rule)) continue;
    lines.push(`${TAG} floor base guard: the base's ${RECORDED_REL} has no "${rule}" key ` +
      "(the change that introduces this rule); its entries are not compared on this run.");
  }

  const endpointFiles = allow[ENDPOINT_FILES_KEY];
  const missingEndpointFiles = Object.keys(endpointFiles)
    .filter((f) => !existsSync(join(repoRoot, f)))
    .sort();
  const { hosts, paths } = scanCode(repoRoot, endpointFiles);
  const verdict = judge({ dependencies: scanDependencies(repoRoot), hosts, paths, allow, recorded });
  fail(`${PATH_RULE}: a connected system's path belongs to its connector`, verdict.newPaths, "+");
  fail(`${PATH_RULE}: a recorded finding is gone (remove its entry from ${RECORDED_REL})`, verdict.gonePaths, "-");
  fail(
    "a core package depends on a package that is not on the allow list (a vendor SDK belongs to its connector; " +
      `a dependency of core's own goes on ${ALLOW_REL} with its category)`,
    verdict.newDeps,
    "+",
  );
  fail(`a recorded dependency is gone (remove its entry from ${RECORDED_REL})`, verdict.goneDeps, "-");
  fail(`an allowed dependency is declared by no core package any more (remove it from ${ALLOW_REL})`, verdict.unusedDepAllow, "-");
  fail(
    `${HOST_RULE}: a core network call takes a fixed outside URL (talking to an outside system is connector ` +
      "work; the URL belongs to the connector, or to configuration)",
    verdict.newHosts,
    "+",
  );
  fail(`${HOST_RULE}: a recorded finding is gone (remove its entry from ${RECORDED_REL})`, verdict.goneHosts, "-");
  fail(`an endpoint file on the allow list does not exist (remove it from ${ALLOW_REL} "${ENDPOINT_FILES_KEY}")`, missingEndpointFiles, "-");

  const scans = scriptScans(repoRoot);
  const tooling = new Set(allow[TOOLING].map(scriptKey));
  const unused = new Set(tooling);
  const c = verdict.counts;
  const summaries = [];
  for (const rule of SCRIPT_RULES) {
    const { findings, filesRead } = scans[rule];
    const result = judgeScripts(findings, recorded[rule], tooling);
    for (const f of findings) unused.delete(scriptKey(f));
    fail(`${rule}: a script contains a fixed outside URL (take the address from the caller)`, result.added, "+");
    fail(`${rule}: a recorded finding is gone (remove its entry from ${RECORDED_REL})`, result.gone, "-");
    const prefix = rule === SCRIPT_RULE ? "script" : "shell";
    c[prefix + "FilesRead"] = filesRead;
    c[prefix + "Findings"] = findings.length;
    c[prefix + "AllowedCalls"] = result.allowedCalls;
    c[prefix + "RecordedEntries"] = recorded[rule].length;
    summaries.push(`${rule}: files read ${filesRead}, findings ${findings.length}, ` +
      `allowed calls ${result.allowedCalls}, recorded entries ${recorded[rule].length}; `);
  }
  fail(`${TOOLING}: an allowed call is gone (remove its entry from ${ALLOW_REL})`, [...unused].sort(), "-");

  const installs = readInstallScripts(repoRoot);
  const entries = allow[INSTALL_SCRIPTS];
  const matches = a => b => a.manifest === b.manifest && a.script === b.script && a.text === b.text;
  const added = installs.filter(s => !entries.some(matches(s)));
  const stale = entries.filter(e => !installs.some(matches(e)));
  const missing = entries.flatMap(e => e.starts.filter(file => !scans.files.includes(file)).map(file => JSON.stringify(file)));
  fail(`${INSTALL_RULE}: a reviewer checks each command and lists every file it starts under scripts/ in "starts" ` +
    `(add to "${INSTALL_SCRIPTS}" in ${ALLOW_REL} with a reason)`,
    added.map(s => JSON.stringify({ ...s, starts: [], reason: "" })), "+");
  fail(`${INSTALL_RULE}: script gone or text changed (remove or change its entry in ${ALLOW_REL})`,
    stale.map(e => depKey(e.script, e.manifest)), "-");
  fail(`${INSTALL_RULE}: starts must name existing files read by ${SCRIPT_RULES.join(" or ")}`, missing, "!");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  c.installScriptsRead = installs.length;
  c.installScriptsRecorded = entries.length;
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — dependencies read ${c.dependenciesRead}, allowed ${c.dependenciesAllowed}, ` +
      `recorded ${c.dependenciesRecorded}; ${HOST_RULE}: files read ${c.hostFilesRead}, findings ${c.hostFindings} ` +
      `(recorded calls ${c.hostRecordedCalls} under ${c.hostRecordedEntries} entries), endpoint-file exemptions ` +
      `${c.hostEndpointExempted}; ${PATH_RULE}: findings ${c.pathFindings} (recorded ${c.pathRecorded} under ` +
      `${c.pathRecordedEntries} entries); ` +
      summaries.join("") +
      `${INSTALL_RULE}: read ${c.installScriptsRead}, recorded ${c.installScriptsRecorded}. ` +
      "See scripts/audit/core-outside-system-gate.md (cinatra#5059).",
  );
  return { ok, lines, counts: c, shellFindings: scans[SHELL_RULE].findings };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--census")) {
    for (const d of scanDependencies(REPO_ROOT)) console.log(depKey(d.name, d.manifest));
    const allow = readJson(join(REPO_ROOT, ALLOW_REL));
    const { hosts, paths } = scanCode(REPO_ROOT, allow[ENDPOINT_FILES_KEY] ?? {});
    for (const f of paths) console.log(`${PATH_RULE} ${pathKey(f)} line ${f.line}`);
    for (const f of hosts.findings) {
      console.log(`${HOST_RULE} ${hostKey(f.name, f.file)} line ${f.line} host ${f.host}`);
    }
    const tooling = new Set(allow[TOOLING].map(scriptKey));
    const scans = scriptScans(REPO_ROOT);
    for (const rule of SCRIPT_RULES) {
      for (const f of scans[rule].findings) {
        console.log(`${rule} ${scriptLine(f)}${tooling.has(scriptKey(f)) ? " (allowed)" : ""}`);
      }
    }
    for (const f of readInstallScripts(REPO_ROOT)) console.log(`${INSTALL_RULE} ${JSON.stringify(f)}`);
    return;
  }
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

