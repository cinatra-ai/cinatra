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

import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadLiveRules,
  isSdkAbiRangeAdmitted,
  CTX_NON_PORT_KEYS,
  NODE_FS_ALLOWLIST,
  PROCESS_ENV_ALLOWLIST,
  PRIVATE_ORG_REPO_SLUGS,
  INTERNAL_HOSTNAME_PATTERNS,
  CONNECTOR_ARTIFACT_BORDER_FLOOR,
  CONNECTOR_KNOWN_FINDINGS_FLOOR,
  checkKindRoles,
  SETUP_PAGE_FILES,
  setupPageExportFindings,
  loadTypeScriptParser,
  checkAgentKindRoles,
  extensionKindFindings,
  uiImportFindings,
  AGENT_HOST_READ_DIRS,
  programFileInAgentFindings,
  AGENT_DEFINITION_PATHS,
  checkMoreRoleRules,
  sharingPanelsImportFindings,
  SHARING_PANELS_SPECIFIERS,
  checkManifestShape,
  hostPeerValueImportFindings,
  ScannerError,
  connectorConnectionDeclarationOf,
  connectorConnectionProblems,
} from "./lib/conformance-rules.mjs";
import { stripComments } from "../audit/lib/strip-comments.mjs";
// The assistant validator the dedicated assistant check and ci-validate-agents use
// (a mirror of the product's assistant schema). The reusable workflow's sparse
// checkout fetches this file, so the import resolves in an extension repository.
import {
  ASSISTANT_EXECUTOR_EXCLUSION_MESSAGE,
  hasAssistantBlock,
  hasConnectorExecutorBlock,
  validateAssistantConfig,
} from "../audit/connector-access-config-gate.mjs";

export const CONFORMANCE_GATE_VERSION = "0.1.0";

const __dirname = dirname(fileURLToPath(import.meta.url));
// scripts/extensions/ -> repo root, two levels up.
const DEFAULT_SDK_ROOT = resolve(__dirname, "..", "..");
const BASELINE_PATH = resolve(__dirname, "..", "audit", "extension-conformance-known-findings.json");

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"];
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

// The published-package scope: package.json's own `files` allowlist (npm's
// authoritative "what ships" declaration), or a sane default when absent.
// This is the boundary EVERY check below runs against — a repo's dev-only
// tooling (eslint.config.mjs, tools/, a root vitest config) is real content
// but outside the extension→host boundary #979 polices; the actual shipped
// runtime tree is what the manifest generator, the install pipeline, and
// npm's own `pack` all agree on.
const DEFAULT_SCOPE_DIRS = ["src", "cinatra"];

function isInScope(relPath, filesField) {
  const entries = Array.isArray(filesField) && filesField.length > 0 ? filesField : DEFAULT_SCOPE_DIRS;
  // npm's `files` glob entries tolerate a trailing slash on a directory
  // entry ("src/__tests__/" === "src/__tests__") — strip it before matching,
  // or a trailing-slash negation silently fails to exclude anything (found
  // live on drupal-mcp-connector/wordpress-mcp-connector's "!src/__tests__/"
  // during this checker's own fleet spot-check).
  const norm = (e) => e.replace(/\/+$/, "");
  const positive = entries.filter((e) => !e.startsWith("!")).map(norm);
  const negative = entries.filter((e) => e.startsWith("!")).map((e) => norm(e.slice(1)));
  const matches = (pattern) => relPath === pattern || relPath.startsWith(`${pattern}/`);
  if (!positive.some(matches)) return false;
  if (negative.some(matches)) return false;
  return true;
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
// 2. Manifest, per kind.
// ---------------------------------------------------------------------------

function checkManifest(pkgDir, pkg, rules) {
  const findings = [];
  const cinatra = pkg.cinatra;
  if (!cinatra || typeof cinatra !== "object") {
    findings.push({ rule: "manifest.missing", file: "package.json", detail: "no cinatra manifest block." });
    return findings;
  }
  const kind = cinatra.kind;

  // sdkAbiRange: any kind that DECLARES one must have it parse under the
  // supported forms register.ts's rangeBounds() accepts — a MIRROR (not an
  // import: register.ts's parser is a TS function, not a data literal, so it
  // cannot be regex-derived the way the Set/array constants above are) of
  // `packages/sdk-extensions/src/register.ts` rangeBounds(). Drift here can
  // only produce a false CI signal, never a security gap — register.ts
  // itself stays the fail-closed install-time authority regardless.
  if (typeof cinatra.sdkAbiRange === "string" && cinatra.sdkAbiRange.trim() !== "" && cinatra.sdkAbiRange.trim() !== "*") {
    const RANGE_RE = /^(\^|~|>=|=)?\s*\d+(\.(\d+|[xX*]))?(\.(\d+|[xX*]))?$/;
    if (!RANGE_RE.test(cinatra.sdkAbiRange.trim())) {
      findings.push({
        rule: "manifest.sdk-abi-range-malformed",
        file: "package.json",
        detail: `cinatra.sdkAbiRange "${cinatra.sdkAbiRange}" does not parse under a supported range form (bare/^/~/>= + major[.minor[.patch]]) — this fails CLOSED at install, not just here.`,
      });
    }
  }

  if (kind === "artifact") {
    const extraneous = Object.keys(cinatra).filter((k) => !rules.artifactAllowedCinatraKeys.has(k));
    if (extraneous.length > 0) {
      findings.push({
        rule: "manifest.artifact-extraneous-keys",
        file: "package.json",
        detail: `artifact extensions may only declare cinatra.{${[...rules.artifactAllowedCinatraKeys].join(",")}}; unexpected key(s): ${extraneous.join(", ")}.`,
      });
    }
    // #979 addendum: absent sdkAbiRange is unpinned→allowed everywhere EXCEPT
    // for the artifact kind, which must not declare it at all (mirrors
    // ARTIFACT_ALLOWED_CINATRA_KEYS — sdkAbiRange isn't even in that set, so
    // this is really the same rule, called out because the #978 fleet audit
    // got exactly this wrong).
    if ("sdkAbiRange" in cinatra) {
      findings.push({
        rule: "manifest.artifact-sdk-abi-range-present",
        file: "package.json",
        detail: "artifact-kind extensions must not declare cinatra.sdkAbiRange (metadata-only kind; absent is the only conformant state).",
      });
    }
    // cinatra.artifact.ui (cinatra#1621): the versioned renderer block. NESTED
    // (cinatra.artifact.ui.sdkAbiRange), so it is NOT the top-level
    // artifact-sdkAbiRange ban above — that stays. Derived, fail-closed checks.
    findings.push(...checkArtifactUi(pkgDir, pkg, rules));
  } else if (kind === "connector") {
    findings.push(...checkConnectorAccessConfig(pkgDir, rules));
    findings.push(...checkWebhooksDeclaration(pkg));
    // The fields a connector declares about its tools and its connection
    // (cinatra#5317): the one rule the manifest generator and the install road
    // use, with the same sentence.
    for (const detail of connectorConnectionProblems(connectorConnectionDeclarationOf(kind, cinatra), pkg.name)) {
      findings.push({ rule: "manifest.connector-connection-fields", file: "package.json", detail });
    }
    // cinatra#3821 class 4: a connector declares no produced type, claims no
    // artifact type and registers no artifact display.
    findings.push(...checkConnectorManifestBorder(pkgDir, pkg));
    if (!("sdkAbiRange" in cinatra)) {
      findings.push({
        rule: "manifest.connector-sdk-abi-range-advisory",
        file: "package.json",
        severity: "advisory",
        detail: 'connector extensions SHOULD declare cinatra.sdkAbiRange (recommend "^2" or a >=2.2 floor) for minimum-minor port refinement + a green compat badge. Not required — advisory only.',
      });
    }
  } else if (kind === "agent") {
    findings.push(...checkAgentManifest(pkgDir, pkg));
  }
  // kind === "workflow" | "skill": metadata-only, no rule (#979 addendum).

  // cinatra.views chat renderable-view providers (cinatra#1626, S9): CROSS-KIND
  // (the carrier kinds are extendable), so this runs regardless of kind —
  // fail-closed on a malformed block, exactly as the host path degrades it.
  findings.push(...checkChatViews(pkgDir, pkg, rules));

  // cinatra.llmProvider LLM-provider declaration (cinatra#1712, S1 AC1):
  // OPTIONAL (no connector declares it yet — AC6 is a later cross-repo wave),
  // so an absent block yields zero findings; a present block validates
  // fail-closed against the leaf. Cross-kind for the same reason checkChatViews
  // is (the carrier is a connector, but running it regardless is strictly safe).
  findings.push(...checkLlmProvider(pkg, rules));

  // cinatra.logo self-declared card glyph (cinatra#2469): CROSS-KIND by the
  // maintainer decision "every extension kind must be able to self-define
  // cinatra.logo". Absent → zero findings (the documented default); declared →
  // fail-closed, including the PACKAGING check that no other layer can make.
  findings.push(...checkDeclaredLogo(pkgDir, pkg));

  return findings;
}

// ---------------------------------------------------------------------------
// cinatra.logo — the self-declared card glyph (cinatra#2469, follow-up to
// #1482/#2467).
//
// SCOPE, stated precisely (codex round-8): this gate polices the DECLARATION and
// its PACKAGING. For the declaration it mirrors `resolveDeclaredLogo`'s rules
// rule-for-rule — trimmed `.svg` suffix test, RAW path resolution, lexical AND
// realpath containment — because an extension repo's own CI runs this checker
// with no host generator to lean on and must reach the same verdict on the same
// manifest.
//
// It deliberately does NOT reproduce the CONTENT half: the SVG sanitizer verdict
// and the inline size budget stay solely with `resolveDeclaredLogo`, which is
// the only producer of the data URI anything renders. So this gate is a
// NECESSARY, not sufficient, condition — a logo that passes here can still be
// rejected at manifest generation on content grounds, which is the correct
// direction for the asymmetry (the gate never green-lights something the
// generator would then render unsafely).
//
// The `files`-scope check has NO counterpart anywhere else, and it is the one
// this gate uniquely can make (codex round-7). A package with
// `files: ["src","cinatra"]` that declares `cinatra.logo: "./logo.svg"` is
// perfectly resolvable ON DISK — the generator is happy, the file exists — but
// `npm pack` obeys `files`, so the published tarball carries the POINTER and not
// the ASSET. Every consumer then resolves nothing and silently falls back to the
// generic kind emblem: the dangling-logo state, arriving through packaging
// rather than through a bad path. Mirrors the existing
// `manifest.artifact-ui-entry-out-of-scope` / `manifest.chat-views-entry-out-of-scope`
// rules, which police exactly this boundary for their own declared entries.
// ---------------------------------------------------------------------------
function checkDeclaredLogo(pkgDir, pkg) {
  const findings = [];
  const file = "package.json";
  const raw = pkg?.cinatra?.logo;
  // ABSENT (missing or explicit null) is the documented default — byte-mirroring
  // resolveDeclaredLogo, which returns no error for exactly those two.
  if (raw === undefined || raw === null) return findings;

  if (typeof raw !== "string" || raw.trim().length === 0) {
    findings.push({
      rule: "manifest.logo-malformed",
      file,
      detail: `cinatra.logo must be a non-empty package-relative ".svg" path (got ${
        typeof raw === "string" ? "an empty/blank string" : typeof raw
      }).`,
    });
    return findings;
  }
  // Suffix tested on the TRIMMED value, path resolved RAW — the split
  // resolveDeclaredLogo documents explicitly (trimming before resolve would
  // silently START resolving `" ./logo.svg "`, which must stay a failure).
  if (!raw.trim().toLowerCase().endsWith(".svg")) {
    findings.push({
      rule: "manifest.logo-not-svg",
      file,
      detail: `cinatra.logo "${raw}" is not a ".svg" path — the host inlines a sanitized SVG, no other format is read.`,
    });
    return findings;
  }

  const pkgRoot = resolve(pkgDir);
  const abs = resolve(pkgRoot, raw);
  // `sep`, not a hardcoded "/" — the same containment idiom `resolveDeclaredLogo`
  // uses. A hardcoded separator rejects every valid NESTED logo on Windows
  // (codex round-9).
  if (abs !== pkgRoot && !abs.startsWith(pkgRoot + sep)) {
    findings.push({
      rule: "manifest.logo-escapes-package",
      file,
      detail: `cinatra.logo "${raw}" escapes the package directory.`,
    });
    return findings;
  }

  // npm reports package-relative POSIX paths with no leading "./" — fold the
  // platform separator to match that form exactly.
  const rel = relative(pkgRoot, abs).split(sep).join("/");
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    findings.push({
      rule: "manifest.logo-unresolved",
      file,
      detail: `cinatra.logo "${raw}" does not resolve to a readable file inside the package.`,
    });
    return findings;
  }
  // Realpath containment — `existsSync`/`statSync` FOLLOW symlinks, so the
  // lexical check above cannot see a symlinked PARENT directory pointing out of
  // the package. resolveDeclaredLogo performs the same second pass.
  try {
    const realRoot = realpathSync(pkgRoot);
    if (!realpathSync(abs).startsWith(realRoot + sep)) {
      findings.push({
        rule: "manifest.logo-escapes-package",
        file,
        detail: `cinatra.logo "${raw}" resolves (through a symlink) outside the package directory.`,
      });
      return findings;
    }
  } catch {
    findings.push({
      rule: "manifest.logo-unresolved",
      file,
      detail: `cinatra.logo "${raw}" does not resolve to a readable file inside the package.`,
    });
    return findings;
  }

  // SHIPMENT — proved against npm's OWN packlist, not a `files` heuristic
  // (codex round-8). `isInScope` models only the `files` array; npm additionally
  // applies root AND NESTED `.npmignore` files, its built-in ignores, and full
  // glob semantics. `files:["assets"]` + `assets/.npmignore` containing `*.svg`
  // passes the heuristic and ships NO logo — the dangling state, straight
  // through the release path. The heuristic survives only as a FLOOR for the
  // case where the dry run could not be performed at all (reported separately
  // and once, by `checkPacklist`), so an infra failure degrades to the weaker
  // check instead of to a silent pass.
  const { files: packed } = resolvePacklist(pkgDir);
  const ships = packed === null ? isInScope(rel, pkg.files) : packed.includes(rel);
  if (!ships) {
    findings.push({
      rule: "manifest.logo-out-of-scope",
      file,
      detail:
        `cinatra.logo "${raw}" resolves on disk but does NOT ship in the published package` +
        `${packed === null ? ' (per the "files" allowlist; `npm pack --dry-run` was unavailable)' : " (per `npm pack --dry-run`)"}` +
        ` — every consumer would install the declaration WITHOUT the asset and fall back to the generic kind ` +
        `emblem. Add "${rel}" to package.json "files" and make sure no .npmignore excludes it.`,
    });
  }
  return findings;
}

// cinatra#1621 — the versioned `cinatra.artifact.ui` renderer block, FAIL-CLOSED
// at the publish/conformance gate (the boot path degrades-with-diagnostic on the
// SAME shape). Every rule DERIVES from the live leaf source (the slot enum, the
// ui ABI version, the generated sdkAbiRange — loaded in `loadLiveRules`), never
// a re-listed literal. Mirrors the leaf's `parseArtifactUi`/`isContainedEntryPath`
// as regex/JS (the checker runs on bare `node`, no TS toolchain).
const ARTIFACT_UI_ALLOWED_KEYS = new Set(["abiVersion", "sdkAbiRange", "renderers", "registryItems"]);
const ARTIFACT_UI_RENDERER_ALLOWED_KEYS = new Set(["entry", "propsApiVersion", "representations"]);
// cinatra#1623 (S5): the presentational-only registryItems DECLARATION keys.
const ARTIFACT_UI_REGISTRY_ITEM_ALLOWED_KEYS = new Set(["name", "entry", "type", "description"]);
// Mirror of REGISTRY_COMPONENT_NAME_RE (leaf artifact-contract.ts) — a one-line
// grammar hand-mirrored as JS (like `isUiEntryContained` mirrors the leaf's
// `isContainedEntryPath`). Drift here can only produce a false CI signal, never
// a security gap; the leaf schema stays the runtime authority.
const REGISTRY_COMPONENT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// cinatra.views (cinatra#1626, S9): the closed v1 entry keys + the viewType
// grammar, hand-mirrored from the leaf `chat-views-contract.ts` (its
// `chatViewEntrySchema`/`CHAT_VIEW_TYPE_RE`) — the checker runs on bare `node`,
// no TS toolchain. The `abiVersion` literal is DERIVED (loadLiveRules), never
// re-listed. Drift here can only produce a false CI signal, never a security
// gap; the leaf schema stays the runtime authority.
const CHAT_VIEW_ENTRY_ALLOWED_KEYS = new Set(["viewType", "entry", "propsApiVersion"]);
const CHAT_VIEW_TYPE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

// cinatra.llmProvider (cinatra#1712, epic #1711 S1 AC1): the closed object-key
// sets at each strict level, hand-mirrored from the leaf `llm-provider-contract.ts`
// (its `LlmProvider*Schema` `.strict()` shapes) — the checker runs on bare
// `node`, no TS toolchain. The abiVersion literal + the provider / capability /
// native_mcp-status / approval VOCABULARIES are DERIVED (loadLiveRules), never
// re-listed. Drift in these structural key sets can only produce a false CI
// signal, never a security gap; the leaf schema stays the runtime authority.
// ABI v2 (cinatra#2093, epic #2086 S6) adds the two setup-time provider-choice
// flags. Kept as a hand-mirror of the leaf's `.strict()` key set, exactly like
// the nested key sets below — only the DATA literals (abi version + the four
// vocabularies) are derived.
const LLM_PROVIDER_ALLOWED_KEYS = new Set([
  "abiVersion",
  "provider",
  "capabilities",
  "models",
  "defaultCapable",
  "wizardEligible",
  // Optional (cinatra#5112): its value is checked against the derived names.
  "skillDeliveryTransport",
]);
const LLM_PROVIDER_NATIVE_MCP_ALLOWED_KEYS = new Set(["status", "transports", "approval"]);
const LLM_PROVIDER_MODELS_ALLOWED_KEYS = new Set(["default", "allowed"]);

function isUiEntryContained(entry) {
  if (typeof entry !== "string" || entry.length === 0) return false;
  if (!entry.startsWith("./")) return false;
  if (entry.includes("\\")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(entry)) return false; // protocol / URL
  const segments = entry.slice(2).split("/");
  return !segments.some((s) => s === "" || s === "." || s === "..");
}

function checkArtifactUi(pkgDir, pkg, rules) {
  const findings = [];
  const file = "package.json";
  const artifact = pkg?.cinatra?.artifact;
  const ui = artifact && typeof artifact === "object" ? artifact.ui : undefined;
  if (ui === undefined) return findings; // ui is optional
  if (typeof ui !== "object" || ui === null || Array.isArray(ui)) {
    findings.push({
      rule: "manifest.artifact-ui-shape",
      file,
      detail: "cinatra.artifact.ui must be an object ({ abiVersion, sdkAbiRange, renderers }).",
    });
    return findings;
  }
  // Reject extra TOP-LEVEL ui keys, matching the leaf schema's `.strict()` (so
  // the gate is never LOOSER than the boot/handler verdict).
  const extraUiKeys = Object.keys(ui).filter((k) => !ARTIFACT_UI_ALLOWED_KEYS.has(k));
  if (extraUiKeys.length > 0) {
    findings.push({
      rule: "manifest.artifact-ui-extraneous-key",
      file,
      detail: `cinatra.artifact.ui may only declare { abiVersion, sdkAbiRange, renderers }; unexpected key(s): ${extraUiKeys.join(", ")}.`,
    });
  }
  if (ui.abiVersion !== rules.artifactUiAbiVersion) {
    findings.push({
      rule: "manifest.artifact-ui-abi-version",
      file,
      detail: `cinatra.artifact.ui.abiVersion must be exactly ${rules.artifactUiAbiVersion} (got ${JSON.stringify(ui.abiVersion)}).`,
    });
  }
  // cinatra#5131: the host only checks that the declared range ADMITS the
  // present SDK ABI (`isSdkAbiRangeSatisfied`), so a minor step of the ABI must
  // not turn every package into a finding. Same semantics as the host; a
  // missing / empty / non-string value is a finding too (schema: min(1)).
  const declaredRange = ui.sdkAbiRange;
  if (
    typeof declaredRange !== "string" ||
    declaredRange.trim() === "" ||
    !isSdkAbiRangeAdmitted(rules.sdkAbiVersion, declaredRange)
  ) {
    findings.push({
      rule: "manifest.artifact-ui-sdk-abi-range",
      file,
      detail: `cinatra.artifact.ui.sdkAbiRange ${JSON.stringify(declaredRange)} does not admit the SDK ABI ${rules.sdkAbiVersion} (a missing value, a range form the host does not accept, or a range that excludes this ABI; for example "${rules.artifactUiSdkAbiRange}").`,
    });
  }
  const renderers = ui.renderers;
  const registryItems = ui.registryItems;
  // cinatra#1623 (S5): `renderers` is now OPTIONAL — a ui block may declare
  // renderers, registryItems, or both, but at least one non-empty (mirrors the
  // leaf's at-least-one-of refinement).
  if (renderers === undefined && registryItems === undefined) {
    findings.push({
      rule: "manifest.artifact-ui-empty",
      file,
      detail: `cinatra.artifact.ui must declare at least one of \`renderers\` (a non-empty v1 slot map over {${[...rules.artifactUiSlots].join(", ")}}) or \`registryItems\` (a non-empty list).`,
    });
    return findings;
  }
  const renderersIsValidMap =
    renderers !== undefined &&
    typeof renderers === "object" &&
    renderers !== null &&
    !Array.isArray(renderers) &&
    Object.keys(renderers).length > 0;
  if (renderers !== undefined && !renderersIsValidMap) {
    findings.push({
      rule: "manifest.artifact-ui-renderers-empty",
      file,
      detail: `cinatra.artifact.ui.renderers, when present, must be a NON-EMPTY partial map over the v1 slot enum {${[...rules.artifactUiSlots].join(", ")}}.`,
    });
  }
  if (renderersIsValidMap) {
    findings.push(...checkArtifactUiRenderers(pkgDir, pkg, renderers, rules));
  }
  findings.push(...checkArtifactUiRegistryItems(pkgDir, pkg, registryItems, rules));
  return findings;
}

// THE PACKAGING RULE (cinatra#3025, plan `PLAN: Agents Lifecycle (C)` §4.1
// item 0.8 / §8.5): "every artifact extension declares its display through its
// own `exports`". A renderer entry that is only a deep INTERNAL source path
// (`@vendor/pkg/src/renderers/detail`) cannot be imported by a consumer at all
// unless the host keeps a hand-maintained per-extension path alias alive — "a
// host edit per extension is exactly the coupling the program removes". So the
// display must sit at a declared, literal `exports` subpath, and the host
// imports the bare specifier the package publishes.
//
// SCOPE: artifact-kind packages only (`checkArtifactUi` runs under
// `kind === "artifact"`). The aliases that AGENT extensions use for their form
// field renderers are untouched by this rule, exactly as item 0.8 says — agent
// extensions are deliberately excluded from the workspace and cannot resolve a
// bare specifier.
//
// SELECTION, NOT PRESENCE. Node resolves a subpath to exactly ONE target: the
// first matching key of an ORDERED conditions object, the first valid entry of
// a fallback array. A check that merely asked "does some leaf under this
// subpath name the renderer" would pass
// `{"./renderers/detail": {"default": "./src/index.ts", "types": "./src/detail.tsx"}}`,
// whose bare import resolves to index.ts. So the gate SIMULATES the host's own
// resolution (`selectExportTargets` below) and requires the display to be the
// only thing that resolution can land on, and to be guaranteed to land at all.
//
// AT THE GENERATOR'S KEY. The manifest generator already derives ONE key from
// the renderer entry — the entry minus its source extension — and refuses to
// generate unless a tsconfig alias or that exact `exports` key resolves it. The
// gate checks the SAME key, so a package that passes here still generates once
// item 0.8 deletes the aliases; accepting any other subpath would not.

/** True for an `exports` node that is a CONDITIONS object (`{ import, default }`)
 * rather than a subpath map — Node's own rule: a subpath map's keys all start
 * with ".". An empty object is neither and carries no target. */
function isExportsConditionsObject(node) {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
  const keys = Object.keys(node);
  return keys.length > 0 && !keys.some((k) => k.startsWith("."));
}

/** TypeScript's DECLARATION conditions — `types` and its versioned
 * `types@{selector}` form. They name declarations, never the module a consumer
 * executes, so they take no part in runtime selection. */
function isDeclarationOnlyCondition(key) {
  return key === "types" || key.startsWith("types@");
}

/** Conditions the host's resolution can never take. The generated build map
 * emits `import()` (scripts/extensions/generate-extension-manifest.mjs), and
 * `import` and `require` are mutually exclusive, so a subpath reachable only
 * through `require` is not importable by the host at all. */
function isImportUnreachableCondition(key) {
  return key === "require";
}

/** A stand-in for a target Node would reject outright. It is not a string, so
 * it can never resolve to the display, which is exactly the effect wanted. */
const INVALID_PACKAGE_TARGET = Object.freeze({ invalidPackageTarget: true });

/** Conditions that ALWAYS match an import-side resolution. Node takes the FIRST
 * matching key, so every later key of the same conditions object is
 * unreachable once one of these is reached. */
function isAlwaysMatchedCondition(key) {
  return key === "import" || key === "default";
}

/** Resolve an `exports` target to the package-relative file it names, using the
 * SAME resolution the entry check uses (an extension-less target resolves
 * through the source-extension candidates), or null. */
function resolveExportTargetFile(pkgDir, target) {
  if (typeof target !== "string" || !isUiEntryContained(target)) return null;
  const rel = target.replace(/^\.\//, "");
  if (existsSync(join(pkgDir, rel))) return rel;
  return candidateFile(pkgDir, rel.replace(/\.[^./]+$/, ""));
}

/** Walk an `exports` subpath value the way NODE resolves it, and report:
 *   `targets`    — every target the host could end up selecting;
 *   `guaranteed` — whether selection is certain to land on one of them.
 *
 * Node takes ONE target: the first matching condition key in DECLARATION ORDER,
 * or the first valid entry of a fallback array. So:
 *  - declaration-only and import-unreachable conditions are skipped outright;
 *  - reaching an always-matched condition (`import`, `default`) whose value
 *    always resolves ENDS the walk — later keys cannot be selected, which is why
 *    `{ "default": <display>, "node": <other> }` is conformant while the reverse
 *    order is not; an always-matched branch that resolves nowhere does NOT end
 *    it, because Node falls through to the next key;
 *  - any other condition (`node`, `browser`, a custom one) MIGHT match, so its
 *    target joins the candidate set and the walk continues;
 *  - a conditions object with no always-matched branch is NOT guaranteed to
 *    resolve at all (a `require`-only or custom-condition-only subpath is not
 *    importable), and a `null` target is a deliberately BLOCKED subpath.
 * Depth-capped: a malformed manifest must produce a finding, never a hang. */
function selectExportTargets(pkgDir, node, depth = 0) {
  if (depth > 8) return { targets: [], guaranteed: false };
  if (node === null) return { targets: [null], guaranteed: false };
  if (typeof node === "string") return { targets: [node], guaranteed: true };
  if (Array.isArray(node)) {
    // A fallback array resolves to the first target Node can USE. Node walks
    // past a malformed entry, a `null` entry, and a branch that yields nothing
    // — but NOT past a well-formed target whose file happens to be missing:
    // that one is selected and the import then fails. Testing existence here
    // would wrongly pass `["./src/missing.tsx", "./src/detail.tsx"]`; skipping
    // nulls is what keeps `[null, "./src/detail.tsx"]` conformant.
    const fallbackTargets = [];
    let fallbackGuaranteed = false;
    for (const entry of node) {
      if (entry === null) continue;
      if (typeof entry === "string" && !isUiEntryContained(entry)) continue;
      const selected = selectExportTargets(pkgDir, entry, depth + 1);
      fallbackTargets.push(...selected.targets);
      if (selected.guaranteed) {
        // This entry always resolves, so nothing after it is reachable.
        fallbackGuaranteed = true;
        break;
      }
      // This entry MIGHT be skipped (a conditions branch that need not match),
      // so a later entry can still be the one selected: keep both in the
      // candidate set and walk on. `[{ node: X }, X]` selects X either way and
      // is conformant; `[{ node: Y }, X]` could select either and is not.
    }
    return { targets: fallbackTargets, guaranteed: fallbackGuaranteed };
  }
  // An invalid package target (a number, a boolean) is not "no target": Node
  // THROWS when it selects one. Carry it so it can never resolve, rather than
  // letting a later branch stand in for it.
  if (typeof node !== "object") return { targets: [node], guaranteed: false };
  if (Object.keys(node).some((k) => /^\d+$/.test(k))) {
    // Node rejects a numeric key in a conditions object as an invalid package
    // configuration and throws — the object publishes nothing, however good its
    // other branches look.
    return { targets: [INVALID_PACKAGE_TARGET], guaranteed: false };
  }
  const targets = [];
  let guaranteed = false;
  for (const [condition, value] of Object.entries(node)) {
    if (isDeclarationOnlyCondition(condition)) continue;
    if (isImportUnreachableCondition(condition)) continue;
    const r = selectExportTargets(pkgDir, value, depth + 1);
    targets.push(...r.targets);
    if (isAlwaysMatchedCondition(condition) && r.guaranteed) {
      // The condition matches AND its value always resolves, so every later key
      // is unreachable. When the value does NOT always resolve — an `import`
      // branch that is itself a `require`-only object, say — Node falls through
      // to the next key, and so does this walk.
      guaranteed = true;
      break;
    }
  }
  return { targets, guaranteed };
}

/** An `exports` key a consumer can actually import: "." or a contained "./…".
 * A key such as ".not-a-subpath" or "./../x" names no importable specifier, so
 * it can never publish the display however it resolves on disk. Kept SEPARATE
 * from the shape classification below, which counts every dot-prefixed key to
 * decide whether the map is a subpath map at all. */
function isImportableSubpathKey(key) {
  return key === "." || isUiEntryContained(key);
}

/** Read the package's `exports` field the way Node does:
 *   "absent"   — no map at all;
 *   "sugar"    — a string / array / conditions object: the "." subpath alone;
 *   "subpaths" — a subpath map (every key starts with ".");
 *   "mixed"    — an object mixing subpath keys with condition keys, which Node
 *                REJECTS outright; the map is unusable and is reported as such
 *                rather than half-read.
 * PATTERN subpaths (any key containing "*") are excluded from the map: the gate
 * must be able to name the exact specifier the host will import, and a pattern
 * makes that specifier a function of the package's internal path — the coupling
 * item 0.8 removes. A pattern is therefore not a declaration OF THIS DISPLAY,
 * however narrow it is. */
function readExportsField(pkgDir, exportsField) {
  if (exportsField === undefined || exportsField === null) {
    return { kind: "absent", map: new Map(), offending: [] };
  }
  if (
    typeof exportsField === "string" ||
    Array.isArray(exportsField) ||
    isExportsConditionsObject(exportsField)
  ) {
    return {
      kind: "sugar",
      map: new Map([[".", selectExportTargets(pkgDir, exportsField)]]),
      offending: [],
    };
  }
  if (typeof exportsField !== "object") {
    return { kind: "absent", map: new Map(), offending: [] };
  }
  const keys = Object.keys(exportsField);
  const dotted = keys.filter((k) => k.startsWith("."));
  if (dotted.length > 0 && dotted.length !== keys.length) {
    return { kind: "mixed", map: new Map(), offending: keys.filter((k) => !k.startsWith(".")) };
  }
  const map = new Map();
  for (const [subpath, node] of Object.entries(exportsField)) {
    if (subpath.includes("*")) continue; // pattern — see above
    if (!isImportableSubpathKey(subpath)) continue; // names no importable specifier
    map.set(subpath, selectExportTargets(pkgDir, node));
  }
  return { kind: "subpaths", map, offending: [] };
}

/** The `exports` key the HOST'S GENERATOR derives for a renderer entry: the
 * entry path minus its source extension. This is not a choice the gate makes —
 * scripts/extensions/generate-extension-manifest.mjs computes exactly this key
 * (`importSubpath` / `exportsKey`) and refuses to generate when neither a
 * tsconfig path alias nor `package.json exports[<key>]` resolves it. The gate
 * is that check's PUBLISH-TIME MIRROR: it refuses at publish what generation
 * would refuse at build, minus the per-extension alias escape hatch item 0.8
 * deletes. Accepting some OTHER subpath would pass a package here that breaks
 * generation the moment its alias goes.
 *
 * `generatorResolvesEntryFile` above mirrors the generator's own, NARROWER entry
 * candidates — the literal path, then `.ts`, then `.tsx`. The gate's general
 * `candidateFile` strips any extension and tries the whole source-extension set,
 * so an entry `./src/detail.js` backed by `src/detail.ts` resolves there and not
 * in the generator; the packaging rule asks the generator's question. */
function generatorResolvesEntryFile(pkgDir, entry) {
  const rel = entry.replace(/^\.\//, "");
  for (const candidate of [rel, `${rel}.ts`, `${rel}.tsx`]) {
    if (existsSync(join(pkgDir, candidate))) return candidate;
  }
  return null;
}

function generatorExportsKeyForEntry(entry) {
  const rel = entry.replace(/^\.\//, "");
  return `./${rel.replace(/\.(ts|tsx)$/, "")}`;
}

/** Whether the package publishes `resolvedRel` AT THE GENERATOR'S KEY. A subpath
 * publishes the display only when its resolution is GUARANTEED to land
 * somewhere, lands on at least one target, and every target it could land on is
 * this module — if two branches disagree, WHICH module draws the artifact is a
 * function of the consumer's condition set, and that is not a declaration. */
function publishesDisplayAtGeneratorKey(pkgDir, exportedSubpaths, entry, resolvedRel) {
  // The generator must be able to resolve the entry FILE at all, by its own
  // candidate list — otherwise generation throws whatever the exports say.
  if (generatorResolvesEntryFile(pkgDir, entry) !== resolvedRel) return null;
  const key = generatorExportsKeyForEntry(entry);
  const selection = exportedSubpaths.get(key);
  if (!selection) return null;
  // POLICY, stated rather than simulated: the display must be reachable under a
  // PORTABLE always-matched condition (`import` or `default`). A branch behind
  // `node` alone would resolve for today's server-only build map and for nobody
  // else, and the same package must draw the artifact for every consumer of
  // that map.
  if (!selection.guaranteed) return null;
  if (selection.targets.length === 0) return null;
  if (!selection.targets.every((t) => resolveExportTargetFile(pkgDir, t) === resolvedRel)) {
    return null;
  }
  return key;
}

// Per-slot renderer checks (cinatra#1621), extracted so the registryItems
// addition (cinatra#1623) keeps `checkArtifactUi` linear. Only runs when
// `renderers` is a valid non-empty slot map.
function checkArtifactUiRenderers(pkgDir, pkg, renderers, rules) {
  const findings = [];
  const file = "package.json";
  // THE PACKAGING RULE (cinatra#3025, item 0.8): read once per package.
  const exportsInfo = readExportsField(pkgDir, pkg.exports);
  if (exportsInfo.kind === "mixed") {
    findings.push({
      rule: "manifest.artifact-ui-exports-invalid",
      file,
      detail:
        `package.json "exports" mixes subpath keys with condition key(s) [${exportsInfo.offending.join(", ")}] — ` +
        `Node REJECTS such a map outright, so nothing it appears to publish resolves. Declare one shape: a subpath ` +
        `map whose keys all start with "." (conditions go INSIDE a subpath's value).`,
    });
  }
  for (const [slot, renderer] of Object.entries(renderers)) {
    const at = `cinatra.artifact.ui.renderers.${slot}`;
    if (!rules.artifactUiSlots.has(slot)) {
      const reserved = rules.artifactUiReservedSlots.has(slot);
      findings.push({
        rule: "manifest.artifact-ui-unknown-slot",
        file,
        detail: `${slot} is not a v1 renderer slot (v1 = ${[...rules.artifactUiSlots].join(", ")})${reserved ? " — RESERVED for a later wave and rejected in v1" : ""}.`,
      });
      continue;
    }
    if (typeof renderer !== "object" || renderer === null || Array.isArray(renderer)) {
      findings.push({
        rule: "manifest.artifact-ui-renderer-shape",
        file,
        detail: `${at} must be an object ({ entry, propsApiVersion[, representations] }).`,
      });
      continue;
    }
    const extra = Object.keys(renderer).filter((k) => !ARTIFACT_UI_RENDERER_ALLOWED_KEYS.has(k));
    if (extra.length > 0) {
      findings.push({
        rule: "manifest.artifact-ui-renderer-ports",
        file,
        detail: `${at} declares disallowed field(s) [${extra.join(", ")}] — v1 renderers request NO host ports and carry only { entry, propsApiVersion, representations? } (a read-only renderer port needs an ABI-major process).`,
      });
    }
    if (typeof renderer.entry !== "string" || !isUiEntryContained(renderer.entry)) {
      findings.push({
        rule: "manifest.artifact-ui-entry-uncontained",
        file,
        detail: `${at}.entry must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL); got ${JSON.stringify(renderer.entry)}.`,
      });
    } else {
      const rel = renderer.entry.replace(/^\.\//, "");
      const resolved = existsSync(join(pkgDir, rel))
        ? rel
        : candidateFile(pkgDir, rel.replace(/\.[^./]+$/, ""));
      if (!resolved) {
        findings.push({
          rule: "manifest.artifact-ui-entry-unresolved",
          file,
          detail: `${at}.entry "${renderer.entry}" does not resolve to a file in the package (must resolve via the package's exports/files).`,
        });
      } else if (!isInScope(resolved, pkg.files)) {
        findings.push({
          rule: "manifest.artifact-ui-entry-out-of-scope",
          file,
          detail: `${at}.entry "${renderer.entry}" resolves outside the published "files" allowlist — it would not ship in the package tarball.`,
        });
      }
      // THE PACKAGING RULE (cinatra#3025, item 0.8). Only asked of an entry
      // that RESOLVED — an unresolved entry already carries its own finding and
      // one defect must not raise two.
      if (
        resolved &&
        exportsInfo.kind !== "mixed" &&
        publishesDisplayAtGeneratorKey(pkgDir, exportsInfo.map, renderer.entry, resolved) === null
      ) {
        if (exportsInfo.kind === "absent") {
          findings.push({
            rule: "manifest.artifact-ui-exports-missing",
            file,
            detail:
              `${at} declares a display but the package declares NO "exports" subpath map — an artifact extension ` +
              `publishes its display through its OWN exports, so a consumer imports ` +
              `"${pkg.name}/${generatorExportsKeyForEntry(renderer.entry).slice(2)}" rather than a deep internal path the ` +
              `host has to keep alive with a per-extension alias. Add ` +
              `"exports": { "${generatorExportsKeyForEntry(renderer.entry)}": "${renderer.entry}" }.`,
          });
        } else {
          findings.push({
            rule: "manifest.artifact-ui-entry-not-exported",
            file,
            detail:
              `${at}.entry "${renderer.entry}" is not published at "${generatorExportsKeyForEntry(renderer.entry)}" — ` +
              `the exact key the manifest generator derives from the entry and demands (literal subpaths declared: ` +
              `${[...exportsInfo.map.keys()].join(", ") || "none"}). A PATTERN subpath ("./*", "./renderers/*") does not ` +
              `count, because the specifier it yields is a function of the package's internal path rather than a ` +
              `declaration of this display; the key's target must resolve to this module under a portable ` +
              `always-matched condition ("import" or "default"), and every branch it could select must be this module. ` +
              `Add "exports": { "${generatorExportsKeyForEntry(renderer.entry)}": "${renderer.entry}" }.`,
          });
        }
      }
    }
    if (
      typeof renderer.propsApiVersion !== "number" ||
      !Number.isInteger(renderer.propsApiVersion) ||
      renderer.propsApiVersion < 1
    ) {
      findings.push({
        rule: "manifest.artifact-ui-props-api-version",
        file,
        detail: `${at}.propsApiVersion must be an integer >= 1 (got ${JSON.stringify(renderer.propsApiVersion)}).`,
      });
    }
    if (renderer.representations !== undefined) {
      const reps = renderer.representations;
      if (
        !Array.isArray(reps) ||
        reps.length === 0 ||
        !reps.every((r) => typeof r === "string" && r.length > 0)
      ) {
        findings.push({
          rule: "manifest.artifact-ui-representations",
          file,
          detail: `${at}.representations, when present, must be a non-empty array of MIME pattern strings.`,
        });
      }
    }
  }
  return findings;
}

// cinatra#1623 (S5) — the presentational-only `registryItems` DECLARATION,
// FAIL-CLOSED at the publish/conformance gate. Mirrors the leaf's
// `artifactUiRegistryItemsSchema` (never LOOSER than the boot/handler verdict):
// each item is { name, entry, type, description } — name a strict-lowercase
// `<component>` token, entry a path-contained subpath that resolves within the
// published `files` scope, type one of the DERIVED item-type enum, description a
// non-empty string; item names are unique within the manifest.
function checkArtifactUiRegistryItems(pkgDir, pkg, registryItems, rules) {
  const findings = [];
  const file = "package.json";
  if (registryItems === undefined) return findings; // optional
  if (!Array.isArray(registryItems) || registryItems.length === 0) {
    findings.push({
      rule: "manifest.artifact-ui-registry-items-shape",
      file,
      detail: "cinatra.artifact.ui.registryItems, when present, must be a NON-EMPTY array of { name, entry, type, description } items.",
    });
    return findings;
  }
  const seenNames = new Set();
  for (const [i, item] of registryItems.entries()) {
    const at = `cinatra.artifact.ui.registryItems[${i}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-shape",
        file,
        detail: `${at} must be an object ({ name, entry, type, description }).`,
      });
      continue;
    }
    const extra = Object.keys(item).filter((k) => !ARTIFACT_UI_REGISTRY_ITEM_ALLOWED_KEYS.has(k));
    if (extra.length > 0) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-extraneous-key",
        file,
        detail: `${at} declares disallowed field(s) [${extra.join(", ")}] — a registry item is presentational-only and carries ONLY { name, entry, type, description } (npm + registry deps are extracted from the item SOURCE by the publish pipeline, never declared here).`,
      });
    }
    if (typeof item.name !== "string" || !REGISTRY_COMPONENT_NAME_RE.test(item.name)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-name",
        file,
        detail: `${at}.name (the \`<component>\` token) must be strict lowercase kebab ([a-z0-9], hyphen-joined); got ${JSON.stringify(item.name)}.`,
      });
    } else if (seenNames.has(item.name)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-duplicate-name",
        file,
        detail: `${at}.name "${item.name}" duplicates an earlier registry item — item names must be unique within the manifest.`,
      });
    } else {
      seenNames.add(item.name);
    }
    if (typeof item.entry !== "string" || !isUiEntryContained(item.entry)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-entry-uncontained",
        file,
        detail: `${at}.entry must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL); got ${JSON.stringify(item.entry)}.`,
      });
    } else {
      const rel = item.entry.replace(/^\.\//, "");
      const resolved = existsSync(join(pkgDir, rel))
        ? rel
        : candidateFile(pkgDir, rel.replace(/\.[^./]+$/, ""));
      if (!resolved) {
        findings.push({
          rule: "manifest.artifact-ui-registry-item-entry-unresolved",
          file,
          detail: `${at}.entry "${item.entry}" does not resolve to a file in the package (must resolve via the package's exports/files).`,
        });
      } else if (!isInScope(resolved, pkg.files)) {
        findings.push({
          rule: "manifest.artifact-ui-registry-item-entry-out-of-scope",
          file,
          detail: `${at}.entry "${item.entry}" resolves outside the published "files" allowlist — it would not ship in the package tarball.`,
        });
      }
    }
    if (typeof item.type !== "string" || !rules.artifactUiRegistryItemTypes.has(item.type)) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-type",
        file,
        detail: `${at}.type must be one of {${[...rules.artifactUiRegistryItemTypes].join(", ")}}; got ${JSON.stringify(item.type)}.`,
      });
    }
    if (typeof item.description !== "string" || item.description.length === 0) {
      findings.push({
        rule: "manifest.artifact-ui-registry-item-description",
        file,
        detail: `${at}.description must be a non-empty string.`,
      });
    }
  }
  return findings;
}

function checkConnectorAccessConfig(pkgDir, rules) {
  const findings = [];
  const configPath = join(pkgDir, "cinatra", "config.json");
  if (!existsSync(configPath)) {
    findings.push({
      rule: "manifest.connector-missing-access-config",
      file: "cinatra/config.json",
      detail: "connector extensions must ship cinatra/config.json with a valid access block.",
    });
    return findings;
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    findings.push({
      rule: "manifest.connector-access-config-invalid-json",
      file: "cinatra/config.json",
      detail: `not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return findings;
  }
  if (raw.formatVersion !== rules.connectorAccessConfigFormatVersion) {
    findings.push({
      rule: "manifest.connector-access-config-format-version",
      file: "cinatra/config.json",
      detail: `formatVersion must be exactly ${rules.connectorAccessConfigFormatVersion} (got ${JSON.stringify(raw.formatVersion)}).`,
    });
  }
  const scope = raw?.access?.scope;
  const hasDefault = scope && scope.default !== undefined;
  const hasOnly = scope && scope.only !== undefined;
  if (hasDefault === hasOnly) {
    findings.push({
      rule: "manifest.connector-access-config-scope-xor",
      file: "cinatra/config.json",
      detail: `access.scope must declare EXACTLY ONE of "default"/"only" (${hasDefault && hasOnly ? "both present" : "neither present"}).`,
    });
  }
  return findings;
}

// cinatra.views chat renderable-view declaration (cinatra#1626, epic #1620
// S9/M4): the top-level provider field, FAIL-CLOSED at the publish/conformance
// gate (the host path degrades an unsupported block to RenderableViewFallback on
// the SAME shape). Cross-kind (the carrier kinds are extendable), so this runs
// for every kind. Rules mirror the leaf `chat-views-contract.ts` schema; the
// abiVersion literal is DERIVED (loadLiveRules), never re-listed — the #979
// addendum principle, exactly as checkArtifactUi does.
function checkChatViews(pkgDir, pkg, rules) {
  const findings = [];
  const file = "package.json";
  const views = pkg?.cinatra?.views;
  if (views === undefined) return findings; // views is optional
  if (typeof views !== "object" || views === null || Array.isArray(views)) {
    findings.push({
      rule: "manifest.chat-views-shape",
      file,
      detail: "cinatra.views must be an object ({ abiVersion, entries: [...] }).",
    });
    return findings;
  }
  // Reject extra TOP-LEVEL keys, matching the leaf schema's `.strict()` (so the
  // gate is never LOOSER than the host/publish verdict).
  const extraKeys = Object.keys(views).filter((k) => k !== "abiVersion" && k !== "entries");
  if (extraKeys.length > 0) {
    findings.push({
      rule: "manifest.chat-views-extraneous-key",
      file,
      detail: `cinatra.views may only declare { abiVersion, entries }; unexpected key(s): ${extraKeys.join(", ")}.`,
    });
  }
  if (views.abiVersion !== rules.chatViewsAbiVersion) {
    findings.push({
      rule: "manifest.chat-views-abi-version",
      file,
      detail: `cinatra.views.abiVersion must be exactly ${rules.chatViewsAbiVersion} (got ${JSON.stringify(views.abiVersion)}).`,
    });
  }
  if (!Array.isArray(views.entries) || views.entries.length === 0) {
    findings.push({
      rule: "manifest.chat-views-empty",
      file,
      detail: "cinatra.views.entries must be a NON-EMPTY array of { viewType, entry, propsApiVersion } entries.",
    });
    return findings;
  }
  const seen = new Set();
  for (const [i, entry] of views.entries.entries()) {
    const at = `cinatra.views.entries[${i}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      findings.push({ rule: "manifest.chat-views-entry-shape", file, detail: `${at} must be an object ({ viewType, entry, propsApiVersion }).` });
      continue;
    }
    const extra = Object.keys(entry).filter((k) => !CHAT_VIEW_ENTRY_ALLOWED_KEYS.has(k));
    if (extra.length > 0) {
      findings.push({ rule: "manifest.chat-views-entry-extraneous-key", file, detail: `${at} may only declare { viewType, entry, propsApiVersion }; unexpected key(s): ${extra.join(", ")}.` });
    }
    if (typeof entry.viewType !== "string" || !CHAT_VIEW_TYPE_RE.test(entry.viewType)) {
      findings.push({ rule: "manifest.chat-views-viewtype", file, detail: `${at}.viewType must be strict lowercase snake_case (e.g. "chart", "content_change_proposal").` });
    } else if (seen.has(entry.viewType)) {
      findings.push({ rule: "manifest.chat-views-duplicate-viewtype", file, detail: `${at}.viewType "${entry.viewType}" duplicates an earlier entry — one effective provider per viewType.` });
    } else {
      seen.add(entry.viewType);
    }
    if (typeof entry.entry !== "string" || !isUiEntryContained(entry.entry)) {
      findings.push({ rule: "manifest.chat-views-entry-path", file, detail: `${at}.entry must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL).` });
    } else {
      // Verify the renderer module actually SHIPS (resolves to a real file
      // within the published `files` allowlist) — mirrors checkArtifactUiRenderers
      // so the gate is as rigorous for a chat-view entry as for an artifact-ui
      // renderer entry (the generated literal import would otherwise fail).
      const rel = entry.entry.replace(/^\.\//, "");
      const resolved = existsSync(join(pkgDir, rel)) ? rel : candidateFile(pkgDir, rel.replace(/\.[^./]+$/, ""));
      if (!resolved) {
        findings.push({ rule: "manifest.chat-views-entry-unresolved", file, detail: `${at}.entry "${entry.entry}" does not resolve to a file in the package (must resolve via the package's exports/files).` });
      } else if (!isInScope(resolved, pkg.files)) {
        findings.push({ rule: "manifest.chat-views-entry-out-of-scope", file, detail: `${at}.entry "${entry.entry}" resolves outside the published "files" allowlist — it would not ship in the package tarball.` });
      }
    }
    if (!Number.isInteger(entry.propsApiVersion) || entry.propsApiVersion < 1) {
      findings.push({ rule: "manifest.chat-views-props-api-version", file, detail: `${at}.propsApiVersion must be an integer >= 1.` });
    }
  }
  return findings;
}

// cinatra.llmProvider LLM-provider declaration (cinatra#1712, epic #1711 S1
// AC1): the top-level provider field an LLM connector (openai/anthropic/gemini)
// ships to declare its OWN capability matrix + model catalog. FAIL-CLOSED at the
// publish/conformance gate (the host path degrades an unsupported block to
// core's build-known catalog on the SAME shape). OPTIONAL: no connector declares
// it yet (the cross-repo connector-block wave is AC6, a later slice), so an
// ABSENT block yields ZERO findings; a PRESENT block must validate against the
// leaf. Rules mirror the leaf `llm-provider-contract.ts` schema (the EXACT
// public mirror of the host `llm-provider-policy.ts` declaration model); every
// DATA literal (abiVersion + the four vocabularies) is DERIVED (loadLiveRules),
// never re-listed — the #979 addendum principle, exactly as checkArtifactUi /
// checkChatViews do. Run cross-kind (returns [] when absent) so it is never
// LOOSER than the leaf/host verdict.
function checkLlmProvider(pkg, rules) {
  const findings = [];
  const file = "package.json";
  const decl = pkg?.cinatra?.llmProvider;
  if (decl === undefined) return findings; // llmProvider is optional
  if (typeof decl !== "object" || decl === null || Array.isArray(decl)) {
    findings.push({
      rule: "manifest.llm-provider-shape",
      file,
      detail:
        "cinatra.llmProvider must be an object ({ abiVersion, provider, capabilities, models, defaultCapable, wizardEligible }).",
    });
    return findings;
  }
  // Reject extra TOP-LEVEL keys, matching the leaf schema's `.strict()` (so the
  // gate is never LOOSER than the host/publish verdict).
  const extraKeys = Object.keys(decl).filter((k) => !LLM_PROVIDER_ALLOWED_KEYS.has(k));
  if (extraKeys.length > 0) {
    findings.push({
      rule: "manifest.llm-provider-extraneous-key",
      file,
      detail: `cinatra.llmProvider may only declare { ${[...LLM_PROVIDER_ALLOWED_KEYS].join(", ")} }; unexpected key(s): ${extraKeys.join(", ")}.`,
    });
  }
  if (decl.abiVersion !== rules.llmProviderAbiVersion) {
    findings.push({
      rule: "manifest.llm-provider-abi-version",
      file,
      detail: `cinatra.llmProvider.abiVersion must be exactly ${rules.llmProviderAbiVersion} (got ${JSON.stringify(decl.abiVersion)}).`,
    });
  }
  // --- ABI v2 flags (cinatra#2093, epic #2086 S6) -------------------------
  // REQUIRED booleans, plus the cross-field subset rule: the setup wizard's
  // only act is committing the stored default, so offering a provider that
  // could never BE the default is incoherent and is rejected here rather than
  // discovered at setup time. FAIL-CLOSED at publish: a connector RELEASE must
  // carry v2 (the host's transitional v1 acceptance is host-side only and is
  // gated by an allowlist that this gate deliberately does not honour).
  for (const flag of ["defaultCapable", "wizardEligible"]) {
    if (typeof decl[flag] !== "boolean") {
      findings.push({
        rule: "manifest.llm-provider-flag-type",
        file,
        detail: `cinatra.llmProvider.${flag} must be a boolean (got ${JSON.stringify(decl[flag])}).`,
      });
    }
  }
  if (decl.wizardEligible === true && decl.defaultCapable !== true) {
    findings.push({
      rule: "manifest.llm-provider-wizard-subset",
      file,
      detail:
        "cinatra.llmProvider.wizardEligible requires defaultCapable: wizard eligibility is a strict subset of default capability (the wizard's only act is committing the stored default).",
    });
  }
  // Optional skill delivery transport (cinatra#5112): when present, one of the
  // names derived from the leaf.
  if (
    decl.skillDeliveryTransport !== undefined &&
    (typeof decl.skillDeliveryTransport !== "string" ||
      !rules.llmSkillDeliveryTransports.has(decl.skillDeliveryTransport))
  ) {
    findings.push({
      rule: "manifest.llm-provider-skill-delivery-transport",
      file,
      detail: `cinatra.llmProvider.skillDeliveryTransport, when present, must be one of ${[...rules.llmSkillDeliveryTransports].join(", ")} (got ${JSON.stringify(decl.skillDeliveryTransport)}).`,
    });
  }
  if (typeof decl.provider !== "string" || !rules.llmProviders.has(decl.provider)) {
    findings.push({
      rule: "manifest.llm-provider-provider",
      file,
      detail: `cinatra.llmProvider.provider must be one of ${[...rules.llmProviders].join(", ")} (got ${JSON.stringify(decl.provider)}).`,
    });
  }

  // capabilities — the closed { function_tools, media_input, native_mcp } shape.
  const caps = decl.capabilities;
  if (typeof caps !== "object" || caps === null || Array.isArray(caps)) {
    findings.push({
      rule: "manifest.llm-provider-capabilities-shape",
      file,
      detail: `cinatra.llmProvider.capabilities must be an object declaring { ${rules.llmCapabilities.join(", ")} }.`,
    });
  } else {
    const capKeys = new Set(Object.keys(caps));
    // Required-and-only: exactly the derived capability vocabulary keys (missing
    // OR extra both fail — the leaf's `.strict()` object with three required
    // fields).
    const missingCaps = rules.llmCapabilities.filter((k) => !capKeys.has(k));
    const extraCaps = [...capKeys].filter((k) => !rules.llmCapabilities.includes(k));
    if (missingCaps.length > 0) {
      findings.push({
        rule: "manifest.llm-provider-capabilities-missing",
        file,
        detail: `cinatra.llmProvider.capabilities is missing required key(s): ${missingCaps.join(", ")}.`,
      });
    }
    if (extraCaps.length > 0) {
      findings.push({
        rule: "manifest.llm-provider-capabilities-extraneous-key",
        file,
        detail: `cinatra.llmProvider.capabilities may only declare { ${rules.llmCapabilities.join(", ")} }; unexpected key(s): ${extraCaps.join(", ")}.`,
      });
    }
    // Every capability EXCEPT the structured `native_mcp` is a plain boolean
    // flag. The boolean-flag key set is DERIVED (llmCapabilities minus the one
    // structured capability), never re-listed — so a future vocabulary addition
    // automatically gets boolean type-validation (the #979 addendum principle;
    // the native_mcp special-case is a SHAPE distinction inherent to the leaf's
    // `LlmProviderCapabilitiesSchema`, not a re-listed data literal).
    const booleanCapKeys = rules.llmCapabilities.filter((k) => k !== "native_mcp");
    for (const flag of booleanCapKeys) {
      if (flag in caps && typeof caps[flag] !== "boolean") {
        findings.push({
          rule: "manifest.llm-provider-capability-flag",
          file,
          detail: `cinatra.llmProvider.capabilities.${flag} must be a boolean (got ${JSON.stringify(caps[flag])}).`,
        });
      }
    }
    // native_mcp — { status (required), transports? (nonempty string[]),
    // approval? } with derived status/approval vocabularies.
    const nm = caps.native_mcp;
    if ("native_mcp" in caps) {
      if (typeof nm !== "object" || nm === null || Array.isArray(nm)) {
        findings.push({
          rule: "manifest.llm-provider-native-mcp-shape",
          file,
          detail: "cinatra.llmProvider.capabilities.native_mcp must be an object ({ status, transports?, approval? }).",
        });
      } else {
        const nmExtra = Object.keys(nm).filter((k) => !LLM_PROVIDER_NATIVE_MCP_ALLOWED_KEYS.has(k));
        if (nmExtra.length > 0) {
          findings.push({
            rule: "manifest.llm-provider-native-mcp-extraneous-key",
            file,
            detail: `cinatra.llmProvider.capabilities.native_mcp may only declare { status, transports, approval }; unexpected key(s): ${nmExtra.join(", ")}.`,
          });
        }
        if (typeof nm.status !== "string" || !rules.nativeMcpStatuses.has(nm.status)) {
          findings.push({
            rule: "manifest.llm-provider-native-mcp-status",
            file,
            detail: `cinatra.llmProvider.capabilities.native_mcp.status must be one of ${[...rules.nativeMcpStatuses].join(", ")} (got ${JSON.stringify(nm.status)}).`,
          });
        }
        if ("transports" in nm) {
          const ts = nm.transports;
          if (!Array.isArray(ts) || ts.length === 0 || !ts.every((t) => typeof t === "string" && t.length > 0)) {
            findings.push({
              rule: "manifest.llm-provider-native-mcp-transports",
              file,
              detail: "cinatra.llmProvider.capabilities.native_mcp.transports, when present, must be a NON-EMPTY array of non-empty strings.",
            });
          }
        }
        if ("approval" in nm && (typeof nm.approval !== "string" || !rules.mcpApprovalModes.has(nm.approval))) {
          findings.push({
            rule: "manifest.llm-provider-native-mcp-approval",
            file,
            detail: `cinatra.llmProvider.capabilities.native_mcp.approval, when present, must be one of ${[...rules.mcpApprovalModes].join(", ")} (got ${JSON.stringify(nm.approval)}).`,
          });
        }
      }
    }
  }

  // models — the closed { default, allowed[] } catalog with the
  // default ∈ allowed cross-field rule.
  const models = decl.models;
  if (typeof models !== "object" || models === null || Array.isArray(models)) {
    findings.push({
      rule: "manifest.llm-provider-models-shape",
      file,
      detail: "cinatra.llmProvider.models must be an object ({ default, allowed: [...] }).",
    });
  } else {
    const modelExtra = Object.keys(models).filter((k) => !LLM_PROVIDER_MODELS_ALLOWED_KEYS.has(k));
    if (modelExtra.length > 0) {
      findings.push({
        rule: "manifest.llm-provider-models-extraneous-key",
        file,
        detail: `cinatra.llmProvider.models may only declare { default, allowed }; unexpected key(s): ${modelExtra.join(", ")}.`,
      });
    }
    const allowed = models.allowed;
    const allowedOk = Array.isArray(allowed) && allowed.length > 0 && allowed.every((m) => typeof m === "string" && m.length > 0);
    if (!allowedOk) {
      findings.push({
        rule: "manifest.llm-provider-models-allowed",
        file,
        detail: "cinatra.llmProvider.models.allowed must be a NON-EMPTY array of non-empty model-id strings.",
      });
    }
    if (typeof models.default !== "string" || models.default.length === 0) {
      findings.push({
        rule: "manifest.llm-provider-models-default",
        file,
        detail: "cinatra.llmProvider.models.default must be a non-empty model-id string.",
      });
    } else if (allowedOk && !allowed.includes(models.default)) {
      // The leaf's `.refine()` cross-field rule — a default the connector does
      // not declare as routable would fall back to a model it never listed.
      findings.push({
        rule: "manifest.llm-provider-models-default-not-allowed",
        file,
        detail: `cinatra.llmProvider.models.default must be a member of models.allowed (default ${JSON.stringify(models.default)} is not in the allowlist).`,
      });
    }
  }

  return findings;
}

// Mirrors `validateWebhooksDeclaration` in generate-extension-manifest.mjs
// (cinatra#340's `cinatra.webhooks` shape: `{ hooks: [{id, handler, factory,
// label?, rejectStatus?, schemaVersion?}] }`) — a connector's ONLY sanctioned
// inbound-hook declaration; a bespoke receiver (a hand-rolled route/handler
// not reachable through this manifest key) is what #979 requirement (2)'s
// "never a bespoke receiver" clause bans.
const WEBHOOK_HOOK_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const WEBHOOK_FACTORY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WEBHOOK_HANDLER_SUBPATH_RE = /^\.\/[A-Za-z0-9._/-]+$/;

function checkWebhooksDeclaration(pkg) {
  const findings = [];
  const decl = pkg?.cinatra?.webhooks;
  if (decl === undefined) return findings;
  if (typeof decl !== "object" || decl === null || Array.isArray(decl)) {
    findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: "cinatra.webhooks must be an object ({ hooks: [...] })." });
    return findings;
  }
  if (!Array.isArray(decl.hooks) || decl.hooks.length === 0) {
    findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: "cinatra.webhooks.hooks must be a non-empty array." });
    return findings;
  }
  const seen = new Set();
  for (const [i, hook] of decl.hooks.entries()) {
    const at = `cinatra.webhooks.hooks[${i}]`;
    if (!hook || typeof hook !== "object") {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at} must be an object.` });
      continue;
    }
    if (typeof hook.id !== "string" || !WEBHOOK_HOOK_ID_RE.test(hook.id)) {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at}.id must be a kebab-case hook id.` });
    } else if (seen.has(hook.id)) {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at}.id: duplicate hook id "${hook.id}".` });
    } else {
      seen.add(hook.id);
    }
    if (typeof hook.handler !== "string" || !WEBHOOK_HANDLER_SUBPATH_RE.test(hook.handler)) {
      findings.push({
        rule: "manifest.webhooks-shape",
        file: "package.json",
        detail: `${at}.handler must be a package-relative subpath (e.g. "./src/webhooks/post").`,
      });
    }
    if (typeof hook.factory !== "string" || !WEBHOOK_FACTORY_RE.test(hook.factory)) {
      findings.push({ rule: "manifest.webhooks-shape", file: "package.json", detail: `${at}.factory must be a non-empty identifier.` });
    }
  }
  return findings;
}

// The definition of an agent extension is cinatra/oas.json, the only file the
// product reads (#4920). The check judges the PUBLISHED files, because that is
// what the product installs: npm's own packlist (`npm pack --dry-run`), or, only
// when the dry run cannot run, the `files` heuristic the logo check uses
// (isInScope: without a `files` list it counts src/ and cinatra/ only, so a root
// agent.json then counts as not published). The dry-run failure itself is
// reported once, by checkPacklist.
//   - A published cinatra/oas.json must parse (the materializer refuses a
//     tarball without it: packages/agents/src/materialize-agent-package.ts; the
//     install compiles it). One in the checkout that is not published is
//     reported as such unless the package is a valid published assistant.
//   - A published old cinatra/agent.json or root agent.json without a published
//     cinatra/oas.json fails with the file to move. An old file that is not
//     published is ignored: the product never sees it.
//   - The other agent form is a config-only assistant: cinatra/config.json with
//     an `assistant` block. The product reads the PUBLISHED cinatra/config.json
//     of every agent package (src/lib/assistant-declaration-host.ts,
//     packages/sdk-extensions/src/assistant-declaration.ts), and so does this
//     check: a published config that cannot be read or parsed is refused (own
//     lines); an assistant block (hasAssistantBlock) gets the product's file and
//     block schema (validateAssistantConfig); an assistant block beside a
//     non-null `access` block is refused (the assistant/executor exclusion,
//     hasConnectorExecutorBlock). A config that is not published is not judged,
//     with one exception: when it parses and declares an assistant block, it
//     fails as unpublished, because its author meant an assistant the product
//     would never see. An unpublished config that does not parse is ignored.
// Not checked here: the platform-scope rule (an assistant installs only at
// platform scope) is a property of the install request, not of the package; the
// install gate (assertAssistantInstallConstraints) enforces it.
const OLD_AGENT_DEFINITIONS = ["cinatra/agent.json", "agent.json"];

// Whether `rel` ships in the published package: npm's packlist, or the `files`
// heuristic when the dry run is unavailable (the same rule as checkDeclaredLogo).
function publishedFiles(pkgDir, pkg) {
  const { files: packed } = resolvePacklist(pkgDir);
  return {
    viaDryRun: packed !== null,
    isPublished: (rel) =>
      packed === null ? existsSync(join(pkgDir, rel)) && isInScope(rel, pkg.files) : packed.includes(rel),
  };
}

const notPublishedHow = (viaDryRun) =>
  viaDryRun ? " (per `npm pack --dry-run`)" : ' (per the "files" allowlist; `npm pack --dry-run` was unavailable)';

function checkAgentManifest(pkgDir, pkg) {
  const published = publishedFiles(pkgDir, pkg);
  const config = checkAgentConfig(pkgDir, pkg, published);
  const oasRel = "cinatra/oas.json";
  if (published.isPublished(oasRel)) {
    try {
      JSON.parse(readFileSync(join(pkgDir, oasRel), "utf8"));
      return config.findings;
    } catch (err) {
      return [
        {
          rule: "manifest.agent-oas-invalid-json",
          file: oasRel,
          detail: `not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
        ...config.findings,
      ];
    }
  }
  const old = OLD_AGENT_DEFINITIONS.filter((rel) => published.isPublished(rel));
  if (old.length > 0) {
    return [
      {
        rule: "manifest.agent-missing-oas",
        file: oasRel,
        detail: `move ${old.join(" and ")} to cinatra/oas.json: the product reads only cinatra/oas.json and does not load ${old.join(" or ")}.`,
      },
      ...config.findings,
    ];
  }
  // A config-only assistant (clean when valid and published), or a config that
  // does not parse: its own findings.
  if (config.assistant || config.findings.length > 0) return config.findings;
  if (existsSync(join(pkgDir, oasRel))) {
    return [
      {
        rule: "manifest.agent-oas-unpublished",
        file: oasRel,
        detail:
          `cinatra/oas.json exists but is not published${notPublishedHow(published.viaDryRun)}; ` +
          `add "cinatra" to package.json "files" and make sure no .npmignore excludes it.`,
      },
    ];
  }
  return [
    {
      rule: "manifest.agent-missing-oas",
      file: oasRel,
      detail: "agent extensions must ship cinatra/oas.json, the agent's one definition file, or declare an assistant in cinatra/config.json.",
    },
  ];
}

// Returns { assistant: whether cinatra/config.json declares an assistant block,
// findings }.
function checkAgentConfig(pkgDir, pkg, published) {
  const rel = "cinatra/config.json";
  const configPath = join(pkgDir, rel);
  if (!existsSync(configPath)) return { assistant: false, findings: [] };
  if (!published.isPublished(rel)) {
    // The product never reads it. Only a parseable assistant declaration counts.
    let unpublished;
    try {
      unpublished = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      return { assistant: false, findings: [] };
    }
    if (!hasAssistantBlock(unpublished)) return { assistant: false, findings: [] };
    return {
      assistant: true,
      findings: [
        {
          rule: "manifest.agent-assistant-config-unpublished",
          file: rel,
          detail:
            `cinatra/config.json declares the assistant but does not ship in the published package${notPublishedHow(published.viaDryRun)}` +
            `; add "cinatra" to package.json "files" and make sure no .npmignore excludes it.`,
        },
      ],
    };
  }
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    return {
      assistant: false,
      findings: [
        {
          rule: "manifest.agent-assistant-config-invalid",
          file: rel,
          detail: `not valid JSON: ${err instanceof Error ? err.message : String(err)} (the product reads this file of every agent package and refuses the install).`,
        },
      ],
    };
  }
  if (!hasAssistantBlock(config)) return { assistant: false, findings: [] };
  const findings = [];
  const errors = validateAssistantConfig(config, pkg.name);
  if (errors.length > 0) {
    findings.push({
      rule: "manifest.agent-assistant-config-invalid",
      file: rel,
      detail: `the assistant declaration is invalid: ${errors.join("; ")}.`,
    });
  }
  if (hasConnectorExecutorBlock(config)) {
    findings.push({ rule: "manifest.agent-assistant-executor-exclusive", file: rel, detail: `cinatra/config.json ${ASSISTANT_EXECUTOR_EXCLUSION_MESSAGE}.` });
  }
  return { assistant: true, findings };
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
function candidateFile(pkgDir, relNoExt) {
  const candidates = [relNoExt, ...SOURCE_EXTENSIONS.map((ext) => `${relNoExt}${ext}`), ...SOURCE_EXTENSIONS.map((ext) => `${relNoExt}/index${ext}`)];
  return candidates.find((c) => isFileAt(pkgDir, c)) ?? null;
}

/** True for a file; a folder of that name is none (reading it would end the whole check). */
function isFileAt(pkgDir, rel) {
  return statSync(join(pkgDir, rel), { throwIfNoEntry: false })?.isFile() ?? false;
}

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

// npm's AUTHORITATIVE "what actually ships" list for a package dir, memoized per
// run (cinatra#2469, codex round-8). `npm pack --dry-run` is the only thing that
// resolves the FULL rule stack — `files`, root and NESTED `.npmignore`, npm's
// built-in ignores, glob semantics, symlink handling — none of which the
// `isInScope` heuristic models. Two checks consume it now (`checkPacklist` and
// `checkDeclaredLogo`), and `npm pack` is the slowest thing this gate does, so
// the result is computed once.
//
// Returns `{ files: string[] }` on success or `{ files: null, error }` — never
// throws. A failure is reported ONCE, by `checkPacklist`
// (`packlist.pack-dry-run-failed`), so consumers degrade without double-flagging
// the same infra problem.
const _packlistCache = new Map();
function resolvePacklist(pkgDir) {
  if (_packlistCache.has(pkgDir)) return _packlistCache.get(pkgDir);
  let result;
  try {
    // --ignore-scripts: never execute lifecycle scripts from a package this
    // checker is merely INSPECTING (see checkPacklist's note).
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: pkgDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const report = JSON.parse(out);
    result = { files: (report[0]?.files ?? []).map((f) => f.path), error: null };
  } catch (err) {
    result = { files: null, error: err instanceof Error ? err.message : String(err) };
  }
  _packlistCache.set(pkgDir, result);
  return result;
}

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
// Both run for `cinatra.kind === "connector"` only.
//
// WHAT THESE RULES CANNOT SEE: a road id assembled at run time or passed in a
// variable; a road reached through another package the connector depends on;
// an object written through the objects port with an artifact type; and a
// creating road the application adds without declaring it in
// ARTIFACT_CREATING_ROADS.
// ---------------------------------------------------------------------------

/** Class 4 — the connector's manifest. Returns findings (empty for any other kind). */
export function checkConnectorManifestBorder(pkgDir, pkg) {
  const findings = [];
  const cinatra = pkg?.cinatra;
  if (!cinatra || typeof cinatra !== "object" || cinatra.kind !== "connector") return findings;

  if ("produces" in cinatra) {
    findings.push({
      rule: "border.connector-declares-produces",
      file: "package.json",
      detail: "a connector declares cinatra.produces — a connector produces no artifact type; the agent extension whose flow creates the artifact declares what it produces.",
    });
  }
  const oasPath = join(pkgDir, "cinatra", "oas.json");
  if (existsSync(oasPath)) {
    let oas = null;
    try {
      oas = JSON.parse(readFileSync(oasPath, "utf8"));
    } catch {
      oas = null; // a file that does not parse adds no finding here
    }
    const meta = oas?.metadata?.cinatra;
    if (meta && typeof meta === "object" && "produces" in meta) {
      findings.push({
        rule: "border.connector-declares-produces",
        file: "cinatra/oas.json",
        detail: "a connector's cinatra/oas.json declares metadata.cinatra.produces — a connector produces no artifact type.",
      });
    }
  }
  if ("artifact" in cinatra) {
    const block = cinatra.artifact;
    const keys = block && typeof block === "object" && !Array.isArray(block) ? Object.keys(block) : [];
    const named = keys.map((k) =>
      k === "objectTypes" ? "objectTypes (a claimed object type)" : k === "ui" ? "ui (a registered artifact display)" : k,
    );
    findings.push({
      rule: "border.connector-claims-artifact",
      file: "package.json",
      detail: `a connector carries a cinatra.artifact block${named.length ? ` (${named.join(", ")})` : ""} — artifact types and their display belong to an artifact extension, never a connector.`,
    });
  }
  return findings;
}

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
 * `border.connector-creates-artifact` findings outside the floor, `floored` the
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
  for (const rel of files) {
    let text;
    try {
      text = stripComments(readFileSync(join(pkgDir, rel), "utf8"));
    } catch {
      continue;
    }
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
  return out;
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
const MANIFEST_RULES_REL = "scripts/extensions/lib/conformance-rules.mjs";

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
 * The head entries the base could not have recorded: their rule id, as an exact
 * string literal (`"<id>"`), is nowhere in the base's copy of the rules
 * (`baseRulesText`), as `{ pkg, key }`.
 * Nothing is admitted when the lock files differ or the base's rules cannot be
 * read (`baseRulesText` is not a string).
 */
export function newRuleKeys({ base, head, locksEqual, baseRulesText }) {
  if (locksEqual !== true || typeof baseRulesText !== "string") return [];
  const out = [];
  for (const pkg of Object.keys(head).sort()) {
    const had = Object.prototype.hasOwnProperty.call(base, pkg) ? base[pkg] : {};
    for (const key of Object.keys(head[pkg]).sort()) {
      const rule = key.split("::")[0];
      // The exact rule id as a string literal of the base's rules: a rule whose id merely begins
      // like another rule's (`roles.ui-import-in-agent` beside `roles.ui-import-in-agent-skill-or-workflow`) is new.
      if (!Object.prototype.hasOwnProperty.call(had, key) && rule.startsWith("roles.") && !baseRulesText.includes(`"${rule}"`)) out.push({ pkg, key });
    }
  }
  return out;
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

/** The proven splits of a grown list against `ref`; `[]` when anything cannot be read. */
async function proveSplitsAtBase({ repoRoot, ref, base, head }) {
  const { readFileAtBase } = await import("../audit/lib/floor-base-guard.mjs");
  const locksEqual = pinLocksEqual(repoRoot, ref, readFileAtBase);
  if (!locksEqual) return [];
  const rulesAtBase = readFileAtBase(repoRoot, ref, MANIFEST_RULES_REL);
  if (!rulesAtBase.ok) return [];
  const tmp = mkdtempSync(join(tmpdir(), "conformance-base-rules-"));
  try {
    const at = join(tmp, "conformance-rules.mjs");
    writeFileSync(at, rulesAtBase.text);
    let baseRules;
    try {
      baseRules = await import(pathToFileURL(at).href);
    } catch {
      return [];
    }
    if (typeof baseRules.checkAgentKindRoles !== "function") return [];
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
    return provenSplitKeys({
      base,
      head,
      locksEqual,
      manifestOf: (pkg) => packages.get(pkg) ?? null,
      baseRead: readWith(baseRules),
      headRead: readWith({ checkAgentKindRoles, setupPageExportFindings, uiImportFindings, loadTypeScriptParser }),
    });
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
    const proven = await proveSplitsAtBase({ repoRoot, ref: result.ref, base: result.baseFloor, head });
    const rulesAtBase = readFileAtBase(repoRoot, result.ref, MANIFEST_RULES_REL);
    const seeded = newRuleKeys({
      base: result.baseFloor,
      head,
      locksEqual: pinLocksEqual(repoRoot, result.ref, readFileAtBase),
      baseRulesText: rulesAtBase.ok ? rulesAtBase.text : null,
    });
    if (proven.length + seeded.length > 0) {
      const admitted = new Set([...proven, ...seeded].map(({ pkg, key }) => `${pkg}: ${key} (the base does not hold it)`));
      const growth = result.growth.filter((g) => !admitted.has(g));
      const notices = proven.map(({ pkg, key }) => `[${gate}] NOTICE — ${pkg}: ${key} splits the base entry of its rule and file; the base's reader names the same crossings of this package (cinatra#5424).`);
      notices.push(...seeded.map(({ pkg, key }) => `[${gate}] NOTICE — ${pkg}: ${key} is recorded with its new rule; the base does not know the rule (cinatra#3828).`));
      if (growth.length === 0) {
        return { ...result, status: "held", ok: true, growth, lines: [`[${gate}] floor base guard: ${BASELINE_REL} does not grow against the base "${result.ref}".`, ...notices] };
      }
      return { ...result, growth, lines: [result.lines[0], ...growth.map((g) => `  + ${g}`), ...notices] };
    }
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
    // cinatra#3828: what the install or the loader refuses in any package (the manifest's
    // dependencies, ports, server entry, setup form, artifact descriptor; a host peer at run time).
    findings.push(...checkManifestShape(pkg, regularFiles, rules), ...hostPeerValueImportFindings(pkg, regularFiles, readText));
    findings.push(...sharingPanelsImportFindings(pkg, regularFiles, readText, SHARING_PANELS_SPECIFIERS));
    // cinatra#3828: five more role rules (extension tool steps, UI dependencies, HITL
    // declarations outside an agent, design primitive copies, screen files of a skill or workflow).
    findings.push(...checkMoreRoleRules(pkg, regularFiles, readText));
    // cinatra#3828: an agent ships no program file, declared or not.
    findings.push(...programFileInAgentFindings(pkg, agentShippedFiles(packageDir, resolvePacklist(packageDir).files ?? inScope)));
  } catch (err) {
    if (err instanceof ScannerError) return { infra: true, message: err.message };
    throw err;
  }
  // cinatra#3821 class 5: floored findings are reported as known (strict fails them).
  // A floor entry of this package with no finding is a note here, never a
  // failure (also under strict); the fleet reading fails it.
  const border = checkConnectorArtifactBorder(packageDir, pkg, rules, inScopeSource);
  findings.push(...border.findings);
  const borderNotes = border.stale.map((s) => ({
    rule: s.rule,
    file: s.file,
    floorKey: s.floorKey,
    detail: `no use here; the application's floor drops the entry "${s.floorKey}" at its next pin of this connector (CONNECTOR_ARTIFACT_BORDER_FLOOR only shrinks).`,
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
