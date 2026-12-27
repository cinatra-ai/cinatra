#!/usr/bin/env node
// cinatra#979 — Extension-side boundary conformance gate.
//
// ONE checker for all extension kinds (connector/agent/artifact/skill/
// workflow), run at BOTH enforcement points named in #979:
//   1. core CI, over the MATERIALIZED tree (`extensions/cinatra-ai/<slug>`) —
//      the "reference consumer" loop lives in
//      .github/workflows/extension-conformance-gate.yml, mirroring the
//      existing extension-ioc-gate.yml pattern.
//   2. per-repo CI (an individual extension's own repo) via the reusable
//      `workflow_call` workflow .github/workflows/
//      extension-conformance-gate-reusable.yml, which checks this cinatra
//      repo out at a pinned SHA and runs THIS script against the caller's own
//      checkout root.
//
// Both modes invoke the identical script against a package directory:
//   node scripts/extensions/conformance-gate.mjs --package <dir> [--sdk-root <dir>] [--json] [--strict]
//
// Exit codes (same convention as scripts/extension-ioc-gate.mjs in
// cinatra-ai/ci): 0 = conform, 1 = finding(s), 2 = infra/usage error (a
// broken gate, unreadable package, or a missing SDK source file the rule
// derivation depends on — NEVER a silent pass).
//
// RULE DERIVATION: see scripts/extensions/lib/conformance-rules.mjs. Rules
// with a live, canonical, single-source export (HOST_PORT_NAMES,
// ARTIFACT_ALLOWED_CINATRA_KEYS, CONNECTOR_ACCESS_CONFIG_FORMAT_VERSION) are
// read from that source's CURRENT text, never re-listed here (the #979
// checker-rules addendum's design principle, after the sdkAbiRange
// prose-vs-code drift the #978 fleet audit caught).
//
// BASELINE (cinatra#3828): scripts/audit/extension-conformance-known-findings.json
// is core's list of
// known findings, edited by hand (there is no writer). Its shape:
//   { "<package name>": { "<rule>::<file>[::<item>]": "<repo>#<issue>" } }
// The key is `findingKey`; `<item>` names the one crossing inside the file
// when a rule can report several there (cinatra#5424). The value names the issue that removes the
// finding, and an entry without one makes the list unreadable (exit 2).
// A blocking finding whose key the list records for its package is reported
// as KNOWN and does not fail; any other blocking finding fails. A recorded
// entry of the scanned package with no matching finding fails too
// (`baseline.recorded-finding-gone`): the change that cures the finding
// removes its entry. `--strict` ignores the list.
// The list only shrinks: `--list-against-base` (`checkBaselineAgainstBase`)
// compares it with the base branch's copy through the shared floor base
// guard; CI runs it in the "Border floors — base guard" step of gates.yml. A
// base without the list, whose copy of this script does not name it, is the
// introducing change; a base whose script names the list but lacks it fails
// closed.
//
// A NEW RULE IS SEEDED ONCE (cinatra#3828): an entry whose rule the base's copy
// of the rules does not name is admitted, because the base could not have
// recorded it (`newRuleKeys`). The lock files must be the same at the base and
// the head, so the change that brings the rule brings no new crossing by a pin.
// From the next change on the base names the rule, and the list only shrinks.
//
// The baseline file is NOT in the reusable workflow's sparse checkout, so a
// connector repository's own run reads an empty baseline. Known findings that
// must hold there live on a FLOOR in lib/conformance-rules.mjs instead
// (CONNECTOR_ARTIFACT_BORDER_FLOOR, CONNECTOR_KNOWN_FINDINGS_FLOOR): per
// package, file and rule, reported as KNOWN, shrink-only.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadLiveRules,
  CTX_NON_PORT_KEYS,
  NODE_FS_ALLOWLIST,
  PROCESS_ENV_ALLOWLIST,
  PRIVATE_ORG_REPO_SLUGS,
  INTERNAL_HOSTNAME_PATTERNS,
  CONNECTOR_ARTIFACT_BORDER_FLOOR,
  CONNECTOR_OBJECT_WRITE_FLOOR,
  OBJECTS_INTEGRATION_ROAD,
  namesObjectsProvider,
  objectWriteLines,
  episodeWriteLines,
  CONNECTOR_KNOWN_FINDINGS_FLOOR,
  checkKindRoles,
  SETUP_PAGE_FILES,
  setupPageExportFindings,
  loadTypeScriptParser,
  moduleSpecifiers,
  checkAgentKindRoles,
  extensionKindFindings,
  uiImportFindings,
  connectorWorkFindings,
  AGENT_HOST_READ_DIRS,
  programFileInAgentFindings,
  AGENT_DEFINITION_PATHS,
  checkMoreRoleRules,
  sharingPanelsImportFindings,
  SHARING_PANELS_SPECIFIERS,
  checkManifestShape,
  hostPeerValueImportFindings,
  readmeFindings,
  ScannerError,
  SOURCE_EXTENSIONS,
  candidateFile,
  isFileAt,
  isInScope,
  resolvePacklist,
  checkManifest,
  checkConnectorManifestBorder,
} from "./lib/conformance-rules.mjs";
import { stripComments } from "../audit/lib/strip-comments.mjs";
// cinatra#5421: the manifest rules (`checkManifest`) live in the shared rules, so
// the install road runs the same code; this script keeps exporting the one it
// exported before.
export { checkConnectorManifestBorder };

export const CONFORMANCE_GATE_VERSION = "0.1.0";

const __dirname = dirname(fileURLToPath(import.meta.url));
// scripts/extensions/ -> repo root, two levels up.
const DEFAULT_SDK_ROOT = resolve(__dirname, "..", "..");
const BASELINE_PATH = resolve(__dirname, "..", "audit", "extension-conformance-known-findings.json");

const DOC_EXTENSIONS = [".md", ".json"];
// `dist`/`build` are skipped even on a package that (unusually) publishes
// pre-built output as its `files` — scanning bundled/minified output for
// import-boundary source patterns is not generally meaningful (no extension
// observed in this checker's fleet spot-check ships source-only-via-dist).
// The packlist check (npm pack, independent of this walk) still covers a
// published dist/ directory's CONTENTS for the packaging rule.
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"]);

/** Walk every file under `root` (source + doc/manifest extensions), skipping
 * build/VCS noise dirs. Callers filter by extension/scope as needed. */
function walkAllFiles(root) {
  const out = [];
  const allExts = [...SOURCE_EXTENSIONS, ...DOC_EXTENSIONS];
  (function recurse(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        recurse(full);
      } else if (allExts.some((ext) => e.name.endsWith(ext))) {
        out.push(full);
      }
    }
  })(root);
  return out;
}

const isSourceFile = (rel) => SOURCE_EXTENSIONS.some((ext) => rel.endsWith(ext));

/**
 * The files the UI imports role rule reads (cinatra#5331): every regular file
 * under `root`, as relative paths, sorted. It is the set core's own reader
 * takes from the pinned commit (every tree entry that is a regular file), so
 * unlike `walkAllFiles` no build folder (`dist`, `build`, ...) is left out and
 * no extension decides here. Left out: a folder named `.git` (git's own data,
 * no tree entry) and a folder named `node_modules` (what an install puts into
 * a checkout; a committed `node_modules` folder, which core would read, is a
 * stated limit). A link (file or folder) is not followed, as core reads no
 * link entry.
 */
function uiImportFiles(root) {
  const out = [];
  (function recurse(dir, prefix) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new ScannerError(`the UI imports rule cannot read the folder ${prefix || "./"} (${err?.code ?? err?.message ?? err}); the check fails closed`);
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name === ".git" || e.name === "node_modules") continue;
        recurse(join(dir, e.name), `${prefix}${e.name}/`);
      } else if (e.isFile()) {
        out.push(`${prefix}${e.name}`);
      }
    }
  })(root, "");
  return out.sort();
}

/**
 * The files an agent ships, for the program file rule (cinatra#3828): the
 * published files (`published`, npm's own list) and every entry under the
 * folders of AGENT_HOST_READ_DIRS, as `{ rel, link }`, sorted. Only a folder
 * named `.git` is left out (a committed `node_modules` folder there counts). A
 * link is listed as one entry and not followed.
 */
function agentShippedFiles(root, published) {
  const out = new Map(published.map((rel) => [rel, { rel, link: false }]));
  const isLink = (rel) => lstatSync(join(root, rel), { throwIfNoEntry: false })?.isSymbolicLink() === true;
  const recurse = (rel) => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch (err) {
      throw new ScannerError(`the program file rule cannot read the folder ${rel} (${err?.code ?? err?.message ?? err}); the check fails closed`);
    }
    for (const e of entries) {
      const at = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== ".git") recurse(at);
      } else {
        out.set(at, { rel: at, link: e.isSymbolicLink() });
      }
    }
  };
  for (const dir of AGENT_HOST_READ_DIRS) {
    const stat = lstatSync(join(root, dir), { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) recurse(dir);
    else out.set(dir, { rel: dir, link: isLink(dir) });
  }
  return [...out.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/**
 * The files the setup page files role rule reads (cinatra#3828): every regular
 * file of the package tree (`treeFiles`, the `uiImportFiles` reading: core's
 * reading of the pinned commit, so a page file the package does not publish
 * counts too), each published regular file, and `<path>/` for each exact
 * SETUP_PAGE_FILES path that is a folder holding an entry (a link inside it
 * included). A link at an exact path is not read; a folder with no entry (a
 * submodule that is not checked out) holds nothing.
 */
function setupPageRuleFiles(packageDir, treeFiles, publishedRegular) {
  const folders = SETUP_PAGE_FILES.filter((p) => {
    try {
      return lstatSync(join(packageDir, p)).isDirectory() && readdirSync(join(packageDir, p)).length > 0;
    } catch {
      return false;
    }
  }).map((p) => `${p}/`);
  return [...new Set([...treeFiles, ...publishedRegular, ...folders])].sort();
}

function scopedFiles(allRelFiles, pkg) {
  return allRelFiles.filter((f) => isInScope(f, pkg.files));
}

function readPackageJson(pkgDir) {
  const p = join(pkgDir, "package.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. Imports — only public SDK entrypoints, no core-internal/deep-dist/
//    undeclared-peer imports.
// ---------------------------------------------------------------------------

// Deliberately NARROW, real-import-syntax-anchored patterns — a loose
// "from" + quoted-string scan false-matched arbitrary prose ("derived from
// 'x'", a redacted "all fields stripped" placeholder, etc.) during this
// checker's own fleet spot-check. Each pattern anchors on the actual
// import/require/export keyword so it cannot cross a statement boundary:
//   - static import with bindings: `import {a, b as c} from "x"` / `import *
//     as ns from "x"` / `import type T from "x"` (bindings restricted to
//     identifier/comma/space/braces/asterisk/"as"/"type" characters only)
//   - bare side-effect import: `import "x"`
//   - re-export: `export {a} from "x"` / `export * from "x"`
//   - `require("x")`
//   - dynamic `import("x")`
const IMPORT_PATTERNS = [
  /\bimport\s+(?:type\s+)?[\w*\s{},]+\s+from\s+["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?[\w*\s{},]*\s*from\s+["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];

function extractImportSpecifiers(fileText) {
  const specs = [];
  for (const re of IMPORT_PATTERNS) {
    for (const m of fileText.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

function subpathFor(specifier, pkgName) {
  if (specifier === pkgName) return ".";
  const prefix = `${pkgName}/`;
  return specifier.startsWith(prefix) ? `./${specifier.slice(prefix.length)}` : null;
}

function checkImports(pkgDir, pkg, rules, relFiles) {
  const findings = [];
  const ownName = pkg.name;

  for (const rel of relFiles) {
    const text = stripComments(readFileSync(join(pkgDir, rel), "utf8"));
    for (const spec of extractImportSpecifiers(text)) {
      if (spec.startsWith(".") || spec.startsWith("/")) continue; // relative/own-tree
      if (spec.startsWith("node:")) continue; // node builtins handled by the fs-ban rule
      if (spec === "@/" || spec.startsWith("@/")) {
        findings.push({
          rule: "imports.core-internal",
          file: rel,
          detail: `imports core-internal path "${spec}" — extensions may only reach the host through register(ctx) ports.`,
        });
        continue;
      }
      if (/(^|\/)dist\//.test(spec)) {
        findings.push({
          rule: "imports.deep-dist",
          file: rel,
          detail: `imports a deep "dist/" path ("${spec}") — only a package's declared subpath exports are a stable contract.`,
        });
        continue;
      }
      if (spec.startsWith("@cinatra-ai/")) {
        if (spec === ownName || spec.startsWith(`${ownName}/`)) continue; // own package, fine
        if (spec.startsWith("@cinatra-ai/sdk-extensions")) {
          const sub = subpathFor(spec, "@cinatra-ai/sdk-extensions");
          if (sub === null || !rules.sdkExtensionsExports.includes(sub)) {
            findings.push({
              rule: "imports.undeclared-sdk-subpath",
              file: rel,
              detail: `imports "${spec}" — not one of @cinatra-ai/sdk-extensions's declared exports (${rules.sdkExtensionsExports.join(", ")}).`,
            });
          }
          continue;
        }
        if (spec.startsWith("@cinatra-ai/sdk-ui")) {
          const sub = subpathFor(spec, "@cinatra-ai/sdk-ui");
          if (sub === null || !rules.sdkUiExports.includes(sub)) {
            findings.push({
              rule: "imports.undeclared-sdk-subpath",
              file: rel,
              detail: `imports "${spec}" — not one of @cinatra-ai/sdk-ui's declared exports (${rules.sdkUiExports.join(", ")}).`,
            });
          }
          continue;
        }
        // The host-served primitives module (cinatra#3867): the specifier the
        // SDK declares, EXACTLY — the host serves it (host-shared-primitives-
        // contract.md); a subpath of it is no such module and is refused below.
        if (spec === rules.hostDesignPrimitivesModule) continue;
        // The host-served read-only dashboard composition (cinatra#3092,
        // cinatra#3828): the SDK's specifier EXACTLY, as the inventory admits
        // it; its base package and every other subpath are refused below.
        if (spec === rules.hostDashboardCompositionModule) continue;
        // Any other @cinatra-ai/* package: cross-extension or undeclared
        // first-party coupling — the two public SDK entrypoints are the
        // ONLY first-party code dependency an extension may have.
        findings.push({
          rule: "imports.non-sdk-first-party",
          file: rel,
          detail: `imports "${spec}" — the only first-party package(s) an extension may depend on are @cinatra-ai/sdk-extensions and @cinatra-ai/sdk-ui (and the host-served modules "${rules.hostDesignPrimitivesModule}" and "${rules.hostDashboardCompositionModule}", exactly).`,
        });
        continue;
      }
      // Any other bare npm specifier (react, zod, next, etc.) is out of
      // #979's scope here — that's ordinary dependency hygiene (caught by
      // npm/pnpm install itself, or knip), not the extension→host BOUNDARY
      // this checker polices. Only @cinatra-ai/* first-party coupling,
      // core-internal `@/`, and deep `dist/` paths are boundary concerns.
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 3. ctx-port discipline — register(ctx) uses documented ports only.
// ---------------------------------------------------------------------------

const CTX_ACCESS_RE = /\bctx\.([A-Za-z_$][\w$]*)/g;

/**
 * Resolve `cinatra.serverEntry` (an exports-map key, e.g. "./register") to
 * the on-disk file it points at, the same resolution
 * `runtime-loader.resolveDeclaredServerEntry` performs host-side. Returns
 * null when it can't be resolved (reported as a separate, distinct finding
 * by the caller — a dangling serverEntry is itself a real problem, but not
 * this check's job to report twice).
 */
function resolveServerEntryFile(pkgDir, pkg) {
  const entry = pkg?.cinatra?.serverEntry;
  if (typeof entry !== "string") return null;
  const target = pkg.exports?.[entry];
  if (typeof target === "string") {
    const rel = target.replace(/^\.\//, "");
    return isFileAt(pkgDir, rel) ? rel : candidateFile(pkgDir, rel.replace(/\.[^./]+$/, ""));
  }
  // `target` can also be a CONDITIONAL exports subtree ({types, default, ...})
  // rather than a bare string — resolveDeclaredServerEntry's host-side
  // authority handles the full conditions algorithm; this is a lighter mirror
  // that just takes the conditional entry's "default" (or first string value)
  // as the best-effort target.
  if (target && typeof target === "object") {
    const candidate = target.default ?? Object.values(target).find((v) => typeof v === "string");
    if (typeof candidate === "string") {
      const rel = candidate.replace(/^\.\//, "");
      if (isFileAt(pkgDir, rel)) return rel;
    }
  }
  // Literal-fallback: `serverEntry` not found in (or package has no)
  // `exports` — treat it as a direct relative path (with a source extension
  // guessed), the same fallback the host's `resolveDeclaredServerEntry`
  // applies when an extension omits an exports map entirely.
  const literal = entry.replace(/^\.\//, "");
  return candidateFile(pkgDir, literal);
}

/**
 * ctx-port discipline: register(ctx)/bootstrap(ctx)/destroy(ctx) may only
 * use documented `ExtensionHostContext` ports. SCOPE, deliberately narrow: a
 * static regex scan of ONLY the resolved `cinatra.serverEntry` module (the
 * one file the SDK ABI guarantees receives `ExtensionHostContext` — see
 * `register.ts`'s `ExtensionServerEntry`). Any other `ctx`-named parameter
 * elsewhere in the package (a webhook handler's `WebhookContext`, a devSetup
 * hook's own ctx shape, an MCP tool handler's ctx) is a DIFFERENT type this
 * check must not confuse with the host port surface — scanning the whole
 * source tree for a bare `ctx.` produced exactly that false-positive class
 * during this checker's own fleet spot-check. This is a heuristic, not a
 * type-aware call-graph analysis: a ctx-taking helper imported into
 * serverEntry and called with a RENAMED ctx parameter is not followed. It
 * DOES follow one level of local relative RE-EXPORT from the entry file
 * (`export {bootstrap} from "./bootstrap"` / `export * from "./lifecycle"`)
 * — the `register`/`bootstrap`/`destroy` ABI hooks are commonly split across
 * sibling files and re-exported from the declared serverEntry, and missing
 * that entirely would be a material blind spot on exactly the lifecycle
 * hooks this check exists for.
 */
const LOCAL_REEXPORT_RE = /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["'](\.\.?\/[^"']+)["']/g;

function checkCtxPorts(pkgDir, rules, pkg) {
  const findings = [];
  const entryFile = resolveServerEntryFile(pkgDir, pkg);
  if (!entryFile) return findings;

  const filesToScan = [entryFile];
  const entryText = stripComments(readFileSync(join(pkgDir, entryFile), "utf8"));
  for (const m of entryText.matchAll(LOCAL_REEXPORT_RE)) {
    const resolved = candidateFile(pkgDir, join(dirname(entryFile), m[1]).replace(/\.[^./]+$/, ""));
    if (resolved && !filesToScan.includes(resolved)) filesToScan.push(resolved);
  }

  const seen = new Set();
  for (const file of filesToScan) {
    const text = file === entryFile ? entryText : stripComments(readFileSync(join(pkgDir, file), "utf8"));
    for (const m of text.matchAll(CTX_ACCESS_RE)) {
      const name = m[1];
      if (rules.hostPortNames.has(name) || CTX_NON_PORT_KEYS.has(name)) continue;
      const key = `${file}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule: "ctx-ports.undocumented-access",
        file,
        detail: `ctx.${name} is not one of the documented host ports (${[...rules.hostPortNames].join(", ")}) — register(ctx) may only use documented ports.`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 4. Packaging — the published tarball contains exactly the intended files.
// ---------------------------------------------------------------------------

const FORBIDDEN_PACK_PATTERNS = [
  { re: /(^|\/)\.env(\..+)?$|\.env$/, label: "an env file" },
  { re: /(^|\/)\.git(\/|$)/, label: "a .git path" },
  { re: /(^|\/)node_modules(\/|$)/, label: "a vendored node_modules path" },
  { re: /(^|\/)coverage(\/|$)/, label: "a coverage report" },
  { re: /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/, label: "a test file" },
  { re: /(^|\/)__tests__(\/|$)/, label: "a __tests__ directory" },
  { re: /(^|\/)\.DS_Store$/, label: "a .DS_Store artifact" },
  { re: /\.log$/, label: "a log file" },
  { re: /(^|\/)\.planning(\/|$)/, label: "a .planning working file" },
];

function checkPacklist(pkgDir, pkg) {
  const findings = [];
  // Shared, memoized (`resolvePacklist`) — the SAME list `checkDeclaredLogo`
  // proves the declared logo against, so the two can never disagree about what
  // ships. This is the sole reporter of a dry-run failure.
  const { files, error } = resolvePacklist(pkgDir);
  if (files === null) {
    findings.push({
      rule: "packlist.pack-dry-run-failed",
      file: "package.json",
      detail: `\`npm pack --dry-run\` failed: ${error}`,
    });
    return findings;
  }
  for (const path of files) {
    for (const { re, label } of FORBIDDEN_PACK_PATTERNS) {
      if (re.test(path)) {
        findings.push({
          rule: "packlist.forbidden-file",
          file: path,
          detail: `published tarball contains ${label} ("${path}") — repo-internal files must never leak into the published package.`,
        });
      }
    }
  }
  if (!pkg.files && !existsSync(join(pkgDir, ".npmignore"))) {
    findings.push({
      rule: "packlist.no-files-allowlist",
      file: "package.json",
      severity: "advisory",
      detail: 'no package.json "files" allowlist and no .npmignore — npm falls back to its default ignore rules, which is how a regression class (repo-internal files leaking into the package) has happened before. Declare "files" explicitly.',
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 5. Hygiene for public repos — no private-repo / internal-hostname refs.
// ---------------------------------------------------------------------------

// A private repository's name is matched as a WHOLE name (cinatra#3867): the
// match fails when the name goes on — a name character follows, or a dot and a
// name character (a longer package or repository name: the name followed by
// "-primitives" or by ".pages"). The one dotted suffix that still ends
// the name is ".git". Everything else after it ends the name: the end of the
// text, a slash, a quote, white space, a fragment or query mark, a closing
// bracket, and also any other punctuation (fail closed).
const REPO_NAME_CHAR = "[A-Za-z0-9_-]";
const PRIVATE_REPO_NAME_MATCHERS = PRIVATE_ORG_REPO_SLUGS.map((slug) => ({
  slug,
  re: new RegExp(`${escapeRegExp(slug)}(?!${REPO_NAME_CHAR})(?!\\.(?!git(?!${REPO_NAME_CHAR}))${REPO_NAME_CHAR})`),
}));

function checkHygiene(pkgDir, allRelFiles) {
  const findings = [];
  for (const rel of allRelFiles) {
    let text;
    try {
      text = readFileSync(join(pkgDir, rel), "utf8");
    } catch {
      continue;
    }
    for (const { slug, re } of PRIVATE_REPO_NAME_MATCHERS) {
      if (re.test(text)) {
        findings.push({
          rule: "hygiene.private-repo-reference",
          file: rel,
          detail: `references non-public org repo "${slug}" — a public extension repo must not name it.`,
        });
      }
    }
    for (const pattern of INTERNAL_HOSTNAME_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({
          rule: "hygiene.internal-hostname-reference",
          file: rel,
          detail: `matches internal-infra hostname pattern ${pattern} — must not appear in a public repo.`,
        });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// #981/#982 deny-by-default: node:fs and process.env.
// ---------------------------------------------------------------------------

// Covers static import/require AND dynamic `await import("node:fs")` — the
// generic `checkImports` deliberately skips `node:` specifiers (this rule
// owns them instead), so this must be the ONLY place that catches every
// import FORM, static or dynamic.
const FS_IMPORT_RE = /(?:from\s+|require\(\s*|import\(\s*)["'](node:)?fs(\/promises)?["']/;

function checkFsAndEnvBans(pkg, relFiles) {
  const findings = [];
  for (const rel of relFiles) {
    const key = `${pkg.name}:${rel}`;
    const text = stripComments(readFileSync(join(pkg.__dir, rel), "utf8"));
    if (FS_IMPORT_RE.test(text) && !NODE_FS_ALLOWLIST.has(key)) {
      findings.push({
        rule: "fs-ban.direct-filesystem-access",
        file: rel,
        detail: 'imports "node:fs"/"fs" — extension source must not perform direct filesystem logging/IO; use ctx.logger.capture (or the relevant host port) instead (cinatra#981).',
      });
    }
    if (/\bprocess\.env\b/.test(text) && !PROCESS_ENV_ALLOWLIST.has(key)) {
      findings.push({
        rule: "env-ban.direct-process-env-access",
        file: rel,
        detail: "reads process.env directly — the manifest-declared env-override mapping on the settings/secrets ports is the only channel (cinatra#982).",
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// cinatra#3821 — the core/extension border, connector side.
//
// A connector gives an agent its connection and its tools. It never creates an
// artifact, never claims an artifact type, never declares a produced type and
// never makes the application create an artifact on its behalf.
//   class 4 (manifest): `border.connector-declares-produces` (cinatra.produces
//     in package.json, or metadata.cinatra.produces in cinatra/oas.json) and
//     `border.connector-claims-artifact` (a cinatra.artifact block: objectTypes
//     is a claimed object type, ui a registered artifact display).
//   class 4 (manifest, cinatra#4529): `border.connector-requests-artifact-writing-port`
//     (cinatra.requestedHostPorts names a port of ARTIFACT_WRITING_HOST_PORTS,
//     derived from the SDK; the host grants a port only when the manifest
//     requests it, so a connector without the request cannot call it).
//   class 5 (source): `border.connector-creates-artifact`, one finding per
//     (file, road) whose comment-stripped text names a road of
//     ARTIFACT_CREATING_ROADS (derived from the SDK) as a whole token. Findings
//     on CONNECTOR_ARTIFACT_BORDER_FLOOR go to `known`; a floor entry of the
//     package with no matching finding is `border.connector-floor-stale`: the
//     SINGLE-PACKAGE run (`--package`) answers it with a NOTE that names the
//     entry (the connector's cure must be able to pass while the application's
//     pinned floor still holds it), and the FLEET reading over the materialized
//     tree (connector-artifact-border-fleet.test.mjs) FAILS on it, so the
//     application drops the entry in the change that moves its pin.
//   class 5 (source, cinatra#4529): `border.connector-writes-object`, one
//     finding per use of the objects provider's `saveObject` (the provider the
//     host serves as OBJECTS_INTEGRATION_ROAD) in a package whose source names
//     that provider. The road is no member of ARTIFACT_CREATING_ROADS: a
//     connector may name it to register an object type or a sync adapter. Uses
//     up to the number CONNECTOR_OBJECT_WRITE_FLOOR records for the file go to
//     `known`; a recorded number above the live one is stale, as above.
//     A call written as `<value>.addGraphitiEpisodeForObject(...)` or with `?.`,
//     not on `this` or `super`, is a finding of the same rule and is never
//     recorded. NEXT STAGE for this method: the name in quotes, the method cast,
//     assigned or destructured.
// All run for `cinatra.kind === "connector"` only.
//
// WHAT THESE RULES CANNOT SEE: a road id assembled at run time or passed in a
// variable; a road reached through another package the connector depends on;
// a creating road the application adds without declaring it in
// ARTIFACT_CREATING_ROADS; `saveObject` spelled at run time; and a writing port the SDK adds without declaring it
// in ARTIFACT_WRITING_HOST_PORTS.
// ---------------------------------------------------------------------------

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function inScopeSourceFiles(pkgDir, pkg) {
  const allFiles = walkAllFiles(pkgDir).map((f) => relative(pkgDir, f));
  return scopedFiles(allFiles, pkg).filter(isSourceFile);
}

/**
 * Class 5 — the connector's source, with the floor. `relFiles` defaults to the
 * package's in-scope source files (the published scope every other source rule
 * reads). Returns `{ findings, floored, stale }`: `findings` are the failing
 * `border.connector-creates-artifact` and `border.connector-writes-object`
 * findings outside the floors, `floored` the
 * ones on the floor (each carries its `floorKey`), and `stale` one
 * `border.connector-floor-stale` entry (with its `floorKey`) per floor entry of
 * this package that no finding matches. All three are empty for a package of
 * any other kind. The single-package run (`runConformanceGate`) answers a
 * `stale` entry with a note (`borderNotes`), never a failure; the fleet reading
 * over the materialized tree, which calls this function directly, fails on it.
 */
export function checkConnectorArtifactBorder(pkgDir, pkg, rules, relFiles) {
  const out = { findings: [], floored: [], stale: [] };
  if (pkg?.cinatra?.kind !== "connector") return out;
  const files = relFiles ?? inScopeSourceFiles(pkgDir, pkg);
  const roads = rules.artifactCreatingRoads;
  const boundary = "A-Za-z0-9_\\-:/@";
  const matchers = roads.map((road) => ({
    road,
    re: new RegExp(`(?<![${boundary}])${escapeRegExp(road)}(?![${boundary}])`),
  }));
  const seenKeys = new Set();
  const sources = [];
  for (const rel of files) {
    let raw;
    let text;
    try {
      raw = readFileSync(join(pkgDir, rel), "utf8");
      text = stripComments(raw);
    } catch {
      continue;
    }
    sources.push({ rel, raw, text });
    for (const { road, re } of matchers) {
      const m = re.exec(text);
      if (!m) continue;
      const line = text.slice(0, m.index).split("\n").length;
      const floorKey = `${pkg.name}:${rel}:${road}`;
      const finding = {
        rule: "border.connector-creates-artifact",
        file: rel,
        detail: `names the road "${road}" (first at line ${line}), by which the application creates an artifact — a connector gives an agent its connection and its tools and never makes the application create an artifact on its behalf.`,
      };
      if (Object.prototype.hasOwnProperty.call(CONNECTOR_ARTIFACT_BORDER_FLOOR, floorKey)) {
        seenKeys.add(floorKey);
        out.floored.push({ ...finding, floorKey, detail: `${finding.detail} Floored: ${CONNECTOR_ARTIFACT_BORDER_FLOOR[floorKey]}.` });
      } else {
        out.findings.push(finding);
      }
    }
  }
  const prefix = `${pkg.name}:`;
  for (const key of Object.keys(CONNECTOR_ARTIFACT_BORDER_FLOOR)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    out.stale.push({
      rule: "border.connector-floor-stale",
      file: key.slice(prefix.length).split(":")[0],
      floorKey: key,
      detail: `the floor entry "${key}" matches no finding — remove it from CONNECTOR_ARTIFACT_BORDER_FLOOR (the floor only shrinks).`,
    });
  }
  addObjectWrites(pkg, sources, out);
  return out;
}

/** cinatra#4529: the object writes of a connector through the objects provider, added to `out`. */
function addObjectWrites(pkg, sources, out) {
  const live = new Map();
  if (sources.some(({ text }) => namesObjectsProvider(text))) {
    for (const { rel, raw } of sources) live.set(rel, objectWriteLines(rel, raw, `${pkg.name}: ${rel}`));
  }
  for (const [rel, lines] of live) {
    const floorKey = `${pkg.name}:${rel}`;
    const recorded = Object.prototype.hasOwnProperty.call(CONNECTOR_OBJECT_WRITE_FLOOR, floorKey) ? CONNECTOR_OBJECT_WRITE_FLOOR[floorKey] : 0;
    lines.forEach((line, i) => {
      const finding = {
        rule: "border.connector-writes-object",
        file: rel,
        detail: `writes an object through "${OBJECTS_INTEGRATION_ROAD}" (saveObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced. Registering an object type or a sync adapter there is no write.`,
      };
      if (i < recorded) out.floored.push({ ...finding, floorKey, detail: `${finding.detail} Recorded in CONNECTOR_OBJECT_WRITE_FLOOR.` });
      else out.findings.push(finding);
    });
  }
  for (const { rel, raw } of sources) {
    if (!live.has(rel)) continue;
    for (const line of episodeWriteLines(rel, raw, `${pkg.name}: ${rel}`)) {
      out.findings.push({
        rule: "border.connector-writes-object",
        file: rel,
        detail: `writes a text into the knowledge graph through "${OBJECTS_INTEGRATION_ROAD}" (addGraphitiEpisodeForObject at line ${line}) — a connector gives an agent its connection and its tools; the agent's own step stores what it produced.`,
      });
    }
  }
  for (const [floorKey, recorded] of Object.entries(CONNECTOR_OBJECT_WRITE_FLOOR)) {
    if (!floorKey.startsWith(`${pkg.name}:`)) continue;
    const file = floorKey.slice(pkg.name.length + 1);
    const count = live.get(file)?.length ?? 0;
    if (count >= recorded) continue;
    out.stale.push({
      rule: "border.connector-floor-stale",
      file,
      floorKey,
      detail: `CONNECTOR_OBJECT_WRITE_FLOOR records ${recorded} object write(s) for "${floorKey}" and the file has ${count} — lower or remove the entry (the list only shrinks).`,
    });
  }
}

// ---------------------------------------------------------------------------
// cinatra#3867 — the floor of the known older findings of connectors
// (CONNECTOR_KNOWN_FINDINGS_FLOOR, the node:fs and process.env bans).
//
// TWO RUNS, TWO ANSWERS FOR A LINE WITH NO FINDING:
//   - the SINGLE-PACKAGE run (`--package`, the reusable workflow in the
//     connector's own repository, at a PINNED commit of the application) reads
//     only the lines of its own package. A line of that package with no finding
//     is a NOTE ("cured here"), never a failure: the cure's own pull request
//     must be able to pass while the pinned list still holds the line.
//   - the FLEET run over the materialized tree
//     (`checkKnownFindingsFloorOverTree`, the root unit tier of the
//     application) FAILS on such a line, and on a floored package that is not
//     materialized: there the list's owner drops the line in the same change.
// ---------------------------------------------------------------------------

const KNOWN_FINDINGS_FLOOR_RULES = new Set(["fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access"]);

/**
 * Route a package's findings through the floor. Returns `{ findings, floored,
 * cured }`: `findings` are the ones the floor does not hold, `floored` the ones
 * it holds (each with its `floorKey`), `cured` one note per line of THIS
 * package that no finding matches. Lines of other packages are not read. A
 * package of any other kind than connector gets no floor.
 */
export function applyConnectorKnownFindingsFloor(pkg, findings) {
  const out = { findings: [], floored: [], cured: [] };
  if (pkg?.cinatra?.kind !== "connector") {
    out.findings = [...findings];
    return out;
  }
  const seenKeys = new Set();
  for (const f of findings) {
    const floorKey = `${pkg.name}:${f.file}:${f.rule}`;
    const hard = f.severity !== "advisory" && f.severity !== "info";
    if (hard && KNOWN_FINDINGS_FLOOR_RULES.has(f.rule) && Object.prototype.hasOwnProperty.call(CONNECTOR_KNOWN_FINDINGS_FLOOR, floorKey)) {
      seenKeys.add(floorKey);
      out.floored.push({ ...f, floorKey, detail: `${f.detail} Floored: ${CONNECTOR_KNOWN_FINDINGS_FLOOR[floorKey]}.` });
    } else {
      out.findings.push(f);
    }
  }
  const prefix = `${pkg.name}:`;
  for (const key of Object.keys(CONNECTOR_KNOWN_FINDINGS_FLOOR)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    const rest = key.slice(prefix.length);
    const cut = rest.lastIndexOf(":");
    out.cured.push({
      rule: "floor.connector-known-finding-cured",
      file: rest.slice(0, cut),
      floorKey: key,
      detail: `cured here; the application's list drops the line "${key}" at its next pin (CONNECTOR_KNOWN_FINDINGS_FLOOR only shrinks).`,
    });
  }
  return out;
}

/**
 * The FLEET run: every package directory of the materialized tree whose
 * package has a line on the floor is run through the gate; a line no finding
 * matches is `floor.connector-known-finding-stale`, and a floored package that
 * is not among `packageDirs` is `unmaterialized` (a line never proven). Returns
 * `{ checked, stale, unmaterialized, infra }`.
 */
export function checkKnownFindingsFloorOverTree(packageDirs, { sdkRoot = DEFAULT_SDK_ROOT } = {}) {
  const floorPackages = new Set(Object.keys(CONNECTOR_KNOWN_FINDINGS_FLOOR).map((k) => k.slice(0, k.indexOf(":", 1))));
  const out = { checked: [], stale: [], unmaterialized: [], infra: [] };
  const seen = new Set();
  for (const dir of packageDirs) {
    const pkg = readPackageJson(dir);
    if (!pkg || !floorPackages.has(pkg.name)) continue;
    seen.add(pkg.name);
    const result = runConformanceGate({ packageDir: dir, sdkRoot });
    if (result.infra) {
      out.infra.push(`${pkg.name}: ${result.message}`);
      continue;
    }
    out.checked.push(pkg.name);
    for (const note of result.notes) {
      out.stale.push({
        rule: "floor.connector-known-finding-stale",
        file: note.file,
        floorKey: note.floorKey,
        detail: `the floor line "${note.floorKey}" matches no finding in the materialized tree — remove it from CONNECTOR_KNOWN_FINDINGS_FLOOR (the floor only shrinks).`,
      });
    }
  }
  for (const name of floorPackages) if (!seen.has(name)) out.unmaterialized.push(name);
  return out;
}

// ---------------------------------------------------------------------------
// Baseline.
// ---------------------------------------------------------------------------

/** The list, repo-relative; the core workflow whose posture decides whether the list may grow. */
export const BASELINE_REL = "scripts/audit/extension-conformance-known-findings.json";
const SCRIPT_REL = "scripts/extensions/conformance-gate.mjs";
/** A revision to compare the list with, when set; else the pull request's base branch. */
export const BASELINE_BASE_VAR = "CONFORMANCE_BASELINE_BASE";

const ISSUE_REF_RE = /^[a-z0-9][a-z0-9-]*#[1-9][0-9]*$/;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The list text parsed: `{ pkg: { "rule::file": "repo#issue" } }`. Throws on any other shape. */
export function parseBaseline(text) {
  const doc = JSON.parse(text);
  if (!isPlainObject(doc)) throw new Error("the list is not an object");
  const out = Object.create(null);
  for (const [pkg, entries] of Object.entries(doc)) {
    if (!isPlainObject(entries)) throw new Error(`the entry for ${JSON.stringify(pkg)} is not an object of "rule::file": "repo#issue"`);
    out[pkg] = Object.create(null);
    for (const [key, issue] of Object.entries(entries)) {
      if (!key.includes("::")) throw new Error(`${pkg}: the key ${JSON.stringify(key)} is not "rule::file"`);
      if (typeof issue !== "string" || !ISSUE_REF_RE.test(issue)) {
        throw new Error(`${pkg}: the entry ${JSON.stringify(key)} names no issue that removes it (a value like "cinatra#123")`);
      }
      out[pkg][key] = issue;
    }
  }
  return out;
}

/**
 * The packages the list records that are not in `pinnedNames`, sorted. A run
 * reads only the entries of the package it checks, so the entries of a package
 * no longer pinned would let its findings back in unnoticed when it returns;
 * the root suite fails on each such package (cinatra#3828). Not called by a run.
 */
export function knownFindingsOutsidePinned(baseline, pinnedNames) {
  const pinned = new Set(pinnedNames);
  return Object.keys(baseline).filter((pkg) => !pinned.has(pkg)).sort();
}

/** `{ baseline }`, or `{ error }` when the list does not parse. An absent list is empty. */
function loadBaseline() {
  if (!existsSync(BASELINE_PATH)) return { baseline: {} };
  try {
    return { baseline: parseBaseline(readFileSync(BASELINE_PATH, "utf8")) };
  } catch (err) {
    return { error: `${BASELINE_REL} is not a readable list: ${err?.message ?? err}` };
  }
}

/**
 * The key of a finding in the known-findings list: `rule::file`, and
 * `rule::file::item` when the rule names the crossing inside the file
 * (cinatra#5424), so that a recorded crossing never covers another one.
 */
export function findingKey(f) {
  return f.item === undefined ? `${f.rule}::${f.file}` : `${f.rule}::${f.file}::${f.item}`;
}

function partitionAgainstBaseline(pkgName, findings, baseline, strict) {
  const advisory = findings.filter((f) => f.severity === "advisory" || f.severity === "info");
  const hard = findings.filter((f) => !advisory.includes(f));
  const recorded = Object.prototype.hasOwnProperty.call(baseline, pkgName) ? baseline[pkgName] : {};
  const blocking = [];
  const known = [];
  const matched = new Set();
  for (const f of hard) {
    const key = findingKey(f);
    if (!strict && Object.prototype.hasOwnProperty.call(recorded, key)) {
      matched.add(key);
      known.push({ ...f, detail: `${f.detail} Recorded; removed by ${recorded[key]}.` });
    } else {
      blocking.push(f);
    }
  }
  if (!strict) {
    for (const key of Object.keys(recorded)) {
      if (matched.has(key)) continue;
      blocking.push({
        rule: "baseline.recorded-finding-gone",
        file: key.slice(key.indexOf("::") + 2).split("::")[0],
        detail: `the list ${BASELINE_REL} records "${key}" (${recorded[key]}) for this package, but the package no longer has that finding: remove the entry from the list (the list only shrinks).`,
      });
    }
  }
  return { blocking, known, advisory };
}

/** The entries of `head` the `base` list does not hold, as `<pkg>: <key>` lines. */
export function baselineGrowth(base, head) {
  const lines = [];
  for (const pkg of Object.keys(head).sort()) {
    const had = Object.prototype.hasOwnProperty.call(base, pkg) ? base[pkg] : {};
    for (const key of Object.keys(head[pkg]).sort()) {
      if (!Object.prototype.hasOwnProperty.call(had, key)) lines.push(`${pkg}: ${key} (the base does not hold it)`);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// The split of a shared key (cinatra#5424), admitted by crossing identity against the BASE reader, never assumed.
// Before cinatra#5424 the agent rule's crossings of one package shared the key
// `rule::file`; now each has `rule::file::item`. A head entry `rule::file::item`
// that the base list does not hold is admitted only when all of these hold:
//   - the base list holds `rule::file` for the same package;
//   - the lock files that pin the extension packages are the same at the base
//     and the head, so the pinned manifests are the same;
//   - the package's pinned manifest is on disk (`extensions/<scope>/<dir>`, as
//     CI's clone-back puts it);
//   - the BASE's own copy of the manifest rules (read from git at the base),
//     run over that manifest, reports findings of that rule and file, all
//     under the shared key, each mapped to its crossing by `baseCrossingOf`
//     (the identity the base finding's message names); the head's rules
//     report the same crossings as items, as an EQUAL multiset; the entry's
//     item is one of them.
// So an item is admitted only when it is a crossing the base reader found
// under the shared key: a crossing added with a new pin, or one that only a new
// reading of the head finds (also in place of another one), admits nothing. Anything that cannot be read proves
// nothing (the entry stays growth). Once the base holds no shared key that the
// head itemizes, nothing is admitted. The proof reads the agent rule and the
// setup page exports rule (manifest) and the UI imports rule (the package's
// regular files on disk, with the head's TypeScript parser given to the base's
// reader); a split of any other rule is growth.
// LIMIT: the base finding carries no item; its identity is read from the
// message the base's rule writes (four forms, see `baseCrossingOf`). A base
// whose wording differs maps to null and admits nothing; a base reader written
// to name one crossing while reading another is deliberate evasion, not read.
// ---------------------------------------------------------------------------

/** The lock files that pin the extension packages. */
export const PIN_LOCK_FILES = Object.freeze(["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]);
// Where the rules file of a commit lies: in the package folder, or, at a commit
// from before the move, at the old path.
const MANIFEST_RULES_RELS = Object.freeze(["packages/extensions/check/src/conformance-rules.mjs", "scripts/extensions/lib/conformance-rules.mjs"]);

/** The rules file at the base `ref`, as `readFileAtBase` answers, with the path it was read from. */
function rulesFileAtBase(repoRoot, ref, readFileAtBase) {
  const [moved, old] = MANIFEST_RULES_RELS;
  const first = readFileAtBase(repoRoot, ref, moved);
  return first.ok ? { ...first, rel: moved } : { ...readFileAtBase(repoRoot, ref, old), rel: old };
}

/**
 * The module `rel` of the base `ref` and every module it names by a relative path, as a map of the
 * repository path to the text. Throws when a file cannot be read.
 */
function readModulesAtBase({ repoRoot, ref, rel, readFileAtBase }) {
  const wanted = [rel];
  const modules = new Map();
  while (wanted.length > 0) {
    const next = wanted.pop();
    if (modules.has(next)) continue;
    const read = next.startsWith("../") ? { ok: false } : readFileAtBase(repoRoot, ref, next);
    if (!read.ok) throw new Error(read.reason ?? `cannot read ${next} at the base "${ref}"`);
    modules.set(next, read.text);
    for (const specifier of moduleSpecifiers(next, read.text)) {
      if (specifier.startsWith(".")) wanted.push(posix.join(posix.dirname(next), specifier));
    }
  }
  return modules;
}

/** Writes the modules of the base (`readModulesAtBase`) into `dir` at their repository paths. */
function writeModules(dir, modules) {
  for (const [rel, text] of modules) {
    const to = join(dir, ...rel.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
  }
}

// A JSON string literal, as `JSON.stringify` writes one into a finding's message.
const JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
const BASE_CROSSING_FORMS = Object.freeze({
  "roles.host-run-code-declared-in-agent": [
    [new RegExp(`declares the tool (${JSON_STRING})(?: \\(module |: )`), (m) => `cinatra.tools[${m[1]}]`],
    [/declares cinatra\.serverEntry /, () => "cinatra.serverEntry"],
    [new RegExp(`declares a renderer component for the renderer (${JSON_STRING}): `), (m) => `cinatra.fieldRenderers[${m[1]}]`],
    [/declares cinatra\.views: /, () => "cinatra.views"],
  ],
  // cinatra#5424, stage 2.
  "roles.setup-page-export-outside-connector": [
    [new RegExp(`declares the setup page export (exports\\[${JSON_STRING}\\]); `), (m) => m[1]],
    [/^package\.json `exports`.*, a form not read yet \(never a pass\)/, () => "exports"],
  ],
  "roles.ui-import-in-agent-skill-or-workflow": [[new RegExp(`imports or re-exports the UI package (${JSON_STRING}) \\(`), (m) => `imports[${m[1]}]`]],
});

/**
 * The crossing a finding of the BASE's rule names, as the head's item, or null.
 * The base finding carries `rule`, `file` and `detail` only; its identity is in
 * the detail, in the forms its rule writes:
 *   - the agent rule: the tool's declared name as a JSON string, the field
 *     `cinatra.serverEntry`, the renderer's declared id as a JSON string, the
 *     field `cinatra.views`;
 *   - the setup page exports rule: `exports[<the subpath as a JSON string>]`,
 *     or the form not read yet (`exports`, the package's only finding then);
 *   - the UI imports rule: the specifier as a JSON string (the file is the
 *     finding's own `file`).
 * The JSON string is the same text the head's item holds, so the mapping is one
 * to one. A finding of another rule, or in any other wording (an entry without
 * a name or id, a value that is not an array, a changed message), maps to null
 * and proves nothing.
 */
export function baseCrossingOf(f) {
  if (typeof f?.detail !== "string" || !Object.prototype.hasOwnProperty.call(BASE_CROSSING_FORMS, f?.rule)) return null;
  const hits = BASE_CROSSING_FORMS[f.rule].map(([re, to]) => {
    const m = re.exec(f.detail);
    return m ? to(m) : null;
  }).filter((x) => x !== null);
  return hits.length === 1 ? hits[0] : null;
}

const sameMultiset = (a, b) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/**
 * The head entries that split a shared base key, admitted by crossing IDENTITY,
 * as `{ pkg, key }`. Per package and shared key `rule::file` the base list
 * holds: the base reader's findings of that rule and file (all under the shared
 * key) are mapped to crossings by `baseCrossingOf`, the head reader's findings
 * give their items; only when the two multisets are EQUAL as wholes (and no
 * base finding maps to null) are the package's head keys `rule::file::item`
 * admitted, each whose item is in that multiset. Any difference (an addition,
 * a removal, a substitution) admits nothing for that package.
 * `manifestOf(pkg)` gives the pinned manifest or null; `baseRead` / `headRead`
 * run the base's and the head's manifest rules over it.
 */
export function provenSplitKeys({ base, head, locksEqual, manifestOf, baseRead, headRead }) {
  const admitted = [];
  if (locksEqual !== true) return admitted;
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  for (const pkg of Object.keys(head).sort()) {
    const had = has(base, pkg) ? base[pkg] : {};
    const bySharedKey = new Map();
    for (const key of Object.keys(head[pkg]).sort()) {
      if (has(had, key)) continue;
      const parts = key.split("::");
      if (parts.length < 3) continue;
      const shared = `${parts[0]}::${parts[1]}`;
      if (!has(had, shared)) continue;
      if (!bySharedKey.has(shared)) bySharedKey.set(shared, []);
      bySharedKey.get(shared).push({ key, item: parts.slice(2).join("::") });
    }
    for (const [shared, keys] of bySharedKey) {
      const [rule, file] = shared.split("::");
      let baseItems;
      let headItems;
      try {
        const manifest = manifestOf(pkg);
        if (!manifest) continue;
        const same = (f) => f.rule === rule && f.file === file;
        const atBase = baseRead(manifest).filter(same);
        if (atBase.length === 0 || atBase.some((f) => findingKey(f) !== shared)) continue;
        baseItems = atBase.map(baseCrossingOf);
        headItems = headRead(manifest).filter(same).map((f) => f.item);
      } catch {
        continue;
      }
      if (baseItems.includes(null) || headItems.includes(undefined)) continue;
      if (!sameMultiset(baseItems, headItems)) continue;
      for (const { key, item } of keys) if (headItems.includes(item)) admitted.push({ pkg, key });
    }
  }
  return admitted;
}

/**
 * Return the head entries whose rule id appears nowhere in single or double
 * quotes in the base rules text or its imports, as `{ pkg, key }`.
 * Nothing is admitted when the lock files differ or the base's rules cannot be
 * read.
 */
export function newRuleKeys({ base, head, locksEqual, baseRulesText }) {
  if (locksEqual !== true) return [];
  const texts = typeof baseRulesText === "string" ? [baseRulesText] : baseRulesText;
  if (!Array.isArray(texts) || !texts.every((text) => typeof text === "string")) return [];
  const out = [];
  for (const pkg of Object.keys(head).sort()) {
    const had = Object.prototype.hasOwnProperty.call(base, pkg) ? base[pkg] : {};
    for (const key of Object.keys(head[pkg]).sort()) {
      const rule = key.split("::")[0];
      // The exact rule id as a string literal of the base's rules: a rule whose id merely begins
      // like another rule's (`roles.ui-import-in-agent` beside `roles.ui-import-in-agent-skill-or-workflow`) is new.
      if (
        !Object.prototype.hasOwnProperty.call(had, key) &&
        rule.startsWith("roles.") &&
        !texts.some((text) => text.includes(`"${rule}"`) || text.includes(`'${rule}'`))
      ) out.push({ pkg, key });
    }
  }
  return out;
}

/** The texts of the rules file of the base and of the files it imports; null when one cannot be read. */
function ruleTextsAtBase(repoRoot, ref, readFileAtBase) {
  const rulesAtBase = rulesFileAtBase(repoRoot, ref, readFileAtBase);
  if (!rulesAtBase.ok) return null;
  try {
    const modules = readModulesAtBase({ repoRoot, ref, rel: rulesAtBase.rel, readFileAtBase });
    return [...modules.values()];
  } catch {
    return null;
  }
}

/** True when both lock files hold the same text at the base `ref` and at the head. */
function pinLocksEqual(repoRoot, ref, readFileAtBase) {
  return PIN_LOCK_FILES.every((p) => {
    const atBase = readFileAtBase(repoRoot, ref, p);
    const atHead = join(repoRoot, p);
    return atBase.ok && existsSync(atHead) && readFileSync(atHead, "utf8") === atBase.text;
  });
}

/** The pinned manifests on disk, by package name: `extensions/<scope>/<dir>/package.json`. */
function pinnedManifests(repoRoot) {
  const out = new Map();
  const root = join(repoRoot, "extensions");
  if (!existsSync(root)) return out;
  for (const scope of readdirSync(root)) {
    const scopeDir = join(root, scope);
    if (!statSync(scopeDir).isDirectory()) continue;
    for (const dir of readdirSync(scopeDir)) {
      const file = join(scopeDir, dir, "package.json");
      if (!existsSync(file)) continue;
      try {
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        if (typeof pkg?.name === "string") out.set(pkg.name, { manifest: pkg, dir: join(scopeDir, dir) });
      } catch {
        // an unreadable manifest proves nothing
      }
    }
  }
  return out;
}

/** The proven splits and any error loading the base rules. */
async function proveSplitsAtBase({ repoRoot, ref, base, head }) {
  const { readFileAtBase } = await import("../audit/lib/floor-base-guard.mjs");
  const locksEqual = pinLocksEqual(repoRoot, ref, readFileAtBase);
  if (!locksEqual) return { proven: [] };
  const rulesAtBase = rulesFileAtBase(repoRoot, ref, readFileAtBase);
  if (!rulesAtBase.ok) return { proven: [], reason: rulesAtBase.reason };
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "conformance-base-rules-"));
  try {
    let baseRules;
    try {
      const modules = readModulesAtBase({ repoRoot, ref, rel: rulesAtBase.rel, readFileAtBase });
      writeModules(tmp, modules);
      baseRules = await import(pathToFileURL(join(tmp, ...rulesAtBase.rel.split("/"))).href);
    } catch (err) {
      const reason = String(err?.message ?? err).replaceAll(pathToFileURL(tmp).href + "/", "").replaceAll(tmp + sep, "");
      return { proven: [], reason };
    }
    if (typeof baseRules.checkAgentKindRoles !== "function") return { proven: [] };
    // The base copy lives outside the tree and cannot resolve the TypeScript parser itself: it is
    // given the head's (the same pinned package). A base without the reader reads nothing for it.
    if (typeof baseRules.loadTypeScriptParser === "function") baseRules.loadTypeScriptParser(() => loadTypeScriptParser());
    const packages = pinnedManifests(repoRoot);
    // Each reader runs ITS OWN rules over the same input: the pinned manifest, and for the UI
    // imports rule the package's regular files on disk (`uiImportFiles`, as core's run reads them).
    const readWith = (rules) => (info) => {
      const files = uiImportFiles(info.dir);
      return [
        ...rules.checkAgentKindRoles(info.manifest),
        ...(typeof rules.setupPageExportFindings === "function" ? rules.setupPageExportFindings(info.manifest) : []),
        ...(typeof rules.uiImportFindings === "function" && typeof rules.loadTypeScriptParser === "function"
          ? rules.uiImportFindings(info.manifest, files, (rel) => readFileSync(join(info.dir, rel), "utf8"))
          : []),
      ];
    };
    const proven = provenSplitKeys({
      base,
      head,
      locksEqual,
      manifestOf: (pkg) => packages.get(pkg) ?? null,
      baseRead: readWith(baseRules),
      headRead: readWith({ checkAgentKindRoles, setupPageExportFindings, uiImportFindings, loadTypeScriptParser }),
    });
    return { proven };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The committed list against the base branch's copy (lib/floor-base-guard.mjs),
 * for core's own repository only: the guard is loaded here, not at the top,
 * because the reusable workflow's sparse checkout does not hold it. A base
 * without the list, whose copy of this script is absent or does not name the
 * list, is the introducing change; a base whose script names the list but
 * lacks it fails closed.
 */
export async function checkBaselineAgainstBase({ repoRoot = DEFAULT_SDK_ROOT, env = process.env, headList } = {}) {
  const { compareFloorWithBase, readFileAtBase } = await import("../audit/lib/floor-base-guard.mjs");
  const gate = "extension-conformance-gate";
  const result = compareFloorWithBase({
    gate,
    envVar: BASELINE_BASE_VAR,
    floorPath: BASELINE_REL,
    headFloor: headList ?? parseBaseline(readFileSync(join(repoRoot, BASELINE_REL), "utf8")),
    parse: (text) => parseBaseline(text),
    grown: baselineGrowth,
    repoRoot,
    env,
  });
  if (result.status === "grew" && result.ref && result.baseFloor) {
    const head = headList ?? parseBaseline(readFileSync(join(repoRoot, BASELINE_REL), "utf8"));
    const { proven, reason } = await proveSplitsAtBase({ repoRoot, ref: result.ref, base: result.baseFloor, head });
    const notices = [];
    if (reason !== undefined) notices.push(`[${gate}] NOTICE — the split proof could not load the base rules, so no split is admitted: ${reason}`);
    const seeded = newRuleKeys({
      base: result.baseFloor,
      head,
      locksEqual: pinLocksEqual(repoRoot, result.ref, readFileAtBase),
      baseRulesText: ruleTextsAtBase(repoRoot, result.ref, readFileAtBase),
    });
    if (proven.length + seeded.length > 0) {
      const admitted = new Set([...proven, ...seeded].map(({ pkg, key }) => `${pkg}: ${key} (the base does not hold it)`));
      const growth = result.growth.filter((g) => !admitted.has(g));
      notices.push(...proven.map(({ pkg, key }) => `[${gate}] NOTICE — ${pkg}: ${key} splits the base entry of its rule and file; the base's reader names the same crossings of this package (cinatra#5424).`));
      notices.push(...seeded.map(({ pkg, key }) => `[${gate}] NOTICE — ${pkg}: ${key} is recorded with its new rule; the base does not know the rule (cinatra#3828).`));
      if (growth.length === 0) {
        return { ...result, status: "held", ok: true, growth, lines: [`[${gate}] floor base guard: ${BASELINE_REL} does not grow against the base "${result.ref}".`, ...notices] };
      }
      return { ...result, growth, lines: [result.lines[0], ...growth.map((g) => `  + ${g}`), ...notices] };
    }
    result.lines.push(...notices);
  }
  if (result.status === "unreadable" && result.ref && !readFileAtBase(repoRoot, result.ref, BASELINE_REL).ok) {
    const scriptAtBase = readFileAtBase(repoRoot, result.ref, SCRIPT_REL);
    const introducing = scriptAtBase.ok ? !scriptAtBase.text.includes(BASELINE_REL) : /is not on the base/.test(scriptAtBase.reason);
    if (introducing) {
      return { ok: true, lines: [`[${gate}] the base "${result.ref}" holds neither the list ${BASELINE_REL} nor a script that names it: the introducing change; nothing to compare.`] };
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { json: false, strict: false, sdkRoot: DEFAULT_SDK_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--package") args.package = argv[++i];
    else if (a === "--sdk-root") args.sdkRoot = resolve(argv[++i]);
    else if (a === "--json") args.json = true;
    else if (a === "--strict") args.strict = true;
    else if (a === "--list-against-base") args.listAgainstBase = true;
  }
  return args;
}

export function runConformanceGate({ packageDir, sdkRoot, strict = false, baseline: givenBaseline }) {
  const rules = loadLiveRules(sdkRoot);
  if (!rules.ok) {
    return {
      infra: true,
      message: rules.missing?.length
        ? `rule derivation failed: missing source file(s): ${rules.missing.join(", ")}`
        : `rule derivation failed: could not extract ${rules.derivationFailed} from its live source.`,
    };
  }
  const pkg = readPackageJson(packageDir);
  if (!pkg) {
    return { infra: true, message: `unreadable/missing package.json under ${packageDir}` };
  }
  pkg.__dir = packageDir;
  const allFiles = walkAllFiles(packageDir).map((f) => relative(packageDir, f));
  // Every check below runs over the PUBLISHED-PACKAGE scope (package.json
  // `files`, or src/+cinatra/ by default) — a repo's dev-only tooling
  // (eslint.config.mjs, tools/, root-level test configs) is real content but
  // outside the extension→host boundary this gate polices. See `isInScope`.
  const inScope = scopedFiles(allFiles, pkg);
  const inScopeSource = inScope.filter(isSourceFile);
  // Hygiene additionally covers the always-published root README/LICENSE
  // even when a narrow `files` allowlist would otherwise exclude them.
  const hygieneScope = [...new Set([...inScope, "README.md", "package.json"].filter((f) => existsSync(join(packageDir, f))))];
  // cinatra#5331: every regular file of the package tree (`uiImportFiles`), read
  // by the UI imports rule, the sharing panels rule and the setup page files rule.
  let regularFiles;
  try {
    regularFiles = uiImportFiles(packageDir);
  } catch (err) {
    if (err instanceof ScannerError) return { infra: true, message: err.message };
    throw err;
  }

  const findings = [
    ...checkImports(packageDir, pkg, rules, inScopeSource),
    ...checkManifest(packageDir, pkg, rules),
    ...checkCtxPorts(packageDir, rules, pkg),
    ...checkPacklist(packageDir, pkg),
    ...checkHygiene(packageDir, hygieneScope),
    ...checkFsAndEnvBans(pkg, inScopeSource),
    // cinatra#3828: the kind role rules, over this package's manifest and its
    // files (`setupPageRuleFiles`): every regular file of the tree, as core
    // reads every file of the pinned commit, and every published regular file
    // (npm's own list, `resolvePacklist`; if `npm pack` fails, `checkPacklist`
    // reports that once and the heuristic list is read instead). Symlinks are
    // not read: whether the product takes one depends on its target.
    ...checkKindRoles(
      pkg,
      setupPageRuleFiles(
        packageDir,
        regularFiles,
        (resolvePacklist(packageDir).files ?? inScope).filter((rel) => {
          try {
            return lstatSync(join(packageDir, rel)).isFile();
          } catch {
            return false;
          }
        }),
      ),
    ),
    // cinatra#3828, second step: the agent role rule (an agent declares no
    // host-run code in its manifest). It reads the manifest only.
    ...checkAgentKindRoles(pkg),
    // cinatra#3828: the manifest names a known kind (without a `cinatra` block `manifest.missing` stands).
    ...(pkg.cinatra && typeof pkg.cinatra === "object" ? extensionKindFindings(pkg) : []),
    // cinatra#3828: the root README.md by the README contract.
    ...readmeFindings(pkg, (rel) => readFileSync(join(packageDir, rel), "utf8")),
  ];
  // cinatra#5331: the UI imports role rule reads the files core's own reader
  // reads: every regular file of the package tree (core reads every entry of
  // the pinned commit), `dist/` and `build/` included, not only what is
  // published (`uiImportFiles`). Links are not read. A missing parser or a
  // file that does not parse is an error of the check (exit 2), never a pass.
  // cinatra#3968: the rule that a package of any kind does not import the
  // sharing panels reads the same files, for the fixed specifiers
  // SHARING_PANELS_SPECIFIERS.
  try {
    const readText = (rel) => readFileSync(join(packageDir, rel), "utf8");
    // A definition behind a linked folder makes the package an agent for this rule too (cinatra#3828).
    const linkedDefinition = AGENT_DEFINITION_PATHS.filter((p) => !regularFiles.includes(p) && existsSync(join(packageDir, p)));
    findings.push(...uiImportFindings(pkg, [...regularFiles, ...linkedDefinition], readText));
    const published = resolvePacklist(packageDir).files ?? inScope;
    const packed = new Set(published);
    const connectorFiles = regularFiles.filter((rel) => rel.startsWith("src/") || packed.has(rel));
    findings.push(...connectorWorkFindings(pkg, connectorFiles, readText));
    // cinatra#3828: what the install or the loader refuses in any package (the manifest's
    // dependencies, ports, server entry, setup form, artifact descriptor; a host peer at run time).
    findings.push(...checkManifestShape(pkg, regularFiles, rules), ...hostPeerValueImportFindings(pkg, regularFiles, readText));
    findings.push(...sharingPanelsImportFindings(pkg, regularFiles, readText, SHARING_PANELS_SPECIFIERS));
    // cinatra#3828: five more role rules (extension tool steps, UI dependencies, HITL
    // declarations outside an agent, design primitive copies, screen files of a skill or workflow).
    findings.push(...checkMoreRoleRules(pkg, regularFiles, readText));
    // cinatra#3828: an agent ships no program file, declared or not.
    findings.push(...programFileInAgentFindings(pkg, agentShippedFiles(packageDir, published)));
  } catch (err) {
    if (err instanceof ScannerError) return { infra: true, message: err.message };
    throw err;
  }
  // cinatra#3821 class 5: floored findings are reported as known (strict fails them).
  // A floor entry of this package with no finding is a note here, never a
  // failure (also under strict); the fleet reading fails it.
  let border;
  try {
    border = checkConnectorArtifactBorder(packageDir, pkg, rules, inScopeSource);
  } catch (err) {
    if (err instanceof ScannerError) return { infra: true, message: err.message };
    throw err;
  }
  findings.push(...border.findings);
  const borderNotes = border.stale.map((s) => ({
    rule: s.rule,
    file: s.file,
    floorKey: s.floorKey,
    detail: `no use here; the application's floor drops the entry "${s.floorKey}" at its next pin of this connector (the floor only shrinks).`,
  }));

  // cinatra#3867: the known older findings of connectors on their floor go to
  // known (strict fails them); a line of this package with no finding is a
  // note here, never a failure (the fleet run fails it).
  const olderFloor = applyConnectorKnownFindingsFloor(pkg, findings);

  // cinatra#3828: a test passes its own list; the command line reads the file.
  const loaded = givenBaseline ? { baseline: givenBaseline } : loadBaseline();
  if (loaded.error) return { infra: true, message: loaded.error };
  const { blocking, known, advisory } = partitionAgainstBaseline(pkg.name, olderFloor.findings, loaded.baseline, strict);
  for (const f of border.floored) (strict ? blocking : known).push({ rule: f.rule, file: f.file, detail: f.detail });
  for (const f of olderFloor.floored) (strict ? blocking : known).push({ rule: f.rule, file: f.file, detail: f.detail });

  return {
    infra: false,
    checkerVersion: CONFORMANCE_GATE_VERSION,
    packageName: pkg.name,
    kind: pkg.cinatra?.kind ?? null,
    blocking,
    known,
    advisory,
    notes: olderFloor.cured,
    borderNotes,
    conform: blocking.length === 0,
  };
}

function printHumanReport(result) {
  console.log(`[conformance-gate v${CONFORMANCE_GATE_VERSION}] ${result.packageName} (kind=${result.kind ?? "unknown"})`);
  for (const f of result.blocking) {
    console.log(`  FAIL  [${f.rule}] ${f.file}: ${f.detail}`);
  }
  for (const f of result.known) {
    console.log(`  KNOWN [${f.rule}] ${f.file}: ${f.detail} (baselined)`);
  }
  for (const f of result.advisory) {
    console.log(`  WARN  [${f.rule}] ${f.file}: ${f.detail}`);
  }
  for (const f of result.notes ?? []) {
    console.log(`  NOTE  [${f.rule}] ${f.file}: ${f.detail}`);
  }
  for (const f of result.borderNotes ?? []) {
    console.log(`  NOTE  [${f.rule}] ${f.file}: ${f.detail}`);
  }
  if (result.conform) console.log("  conform");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.listAgainstBase) {
    let result;
    try {
      result = await checkBaselineAgainstBase();
    } catch (err) {
      console.error(`::error::extension-conformance-gate: ${BASELINE_REL} is not a readable list: ${err?.message ?? err}`);
      process.exit(2);
    }
    for (const line of result.lines) (result.ok ? console.log : console.error)(line);
    process.exit(result.ok ? 0 : 1);
  }
  if (!args.package) {
    console.error("usage: node conformance-gate.mjs --package <dir> [--sdk-root <dir>] [--json] [--strict] | --list-against-base");
    process.exit(2);
  }
  const packageDir = resolve(args.package);
  if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) {
    console.error(`::error::extension-conformance-gate: package dir does not exist: ${packageDir}`);
    process.exit(2);
  }

  const result = runConformanceGate({ packageDir, sdkRoot: args.sdkRoot, strict: args.strict });
  if (result.infra) {
    console.error(`::error::extension-conformance-gate: ${result.message}`);
    process.exit(2);
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHumanReport(result);
  }
  process.exit(result.conform ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
