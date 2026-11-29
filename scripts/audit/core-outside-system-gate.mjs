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
//   core-outside-system-gate.allow.json     what core may name: `hosts` (a host -> reason
//                                           category; a key is a host and nothing else, a key
//                                           with a `/` makes the list malformed) and
//                                           `dependencies` (package -> category); every
//                                           category is named in `categories`
//   core-outside-system-gate.recorded.json  what is on main today and goes away: `hosts`
//                                           ({ host, file, count, issue, note? }) and
//                                           `dependencies` ({ name, manifest, issue })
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
//   - The HOST of each URL in that text, and nothing else of the URL. A regular expression
//     finds only where a URL STARTS: one of `http://`, `https://`, `ws://`, `wss://` (the
//     scheme in any letter case). The candidate runs from there to the first whitespace,
//     to the next URL start (a host never holds `://`, so this never cuts a host), or to the
//     end of the literal span. No character list decides where a host ends: the WHATWG
//     `URL` parser separates host from port, path, query and fragment, and the host is
//     `url.hostname` (lower case, an internationalised name in its ASCII form,
//     percent-escapes in the host decoded, user part and port removed, a trailing dot
//     removed).
//   - Prose around a URL, handled only where the parser does not: the parser itself drops
//     a trailing `?` or `:` and keeps a trailing `.` (removed from the host as above), but
//     it keeps `,`, `;`, `!`, `'`, `"`, a backtick, `)` and `}` in the host
//     (`(https://host)` would be the host `host)`) and rejects a trailing `]` or `>`. So the
//     characters `.,;:!?'"` + backtick + `)]}>` are cut from the END of the candidate only,
//     one at a time, before it is parsed; a character inside the candidate is never cut.
//     A character the URL needs is never cut: a closing `)` `]` `}` `>` is cut only when
//     the candidate holds no matching opener (`(` `[` `{` `<`) after the scheme, so
//     `http://[::1]` keeps its bracket, while `(https://host)` and `https://host].` lose theirs.
//   - A candidate the parser rejects (a port above 65535, `%2F` in the host) is never
//     skipped and never guessed: it is its own finding, "a URL the parser cannot read: <the
//     candidate, cut to 80 characters>", and fails unless that exact text is recorded for
//     its file. Not read (no host named): a candidate with nothing after `://` (`"https://"`
//     a prefix, `https://...` in prose); a placeholder that starts the host
//     (`https://<host>`, `https://{tenant}.x`); in a template head or middle, a candidate
//     that reaches the end of the span inside its authority, cut by the substitution,
//     except a host that is complete before a port (`http://127.0.0.1:${port}`) and except
//     a user part cut by a substitution (next item).
//   - USER PART IN A TEMPLATE. A template literal is a sequence of literal spans separated
//     by substitutions. When a candidate reaches the end of a span without having met a
//     `/`, `?`, `#` or an `@`, its authority may continue after the substitution. The check
//     then looks at the following spans of the same template, each up to its first `/`,
//     `?`, `#` or whitespace: the first stretch that holds an `@` decides. The host is the
//     part after the LAST `@` of that stretch (with an optional `:port`), parsed as
//     `scheme://` + that part; the text before the substitution was user information and
//     is not a host (`https://user:${pw}@host.net/x`, `https://${u}:${p}@host.net`). If no
//     such stretch exists, the rule above applies unchanged.
//   - A URL is allowed when its host is an allow-list key (exact, whole host).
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
//   - the PATH of a URL (and its query and fragment): a host is allowed or it is not. A
//     host that serves both core's own pages and an outside API cannot be split by path;
//     such a host is not allowed, and each file that names it is recorded. An allow-list
//     entry scoped by a path is a later stage;
//   - a host built at run time from variables, configuration or environment values
//     (`https://${host}/x`), and a host that runs into a substitution
//     (`https://api.${region}.x`, `https://svc.example${path}`): not read. A host after
//     user information is read (`https://user:${pw}@host.net`); a host that is itself cut
//     by a substitution after the `@` (`https://${u}@api.${region}.net`) is not read;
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
//   - deliberate evasion (a host joined from pieces, a scheme split from its host, a tab
//     or line break written inside a host).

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
// case, then `://`. It decides nothing about the host: the candidate runs from the start
// to the first whitespace, the next URL start, or the end of the literal span, and the
// WHATWG `URL` parser then gives the host.
const URL_START_RE = /\b(?:https?|wss?):\/\//giu;
// Prose that may follow a URL and that the parser does not drop by itself; cut from the
// END of a candidate only (see the header).
const TRAILING_PROSE = ".,;:!?'\"`)]}>";
// A closing character is cut only when the candidate holds no matching opener.
const OPENER_OF = { ")": "(", "]": "[", "}": "{", ">": "<" };
// A placeholder that starts the host position (`https://<host>`, `https://{tenant}.x`).
const PLACEHOLDER_START = "<{";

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
 * Cut the prose from the END of a candidate (the first `schemeLen` characters are never
 * cut): one character at a time, only while the last character is in TRAILING_PROSE and
 * cutting it is safe. A closing `)` `]` `}` `>` is cut only while the candidate holds
 * more of that closer than of its opener after the scheme: a bracket the URL needs
 * (`http://[::1]`) stays, a surplus one from the prose around it (`[http://[::1]]`) goes.
 */
export function cutTrailingProse(candidate, schemeLen) {
  let c = candidate;
  while (c.length > schemeLen && TRAILING_PROSE.includes(c.at(-1))) {
    const closer = c.at(-1);
    const opener = OPENER_OF[closer];
    if (opener) {
      const body = c.slice(schemeLen);
      if (body.split(closer).length <= body.split(opener).length) break;
    }
    c = c.slice(0, -1);
  }
  return c;
}

/**
 * The candidates in one literal text: `{ candidate, raw, schemeLen, atEnd }[]`
 * (`raw` is the candidate before the trailing prose is cut). A candidate starts at a
 * scheme and `://` and ends at the first whitespace, at the next URL start (a host never
 * holds `://`; the next URL is read on its own), or at the end of the text (`atEnd`).
 * The trailing prose is cut from its end only (cutTrailingProse).
 */
export function candidatesInText(text) {
  const starts = [...text.matchAll(URL_START_RE)].map((m) => ({ index: m.index, len: m[0].length }));
  const out = [];
  starts.forEach(({ index, len }, i) => {
    let end = text.length;
    const stop = text.slice(index + len).search(/\s/u);
    if (stop >= 0) end = index + len + stop;
    const next = starts[i + 1];
    if (next && next.index < end) end = next.index;
    const raw = text.slice(index, end);
    out.push({ candidate: cutTrailingProse(raw, len), raw, schemeLen: len, atEnd: end === text.length });
  });
  return out;
}

/**
 * The host after user information, when a template substitution cuts the authority: look
 * at the spans that follow (`following`: the literal texts after this one in the same
 * template), each up to its first `/`, `?`, `#` or whitespace. The first stretch that
 * holds an `@` decides: the host part is what follows its LAST `@`. A stretch with no `@`
 * that reaches the end of its span lets the authority continue into the next span; a
 * stretch that ends at a delimiter, or the end of the template, ends the search.
 * `cut` is true when the host part itself runs into a further substitution.
 */
function hostAfterUserPart(following) {
  for (let i = 0; i < following.length; i++) {
    const span = following[i];
    const stop = span.search(/[/?#\s]/u);
    const stretch = stop >= 0 ? span.slice(0, stop) : span;
    if (stretch.includes("@")) {
      return { hostPart: stretch.slice(stretch.lastIndexOf("@") + 1), cut: stop < 0 && i < following.length - 1 };
    }
    if (stop >= 0) return null;
  }
  return null;
}

// A host part that is complete before a port being written (`host:`, `host:80`).
const PORT_BEING_WRITTEN_RE = /^(?:\[[^\]]*\]|[^:]+):[0-9]*$/;

/**
 * The hosts in one literal text. The host comes only from the WHATWG `URL` parser
 * (`url.hostname`): lower case, in its ASCII form, percent-escapes decoded, without user
 * part and port; a trailing dot is removed (`a.net.` is `a.net`). A candidate the parser
 * rejects is never skipped and never guessed: it is one finding, UNREADABLE_PREFIX + the
 * candidate cut to 80 characters.
 * Not read: a candidate with nothing after `://`; a placeholder that starts the host
 * (`https://<host>`, `https://{tenant}.x`); and, with `endsAtSubstitution` (the text is
 * followed by a `${`), a candidate that reaches the end of the text inside its authority
 * (`https://api.`, `https://e.net`), where the substitution may continue the host.
 * `https://h.net:` + a substitution (a port) and any text with a `/`, `?` or `#` after
 * the host are read.
 * With `endsAtSubstitution`, `following` holds the literal texts after this one in the
 * same template. A candidate that reaches the end of the text without a `/`, `?`, `#` or
 * `@` may have user information cut by the substitution: when a following span holds an
 * `@` (hostAfterUserPart), the host after the last `@` is the one judged, and the text
 * before the substitution (user information) is not.
 */
export function hostsInText(text, { endsAtSubstitution = false, following = [] } = {}) {
  const out = [];
  for (const { candidate, raw, schemeLen, atEnd } of candidatesInText(text)) {
    const afterScheme = candidate.slice(schemeLen);
    if (afterScheme !== "" && PLACEHOLDER_START.includes(afterScheme[0])) continue;
    const authority = raw.slice(schemeLen);
    let target = candidate;
    if (endsAtSubstitution && atEnd && !/[/?#]/.test(authority)) {
      const afterUser = hostAfterUserPart(following);
      if (afterUser && afterUser.hostPart !== "" && !PLACEHOLDER_START.includes(afterUser.hostPart[0])) {
        // the text before the substitution was user information: judge the host after it
        if (afterUser.cut && !PORT_BEING_WRITTEN_RE.test(afterUser.hostPart)) continue;
        const scheme = candidate.slice(0, schemeLen);
        target = cutTrailingProse(scheme + afterUser.hostPart, schemeLen);
      } else {
        // the authority is cut by the substitution: the host is complete only when the
        // text ends in a port that is being written (`host:`, `host:80`)
        if (afterScheme === "") continue;
        const hostPart = authority.slice(authority.lastIndexOf("@") + 1);
        if (!PORT_BEING_WRITTEN_RE.test(hostPart)) continue;
      }
    }
    if (target.length === schemeLen) continue;
    let url;
    try {
      url = new URL(target);
    } catch {
      out.push(`${UNREADABLE_PREFIX}${target.slice(0, 80)}`);
      continue;
    }
    if (!URL_SCHEMES.includes(url.protocol.slice(0, -1))) continue;
    const host = url.hostname.replace(/\.+$/, "");
    if (host !== "") out.push(host);
  }
  return out;
}

/** Every URL host in the literal positions of one source text: `{ host, line }[]`. */
export function hostsInSource(fileName, text) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const found = [];
  const take = (node, literal, endsAtSubstitution, following = []) => {
    for (const host of hostsInText(literal, { endsAtSubstitution, following })) {
      found.push({ host, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    }
  };
  const visit = (node) => {
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.JsxText:
        take(node, node.text, false);
        break;
      case ts.SyntaxKind.TemplateExpression: {
        // head, middle spans and tail, in order; each one knows the spans that follow it
        const spans = [node.head, ...node.templateSpans.map((span) => span.literal)];
        spans.forEach((literal, i) => {
          const last = i === spans.length - 1;
          take(literal, literal.text, !last, spans.slice(i + 1).map((l) => l.text));
        });
        break;
      }
      default:
        break;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The host occurrences in core: `{ file, host, line }[]` over listCoreSourceFiles. */
export function scanHosts(repoRoot) {
  const out = [];
  for (const abs of listCoreSourceFiles(repoRoot)) {
    const file = rel(repoRoot, abs);
    for (const { host, line } of hostsInSource(file, readFileSync(abs, "utf8"))) out.push({ file, host, line });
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
    if (k.includes("/")) problems.push(`${ALLOW_REL}: host "${k}" holds a "/" (a key is a host and nothing else: no scheme, no path)`);
  }
  for (const [k, v] of Object.entries(allow?.dependencies ?? {})) {
    if (typeof v !== "string" || !Object.hasOwn(categories, v)) problems.push(`${ALLOW_REL}: dependency "${k}" has no category named in "categories"`);
  }
  if (!Array.isArray(recorded?.hosts)) problems.push(`${RECORDED_REL}: "hosts" must be an array`);
  if (!Array.isArray(recorded?.dependencies)) problems.push(`${RECORDED_REL}: "dependencies" must be an array`);
  const seen = new Set();
  for (const r of recorded?.hosts ?? []) {
    if (
      typeof r?.host !== "string" ||
      typeof r?.file !== "string" ||
      !Number.isInteger(r?.count) ||
      r.count < 1 ||
      typeof r?.issue !== "string" ||
      r.issue === "" ||
      (r.note !== undefined && typeof r.note !== "string")
    ) {
      problems.push(`${RECORDED_REL}: host entry ${JSON.stringify(r)} needs host, file, count (>= 1) and issue (note, if given, is text)`);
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
    if (!isUnreadable(h.host) && Object.hasOwn(allowHosts, h.host)) {
      usedAllow.add(h.host);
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

