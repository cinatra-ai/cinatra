#!/usr/bin/env node
/**
 * Vendored-import regression guard.
 *
 * Scans the repo for imports from `@cinatra-ai/marketplace-mcp-client` (the
 * vendored copy at `packages/marketplace-mcp-client/`). The plan is to swap
 * every import over to the published `@cinatra-ai/marketplace-mcp-contract`
 * package (published by the Cinatra marketplace service) and delete the vendored copy.
 * That swap is gated on the operator publishing the contract package.
 *
 * Until the publish lands, the current import sites listed in CURRENT_ALLOWLIST
 * are recognised as known-stale (the guard tolerates them). Every OTHER
 * import of the vendored name is rejected — that prevents NEW callers from
 * being added that would also need a swap.
 *
 * **When the operator finishes the swap PR (deletes the vendored directory +
 * updates the listed import sites to use `@cinatra-ai/marketplace-mcp-contract`),
 * THIS FILE'S `CURRENT_ALLOWLIST` MUST be set to `[]`.** That activates the
 * guard's full strictness — any future re-introduction of the vendored name
 * fails CI.
 *
 * What it reads: every file of the tree as text, comments included, except the
 * directories, file kinds and lock files in the SKIP_* sets below. A hit is:
 *   1. the package name `@cinatra-ai/marketplace-mcp-client`, alone or with a
 *      subpath. A longer package name that starts with it is another package.
 *   2. the path text `packages/marketplace-mcp-client` followed by `/` or by the
 *      end of the file: a path into the directory.
 *   3. in a script or JSON file only (REFERENCE_FILE_EXTS), where the text can
 *      be a module specifier, a manifest dependency or a tsconfig path:
 *      a. the same path text followed by a single or double quote: the
 *         directory itself.
 *      b. a quoted path that starts with `./` or `../` and RESOLVES, from the
 *         file's own directory, to the vendored directory or into it. That is
 *         each literal specifier of an import, export-from, dynamic import,
 *         require or module mock, and a `file:`, `link:`, `portal:` or
 *         `workspace:` path in a manifest. Files of the vendored package are
 *         not read for this form: they import each other.
 *
 * The bare directory name in any other file kind (prose in documentation, a
 * workflow step or comment) is not a reference and passes.
 *
 * Stated limits, not read: a specifier put together at run time; an alias that
 * a tsconfig or bundler defines for the vendored directory (the definition is
 * read, its uses are not); an unquoted relative path; a relative path in any
 * other file kind; a path written with character escapes.
 *
 * Usage:
 *   node scripts/audit/marketplace-mcp-client-banned.mjs
 *
 * Exit codes:
 *   0  no NEW unallowlisted imports introduced by this PR (legacy tolerated
 *      per the touch-ratchet)
 *   1  one or more NEW unallowlisted imports of @cinatra-ai/marketplace-mcp-client
 *      (or paths into packages/marketplace-mcp-client/) introduced by this PR
 *   2  `MARKETPLACE_MCP_CLIENT_DIFF_BASE` was set but does NOT resolve to a
 *      git ref (CI fetch-depth misconfig surfacing)
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveBaseRef,
  buildRenameMap,
  getAddedLineNumbers,
} from "./_lib/touch-ratchet.mjs";

const REPO_ROOT = (() => {
  // Resolve to the repo root by walking up from this script's location.
  // scripts/audit/<this>.mjs → repo root is two parents up.
  const here = fileURLToPath(import.meta.url);
  return new URL("../../", import.meta.url).pathname.replace(/\/+$/, "");
})();

/**
 * Import sites that EXIST TODAY and are tolerated until the swap PR lands.
 * Every entry is a repo-relative POSIX path. Delete entries from this list
 * as the swap PR migrates each call site to the published contract; when
 * the list is empty, the guard is at full strictness.
 *
 * SOURCE OF TRUTH for tracking the migration: the swap PR's description.
 */
export const CURRENT_ALLOWLIST = Object.freeze([
  // Vendored package itself (the entire subtree is the thing being deleted
  // when the swap PR lands).
  "packages/marketplace-mcp-client/src/client.ts",
  "packages/marketplace-mcp-client/src/index.ts",
  "packages/marketplace-mcp-client/src/types.ts",
  "packages/marketplace-mcp-client/package.json",
  "packages/marketplace-mcp-client/README.md",
  // Call sites that import from the vendored name (the actual swap-PR scope).
  "src/app/configuration/environment/marketplace-publish-actions.ts",
  // Additional marketplace-side call sites — same migration story; the
  // published contract package doesn't ship until Verdaccio is functional,
  // so the vendored package remains the only source of these types/methods.
  "src/lib/marketplace-reconcile.ts",
  "src/app/setup/name/actions.ts",
  // Extension submission moderator surface (vendor view + admin
  // queue + Server Actions). Same swap-PR migration applies once the
  // contract package can ship; until then the vendored package is the
  // only typed surface for the new extension_submission_{withdraw,
  // approve,reject,promotion_retry} methods.
  "src/app/configuration/marketplace/submissions/actions.ts",
  "src/app/configuration/marketplace/submissions/page.tsx",
  "src/app/configuration/marketplace/submissions/admin/page.tsx",
  // Workspace / build wire-up that declares the package by name.
  "next.config.ts",
  "tsconfig.json",
  // Manifest that is the generated source of truth for the tsconfig path
  // aliases + next.config package lists above — it carries the same
  // `@cinatra-ai/marketplace-mcp-client` path-alias declarations (NOT imports)
  // that tsconfig.json/next.config.ts do. Same swap-PR migration story: when the
  // vendored package is deleted, those alias entries leave the manifest too.
  "config/build-config.manifest.json",
  // Vendor-application lifecycle consumers. Same swap-PR migration story:
  // the vendored package is the only typed surface for the new
  // vendor_application_* wrapper methods + instance_attach_self until the
  // published contract package ships. These call sites move to the contract
  // import alongside the rest of the swap.
  "packages/marketplace-application-reconcile/package.json",
  "packages/marketplace-application-reconcile/src/reconcile-worker.ts",
  "src/lib/marketplace-application-reconcile-deps.ts",
  "src/lib/__tests__/marketplace-application-reconcile-deps.test.ts",
  "src/lib/marketplace-attach.ts",
  "src/app/configuration/environment/marketplace-connection-card.tsx",
  "src/app/configuration/environment/vendor-application-actions.ts",
  "src/app/configuration/instance/actions.ts",
  // Unit test for the instance-rename action above — its vi.mock of
  // `@cinatra-ai/marketplace-mcp-client/http-client` MIRRORS that action's
  // existing (allowlisted) import so the rename gate's vendor-status probe is
  // stubbed. Test-only mock, not new production coupling; moves to the contract
  // import alongside actions.ts when the swap lands.
  "src/lib/__tests__/rename-instance-namespace-action.test.ts",
  // Regression test for cinatra#396 (offline local namespace rename). Mirrors
  // actions.ts's existing (allowlisted) vendored import to exercise the rename
  // gate's MarketplaceMcpError-vs-transport-error discrimination; its vi.mock of
  // `@cinatra-ai/marketplace-mcp-client/http-client` stubs the vendor-status
  // probe. Test-only, not new production coupling; moves to the contract import
  // alongside actions.ts when the swap lands.
  "src/lib/__tests__/namespace-rename-offline-override.test.ts",
  // Unit test of the vendor apply action's trader declaration (marketplace#354).
  // Its vi.mock of `@cinatra-ai/marketplace-mcp-client/http-client` mirrors
  // vendor-application-actions.ts's existing (allowlisted) import so the apply
  // request can be read. Test-only, not new production coupling; moves to the
  // contract import alongside that action when the swap lands.
  "src/app/configuration/environment/__tests__/vendor-application-trader.test.ts",
  // Unit test of the trader declaration in the two vendor_register_self callers
  // (marketplace#354): the same test-only vi.mock, mirroring the allowlisted
  // imports of setup/name/actions.ts and marketplace-publish-actions.ts.
  "src/app/configuration/environment/__tests__/vendor-register-self-trader.test.ts",
  "src/app/configuration/marketplace/vendor-applications/actions.ts",
  "src/app/configuration/marketplace/vendor-applications/admin-action-buttons.tsx",
  "src/app/configuration/marketplace/vendor-applications/page.tsx",
  // Storefront browse parity — new `extension_list` caller + its card
  // mappers/tests. Same swap-PR migration story: the vendored package is the
  // only typed surface for the new `extensionList` method + the
  // MarketplaceCatalogEntry type until the contract package can publish; these
  // move to the contract import alongside the rest of the swap.
  "src/lib/marketplace-browse.ts",
  "src/lib/__tests__/marketplace-browse.test.ts",
  // The client of the connection routes (marketplace#519). It takes
  // only the address of the marketplace from the vendored package, so that the
  // production lock on that address stays in one place.
  "src/lib/marketplace-connection-client.ts",
  // Gatekept-install consume path. Same vendored-client need as the
  // browse path above — the swap to the published @cinatra-ai/marketplace-mcp-contract
  // is still operator-gated, so these new
  // consume sites stay allowlisted like the existing ones: the grant/proxy resolver
  // (extension_install_authorize), the detail page rendering from extension_get, and
  // their tests + the extensions vitest mock.
  "src/lib/gatekept-install.ts",
  "src/lib/__tests__/gatekept-install.test.ts",
  "src/lib/__tests__/marketplace-attach.test.ts",
  "src/app/configuration/marketplace/[scope]/[name]/page.tsx",
  "packages/extensions/src/__tests__/__mocks__/gatekept-install.ts",
  "packages/extensions/src/screens/marketplace-card-model.ts",
  "packages/extensions/src/__tests__/marketplace-card-model.test.ts",
  // The card mapper's MarketplaceCatalogEntry type import requires the vendored
  // package to be a declared dependency of @cinatra-ai/extensions (the
  // workspace-phantom-deps gate enforces this); the manifest edge moves to the
  // published contract alongside the rest of the swap.
  "packages/extensions/package.json",
  // Unified approvals inbox — the marketplace ApprovalSource adapters + their
  // non-redirecting decide helpers + shared plumbing (#1045). Same swap-PR
  // migration story as the drill-down surfaces they federate (already
  // allowlisted above: submissions/actions.ts, submissions/{page,admin/page},
  // vendor-applications/{page,actions}, vendor-application-actions.ts): the
  // vendored package is the ONLY typed surface for createHttpMarketplaceMcpClient
  // + MarketplaceMcpError + the extension_submission_* / vendor_application_*
  // methods and types until the published @cinatra-ai/marketplace-mcp-contract
  // ships. These move to the contract import alongside the rest of the swap.
  "src/lib/approvals/sources/marketplace-shared.ts",
  "src/lib/approvals/sources/marketplace-submission-moderation.tsx",
  "src/lib/approvals/sources/marketplace-vendor-app-moderation.tsx",
  "src/lib/approvals/sources/marketplace-my-submissions.tsx",
  "src/lib/approvals/sources/marketplace-vendor-app-status.tsx",
  "src/lib/approvals/marketplace-decision-helpers.ts",
  // Test mocks mirroring the above vendored imports (test-only, not new
  // production coupling; move to the contract import with the swap).
  "src/lib/approvals/__tests__/marketplace-decision-helpers.test.ts",
  "src/lib/approvals/sources/__tests__/marketplace-shared.test.ts",
  "src/lib/approvals/sources/__tests__/marketplace-sources.test.ts",
  // Unit test of the test-only marketplace MCP stub (tests/e2e/marketplace-approvals):
  // it drives the stub through the vendored client (`/http-client`) and checks each reply
  // against the vendored output types, the same client the approval pages call. Test-only,
  // not new production coupling; moves to the contract import with the swap.
  "src/app/configuration/marketplace/__tests__/marketplace-mcp-stub.test.ts",
  // The core-pack-pin check's list (#4853) holds one key per core test file that
  // names a pinned pack; the vendored package's own http-client test is one such
  // file, so its path is a key there. A list key, not an import; the key leaves
  // the list when that test stops naming the pack, and the entry leaves with the
  // vendored package.
  "scripts/audit/core-pack-pin-gate.baseline.json",
  // The outside-system check's allow list (#5059) names each allowed dependency
  // by package name, and the vendored package is one of them. A dependency name in
  // a data file, not an import; the entry leaves with the vendored package.
  "scripts/audit/core-outside-system-gate.allow.json",
  // The required-only packages list (#5058) names the path of a test file of the
  // vendored package as data (its `skippedInBothTrees` row for the manual wire
  // proof) in a shrink-only list; no import. The entry leaves with the vendored
  // package.
  "scripts/ci/required-only-packages-suite.list.json",
  // The two records of the unused-code check (#7808) name each unused export by the
  // path of its file, and the vendored package holds some. Paths in a data file, no
  // import; the entries leave with the vendored package.
  "scripts/audit/unused-code-ratchet.baseline.json",
  "scripts/audit/unused-code-ratchet.test-only.baseline.json",
  // The check of the names this package holds, with its tests (cinatra#7998).
  "scripts/audit/marketplace-service-names-gate.mjs",
  "scripts/audit/__tests__/marketplace-service-names-gate.test.mjs",
]);

/** Files / directories the scanner skips entirely (perf + accuracy).
 *
 * **Do NOT** add `scripts` here — doing so prunes the entire scripts/
 * tree, defeating the guard. Self-references to the banned token (the
 * audit script + its tests + the workflow) are exempted via
 * SELF_REFERENCING_FILES below, NOT here.
 */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  "coverage",
  "playwright-report",
  "test-results",
  ".pnpm-store",
]);
const SKIP_FILE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".pdf",
  ".mp4",
  ".webm",
  ".zip",
  ".tar",
  ".gz",
  ".lock", // various lock files
  ".tsbuildinfo", // local-only post-typecheck cache (CI clean checkout never has these)
]);

/** Specific lockfiles to skip — pnpm-lock.yaml is huge + only mirrors package.json. */
const SKIP_FILENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
]);

const VENDORED_DIR = "packages/marketplace-mcp-client";

// The two textual shapes a "vendored import" can take, in any scanned file:
//   1. the npm-style package name, whole or with a subpath; a name that goes on
//      (`-tools`, `.js`, `2`, a trailing `-`) is a distinct package. The end of
//      a name follows SAFE_PATH_SEGMENT_RE in packages/registries/src/scope.ts:
//      a letter, a digit or `-`; a trailing `.` or `_` is punctuation after it
//   2. a path into the vendored source directory
const BANNED_PATTERNS = [
  /@cinatra-ai\/marketplace-mcp-client(?![._-]*[A-Za-z0-9-])/g,
  /packages\/marketplace-mcp-client(?:\/|$)/g,
];

// Two more shapes, read only in the file kinds where a quoted path can be a
// reference: the quoted vendored directory itself, and a quoted relative path,
// which is judged by what it resolves to.
const REFERENCE_FILE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
]);
const QUOTED_VENDORED_DIR = /packages\/marketplace-mcp-client(?=["'])/g;
const RELATIVE_REFERENCE =
  /(["'`])(?:(?:file|link|portal|workspace):)?(\.\.?(?:\/[^"'`\r\n]*)?)\1/g;

/** True for the vendored directory itself and for every path inside it. */
function isInVendoredDir(repoRelative) {
  return `${repoRelative}/`.startsWith(`${VENDORED_DIR}/`);
}

// This script itself + its companions intentionally reference the banned
// strings (as regex sources / docs). The scanner skips them by absolute
// path comparison.
const SELF_REFERENCING_FILES = new Set([
  "scripts/audit/marketplace-mcp-client-banned.mjs",
  "scripts/audit/__tests__/marketplace-mcp-client-banned.test.mjs",
  // The workflow file that invokes the script names the banned token in
  // its own doc comments + workflow name.
  ".github/workflows/marketplace-mcp-client-banned.yml",
]);

/**
 * Walk the repo, yielding file paths under SKIP_DIRS-pruned subtrees.
 *
 * @param {string} dir
 * @returns {Generator<string>}
 */
function* walkRepo(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walkRepo(full);
    } else if (entry.isFile()) {
      if (SKIP_FILENAMES.has(entry.name)) continue;
      const ext = entry.name.includes(".")
        ? "." + entry.name.split(".").pop()
        : "";
      if (SKIP_FILE_EXTS.has(ext)) continue;
      yield full;
    }
  }
}

/**
 * Scan a file's bytes for any BANNED_PATTERN match and, in a script or JSON
 * file, for relative references that resolve into the vendored directory.
 *
 * @param {string} absPath
 * @param {string} repoRelative  the same file as a repo-relative POSIX path
 * @returns {string[]} line-number markers like "L42" for each hit
 */
function scanFileForBannedImports(absPath, repoRelative) {
  let bytes;
  try {
    bytes = readFileSync(absPath, "utf8");
  } catch {
    return [];
  }
  const hits = [];
  const addHit = (index, text) => {
    // Convert byte offset to a 1-indexed line number.
    const upToMatch = bytes.slice(0, index);
    const lineNo = (upToMatch.match(/\n/g)?.length ?? 0) + 1;
    hits.push(`L${lineNo}: ${text}`);
  };
  const holdsReferences = REFERENCE_FILE_EXTS.has(posix.extname(repoRelative));
  const patterns = holdsReferences
    ? [...BANNED_PATTERNS, QUOTED_VENDORED_DIR]
    : BANNED_PATTERNS;
  for (const pattern of patterns) {
    for (const match of bytes.matchAll(pattern)) addHit(match.index, match[0]);
  }
  if (holdsReferences && !isInVendoredDir(repoRelative)) {
    const fromDir = posix.dirname(repoRelative);
    for (const match of bytes.matchAll(RELATIVE_REFERENCE)) {
      if (isInVendoredDir(posix.join(fromDir, match[2]))) {
        addHit(match.index, match[0]);
      }
    }
  }
  return hits;
}

/**
 * Main scan — returns { ok, unallowlistedHits } where unallowlistedHits is
 * an array of { path, hits[] } for files NOT in CURRENT_ALLOWLIST.
 *
 * @param {string} repoRoot
 * @returns {{ok:boolean, unallowlistedHits:Array<{path:string, hits:string[]}>}}
 */
export function scan(repoRoot = REPO_ROOT) {
  const allowlist = new Set(CURRENT_ALLOWLIST);
  const unallowlistedHits = [];
  for (const absPath of walkRepo(repoRoot)) {
    const repoRelative = relative(repoRoot, absPath).split(sep).join("/");
    if (SELF_REFERENCING_FILES.has(repoRelative)) continue;
    if (allowlist.has(repoRelative)) continue;
    const hits = scanFileForBannedImports(absPath, repoRelative);
    if (hits.length > 0) {
      unallowlistedHits.push({ path: repoRelative, hits });
    }
  }
  return { ok: unallowlistedHits.length === 0, unallowlistedHits };
}

/**
 * Apply the touch-ratchet to a `scan()` result. Findings on lines a PR
 * DID NOT add are pre-existing legacy and tolerated; findings on lines a
 * PR ADDED block.
 *
 * The base ref comes from `MARKETPLACE_MCP_CLIENT_DIFF_BASE` (set by the
 * CI workflow to the PR base). Locally, the helper falls back to
 * standard candidates and finally null (strict mode — every finding is
 * blocked).
 *
 * Returns the same `{ ok, unallowlistedHits }` shape with hits filtered
 * down to the introduced subset; the `toleratedFileCount` field counts
 * files whose findings were ALL on pre-existing lines.
 *
 * @param {{ok:boolean, unallowlistedHits:Array<{path:string, hits:string[]}>}} scanResult
 * @returns {{ok:boolean, unallowlistedHits:Array<{path:string, hits:string[]}>, toleratedFileCount:number}}
 */
export function applyTouchRatchet(scanResult) {
  const baseRef = resolveBaseRef("MARKETPLACE_MCP_CLIENT_DIFF_BASE");
  const renameMap = buildRenameMap(baseRef);
  let toleratedFileCount = 0;
  const filtered = [];
  for (const entry of scanResult.unallowlistedHits) {
    const addedLines = baseRef
      ? getAddedLineNumbers(entry.path, baseRef, renameMap)
      : null;
    if (addedLines === null) {
      // file genuinely new at base, or strict mode → every hit is introduced
      filtered.push(entry);
      continue;
    }
    const introducedHits = entry.hits.filter((h) => {
      const m = /^L(\d+):/.exec(h);
      if (!m) return true; // unexpected shape — fail-closed
      return addedLines.has(parseInt(m[1], 10));
    });
    if (introducedHits.length > 0) {
      filtered.push({ path: entry.path, hits: introducedHits });
    } else {
      toleratedFileCount += 1;
    }
  }
  return {
    ok: filtered.length === 0,
    unallowlistedHits: filtered,
    toleratedFileCount,
  };
}

// CLI entry — only when run directly.
const isMain =
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const raw = scan();
  let ratcheted;
  try {
    ratcheted = applyTouchRatchet(raw);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }
  if (ratcheted.ok) {
    if (ratcheted.toleratedFileCount > 0) {
      console.log(
        `ok: no NEW imports of @cinatra-ai/marketplace-mcp-client introduced by this PR ` +
        `(${ratcheted.toleratedFileCount} legacy file(s) still carrying hits — tolerated).`,
      );
    } else {
      console.log(
        "ok: no unallowlisted imports of @cinatra-ai/marketplace-mcp-client found.",
      );
    }
    process.exit(0);
  }
  console.error(
    "ERROR: found NEW unallowlisted imports of @cinatra-ai/marketplace-mcp-client " +
    "introduced by this PR.",
  );
  console.error("");
  console.error("Every new import must use the published @cinatra-ai/marketplace-mcp-contract");
  console.error("(from registry.cinatra.ai) instead.");
  console.error("If you genuinely need to add an import to the vendored copy as part of an");
  console.error("in-flight migration step, add the path to CURRENT_ALLOWLIST in");
  console.error("scripts/audit/marketplace-mcp-client-banned.mjs (and document why).");
  console.error("");
  for (const { path, hits } of ratcheted.unallowlistedHits) {
    console.error(`  ${path}`);
    for (const hit of hits) console.error(`    ${hit}`);
  }
  if (ratcheted.toleratedFileCount > 0) {
    console.error(
      `\n(informational: ${ratcheted.toleratedFileCount} legacy file(s) still carrying hits, ` +
      `untouched by this PR — tolerated.)`,
    );
  }
  process.exit(1);
}
