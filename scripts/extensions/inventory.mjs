#!/usr/bin/env node
// Extension inventory + dependency-graph generator.
//
// Produces the authoritative, machine-readable picture the milestone is built on:
//   - per-extension records (scope, kind, license, manifest deps, host @/ imports)
//   - a cross-kind dependency graph from FOUR signal sources
//   - a host-side reference-site inventory categorized by coupling nature
//
// The dependency graph here is the CANDIDATE source for the later manifest
// backfill — it is NOT the canonical `cinatra.dependencies` (no manifest
// declares that yet). CI-grade enforcement (a committed baseline generated in
// the canonical, fully-populated `extensions/` environment) is deferred; but
// `--check` now lands the real enforcing exit code for the cases it can decide
// locally — see the decision table at the `--check` branch below.
//
// Usage:
//   node scripts/extensions/inventory.mjs            # regenerate JSON artifacts
//   node scripts/extensions/inventory.mjs --check    # exit 1 on real drift (see decision table); exit 0 when no baseline yet
//   node scripts/extensions/inventory.mjs --print     # print summary only, write nothing

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// The HOST-SERVED module id, imported from its ONE definition (the client-bundle
// builder, which leaves it external as a host peer — cinatra#3471/#3477). Never
// re-declared here: one id, one definition. The builder is import-side-effect-free
// (its CLI is `isMain`-guarded) and pulls in no bundler at import time.
import {
  HOST_DASHBOARD_COMPOSITION_MODULE,
  HOST_DESIGN_PRIMITIVES_MODULE,
} from "./build-client-renderer-bundle.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
// The extension SOURCE tree scanned for the coupling dimensions. Defaults to the
// cloned-back `extensions/` under the repo root. `CINATRA_INVENTORY_EXT_ROOT`
// redirects ONLY this scan to an alternate, fully-populated tree — a TEST
// isolation hook (cinatra#380): the import-ban gate's live-subprocess fixtures
// write a scratch `@/` edge into a PRIVATE per-test clone of the tree rather than
// mutating the shared committed `extensions/`, so a concurrent inventory scan in
// the wholesale `pnpm test:root` run can never observe the transient fixture.
// Production gate/CLI runs leave it unset and scan the real tree unchanged. Only
// the EXT scan is redirected; host reference-site scanning and the generated
// artifacts stay anchored at the real repo root.
const EXT_ROOT = process.env.CINATRA_INVENTORY_EXT_ROOT
  ? join(process.env.CINATRA_INVENTORY_EXT_ROOT)
  : join(REPO_ROOT, "extensions");

// No in-tree-exempt extensions: anthropic-connector is un-exempt — extractable
// like every other connector. (The exemption only ever made sense for the
// VENDORED `extensions/anthropics/skills` bundle, not the connector.) The set is
// kept (empty) so `inTreeExempt` stays a real flag.
const IN_TREE_EXEMPT = new Set([]);

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

function walkFiles(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, acc);
    else if (predicate(full)) acc.push(full);
  }
  return acc;
}

const isSource = (f) => /\.(ts|tsx|mts|cts|mjs|js|jsx)$/.test(f);

// Strip // line and /* */ block comments before import scanning, so prose like
// `// The package must NOT import `@/lib/database`` is NOT counted as a real
// import (a false positive the backtick-aware regex would otherwise create, and
// the commented-import over-inclusion). The `[^:]` guard preserves
// `https://` URLs inside string literals.
export function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

// ---------------------------------------------------------------------------
// 1. Connector tool-prefix catalog (agent -> connector inference source)
// ---------------------------------------------------------------------------
/**
 * The tool prefixes of the connectors the hand catalog has no entry for, from
 * their own manifests (`cinatra.mcpPrimitivePrefixes`, cinatra#5317). It takes the
 * connectors the catalog's lookups list too: kind connector with a setup page or
 * a schema-config surface. A connector without one is infrastructure whose prefix
 * another connector may carry. A short name (the part after the scope) is read as
 * the catalog reads it (packages/connectors-catalog/src/descriptors.mjs): a hand
 * entry keeps its own, and one that two connectors share belongs to neither.
 * Exported for unit tests.
 */
export function declaredConnectorPrefixes(extensionEntries, handPackageIds) {
  const shortName = (packageName) => packageName.slice(packageName.lastIndexOf("/") + 1);
  const connectors = new Map();
  for (const e of extensionEntries) {
    let pkg;
    try {
      pkg = readJson(e.pkgPath);
    } catch {
      continue;
    }
    const c = pkg?.cinatra;
    if (!pkg?.name || c?.kind !== "connector") continue;
    if (c.uiSurface !== "schema-config" && !existsSync(join(dirname(e.pkgPath), "src/setup-page.tsx"))) continue;
    connectors.set(pkg.name, c);
  }
  const handNames = new Set([...handPackageIds].map(shortName));
  const bearers = new Map();
  for (const name of connectors.keys()) bearers.set(shortName(name), (bearers.get(shortName(name)) ?? 0) + 1);
  const out = [];
  for (const [packageName, c] of connectors) {
    if (handNames.has(shortName(packageName)) || bearers.get(shortName(packageName)) > 1) continue;
    for (const prefix of Array.isArray(c.mcpPrimitivePrefixes) ? c.mcpPrimitivePrefixes : []) {
      if (typeof prefix === "string" && prefix) out.push({ prefix, packageName });
    }
  }
  return out;
}

async function loadConnectorCatalog() {
  const descMod = await import(
    join(REPO_ROOT, "packages/connectors-catalog/src/descriptors.mjs")
  );
  const prefixToPackage = [];
  for (const d of descMod.CONNECTOR_DESCRIPTORS ?? []) {
    for (const prefix of d.mcpPrimitivePrefixes ?? []) {
      // A connector descriptor carries `packageId` (never `packageName`).
      if (prefix) prefixToPackage.push({ prefix, packageName: d.packageId });
    }
  }
  const handPackageIds = new Set((descMod.CONNECTOR_DESCRIPTORS ?? []).map((d) => d.packageId));
  prefixToPackage.push(...declaredConnectorPrefixes(listExtensions(), handPackageIds));
  // longest prefix first so `google_calendar_` wins over a hypothetical `google_`
  prefixToPackage.sort((a, b) => b.prefix.length - a.prefix.length);
  return {
    prefixToPackage,
    primitiveOverrides: deriveFacadePrimitiveOverrides(listExtensions()),
  };
}

/**
 * Facade-primitive overrides, DERIVED from the extension manifests
 * (cinatra#151 Stage 4): a connector that owns a facade primitive whose name
 * does not carry its tool prefix declares it as `cinatra.facadePrimitives`
 * (e.g. gmail-connector declares `["email_send"]`). This replaces the
 * hand-written `connectors-catalog/src/overrides.mjs` map — the catalog
 * derives instead of naming a concrete package in core. Deterministic on
 * collision: the lexicographically-first package name wins, with a warning
 * (two claimants is a manifest bug, not a resolution choice).
 * Exported for unit tests.
 */
export function deriveFacadePrimitiveOverrides(extensionEntries) {
  const overrides = {};
  for (const e of extensionEntries) {
    let pkg;
    try {
      pkg = readJson(e.pkgPath);
    } catch {
      continue;
    }
    if (!pkg?.name) continue;
    const declared = Array.isArray(pkg?.cinatra?.facadePrimitives)
      ? pkg.cinatra.facadePrimitives
      : [];
    for (const primitive of declared) {
      if (typeof primitive !== "string" || primitive.length === 0) continue;
      const existing = overrides[primitive];
      if (existing && existing !== pkg.name) {
        console.warn(
          `[inventory] facade primitive "${primitive}" is claimed by both ${existing} and ${pkg.name} — ` +
            `keeping the lexicographically first (fix the manifests: one owner per primitive).`,
        );
        if (pkg.name < existing) overrides[primitive] = pkg.name;
        continue;
      }
      overrides[primitive] = pkg.name;
    }
  }
  return overrides;
}

// ---------------------------------------------------------------------------
// 2. Per-extension records
// ---------------------------------------------------------------------------
// Pure text scanners (exported so the gate's form-coverage is directly unit-
// testable without a fixture dir). Each takes RAW source text and strips
// comments internally, so a test exercises BOTH the form coverage AND the
// comment-stripping in one pass.

/** Distinct `@/...` host-module specifiers referenced in `rawText`. Catches
 * `from "@/x"`, bare `import "@/x"`, dynamic `import("@/x")`, `require("@/x")`,
 * AND backtick `import(`@/x`)`. (A backtick specifier WITH ${interpolation} or a
 * variable-indirected `import(v)` is statically unresolvable — a known residual
 * blind spot of regex scanning; acceptable for a first-party no-new-rot ratchet.) */
export function scanHostImportsInText(rawText) {
  const text = stripComments(rawText);
  const hits = new Set();
  const re = /(?:from|import|require)\s*\(?\s*["'`](@\/[^"'`]+)["'`]/g;
  let m;
  while ((m = re.exec(text))) hits.add(m[1]);
  return hits;
}

/** Distinct OTHER-extension package specifiers in `rawText` (ANY scope —
 * @cinatra-ai, sibling extension scopes, …; `allNames.has(pkg)` keeps only real extensions,
 * so non-extension scoped deps such as sdk-extensions or radix are ignored). */
export function scanCrossExtImportsInText(rawText, selfName, allNames) {
  const text = stripComments(rawText);
  const hits = new Set();
  const re = /(?:from|import|require)\s*\(?\s*["'`](@[^"'`/]+\/[^"'`/]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const pkg = m[1];
    if (pkg !== selfName && allNames.has(pkg)) hits.add(pkg);
  }
  return hits;
}

// ---------------------------------------------------------------------------
// SDK-only coupling
// ---------------------------------------------------------------------------
// The CANONICAL rule: an extension's permitted `@cinatra-ai/*` CODE deps are the
// two SDK packages plus the HOST-SERVED packages below (cinatra#3504) — two
// DISTINCT classes of allowed first-party dep. Every OTHER first-party scoped
// dep — `@cinatra-ai/mcp-server`, `@cinatra-ai/objects`, a sibling connector, a
// sibling-extension-scope package, … — is extraction-blocking coupling and a violation,
// whether it arrives via a runtime import, an `import type`, OR a package.json
// `dependencies`/`peerDependencies` entry (many couplings are UNDECLARED in
// package.json and resolved via workspace hoist, so SOURCE scanning is required,
// not just manifest reading).

// The SDK class of always-allowed first-party scoped code deps. A specifier's
// BASE package (scope/name, subpath stripped) is matched against this set, so a
// portable subpath such as `@cinatra-ai/sdk-ui/marketplace` is allowed too.
export const SDK_PACKAGES = new Set([
  "@cinatra-ai/sdk-extensions",
  "@cinatra-ai/sdk-ui",
]);

// The HOST-SERVED first-party packages — a class DISTINCT from the SDK packages.
// The host serves these modules to a loaded extension bundle at run time (the
// bundle leaves them EXTERNAL, like React, and the host module-registry shim
// resolves them to the host's ONE instance), so an extension importing one takes
// on NO extraction-blocking coupling: nothing is extracted with it, there is no
// package to carve out. They are therefore ALLOWED first-party deps, reported
// under their own class rather than as SDK-only violations. A subpath collapses
// to the base package, exactly as in the SDK class — EXCEPT for an EXACT
// host-served specifier (below), which is admitted as itself and never collapsed.
//
// THE READ-ONLY DASHBOARD COMPOSITION (cinatra#3092): "the dashboard extension
// lives outside this repository and cannot import the host's composition". The
// host serves the ONE module that exports the two promoted read-only views, at
// its EXACT specifier. It is a mirror of the (specifier, export) pairs the SDK
// register `PROMOTED_READ_ONLY_COMPOSITIONS` admits, pinned equal to it by a
// test (this script imports no TypeScript). Its base package
// `@cinatra-ai/sdk-dashboard` and every other subpath stay violations: the
// admission is the specifier, never the package.
export const HOST_SERVED_READ_ONLY_COMPOSITIONS = Object.freeze([
  Object.freeze({ specifier: HOST_DASHBOARD_COMPOSITION_MODULE, exportName: "ReadOnlyComposedDashboard" }),
  Object.freeze({ specifier: HOST_DASHBOARD_COMPOSITION_MODULE, exportName: "ReadOnlySinglePortlet" }),
]);

export const HOST_SERVED_PACKAGES = new Set([
  HOST_DESIGN_PRIMITIVES_MODULE,
  ...HOST_SERVED_READ_ONLY_COMPOSITIONS.map((c) => c.specifier),
]);

// First-party scopes whose non-SDK packages are extraction-blocking coupling.
// `@cinatra-ai` is the host scope; each in-tree `extensions/<scope>/` is a
// sibling-extension scope. Any other scope (radix, openai, anthropic-ai SDK, …)
// is a normal third-party npm dep. VENDOR-AGNOSTIC: derived from the on-disk
// `extensions/` scope dirs, never a hard-coded vendor list; the host scope is
// always included (the SDK lives in `packages/`, not `extensions/`).
function deriveFirstPartyScopes() {
  const scopes = new Set(["@cinatra-ai"]);
  try {
    for (const entry of readdirSync(EXT_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory()) scopes.add("@" + entry.name);
    }
  } catch {
    // extensions/ absent (pre-clone-back) — fall back to the host scope only.
  }
  return scopes;
}
export const FIRST_PARTY_SCOPES = deriveFirstPartyScopes();

// A regex matching ONLY a real `extensions/<scope>/` path, built from the in-tree
// scope dir names (vendor-agnostic). Anchored to the actual scope dirs so it does
// NOT match the host's own `packages/extensions/src/` (a generic `extensions/<word>/`
// would). Matches nothing when `extensions/` is absent (pre-clone-back).
const EXTENSION_PATH_RE = (() => {
  let dirNames = [];
  try {
    dirNames = readdirSync(EXT_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    /* extensions/ absent */
  }
  if (dirNames.length === 0) return /$^/; // never matches
  const alt = dirNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`extensions/(${alt})/`);
})();

/** Collapse a specifier to its base package: `@scope/name/sub/path` → `@scope/name`,
 * `pkg/sub` → `pkg`. Returns `null` for a relative/bare-module specifier. */
export function basePackageOf(spec) {
  if (typeof spec !== "string" || spec.length === 0) return null;
  if (spec.startsWith(".") || spec.startsWith("/")) return null;
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    if (parts.length < 2) return null;
    return parts[0] + "/" + parts[1];
  }
  return spec.split("/")[0];
}

/** The REPORTING UNIT of a specifier: an EXACT host-served specifier stays whole
 * (so its base package and its sibling subpaths are never admitted with it);
 * every other specifier collapses to its base package. */
function reportingUnitOf(spec) {
  if (HOST_SERVED_PACKAGES.has(spec)) return spec;
  return basePackageOf(spec);
}

/** True when `spec` is a first-party (host scope or an in-tree sibling-extension
 * scope) code coupling that is neither an SDK package nor a HOST-SERVED one — the
 * SDK-only violation predicate. SDK packages and host-served packages (and their
 * subpaths) are allowed, and so is an EXACT host-served specifier (checked before
 * the base-package collapse, so its base package is not admitted with it);
 * everything outside the first-party scopes is ignored.
 * `firstPartyScopes` defaults to the on-disk-derived set (injectable for tests). */
export function isSdkOnlyViolation(spec, firstPartyScopes = FIRST_PARTY_SCOPES) {
  if (HOST_SERVED_PACKAGES.has(spec)) return false; // an exact host-served specifier
  const base = basePackageOf(spec);
  if (!base) return false;
  const scope = base.startsWith("@") ? base.split("/")[0] : null;
  if (!scope || !firstPartyScopes.has(scope)) return false;
  if (HOST_SERVED_PACKAGES.has(base)) return false; // served by the host at run time
  return !SDK_PACKAGES.has(base);
}

/** Distinct NON-SDK first-party base packages IMPORTED in `rawText` — runtime
 * `import`/`require`/dynamic-import AND `import type` (the regex is statement-
 * agnostic, so `import type { X } from "@cinatra-ai/objects"` is captured the
 * same as a value import). Self-imports are excluded. Returns base packages
 * (subpaths collapsed) so the ratchet unit is `(extension, base-package)`. */
export function scanSdkOnlyImportsInText(rawText, selfName, firstPartyScopes = FIRST_PARTY_SCOPES) {
  const hits = new Set();
  for (const base of importedScopedBasePackages(rawText, selfName)) {
    if (isSdkOnlyViolation(base, firstPartyScopes)) hits.add(base);
  }
  return hits;
}

/** Distinct scoped base packages IMPORTED in `rawText` (comments stripped, self
 * excluded) — the shared scan both first-party classifications read. An EXACT
 * host-served specifier is returned whole rather than as its base package. */
function importedScopedBasePackages(rawText, selfName) {
  const text = stripComments(rawText);
  const bases = new Set();
  // Capture the FULL specifier (incl. subpath) so `basePackageOf` can collapse
  // `@cinatra-ai/sdk-ui/marketplace` → allowed and `@cinatra-ai/mcp-server/credentials`
  // → `@cinatra-ai/mcp-server` (a violation). `[^"'`]+` spans the subpath.
  const re = /(?:from|import|require)\s*\(?\s*["'`](@[^"'`]+\/[^"'`]+)["'`]/g;
  let m;
  while ((m = re.exec(text))) {
    // An EXACT host-served specifier stays whole (see `reportingUnitOf`).
    const unit = reportingUnitOf(m[1]);
    if (!unit || basePackageOf(unit) === selfName) continue;
    bases.add(unit);
  }
  return bases;
}

/** Distinct HOST-SERVED base packages IMPORTED in `rawText` — the allowed
 * first-party class, reported rather than flagged. Subpaths collapse to the base
 * package, so the reporting unit matches the ratchet unit; an EXACT host-served
 * specifier is reported as itself. */
export function scanHostServedImportsInText(rawText, selfName) {
  const hits = new Set();
  for (const base of importedScopedBasePackages(rawText, selfName)) {
    if (HOST_SERVED_PACKAGES.has(base)) hits.add(base);
  }
  return hits;
}

/** Distinct NON-SDK first-party base packages declared in a package.json's
 * `dependencies` + `peerDependencies` (+ `optionalDependencies`). Self is
 * excluded. These keys are already base packages. */
export function sdkOnlyManifestDeps(pkg, selfName, firstPartyScopes = FIRST_PARTY_SCOPES) {
  const hits = new Set();
  const decl = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
    ...(pkg?.optionalDependencies ?? {}),
  };
  for (const key of Object.keys(decl)) {
    if (key === selfName) continue;
    if (isSdkOnlyViolation(key, firstPartyScopes)) hits.add(key);
  }
  return hits;
}

/** Distinct HOST-SERVED base packages declared in a package.json's
 * `dependencies` + `peerDependencies` (+ `optionalDependencies`). Self excluded;
 * keys collapse to their base package, mirroring the violation path. */
export function hostServedManifestDeps(pkg, selfName) {
  const hits = new Set();
  const decl = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
    ...(pkg?.optionalDependencies ?? {}),
  };
  for (const key of Object.keys(decl)) {
    if (key === selfName) continue;
    // Collapse through `reportingUnitOf` exactly as the violation path does, so
    // a key the predicate EXEMPTS as a host-served subpath (or as an exact
    // host-served specifier) is also REPORTED here (an exempted-but-invisible dep
    // would be a hole in the classification).
    const unit = reportingUnitOf(key);
    if (unit && HOST_SERVED_PACKAGES.has(unit)) hits.add(unit);
  }
  return hits;
}

/** One walk of an extension's sources + manifest, classified into the two
 * first-party outcomes: `violations` (extraction-blocking coupling) and
 * `hostServed` (the ALLOWED host-served class). Both are sorted base-package
 * arrays, so the ratchet unit stays `(extension, base-package)`. */
function scanFirstPartyCodeDeps(extName, extDir, pkg) {
  const violations = new Set();
  const hostServed = new Set();
  for (const f of walkFiles(extDir, isSource)) {
    const text = readFileSync(f, "utf8");
    for (const h of scanSdkOnlyImportsInText(text, extName)) violations.add(h);
    for (const h of scanHostServedImportsInText(text, extName)) hostServed.add(h);
  }
  for (const h of sdkOnlyManifestDeps(pkg, extName)) violations.add(h);
  for (const h of hostServedManifestDeps(pkg, extName)) hostServed.add(h);
  return { violations: [...violations].sort(), hostServed: [...hostServed].sort() };
}

function scanHostInternalImports(extDir) {
  // Distinct `@/...` host modules an extension imports — the EMPIRICAL basis for
  // the ExtensionHostContext port set + the decoupling target list.
  const hits = new Set();
  for (const f of walkFiles(extDir, isSource)) {
    for (const h of scanHostImportsInText(readFileSync(f, "utf8"))) hits.add(h);
  }
  return [...hits].sort();
}

function scanCrossExtensionImports(extName, extDir, allNames) {
  const hits = new Set();
  for (const f of walkFiles(extDir, isSource)) {
    for (const h of scanCrossExtImportsInText(readFileSync(f, "utf8"), extName, allNames)) hits.add(h);
  }
  return [...hits].sort();
}

function oasChildAgentRefs(extDir, selfName) {
  const oasPath = join(extDir, "cinatra", "oas.json");
  if (!existsSync(oasPath)) return [];
  let oas;
  try {
    oas = readJson(oasPath);
  } catch {
    return [];
  }
  const refs = new Set();
  const rc = oas["$referenced_components"] ?? {};
  for (const v of Object.values(rc)) {
    const pn = v?.metadata?.cinatra?.packageName;
    const ct = v?.component_type;
    if (pn && pn !== selfName && (ct === "FlowNode" || ct === "ApiNode")) {
      refs.add(pn);
    }
  }
  return [...refs].sort();
}

function oasConnectorCandidates(extDir, catalog) {
  // Agent→connector edges are NOT statically declared in the agentspec OAS:
  // an agent invokes a connector capability via a runtime HTTP ApiNode, and the
  // only on-disk trace is a free-text token (e.g. `email_send` appears as a
  // `riskClass`, gmail_/apollo_ prefixes appear in node metadata). Per
  // these are CANDIDATES (warnings), not truth — scan the raw OAS
  // text for any connector tool prefix or override key and map to the owning
  // connector. The confident graph (workspace-dep / agentDependencies /
  // FlowNode child refs) is built separately.
  const oasPath = join(extDir, "cinatra", "oas.json");
  if (!existsSync(oasPath)) return [];
  let text;
  try {
    text = readFileSync(oasPath, "utf8");
  } catch {
    return [];
  }
  const out = new Map(); // packageName -> Set<token>
  const note = (pkg, token) => {
    if (!out.has(pkg)) out.set(pkg, new Set());
    out.get(pkg).add(token);
  };
  // quoted snake_case tokens are the candidate primitive surface
  const tokens = new Set();
  const re = /"([a-z][a-z0-9]*_[a-z0-9_]+)"/g;
  let m;
  while ((m = re.exec(text))) tokens.add(m[1]);
  for (const tok of tokens) {
    const override = catalog.primitiveOverrides[tok];
    if (override) {
      note(override, tok);
      continue;
    }
    const match = catalog.prefixToPackage.find((p) => tok.startsWith(p.prefix));
    if (match) note(match.packageName, tok);
  }
  return [...out.entries()]
    .map(([packageName, toks]) => ({ packageName, tokens: [...toks].sort() }))
    .sort((a, b) => a.packageName.localeCompare(b.packageName));
}

/**
 * Strip a trailing `@<version-range>` from an extension SPEC, keeping the scope
 * `@`: `"@cinatra-ai/x@^0.1.0"` -> `"@cinatra-ai/x"`. `cinatra.extensions` (the
 * prod acquisition set) carries ranges; `cinatra.devExtensions` /
 * `cinatra.systemExtensions` carry bare names. Whitespace-tolerant, like the
 * canonical required-extension entry parser.
 */
function stripVersionRange(spec) {
  const trimmed = spec.trim();
  const at = trimmed.lastIndexOf("@");
  return (at > 0 ? trimmed.slice(0, at) : trimmed).trim();
}

/**
 * The extension universe the HOST DECLARES in its root package.json — the union
 * of the dev clone-back set (`cinatra.devExtensions`), the prod acquisition set
 * (`cinatra.extensions`), the locked system set (`cinatra.systemExtensions`) and
 * the vendored bundles (`cinatra.vendoredSkillBundles[].packageName`).
 *
 * Why the scan needs it (cinatra#2543): `extensions/` is gitignored and populated
 * by a clone-back step (`cinatra instance setup` / `syncCinatraDevExtensions`)
 * that clones-or-fast-forwards every DECLARED entry and NEVER prunes a directory
 * that has left the declaration. When an extension is RETIRED (cinatra#1034;
 * #2041 AC-4; #1796 / #2047 row 8 — four agent packages across those three
 * retirements) its host wiring is deleted, INCLUDING its `cinatra.fieldRenderers`
 * KIND, which leaves KNOWN_FIELD_RENDERER_KINDS together with the host component
 * it named. But every workspace that had cloned it keeps the checkout on disk.
 * The raw disk scan then fed that retired package into the manifest generator's
 * fail-closed declaration gates, so a stale directory failed manifest generation
 * — and therefore `cinatra install`, which regenerates the maps — with a message
 * naming the KIND VOCABULARY instead of the stale checkout.
 *
 * The declared universe is the correct scope: an undeclared on-disk directory is
 * not workspace-linked, not lock-pinned and not acquired in prod — it is
 * workspace rot, not part of the host. Widening the kind vocabulary instead would
 * resurrect retired identities (and break the exact-zero retirement ratchet);
 * deriving the vocabulary from on-disk declarations would let any package invent
 * a kind the host ships no component for. Neither is the defect.
 *
 * TOLERANT by design (shape-checking is the CALLER's posture decision — the
 * manifest generator validates the declaration shapes fail-closed before using
 * this).
 */
export function readDeclaredExtensionUniverse(rootPkg) {
  const cin = (rootPkg && typeof rootPkg === "object" && rootPkg.cinatra) || {};
  const names = new Set();
  const add = (spec) => {
    if (typeof spec !== "string" || spec.trim().length === 0) return;
    const name = stripVersionRange(spec);
    if (name.length > 0) names.add(name);
  };
  if (cin.devExtensions && typeof cin.devExtensions === "object" && !Array.isArray(cin.devExtensions)) {
    Object.keys(cin.devExtensions).forEach(add);
  }
  if (Array.isArray(cin.extensions)) cin.extensions.forEach(add);
  if (Array.isArray(cin.systemExtensions)) cin.systemExtensions.forEach(add);
  if (Array.isArray(cin.vendoredSkillBundles)) {
    for (const b of cin.vendoredSkillBundles) {
      if (b && typeof b === "object" && !Array.isArray(b)) add(b.packageName);
    }
  }
  return names;
}

/**
 * FAIL-CLOSED shape check for the root package.json declaration fields that
 * decide which on-disk packages become generated data (cinatra#2543). The reader
 * itself is deliberately tolerant (it is also used from the disk scan, which must
 * not throw on a malformed field); the DISK SCAN is where a malformed declaration
 * has to be loud, because "malformed" would otherwise read as "declares nothing"
 * and silently shrink the scanned universe — for the manifest generator AND for
 * the audit gates that call `buildInventory()` directly.
 *
 * `cinatra.systemExtensions` is additionally validated (non-empty array) by the
 * manifest generator — it is the locked set, a stricter rule than these.
 */
export function assertDeclarationShapes(rootPkg) {
  const cin = (rootPkg && typeof rootPkg === "object" && rootPkg.cinatra) || {};
  const problems = [];
  const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (cin.devExtensions !== undefined && !isPlain(cin.devExtensions)) {
    problems.push("cinatra.devExtensions must be an object mapping package name -> repo url");
  }
  if (cin.extensions !== undefined && !Array.isArray(cin.extensions)) {
    problems.push("cinatra.extensions must be an array of package specs");
  } else if (Array.isArray(cin.extensions)) {
    for (const [i, e] of cin.extensions.entries()) {
      if (typeof e !== "string" || e.trim().length === 0) {
        problems.push(`cinatra.extensions[${i}] must be a non-empty string spec`);
      }
    }
  }
  if (cin.systemExtensions !== undefined && !Array.isArray(cin.systemExtensions)) {
    problems.push("cinatra.systemExtensions must be an array of package names");
  } else if (Array.isArray(cin.systemExtensions)) {
    for (const [i, e] of cin.systemExtensions.entries()) {
      if (typeof e !== "string" || e.trim().length === 0) {
        problems.push(`cinatra.systemExtensions[${i}] must be a non-empty package name`);
      }
    }
  }
  if (cin.vendoredSkillBundles !== undefined && !Array.isArray(cin.vendoredSkillBundles)) {
    problems.push("cinatra.vendoredSkillBundles must be an array");
  } else if (Array.isArray(cin.vendoredSkillBundles)) {
    for (const [i, b] of cin.vendoredSkillBundles.entries()) {
      if (!isPlain(b) || typeof b.packageName !== "string" || b.packageName.trim().length === 0) {
        problems.push(`cinatra.vendoredSkillBundles[${i}] must be an object with a non-empty packageName`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[extension-inventory] malformed root package.json extension declarations (they decide which on-disk packages become generated data):\n  - ${problems.join("\n  - ")}`,
    );
  }
  if (readDeclaredExtensionUniverse(rootPkg).size === 0) {
    throw new Error(
      "[extension-inventory] root package.json declares no extension universe (cinatra.devExtensions / .extensions / .systemExtensions / .vendoredSkillBundles are all empty) — refusing to classify the on-disk tree",
    );
  }
}

/** Raw disk scan: every `extensions/<scope>/<slug>/` that carries a package.json. */
function scanExtensionDirs() {
  const out = [];
  // extensions/ is cloned back before gate jobs; guard the scan so
  // a consumer running without the tree returns empty rather than ENOENT-crashing
  // (gate main paths additionally fail-closed on an empty tree).
  if (!existsSync(EXT_ROOT)) return out;
  for (const scope of readdirSync(EXT_ROOT, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    const scopeDir = join(EXT_ROOT, scope.name);
    for (const ext of readdirSync(scopeDir, { withFileTypes: true })) {
      if (!ext.isDirectory()) continue;
      const dir = join(scopeDir, ext.name);
      const pkgPath = join(dir, "package.json");
      if (!existsSync(pkgPath)) continue;
      out.push({ scope: scope.name, slug: ext.name, dir, pkgPath });
    }
  }
  return out;
}

/**
 * Split the disk scan into the host's DECLARED universe and the stale clone-back
 * leftovers (cinatra#2543). Partitioning here — BEFORE the deep per-package parse
 * in `buildInventory` — keeps a stale package out of `allNames` / `nameToKind` /
 * the cross-extension import scan as well as out of the generated maps.
 *
 * A manifest whose `name` cannot be READ stays in the declared partition
 * DELIBERATELY: we cannot classify what we cannot read, and a corrupt package.json
 * in the extension tree must stay the loud failure it is today rather than
 * silently presence-dropping a package the host may well declare.
 */
function partitionExtensionDirs() {
  let rootPkg;
  try {
    rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  } catch (e) {
    throw new Error(
      `[extension-inventory] cannot read the root package.json at ${REPO_ROOT} — it declares the extension universe the on-disk tree is scoped to: ${e.message}`,
    );
  }
  // FAIL-CLOSED here, not in the caller: the audit gates and the inventory CLI
  // call buildInventory() DIRECTLY, so a malformed declaration would silently
  // shrink THEIR scan scope too, not just the generated maps.
  assertDeclarationShapes(rootPkg);
  const universe = readDeclaredExtensionUniverse(rootPkg);
  const declared = [];
  const undeclared = [];
  for (const e of scanExtensionDirs()) {
    let name = null;
    try {
      const raw = readJson(e.pkgPath).name;
      if (typeof raw === "string" && raw.length > 0) name = raw;
    } catch {
      /* unreadable manifest — see the doc comment: keep it in `declared` */
    }
    if (name === null || universe.has(name)) declared.push(e);
    else undeclared.push({ ...e, name });
  }
  return { declared, undeclared };
}

function listExtensions() {
  return partitionExtensionDirs().declared;
}

// ---------------------------------------------------------------------------
// 3. Host-side reference-site inventory
// ---------------------------------------------------------------------------
function hostReferenceSites(extNames) {
  // cinatra-side files (src/, packages/ excluding extensions) that mention an
  // extension package name or the extensions/ path. Categorized by coupling.
  const roots = [join(REPO_ROOT, "src"), join(REPO_ROOT, "packages"), join(REPO_ROOT, "scripts")];
  const sites = [];
  // Match any extension package name across ALL scopes (@cinatra-ai + sibling
  // extension scopes), regex-escaped — NOT a hardcoded @cinatra-ai/ prefix (which
  // silently missed sibling-scope reference sites that lacked a path mention).
  const escaped = [...extNames].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pkgRe = new RegExp(`(?:${escaped.join("|")})(?![\\w-])`);
  for (const root of roots) {
    for (const f of walkFiles(root, isSource)) {
      const rel = relative(REPO_ROOT, f);
      if (rel.startsWith("packages/sdk-extensions")) continue;
      // Generated manifest files are the manifest itself, not hand-authored
      // coupling to reconcile — exclude from the reference-site inventory.
      if (rel.startsWith("src/lib/generated/")) continue;
      // This migration tooling/tests reference extension packages only as
      // fixtures, not host coupling — exclude so the count is stable.
      if (rel.startsWith("scripts/extensions/")) continue;
      const text = readFileSync(f, "utf8");
      const mentionsPkg = pkgRe.test(text);
      const mentionsPath = EXTENSION_PATH_RE.test(text);
      if (!mentionsPkg && !mentionsPath) continue;
      let category = "static-import";
      if (rel.includes("/generated/")) category = "declarative-manifest";
      else if (/extension(-handler|s\.ts|s-dev-watcher|-accent|registry)|register-extension|mcp-server|handler-bootstrap/.test(rel))
        category = "runtime-registration";
      else if (rel.includes("__tests__") || rel.endsWith(".test.ts") || rel.endsWith(".test.mjs"))
        category = "test-fixture";
      else if (rel.startsWith("scripts/")) category = "tooling";
      else if (/import\s+[^;]*from\s+["']@cinatra-ai\//.test(text)) category = "static-import";
      else category = "soft-reference";
      sites.push({ file: rel, category });
    }
  }
  sites.sort((a, b) => a.file.localeCompare(b.file));
  return sites;
}

// ---------------------------------------------------------------------------
// Canonical ExtensionDependency enums — mirror packages/extensions/src/canonical-types.ts
// (literals here because inventory.mjs runs under plain node, no TS import).
// ---------------------------------------------------------------------------
const VALID_DEPENDENCY_EDGE_TYPES = new Set(["runtime", "install-time", "peer"]);
const VALID_DEPENDENCY_REQUIREMENTS = new Set(["required", "optional"]);
const VALID_EXTENSION_KINDS = new Set(["agent", "connector", "artifact", "skill", "workflow"]);

function isValidVersionConstraint(vc) {
  if (!vc || typeof vc !== "object") return false;
  if (vc.kind === "semver-range") return typeof vc.range === "string" && vc.range.length > 0;
  if (vc.kind === "exact") return typeof vc.version === "string" && vc.version.length > 0;
  if (vc.kind === "git-ref") return typeof vc.ref === "string" && vc.ref.length > 0;
  return false;
}

// A `cinatra.dependencies[]` entry counts as a VALID lifecycle declaration ONLY
// when the FULL ExtensionDependency edge shape is present + valid. `packageName`
// alone is NOT enough: a malformed row (missing edgeType/requirement/
// versionConstraint) must not be allowed to hide a real cross-extension coupling
// from the import-ban gate, AND must not weaken closure behaviour
// (`dependency-closure.ts` treats any non-`"required"` requirement as optional).
// `kind`, when present, must be a valid ExtensionKind and match the depended-on
// extension's actual kind (looked up via `nameToKind`).
// `role`, when present, must be a valid DependencySkillRole ON a kind:"skill"
// edge — see `dependencyRoleProblem` below.
export function isValidExtensionDependency(dep, nameToKind = new Map()) {
  if (!dep || typeof dep !== "object") return false;
  if (typeof dep.packageName !== "string" || dep.packageName.length === 0) return false;
  if (!VALID_DEPENDENCY_EDGE_TYPES.has(dep.edgeType)) return false;
  if (!VALID_DEPENDENCY_REQUIREMENTS.has(dep.requirement)) return false;
  if (!isValidVersionConstraint(dep.versionConstraint)) return false;
  if (dep.kind !== undefined) {
    if (!VALID_EXTENSION_KINDS.has(dep.kind)) return false;
    const targetKind = nameToKind.get(dep.packageName);
    if (targetKind && dep.kind !== targetKind) return false;
  }
  if (dependencyRoleProblem(dep) !== null) return false;
  return true;
}

// The declared skill-edge ROLE vocabulary (cinatra#2090 S3) — mirrors
// `packages/extensions/src/canonical-types.ts DEPENDENCY_SKILL_ROLES`.
const VALID_DEPENDENCY_SKILL_ROLES = new Set(["matcher", "authoring"]);

/**
 * The OPTIONAL skill-edge `role` on ONE `cinatra.dependencies` entry. Returns a
 * precise problem string, or null when the role is absent or valid.
 *
 * MIRROR, not authority: `validateExtensionDependencyShape`
 * (packages/extensions/src/manifest-dependencies.ts) is what actually runs at
 * install, and this reproduces its rule exactly — including the ORDER of the two
 * checks (an unknown VALUE is reported before the target-kind mismatch).
 *
 * Fail-LOUD rather than ignore-unknown, because both failure modes are silent at
 * runtime: a typo'd role simply stops resolving, and a consumer whose `matcher`
 * edge does not resolve classifies NOTHING at all. Accepting one here would let
 * an in-tree manifest pass this gate and then fail the install read.
 *
 * The rule keys on the TARGET KIND only. `edgeType` is deliberately NOT part of
 * it — the authority does not constrain it, so a role on an install-time or peer
 * skill edge is a valid shape here exactly as it is at install.
 */
export function dependencyRoleProblem(dep) {
  if (!dep || typeof dep !== "object" || dep.role === undefined) return null;
  if (!VALID_DEPENDENCY_SKILL_ROLES.has(dep.role)) {
    return `role, when present, must be one of ${[...VALID_DEPENDENCY_SKILL_ROLES].join("|")} (got ${JSON.stringify(dep.role)})`;
  }
  if (dep.kind !== "skill") {
    return `role is only meaningful on a kind:"skill" edge (got kind ${JSON.stringify(dep.kind ?? null)})`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 4. Build
// ---------------------------------------------------------------------------
export async function buildInventory() {
  const catalog = await loadConnectorCatalog();
  const { declared: raw, undeclared: undeclaredExtensionDirs } = partitionExtensionDirs();
  const allNames = new Set(
    raw.map((e) => {
      try {
        return readJson(e.pkgPath).name;
      } catch {
        return null;
      }
    }).filter(Boolean),
  );
  // name → declared kind, for validating that a dependency's `kind` matches the
  // depended-on extension's actual kind (strict ExtensionDependency check).
  const nameToKind = new Map();
  for (const e of raw) {
    try {
      const p = readJson(e.pkgPath);
      if (p?.name && p?.cinatra?.kind) nameToKind.set(p.name, p.cinatra.kind);
    } catch {
      /* skip unreadable manifest */
    }
  }

  const extensions = [];
  for (const e of raw) {
    const pkg = readJson(e.pkgPath);
    const name = pkg.name;
    const cin = pkg.cinatra ?? {};
    const npmDeps = pkg.dependencies ?? {};
    const workspaceDeps = Object.entries(npmDeps)
      .filter(([, v]) => typeof v === "string" && v.startsWith("workspace:"))
      .map(([k]) => k);
    const extWorkspaceDeps = workspaceDeps.filter((d) => allNames.has(d));
    const hasLicenseFile = existsSync(join(e.dir, "LICENSE"));
    // A cross-extension import is DECLARED (and therefore allowed by the
    // import-ban gate) only when the dependency is present in BOTH package
    // resolution (`dependencies: workspace:*`) AND lifecycle metadata
    // (`cinatra.dependencies[]` with the FULL valid ExtensionDependency shape),
    // so the dependency closure can install, activate, and uninstall it safely.
    // Either alone — or a malformed `{ packageName }`-only row — is NOT enough.
    const declaredCinatraDeps = new Set(
      (Array.isArray(cin.dependencies) ? cin.dependencies : [])
        .filter((d) => isValidExtensionDependency(d, nameToKind))
        .map((d) => d.packageName),
    );
    const declaredCrossExtDeps = new Set(
      workspaceDeps.filter((d) => allNames.has(d) && declaredCinatraDeps.has(d)),
    );
    const crossExtensionImports = scanCrossExtensionImports(name, e.dir, allNames);
    // The import-ban VIOLATION set: cross-extension imports NOT backed by a
    // declared lifecycle+workspace dependency. Declared connector deps
    // (nango/email/crm/social/blog) are valid architecture, not rot.
    const undeclaredCrossExtensionImports = crossExtensionImports.filter(
      (d) => !declaredCrossExtDeps.has(d),
    );
    const firstPartyCodeDeps = scanFirstPartyCodeDeps(name, e.dir, pkg);
    extensions.push({
      name,
      scope: e.scope,
      slug: e.slug,
      dir: relative(REPO_ROOT, e.dir),
      kind: cin.kind ?? null,
      apiVersion: cin.apiVersion ?? null,
      version: pkg.version ?? null,
      private: pkg.private === true,
      license: pkg.license ?? null,
      hasLicenseFile,
      inTreeExempt: IN_TREE_EXEMPT.has(name),
      npmDeps: Object.keys(npmDeps).filter((d) => !d.startsWith("@cinatra-ai/")),
      workspaceDeps,
      extWorkspaceDeps, // intra-extension static-import edges (BOTH npm + manifest)
      crossExtensionImports,
      declaredCrossExtensionDeps: [...declaredCrossExtDeps].sort(),
      undeclaredCrossExtensionImports,
      // ALL non-SDK first-party `@cinatra-ai/*` + sibling-scope
      // code coupling — from source imports (runtime AND
      // `import type`) AND package.json deps/peerDeps — collapsed to base
      // packages. This is the real extraction-blocking dimension (catches
      // `mcp-server`/`objects`/`llm`/sibling connectors the cross-extension
      // scanner misses because those live in `packages/`, not `extensions/`).
      sdkOnlyViolations: firstPartyCodeDeps.violations,
      // The ALLOWED first-party deps of the HOST-SERVED class (see
      // HOST_SERVED_PACKAGES): imported or declared, collapsed to base packages.
      // Additive to the record — a distinct class, never mixed into the
      // violations above, so the coupling report stays readable.
      hostServedDeps: firstPartyCodeDeps.hostServed,
      hostInternalImports: scanHostInternalImports(e.dir),
      agentDependencies: cin.agentDependencies ?? null,
      connectorDependencies: cin.connectorDependencies ?? null,
      cinatraDependencies: cin.dependencies ?? null,
      oasChildAgentRefs: oasChildAgentRefs(e.dir, name),
      oasConnectorCandidates: oasConnectorCandidates(e.dir, catalog),
    });
  }
  extensions.sort((a, b) => a.name.localeCompare(b.name));

  // dependency graph: edges with provenance + requirement default
  const edges = [];
  const candidateEdgesRaw = [];
  const addEdge = (from, to, source, edgeType, requirement) => {
    if (!to || from === to || !allNames.has(to)) return;
    edges.push({ from, to, source, edgeType, requirement });
  };
  for (const x of extensions) {
    // (a) workspace static imports => required runtime/code edge
    for (const dep of x.extWorkspaceDeps) addEdge(x.name, dep, "workspace-dep", "runtime", "required");
    // (a2) a cross-extension STATIC import is a confident edge even when the
    // package.json doesn't declare the workspace dep (a static import must carry
    // BOTH a manifest dep AND a code dep, or be decoupled).
    // These are load-bearing for extraction order; the missing-manifest-dep
    // cases are flagged in the summary for the decouple/backfill steps.
    for (const dep of x.crossExtensionImports) addEdge(x.name, dep, "cross-extension-import", "runtime", "required");
    // (b) declared agentDependencies (a Record<packageName, versionConstraint>)
    //     => required agent edge
    for (const depName of Object.keys(x.agentDependencies ?? {})) {
      addEdge(x.name, depName, "agentDependencies", "runtime", "required");
    }
    // (c) OAS child-agent refs => required orchestration edge
    for (const dep of x.oasChildAgentRefs) addEdge(x.name, dep, "oas-child-agent", "runtime", "required");
    // (candidate) connector tool prefix / override mention in the OAS. Agent→
    // connector deps are NOT statically declared (runtime HTTP ApiNode), so
    // these are CANDIDATES (warnings) confirmed by the later manifest
    // backfill — NOT confident edges, NOT used for extraction ordering.
    for (const c of x.oasConnectorCandidates) {
      if (c.packageName === x.name || !allNames.has(c.packageName)) continue;
      candidateEdgesRaw.push({ from: x.name, to: c.packageName, tokens: c.tokens, source: "oas-mention-candidate" });
    }
  }
  // dedupe edges (keep all provenance sources for a from->to pair)
  const edgeMap = new Map();
  for (const e of edges) {
    const key = `${e.from}::${e.to}`;
    if (!edgeMap.has(key)) edgeMap.set(key, { from: e.from, to: e.to, sources: new Set(), edgeType: e.edgeType, requirement: e.requirement });
    edgeMap.get(key).sources.add(e.source);
  }
  const graph = [...edgeMap.values()]
    .map((e) => ({ from: e.from, to: e.to, sources: [...e.sources].sort(), edgeType: e.edgeType, requirement: e.requirement }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  // CANDIDATE edges (agent→connector mentions). Drop any that are already a
  // confident edge; the rest are warnings for the later human review.
  const candidateEdges = candidateEdgesRaw
    .filter((c) => !graph.some((g) => g.from === c.from && g.to === c.to))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  // topological extraction order (deps before dependents). Tarjan-free Kahn.
  const order = topoOrder(extensions.map((x) => x.name), graph);

  const byKind = {};
  for (const x of extensions) byKind[x.kind ?? "null"] = (byKind[x.kind ?? "null"] ?? 0) + 1;

  const summary = {
    totalExtensions: extensions.length,
    byScope: extensions.reduce((a, x) => ((a[x.scope] = (a[x.scope] ?? 0) + 1), a), {}),
    byKind,
    inTreeExempt: extensions.filter((x) => x.inTreeExempt).map((x) => x.name),
    extractTarget: extensions.filter((x) => !x.inTreeExempt).length,
    withHostInternalImports: extensions.filter((x) => x.hostInternalImports.length > 0).map((x) => x.name),
    withCrossExtensionImports: extensions.filter((x) => x.crossExtensionImports.length > 0).map((x) => x.name),
    // Finding: a cross-extension STATIC import not backed by a package.json
    // workspace dep. The decouple + manifest-backfill steps must reconcile each
    // — add the workspace dep or invert the import.
    crossExtensionImportsMissingWorkspaceDep: extensions
      .flatMap((x) =>
        x.crossExtensionImports
          .filter((dep) => !x.workspaceDeps.includes(dep))
          .map((dep) => ({ from: x.name, to: dep })),
      )
      .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    withAgentDependencies: extensions.filter((x) => x.agentDependencies).map((x) => x.name),
    withCinatraDependencies: extensions.filter((x) => x.cinatraDependencies).map((x) => x.name),
    licenses: extensions.reduce((a, x) => ((a[x.license ?? "(none)"] = (a[x.license ?? "(none)"] ?? 0) + 1), a), {}),
    distinctHostInternalImports: distinctHostModules(extensions),
  };

  const referenceSites = hostReferenceSites(allNames);

  return {
    generatedBy: "scripts/extensions/inventory.mjs",
    note: "Extension inventory + candidate dependency graph. The graph is the CANDIDATE source for the later manifest backfill; not yet canonical cinatra.dependencies. No timestamp on purpose (avoids a gated-artifact time-bomb).",
    summary,
    extensions,
    // Stale clone-back leftovers (cinatra#2543): on-disk `extensions/<scope>/<slug>/`
    // package directories the host does NOT declare. Empty in the canonical
    // cloned-back universe; the manifest generator reports them to the operator.
    undeclaredExtensionDirs: undeclaredExtensionDirs
      .map((e) => ({ packageName: e.name, dir: relative(REPO_ROOT, e.dir) }))
      .sort((a, b) => a.packageName.localeCompare(b.packageName)),
    dependencyGraph: graph,
    candidateEdges,
    extractionOrder: order,
    referenceSites,
    referenceSiteCounts: referenceSites.reduce((a, s) => ((a[s.category] = (a[s.category] ?? 0) + 1), a), {}),
  };
}

function distinctHostModules(extensions) {
  const map = new Map();
  for (const x of extensions) {
    for (const imp of x.hostInternalImports) {
      if (!map.has(imp)) map.set(imp, []);
      map.get(imp).push(x.name);
    }
  }
  return [...map.entries()]
    .map(([module, importers]) => ({ module, importers: importers.sort(), count: importers.length }))
    .sort((a, b) => b.count - a.count || a.module.localeCompare(b.module));
}

function topoOrder(nodes, graph) {
  const indeg = new Map(nodes.map((n) => [n, 0]));
  const adj = new Map(nodes.map((n) => [n, []]));
  for (const e of graph) {
    // edge from->to means `from` depends on `to`; `to` must come first.
    if (adj.has(e.to) && indeg.has(e.from)) {
      adj.get(e.to).push(e.from);
      indeg.set(e.from, indeg.get(e.from) + 1);
    }
  }
  const queue = nodes.filter((n) => indeg.get(n) === 0).sort();
  const out = [];
  while (queue.length) {
    const n = queue.shift();
    out.push(n);
    for (const m of (adj.get(n) ?? []).sort()) {
      indeg.set(m, indeg.get(m) - 1);
      if (indeg.get(m) === 0) queue.push(m);
    }
  }
  const cycle = nodes.filter((n) => !out.includes(n));
  return { order: out, cyclicOrUnresolved: cycle.sort() };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const OUT_JSON = join(REPO_ROOT, "generated/extension-inventory.json");
const OUT_GRAPH = join(REPO_ROOT, "generated/extension-dependency-graph.json");

function stable(obj) {
  return JSON.stringify(obj, null, 2) + "\n";
}

async function main() {
  const args = process.argv.slice(2);
  // The stale-checkout DIAGNOSTIC (cinatra#2543) is deliberately kept OUT of the
  // persisted/byte-compared artifact: it varies with the operator's local tree,
  // so serializing it would make `--check` report drift for a directory the scan
  // already excluded. Programmatic consumers still read it off `inv`.
  const inv = { ...(await buildInventory()) };
  delete inv.undeclaredExtensionDirs;
  const graphDoc = {
    generatedBy: "scripts/extensions/inventory.mjs",
    note: inv.note,
    nodes: inv.extensions.map((x) => ({ name: x.name, kind: x.kind, inTreeExempt: x.inTreeExempt })),
    edges: inv.dependencyGraph,
    candidateEdges: inv.candidateEdges,
    extractionOrder: inv.extractionOrder,
  };

  if (args.includes("--print")) {
    console.log(stable(inv.summary));
    console.log("reference sites:", stable(inv.referenceSiteCounts));
    return;
  }

  if (args.includes("--check")) {
    // Enforcing drift check (reconcile "wired but inert" surfaces).
    //
    // The scanned source tree (`extensions/`, EXT_ROOT) is GITIGNORED and
    // populated per-environment by a clone-back step, and the baseline outputs
    // live under the (also gitignored) `generated/` dir — so a fresh checkout
    // normally has NEITHER a committed baseline NOR the source tree. A baseline
    // generated from one machine's local `extensions/` set is not reproducible
    // elsewhere, so we deliberately do NOT commit one here; canonical, CI-grade
    // enforcement runs in the companion environment that fully populates
    // `extensions/` first (tracked separately). What this check DOES land now is
    // the real enforcing exit code for the cases decidable locally:
    //
    //   no baseline (the normal fresh-checkout state)      -> exit 0 (deferred)
    //   baseline present + source absent/empty             -> exit 1 (broken
    //       precondition: cannot regenerate to compare, so real drift would be
    //       invisible — fail closed rather than pass blindly)
    //   baseline present + source present + output matches -> exit 0 (OK)
    //   baseline present + source present + output differs -> exit 1 (DRIFT)
    const extRootPopulated = existsSync(EXT_ROOT) && readdirSync(EXT_ROOT).length > 0;
    const anyBaseline = [OUT_JSON, OUT_GRAPH].some((p) => existsSync(p));

    if (!anyBaseline) {
      console.log(
        "[extension-inventory] no committed baseline present — drift enforcement is deferred to the canonical environment that fully populates the gitignored extensions/ tree; nothing to verify in this checkout.",
      );
      return; // exit 0: normal fresh-checkout state, no canonical baseline yet.
    }

    if (!extRootPopulated) {
      console.error(
        `[extension-inventory] a baseline exists but the extensions/ source tree (${relative(REPO_ROOT, EXT_ROOT)}) is absent/empty — cannot regenerate to compare, so drift would be invisible. Failing closed.`,
      );
      process.exit(1);
    }

    let drift = false;
    for (const [path, fresh] of [[OUT_JSON, inv], [OUT_GRAPH, graphDoc]]) {
      if (!existsSync(path)) {
        console.error(
          `[extension-inventory] MISSING ${relative(REPO_ROOT, path)} while a sibling baseline exists — incomplete baseline set; regenerate with \`node scripts/extensions/inventory.mjs\`.`,
        );
        drift = true;
        continue;
      }
      const committed = readFileSync(path, "utf8");
      if (committed !== stable(fresh)) {
        console.error(
          `[extension-inventory] DRIFT ${relative(REPO_ROOT, path)} differs from regenerated output — regenerate with \`node scripts/extensions/inventory.mjs\`.`,
        );
        drift = true;
      }
    }
    if (drift) process.exit(1);
    console.log("[extension-inventory] OK — committed artifacts match regenerated output.");
    return;
  }

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  writeFileSync(OUT_JSON, stable(inv));
  writeFileSync(OUT_GRAPH, stable(graphDoc));
  console.log(`[extension-inventory] wrote ${relative(REPO_ROOT, OUT_JSON)} (${inv.extensions.length} extensions)`);
  console.log(`[extension-inventory] wrote ${relative(REPO_ROOT, OUT_GRAPH)} (${inv.dependencyGraph.length} edges)`);
  console.log(stable(inv.summary));
}

// Only run the CLI when invoked directly — importing `buildInventory` (e.g. from
// the manifest generator or tests) must NOT execute main().
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
