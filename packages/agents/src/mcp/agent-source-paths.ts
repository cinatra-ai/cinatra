import "server-only";

// On-disk path resolution + vendor-segment derivation for the agent-source
// authoring pipeline. Extracted verbatim from handlers.ts (no behavior change)
// so the agent-source handlers stay under the file-size ratchet ceiling. The
// path-safety guard CALLS live both here (helper definitions) and at every
// join site in handlers.ts; only the definitions moved.

import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { resolveDevExtensionSourceRoot } from "../agent-runtime-mount";
import { findAgentDefinition, oldDefinitionFileMessage } from "../agent-definition-order";
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import {
  isSafePathSegment,
  parsePackageId,
  assertSafePathSegment,
  InstanceNamespaceNotConfiguredError,
  type VerdaccioConfig,
} from "@cinatra-ai/registries";
import { readEffectivePublishScopeOverride } from "@/lib/dev-extensions";
import { loadVerdaccioConfigForServer } from "@/lib/verdaccio-config";
import { resolvePublishDestination, PublishDestinationNotConfiguredError } from "@cinatra-ai/extensions/destination-resolver";

// Default on-disk vendor segment when no instance identity is configured.
// This is the first-party scope (`@cinatra-ai`) WITHOUT npm's leading "@" —
// kept as a plain literal (rather than deriving it from
// `FIRST_PARTY_PACKAGE_SCOPE`) so the many handler tests that partially mock
// `@cinatra-ai/registries` don't break at module load. It matches the
// publish-side scope derivation and the package.json#name fallback in
// handleAgentBuilderGitWriteFiles, and equals
// `FIRST_PARTY_PACKAGE_SCOPE.replace(/^@/, "")` by construction.
export const DEFAULT_VENDOR_SEGMENT = "cinatra-ai";

/**
 * The on-disk vendor directory segment for agents authored on THIS instance.
 *
 * Source of truth: the operator's instance identity (vendorName, with the
 * legacy instanceNamespace as fallback). When identity is unset, defaults to
 * the first-party "cinatra-ai" segment — matching both the publish-side scope
 * derivation and the `package.json#name` rescope in
 * handleAgentBuilderGitWriteFiles.
 *
 * Using this for BOTH the package.json writer and the oas.json read/write
 * resolvers means a user agent (e.g. "@marcushorndt-local/...") is written
 * under `extensions/marcushorndt-local/...` rather than being split across the
 * first-party `extensions/cinatra-ai/...` dir and the operator's own dir
 * (cinatra#537).
 */
export function resolveInstanceVendorSegment(): string {
  const identity = readInstanceIdentity();
  const segment = identity
    ? ((identity as { vendorName?: string; instanceNamespace?: string }).vendorName ??
       (identity as { vendorName?: string; instanceNamespace?: string }).instanceNamespace ??
       DEFAULT_VENDOR_SEGMENT)
    : DEFAULT_VENDOR_SEGMENT;
  // Fail-closed: the vendor segment is identity-derived and is joined directly
  // into the on-disk path. A `..` / separator / control-char / drive-like value
  // must NEVER reach `path.join`. assertSafePathSegment throws on an unsafe
  // segment (a misconfigured identity), and the default is always safe.
  // (cinatra#537 hardening.)
  assertSafePathSegment(segment, "instance vendor segment");
  return segment;
}

/**
 * The scope to record as the origin of a published agent (cinatra#6177).
 *
 * The instance identity is the one source of an agent's package name: the file
 * writer puts it in `package.json` and the publisher sends that name unchanged.
 * The scope of the registry config can differ, because an operator can set
 * `CINATRA_AGENT_REGISTRY_SCOPE` (or leave the build default), and no package
 * stands under it. The private-visibility check compares the recorded scope
 * with the instance's own, so a package of this instance records that one. Any
 * other package keeps the scope of the config.
 */
export function originScopeOfPublishedAgent(packageName: string, configScope: string): string {
  const ownScope = `@${resolveInstanceVendorSegment()}`;
  return packageName.startsWith(`${ownScope}/`) ? ownScope : configScope;
}

/**
 * The deduped, FILESYSTEM-SAFE vendor-segment candidates for READ probes
 * (operator vendor first, then first-party). Unsafe identity-derived segments
 * are dropped (not thrown) here because the read resolvers return `null` on a
 * miss — a malformed identity must not crash a read, it just yields no probe
 * under that segment. The first-party default is always retained. (cinatra#537.)
 */
export function safeVendorSegmentsForRead(): string[] {
  const out: string[] = [];
  const identity = readInstanceIdentity();
  const instanceSegment = identity
    ? ((identity as { vendorName?: string; instanceNamespace?: string }).vendorName ??
       (identity as { vendorName?: string; instanceNamespace?: string }).instanceNamespace ??
       DEFAULT_VENDOR_SEGMENT)
    : DEFAULT_VENDOR_SEGMENT;
  for (const seg of [instanceSegment, DEFAULT_VENDOR_SEGMENT]) {
    if (isSafePathSegment(seg) && !out.includes(seg)) out.push(seg);
  }
  return out;
}

export type AgentOasRead = { path: string; relPath: string; rootDir: string };

/** Export only the named package. Verify ownership before reporting even an old layout. */
export function resolveAgentOasPathForPackage(packageName: string):
  (AgentOasRead & { manifest: Buffer; license: unknown }) | { error: string } | null {
  const id = parsePackageId(packageName);
  if (!id?.vendor || `@${id.vendor}/${id.name}` !== packageName) return null;
  const vendorDir = join(resolveDevExtensionSourceRoot(), id.vendor);
  const rootDir = join(vendorDir, id.name);
  const dir = join(rootDir, "cinatra");
  const file = join(rootDir, "package.json");
  try {
    if (!lstatSync(vendorDir).isDirectory() || !lstatSync(rootDir).isDirectory()) return null;
    if (!lstatSync(file).isFile()) return null;
    const manifest = readFileSync(file);
    const parsed = JSON.parse(manifest.toString("utf8"));
    if (parsed?.name !== packageName || !lstatSync(dir).isDirectory()) return null;
    const path = join(dir, "oas.json");
    const definition = lstatSync(path, { throwIfNoEntry: false });
    if (!definition) {
      const old = join(dir, "agent.json");
      return lstatSync(old).isFile() ? { error: oldDefinitionFileMessage(old, path) } : null;
    }
    // Keep the exporter's existing read error for a directory at oas.json.
    if (!definition.isFile() && !definition.isDirectory()) return null;
    return { path, relPath: relative(process.cwd(), path), rootDir, manifest, license: parsed.license };
  } catch {
    return null;
  }
}

/**
 * By-slug read of an agent definition (cinatra#4920): `cinatra/oas.json` only.
 * The directory order and the old-layout error live in findAgentDefinition
 * (../agent-definition-order), shared with the compiler: the first directory
 * that holds ANY definition file decides (the operator's vendor segment, then
 * first-party, then the flat `<root>/<slug>/` directory). Returns `null`
 * when nothing is there, and `{ error }` when that directory holds only an old
 * definition file. Never reads an old file.
 */
export function resolveAgentOasPathForRead(packageSlug: string): AgentOasRead | { error: string } | null {
  const root = resolveDevExtensionSourceRoot();
  if (!isSafePathSegment(packageSlug)) return null;
  const found = findAgentDefinition({
    root,
    vendors: safeVendorSegmentsForRead(),
    slug: packageSlug,
  });
  return agentOasRead(found);
}

/**
 * The definition of exactly this package: `<root>/<vendor>/<name>` only, never
 * another vendor's directory. For non-admins, a package.json there must name the package too.
 */
function resolveSourcePackage(
  packageName: string,
  readsEvery: boolean,
): AgentOasRead | { error: string } | null {
  const id = parsePackageId(packageName);
  if (!id?.vendor) return null;
  const root = resolveDevExtensionSourceRoot();
  const found = findAgentDefinition({ root, vendors: [id.vendor], slug: id.name });
  if (!found) return null;
  const dir = join(root, id.vendor, id.name);
  // The by-slug finder also reports old flat directories.
  if (found.kind === "old" && found.found !== join(dir, "cinatra", "agent.json")) return null;
  // Administrators retain the by-slug reader's support for unfinished manifests.
  return readsEvery || matchesSourceManifest(dir, packageName) ? agentOasRead(found) : null;
}

export function matchesSourceManifest(dir: string, packageName: string): boolean {
  try {
    const manifest = join(dir, "package.json");
    return !lstatSync(manifest, { throwIfNoEntry: false }) ||
      JSON.parse(readFileSync(manifest, "utf8"))?.name === packageName;
  } catch {
    return false;
  }
}

export function invalidSourceSlug(slug: string): boolean {
  if (slug.includes("..") || slug.includes("\\")) return true;
  return slug.includes("/") && (slug.trim() !== slug || !parsePackageId(slug)?.vendor);
}

type SourcePath = AgentOasRead | { error: string };

/** Resolve each vendor separately so only visible packages participate in selection. */
export async function resolveVisibleAgentSource(
  slug: string,
  readsEvery: boolean,
  check: (packageName: string, scan: boolean) => Promise<"allowed" | "unassigned" | "missing" | { error: string }>,
): Promise<SourcePath | null> {
  const full = slug.includes("/");
  if (!full && !isSafePathSegment(slug)) return null;
  const names = full ? [slug] : safeVendorSegmentsForRead().map(vendor => `@${vendor}/${slug}`);
  const candidates: { name: string; source: SourcePath }[] = [];
  for (const name of names) {
    const source = resolveSourcePackage(name, readsEvery);
    if (source) candidates.push({ name, source });
  }
  // Only short names have a legacy flat location.
  if (!candidates.length) return readsEvery && !full ? resolveAgentOasPathForRead(slug) : null;

  const visible: typeof candidates = [];
  const scan = candidates.length > 1;
  for (const candidate of candidates) {
    const access = await check(candidate.name, scan);
    if (access === "allowed" || (readsEvery && access === "unassigned")) {
      visible.push(candidate);
    } else if (!scan && typeof access === "object") {
      return access;
    }
  }
  if (visible.length > 1) {
    return { error: `Use the full package name: ${visible.map(v => v.name).join(", ")}.` };
  }
  return visible[0]?.source ?? null;
}

function agentOasRead(found: ReturnType<typeof findAgentDefinition>): AgentOasRead | { error: string } | null {
  if (!found) return null;
  if (found.kind === "old") return { error: found.message };
  return { path: found.path, relPath: relative(process.cwd(), found.path), rootDir: found.rootDir };
}

// Resolves the on-disk directory that contains the agent (for sibling reads
// like package.json, skills/). Delegates to resolveAgentOasPathForRead so the
// two resolvers can never disagree about which package a slug maps to. An
// old-layout directory has no root here (null), like an absent one.
export function resolveAgentRootDirForRead(packageSlug: string): string | null {
  const resolved = resolveAgentOasPathForRead(packageSlug);
  return resolved && "rootDir" in resolved ? resolved.rootDir : null;
}

export function resolveAgentOasPathForWrite(packageSlug: string): {
  dir: string;
  path: string;
  relPath: string;
} {
  // Fail-closed: the slug is joined directly into the on-disk path. Reject any
  // non-single-segment slug before it reaches path.join (cinatra#537 hardening;
  // the calling handler already rejects separators, this is defense-in-depth).
  assertSafePathSegment(packageSlug, "packageSlug");
  // SINGLE canonical write root (cinatra#537 / CodeRabbit data-integrity fix):
  // OAS always writes to `<installDir>/<vendor>/<slug>/cinatra/oas.json` under
  // the operator's OWN vendor segment — the SAME `<vendor>/<slug>/` dir that
  // handleAgentBuilderGitWriteFiles writes package.json + skills/ into. We do
  // NOT honor a pre-existing legacy-flat `<installDir>/<slug>/agent.json`
  // for WRITES: doing so split the agent's identity (oas.json under the legacy
  // root, package.json under the canonical vendor root) and broke the read-side
  // sibling lookup, which is exactly what #602 removes. An old-layout file is
  // not read (resolveAgentOasPathForRead); writes converge on the canonical file.
  const root = resolveDevExtensionSourceRoot();
  const canonicalDir = join(root, resolveInstanceVendorSegment(), packageSlug, "cinatra");
  const canonicalPath = join(canonicalDir, "oas.json");
  return {
    dir: canonicalDir,
    path: canonicalPath,
    relPath: relative(process.cwd(), canonicalPath),
  };
}

// ---------------------------------------------------------------------------
// Declarative package `cinatra.kind` normalization (SDK-P5).
//
// The four canonical kinds. This pipeline writes `agent`, `artifact` and
// `skill` packages; it refuses `connector` (see the refusal in
// handleAgentBuilderGitWriteFiles). `agent` remains the historical default.
// ---------------------------------------------------------------------------
export const CANONICAL_EXTENSION_KINDS = ["agent", "connector", "artifact", "skill"] as const;
export type CanonicalExtensionKind = (typeof CANONICAL_EXTENSION_KINDS)[number];

export function isCanonicalExtensionKind(value: unknown): value is CanonicalExtensionKind {
  return typeof value === "string" && (CANONICAL_EXTENSION_KINDS as readonly string[]).includes(value);
}

/**
 * Normalize a package.json `cinatra` block's `kind` + `apiVersion` for a write.
 *
 * `expectedKind` is the kind THIS authoring path is materializing (the agent
 * pipeline passes the historical "agent"; the artifact/skill source
 * tools pass their own kind). Behavior:
 *   - When the incoming `cinatra.kind` already equals `expectedKind`, it is
 *     left untouched (the common case for a correctly-emitted package).
 *   - Otherwise it is COERCED to `expectedKind` — covering the missing-kind
 *     case AND a stale/wrong kind the LLM emitted — so the marketplace
 *     `?tab=<kind>` filter and the runtime kind-dispatch can never drift from
 *     the directory the files actually landed in. This is the SAME
 *     defend-the-kind behavior the agent path always had, now PARAMETRIC over
 *     the kind instead of hard-wired to "agent".
 *   - `apiVersion` is always forced to "cinatra.ai/v1".
 * Returns the normalized block plus a `from→to` diff (or null when nothing
 * changed) so the caller can surface the rescope to the chat assistant.
 */
export function normalizeCinatraBlockForKind(
  incomingCinatra: unknown,
  expectedKind: CanonicalExtensionKind,
): {
  block: Record<string, unknown>;
  normalized: { kind?: { from: unknown; to: string }; apiVersion?: { from: unknown; to: string } } | null;
} {
  const block: Record<string, unknown> =
    incomingCinatra && typeof incomingCinatra === "object" && !Array.isArray(incomingCinatra)
      ? { ...(incomingCinatra as Record<string, unknown>) }
      : {};
  let normalized: { kind?: { from: unknown; to: string }; apiVersion?: { from: unknown; to: string } } | null = null;
  if (block.kind !== expectedKind) {
    normalized = normalized ?? {};
    normalized.kind = { from: block.kind ?? null, to: expectedKind };
    block.kind = expectedKind;
  }
  if (block.apiVersion !== "cinatra.ai/v1") {
    normalized = normalized ?? {};
    normalized.apiVersion = { from: block.apiVersion ?? null, to: "cinatra.ai/v1" };
    block.apiVersion = "cinatra.ai/v1";
  }
  return { block, normalized };
}

/** Legacy `metadata.cinatra` keys that never belong in a compact OAS Flow
 *  document. Stripped before a definition is written (defense in depth: the
 *  validator rejects them too). Top-level `id` is REQUIRED by the Flow schema
 *  and is kept. Moved from handlers.ts; the proposal build applies it too. */
export function stripLegacyOasCinatraKeys(parsed: Record<string, unknown>): void {
  delete parsed.componentType;
  const metaCinatra = (parsed.metadata as Record<string, unknown> | undefined)?.cinatra as
    | Record<string, unknown>
    | undefined;
  if (!metaCinatra) return;
  for (const legacy of [
    "formatVersion",
    "executionMode",
    "executionProvider",
    "lgGraphCode",
    "lgGraphId",
    "packageName",
    "packageVersion",
    "agentDependencies",
    "approvalPolicy",
    "inputSchema",
    "outputSchema",
    "prompt",
    "taskSpec",
    "compiledPlan",
  ]) {
    delete metaCinatra[legacy];
  }
}

const INSTANCE_UNNAMED_ERROR =
  "Instance vendor name is not configured. Visit /setup/name to provision a registry identity before publishing.";

/**
 * The registry config an agent package is published with: the destination
 * resolver (resolvePublishDestination) for `destination`, and, for the private
 * destination when the deployment names none, the instance's own local registry
 * (`loadVerdaccioConfigForServer({ write: true })`). The dev-mode publish-scope
 * override (hard-ignored in production) is carried into the config. Moved from
 * agent_source_publish so the proposal build (cinatra#6332) publishes through
 * the same resolution.
 */
export async function resolveAgentPublishConfig(
  destination: "private" | "public",
): Promise<{ config: VerdaccioConfig; scopeOverride: string | null } | { error: string }> {
  const scopeOverride = readEffectivePublishScopeOverride();
  try {
    const config = await resolvePublishDestination(destination, { vendorScopeOverride: scopeOverride });
    return { config, scopeOverride };
  } catch (e) {
    if (e instanceof InstanceNamespaceNotConfiguredError) return { error: INSTANCE_UNNAMED_ERROR };
    if (!(e instanceof PublishDestinationNotConfiguredError && destination === "private")) {
      return { error: e instanceof Error ? e.message : "Failed to resolve publish destination." };
    }
    try {
      const fallback = await loadVerdaccioConfigForServer({ write: true });
      // The override still propagates when the destination resolver is not available.
      const config = scopeOverride ? { ...fallback, packageScope: `@${scopeOverride}` } : fallback;
      return { config, scopeOverride };
    } catch (fallbackErr) {
      if (fallbackErr instanceof InstanceNamespaceNotConfiguredError) return { error: INSTANCE_UNNAMED_ERROR };
      const msg = fallbackErr instanceof Error ? fallbackErr.message : "Failed to resolve publish destination.";
      return { error: `No private publish destination is configured (${e.message}); local Verdaccio fallback also failed: ${msg}.` };
    }
  }
}
