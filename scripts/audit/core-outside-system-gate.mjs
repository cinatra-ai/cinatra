#!/usr/bin/env node
// CI gate: CORE NAMES NO OUTSIDE HOST AND DEPENDS ON NO VENDOR SDK (cinatra#5059,
// part of cinatra#5056).
//
// THE RULE. Talking to an outside system is connector work. Core may name only
// the hosts and the dependencies its committed allow list holds; everything
// else fails. The check holds that line without any list of vendors or words:
// it lists what core MAY name, so it holds for any vendor and any extension.
// The outside hosts and the vendor SDKs that are on main today are recorded
// once, each with the issue that removes it, and that record only shrinks.
//
// DATA (beside this script):
//   core-outside-system-gate.allow.json     what core may name: `hosts` (a host, or a host
//                                           with a path prefix such as `code.example/our-org`,
//                                           -> reason category) and `dependencies` (package ->
//                                           category); every category is named in `categories`
//   core-outside-system-gate.recorded.json  what is on main today and goes away: `hosts`
//                                           ({ host, file, count, issue }) and `dependencies`
//                                           ({ name, manifest, issue })
//
// WHAT THE CHECK READS (the stated scope):
//   HOST RULE
//   - Files: every `.ts`, `.tsx`, `.mts`, `.cts`, `.mjs`, `.cjs`, `.js`, `.jsx` file under
//     `src/` and under `packages/<name>/src/`, walked with the product-file walker of
//     scripts/ci/core-extension-border-gate.mjs (walkProductFiles, isProductFile). Left out:
//       * directories node_modules, .git, .next, .turbo, dist, build, coverage, __tests__,
//         tests, __stubs__, __mocks__, __fixtures__, __snapshots__ (SKIP_DIRS);
//       * the generated trees src/lib/generated, src/lib/authz/__generated__,
//         src/lib/object-history/__generated__ (GENERATED_PATHS) and the design fixture
//         tree src/app/design-fixtures (FIXTURE_PATHS);
//       * test, spec, fixture and story files and the test runner's configuration by name
//         (isTestOrToolingName), declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and the
//         fixture or test helper modules `fixtures.*`, `conformance-fixtures.*`, `testing.*`
//         (FIXTURE_OR_TEST_HELPER_MODULE_RE);
//       * documents (`.md`, `.mdx`) and every other file kind: not source files, not read.
//   - Positions, read with the TypeScript parser: the text of every string literal (JSX
//     attribute strings included), every template literal without a substitution, every
//     literal span of a template with substitutions (head, middle, tail), and JSX text
//     between tags.
//   - Reading a URL in that text. A regular expression finds only where a URL STARTS: one
//     of `http://`, `https://`, `ws://`, `wss://` (the scheme in any letter case). The
//     candidate runs from there to the first whitespace, quote (`"`, `'`, backtick), `<`,
//     `>`, backslash, `{`, `}`, `|` or `^`, to the next URL start, or to the end of the
//     literal span; trailing sentence punctuation (`.`, `,`, `;`, `:`, `!`, `?`, and `)` or
//     `]` that has no opener in the candidate) is cut. Scheme, host and path come ONLY from
//     the WHATWG `URL` parser: the host is `url.hostname` (lower case, an internationalised
//     name in its ASCII form, percent-escapes in the host decoded, user part and port
//     removed, a trailing dot removed) and the path is `url.pathname`. No character class
//     decides where a host ends.
//   - A candidate the parser rejects (a port above 65535, `%2F` in the host, a space) is
//     never skipped and never guessed: it is its own finding, "a URL the parser cannot
//     read: <the candidate, cut to 80 characters>", and fails unless that exact text is
//     recorded for its file. A candidate with nothing after `://` (`"https://"` a prefix,
//     `https://...` in prose, `https://<host>`, `https://{tenant}.x`) names no host and is
//     not reported. In a template head or middle, a candidate that reaches the end of the
//     span inside its authority is cut by the substitution and is not read, except a host
//     that is complete before a port (`http://127.0.0.1:${port}`).
//   - A URL is allowed when its host is an allow-list key, or when host + path starts with
//     a path-prefix key (`key` itself or `key/...`, compared in lower case). The path is
//     the one the `URL` parser returns (`.`, `..` and `%2e` segments resolved), and the
//     prefix ends at a path-segment border (`/our-org-x` is not under `our-org`).
//   - A host that is neither allowed nor recorded for that file fails. A recorded host whose
//     count in its file differs from the record fails (a lower count is written down; a
//     recorded entry that is gone is removed). An allow-list key that no URL uses fails.
//   DEPENDENCY RULE
//   - Files: the root `package.json` and every `packages/<name>/package.json`.
//   - Positions: the keys of `dependencies`. Not `devDependencies`, `peerDependencies`,
//     `optionalDependencies` or any other field.
//   - A dependency that is neither on the allow list nor recorded for that manifest fails.
//     A recorded dependency that is no longer in its manifest fails (remove it). An allowed
//     dependency that no manifest declares fails.
//   BOTH RECORDED LISTS only shrink against the base branch: a new recorded host, a raised
//   count, or a new recorded dependency fails (scripts/audit/lib/floor-base-guard.mjs, the
//   same base guard the other floors use: CORE_OUTSIDE_SYSTEM_BASE, else the pull
//   request's base branch, fetched one commit deep when the checkout lacks it; no base on
//   a push, a merge group or a local run). A base that holds neither this script nor the
//   recorded list is the change that introduces the check: nothing is compared. A base
//   that holds the script but not the list fails closed.
//   The allow list is not guarded against the base: adding a host of core's own is a
//   reviewed change in the pull request that needs it.
//
// WHAT THE CHECK DOES NOT READ (stated limits, not gaps):
//   - a host built at run time from variables, configuration or environment values
//     (`https://${host}/x`), and a host that runs into a substitution
//     (`https://api.${region}.x`, `https://svc.example${path}`): not read. A user part
//     whose password is a substitution (`https://user:${pw}@host`) is read as the host
//     `user`;
//   - a URL without one of the four schemes (`//host/x`, `ftp://`, `mailto:`), a bare host
//     name without a scheme, and a placeholder that starts the host (`https://<host>`,
//     `https://{tenant}.x`): no host is taken from it;
//   - a host the parser normalises to another name (`127.1` is `127.0.0.1`, `0x7f.1`, a
//     full-width letter, a soft hyphen): the check judges the normalised name, which is
//     the one `fetch` connects to, so an allow-list key is written in that form;
//   - comments, regular expression literals, and number or identifier positions;
//   - files outside `src/` and `packages/<name>/src/` (scripts/, config/, docker/, root
//     files, `packages/<name>/` outside `src/`), JSON and other data files, and a
//     symbolic link to a file or a directory (the walker follows real directories only);
//   - the dev, peer and optional dependencies, and what a dependency pulls in transitively;
//   - deliberate evasion (a host joined from pieces, a scheme split from its host).

import ts from "typescript";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DECLARATION_FILE_RE,
  FIXTURE_OR_TEST_HELPER_MODULE_RE,
  isProductFile,
  walkProductFiles,
} from "../ci/core-extension-border-gate.mjs";
import { compareFloorWithBase, readFileAtBase } from "./lib/floor-base-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, "..", "..");
const TAG = "[core-outside-system]";

export const ALLOW_REL = "scripts/audit/core-outside-system-gate.allow.json";
export const RECORDED_REL = "scripts/audit/core-outside-system-gate.recorded.json";
export const BASE_VAR = "CORE_OUTSIDE_SYSTEM_BASE";
export const GATE_REL = "scripts/audit/core-outside-system-gate.mjs";

/** The URL schemes whose host is read. */
export const URL_SCHEMES = ["http", "https", "ws", "wss"];

// The regex decides only where a URL STARTS: one of the four schemes, in any letter
// case, then `://`. It decides nothing about the host: no character class says where
// the host ends. The candidate runs from the start to the first character that cannot
// be part of a URL in source text (see CANDIDATE_END_RE), the next URL start, or the
// end of the literal span; the WHATWG `URL` parser then gives scheme, host and path.
const URL_START_RE = /\b(?:https?|wss?):\/\//giu;
// whitespace, a quote (`"`, `'`, a backtick), `<`, `>`, a backslash, `{`, `}`, `|`, `^`
const CANDIDATE_END_RE = /[\s"'`<>\\{}|^]/u;
// Prose punctuation that ends a sentence, not a URL (`)` and `]` only when unmatched).
const TRAILING_PROSE = ".,;:!?";

/** The prefix of a finding for a candidate that the URL parser rejects. */
export const UNREADABLE_PREFIX = "a URL the parser cannot read: ";
export const isUnreadable = (host) => host.startsWith(UNREADABLE_PREFIX);

const rel = (repoRoot, abs) => relative(repoRoot, abs).split(sep).join("/");

/** The core product files the host rule reads (absolute paths, sorted). */
export function listCoreSourceFiles(repoRoot) {
  const files = walkProductFiles(join(repoRoot, "src"), [], repoRoot);
  const pkgs = join(repoRoot, "packages");
  if (existsSync(pkgs)) {
    for (const entry of readdirSync(pkgs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      walkProductFiles(join(pkgs, entry.name, "src"), files, repoRoot);
    }
  }
  return files
    .filter((abs) => {
      const r = rel(repoRoot, abs);
      return isProductFile(abs.split(sep).pop()) && !DECLARATION_FILE_RE.test(r) && !FIXTURE_OR_TEST_HELPER_MODULE_RE.test(r);
    })
    .sort();
}

function scriptKindOf(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * The candidates in one literal text: `{ candidate, raw, schemeLen, atEnd }[]`
 * (`raw` is the candidate before the trailing punctuation is cut). A candidate starts
 * at a scheme and `://` and ends at the first character of CANDIDATE_END_RE, at the next
 * URL start (a URL holds no other URL start before its query; the next one is read on
 * its own), or at the end of the text (`atEnd`). Trailing sentence punctuation is cut.
 */
export function candidatesInText(text) {
  const starts = [...text.matchAll(URL_START_RE)].map((m) => ({ index: m.index, len: m[0].length }));
  const out = [];
  starts.forEach(({ index, len }, i) => {
    let end = text.length;
    const stop = text.slice(index + len).search(CANDIDATE_END_RE);
    if (stop >= 0) end = index + len + stop;
    const next = starts[i + 1];
    if (next && next.index < end) end = next.index;
    const raw = text.slice(index, end);
    let candidate = raw;
    for (;;) {
      const last = candidate.at(-1);
      const count = (c) => candidate.split(c).length - 1;
      if (TRAILING_PROSE.includes(last) || (last === ")" && count(")") > count("(")) || (last === "]" && count("]") > count("["))) {
        candidate = candidate.slice(0, -1);
      } else break;
    }
    out.push({ candidate, raw, schemeLen: len, atEnd: end === text.length });
  });
  return out;
}

/**
 * The URLs in one literal text: `{ host, path }[]`. Scheme, host and path come only
 * from the WHATWG `URL` parser (`url.hostname`, `url.pathname`): the host is lower
 * case, in its ASCII form, percent-escapes decoded, without user part and port; a
 * trailing dot is removed (`a.net.` is `a.net`). A candidate the parser rejects is
 * never skipped and never guessed: it is one finding, `{ host: UNREADABLE_PREFIX +
 * the candidate cut to 80 characters, path: "" }`.
 * Not a URL read: a candidate with nothing after `://` (a host built at run time, a
 * placeholder such as `https://<host>`), and, with `endsAtSubstitution` (the text is
 * followed by a `${`), a candidate that reaches the end of the text inside its
 * authority (`https://api.`, `https://e.net`), where the substitution may continue the
 * host. `https://h.net:` + a substitution (a port) and any text with a `/`, `?` or `#`
 * after the host are read.
 */
export function urlsInText(text, { endsAtSubstitution = false } = {}) {
  const out = [];
  for (const { candidate, raw, schemeLen, atEnd } of candidatesInText(text)) {
    const afterScheme = candidate.slice(schemeLen);
    if (afterScheme === "") continue;
    const authority = raw.slice(schemeLen);
    if (endsAtSubstitution && atEnd && !/[/?#]/.test(authority)) {
      // the authority is cut by the substitution: the host is complete only when the
      // text ends in a port that is being written (`host:`, `host:80`)
      const hostPart = authority.slice(authority.lastIndexOf("@") + 1);
      if (!/^(?:\[[^\]]*\]|[^:]+):[0-9]*$/.test(hostPart)) continue;
    }
    let url;
    try {
      url = new URL(candidate);
    } catch {
      out.push({ host: `${UNREADABLE_PREFIX}${candidate.slice(0, 80)}`, path: "" });
      continue;
    }
    if (!URL_SCHEMES.includes(url.protocol.slice(0, -1))) continue;
    const host = url.hostname.replace(/\.+$/, "");
    if (host === "") continue;
    out.push({ host, path: url.pathname });
  }
  return out;
}

/** The hosts in one literal text (see urlsInText). */
export function hostsInText(text, options) {
  return urlsInText(text, options).map((u) => u.host);
}

/** Every URL host in the literal positions of one source text: `{ host, path, line }[]`. */
export function hostsInSource(fileName, text) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const found = [];
  const take = (node, literal, endsAtSubstitution) => {
    for (const { host, path } of urlsInText(literal, { endsAtSubstitution })) {
      found.push({ host, path, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    }
  };
  const visit = (node) => {
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        take(node, node.text, false);
        break;
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
        take(node, node.text, true);
        break;
      case ts.SyntaxKind.TemplateTail:
      case ts.SyntaxKind.JsxText:
        take(node, node.text, false);
        break;
      default:
        break;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The host occurrences in core: `{ file, host, path, line }[]` over listCoreSourceFiles. */
export function scanHosts(repoRoot) {
  const out = [];
  for (const abs of listCoreSourceFiles(repoRoot)) {
    const file = rel(repoRoot, abs);
    for (const { host, path, line } of hostsInSource(file, readFileSync(abs, "utf8"))) out.push({ file, host, path, line });
  }
  return out;
}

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

export const hostKey = (host, file) => `${host} @ ${file}`;
export const depKey = (name, manifest) => `${name} @ ${manifest}`;

/** The recorded list as count maps: `{ hosts: { "host @ file": count }, dependencies: { "name @ manifest": 1 } }`. */
export function recordedCounts(recorded) {
  const hosts = {};
  for (const r of recorded?.hosts ?? []) hosts[hostKey(r.host, r.file)] = (hosts[hostKey(r.host, r.file)] ?? 0) + r.count;
  const dependencies = {};
  for (const r of recorded?.dependencies ?? []) dependencies[depKey(r.name, r.manifest)] = 1;
  return { hosts, dependencies };
}

/** Problems in the shape of the two data files (one line each). */
export function dataProblems(allow, recorded) {
  const problems = [];
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!isObj(allow?.hosts)) problems.push(`${ALLOW_REL}: "hosts" must be an object of host -> category`);
  if (!isObj(allow?.dependencies)) problems.push(`${ALLOW_REL}: "dependencies" must be an object of package -> category`);
  const categories = isObj(allow?.categories) ? allow.categories : {};
  for (const [k, v] of Object.entries(allow?.hosts ?? {})) {
    if (typeof v !== "string" || !Object.hasOwn(categories, v)) problems.push(`${ALLOW_REL}: host "${k}" has no category named in "categories"`);
    if (k !== k.toLowerCase()) problems.push(`${ALLOW_REL}: host "${k}" is not lower case`);
    if (k.includes("://")) problems.push(`${ALLOW_REL}: host "${k}" carries a scheme (write the host, or the host and a path prefix)`);
  }
  for (const [k, v] of Object.entries(allow?.dependencies ?? {})) {
    if (typeof v !== "string" || !Object.hasOwn(categories, v)) problems.push(`${ALLOW_REL}: dependency "${k}" has no category named in "categories"`);
  }
  if (!Array.isArray(recorded?.hosts)) problems.push(`${RECORDED_REL}: "hosts" must be an array`);
  if (!Array.isArray(recorded?.dependencies)) problems.push(`${RECORDED_REL}: "dependencies" must be an array`);
  const seen = new Set();
  for (const r of recorded?.hosts ?? []) {
    if (typeof r?.host !== "string" || typeof r?.file !== "string" || !Number.isInteger(r?.count) || r.count < 1 || typeof r?.issue !== "string" || r.issue === "") {
      problems.push(`${RECORDED_REL}: host entry ${JSON.stringify(r)} needs host, file, count (>= 1) and issue`);
      continue;
    }
    const k = hostKey(r.host, r.file);
    if (seen.has(k)) problems.push(`${RECORDED_REL}: host entry "${k}" is recorded twice`);
    seen.add(k);
    if (Object.hasOwn(allow?.hosts ?? {}, r.host)) problems.push(`${RECORDED_REL}: host "${r.host}" is recorded and also on the allow list`);
  }
  for (const r of recorded?.dependencies ?? []) {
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
 * The allow-list key that admits one URL, or null. A key is a host
 * (`registry.example`) or a host with a path prefix (`code.example/our-org`):
 * a path key admits only a URL on that host whose path is the prefix or starts
 * with the prefix and a `/` (compared in lower case). The path compared is the
 * one the `URL` parser returns (`.`, `..` and `%2e` segments resolved, as `fetch`
 * resolves them), so `/our-org/../x` is outside the prefix `our-org`.
 */
export function allowEntryFor(allowHosts, host, path) {
  if (Object.hasOwn(allowHosts, host)) return host;
  let normalised = path;
  try {
    normalised = new URL(`http://h.invalid${path}`).pathname;
  } catch {
    // keep the path as written
  }
  const full = `${host}${normalised}`.toLowerCase();
  for (const key of Object.keys(allowHosts)) {
    if (!key.includes("/")) continue;
    if (full === key || full.startsWith(`${key}/`)) return key;
  }
  return null;
}

/**
 * Judge a scan against the two lists. Returns
 * `{ newHosts, newUnreadable, changedHosts, goneHosts, newDeps, goneDeps, unusedHostAllow, unusedDepAllow, counts }`
 * (string lines).
 */
export function judge({ hosts, dependencies, allow, recorded }) {
  const allowHosts = allow?.hosts ?? {};
  const allowDeps = allow?.dependencies ?? {};
  const rec = recordedCounts(recorded);

  const live = new Map(); // "host @ file" -> { count, lines }
  const usedAllow = new Set();
  let allowedHosts = 0;
  for (const h of hosts) {
    const entry = isUnreadable(h.host) ? null : allowEntryFor(allowHosts, h.host, h.path ?? "");
    if (entry !== null) {
      usedAllow.add(entry);
      allowedHosts += 1;
      continue;
    }
    const k = hostKey(h.host, h.file);
    const cur = live.get(k) ?? { count: 0, lines: [] };
    cur.count += 1;
    cur.lines.push(h.line);
    live.set(k, cur);
  }
  const newHosts = [];
  const newUnreadable = [];
  const changedHosts = [];
  let recordedHosts = 0;
  for (const [k, { count, lines }] of [...live].sort(([a], [b]) => a.localeCompare(b))) {
    if (!Object.hasOwn(rec.hosts, k)) {
      (isUnreadable(k) ? newUnreadable : newHosts).push(`${k} (line ${lines.join(", ")})`);
      continue;
    }
    recordedHosts += count;
    if (count !== rec.hosts[k]) changedHosts.push(`${k}: recorded ${rec.hosts[k]}, found ${count} (line ${lines.join(", ")})`);
  }
  const goneHosts = Object.keys(rec.hosts)
    .filter((k) => !live.has(k))
    .sort();

  const unusedHostAllow = Object.keys(allowHosts)
    .filter((k) => !usedAllow.has(k))
    .sort();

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
    newHosts,
    newUnreadable,
    changedHosts,
    goneHosts,
    newDeps,
    goneDeps,
    unusedHostAllow,
    unusedDepAllow,
    counts: {
      hostsRead: hosts.length,
      distinctHosts: new Set(hosts.map((h) => h.host)).size,
      hostsAllowed: allowedHosts,
      hostsRecorded: recordedHosts,
      dependenciesRead: dependencies.length,
      dependenciesAllowed: allowedDeps,
      dependenciesRecorded: recordedDeps,
    },
  };
}

/** Growth of the recorded lists against a base copy (the floor guard's `grown`). */
export function recordedGrowth(base, head) {
  const out = [];
  const b = recordedCounts(base);
  const h = recordedCounts(head);
  for (const [k, c] of Object.entries(h.hosts)) {
    const was = Object.hasOwn(b.hosts, k) ? b.hosts[k] : 0;
    if (c > was) out.push(`host ${k} (${was} -> ${c})`);
  }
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

  const verdict = judge({ hosts: scanHosts(repoRoot), dependencies: scanDependencies(repoRoot), allow, recorded });
  fail(
    "core names an outside host that is not on the allow list (talking to an outside system is connector work; " +
      `a host of core's own goes on ${ALLOW_REL} with its reason category)`,
    verdict.newHosts,
    "+",
  );
  fail(
    "core holds a URL that the parser cannot read (fix the text; or, if it is no URL, record the exact text " +
      `with its issue in ${RECORDED_REL})`,
    verdict.newUnreadable,
    "+",
  );
  fail(`a recorded host's count changed (write the new count in ${RECORDED_REL}; it only goes down)`, verdict.changedHosts, "~");
  fail(`a recorded host is gone (remove its entry from ${RECORDED_REL})`, verdict.goneHosts, "-");
  fail(
    "a core package depends on a package that is not on the allow list (a vendor SDK belongs to its connector; " +
      `a dependency of core's own goes on ${ALLOW_REL} with its category)`,
    verdict.newDeps,
    "+",
  );
  fail(`a recorded dependency is gone (remove its entry from ${RECORDED_REL})`, verdict.goneDeps, "-");
  fail(`an allowed host is named by no core file any more (remove it from ${ALLOW_REL})`, verdict.unusedHostAllow, "-");
  fail(`an allowed dependency is declared by no core package any more (remove it from ${ALLOW_REL})`, verdict.unusedDepAllow, "-");

  const ok = guardOk && !lines.some((l) => l.startsWith(`${TAG} FAIL`));
  const c = verdict.counts;
  lines.push(
    `${TAG} ${ok ? "OK" : "FAILED"} — hosts read ${c.hostsRead} (${c.distinctHosts} distinct), allowed ${c.hostsAllowed}, ` +
      `recorded ${c.hostsRecorded}; dependencies read ${c.dependenciesRead}, allowed ${c.dependenciesAllowed}, ` +
      `recorded ${c.dependenciesRecorded}. See scripts/audit/core-outside-system-gate.md (cinatra#5059).`,
  );
  return { ok, lines, counts: c };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--census")) {
    const counts = new Map();
    for (const h of scanHosts(REPO_ROOT)) {
      const k = hostKey(h.host, h.file);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [k, c] of [...counts].sort(([a], [b]) => a.localeCompare(b))) console.log(`${c}\t${k}`);
    for (const d of scanDependencies(REPO_ROOT)) console.log(`dep\t${depKey(d.name, d.manifest)}`);
    return;
  }
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

