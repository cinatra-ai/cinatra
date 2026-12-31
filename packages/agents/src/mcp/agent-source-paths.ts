import "server-only";

// On-disk path resolution + vendor-segment derivation for the agent-source
// authoring pipeline. Extracted verbatim from handlers.ts (no behavior change)
// so the agent-source handlers stay under the file-size ratchet ceiling. The
// path-safety guard CALLS live both here (helper definitions) and at every
// join site in handlers.ts; only the definitions moved.

import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { resolveDevExtensionSourceRoot } from "../agent-runtime-mount";
import { findAgentDefinition } from "../agent-definition-order";
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import {
  isSafePathSegment,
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
  return definitionUnder(safeVendorSegmentsForRead, packageSlug);
}

/**
 * The definition of the package with exactly this name, `@vendor/name`, from
 * the folder of that vendor, never the same name of another vendor. The flat
 * directory is looked at only to name an old definition file in it.
 */
export function resolveAgentOasPathForPackage(packageName: string): AgentOasRead | { error: string } | null {
  const [, vendor, name] = FULL_NAME.exec(packageName) ?? [];
  return isSafePathSegment(vendor) ? definitionUnder(() => [vendor], name) : null;
}

function definitionUnder(vendors: () => string[], packageSlug: string): AgentOasRead | { error: string } | null {
  const root = resolveDevExtensionSourceRoot();
  if (!isSafePathSegment(packageSlug)) return null;
  const found = findAgentDefinition({
    root,
    vendors: vendors(),
    slug: packageSlug,
  });
  return found && asRead(found);
}

function asRead(found: NonNullable<ReturnType<typeof findAgentDefinition>>): AgentOasRead | { error: string } {
  if (found.kind === "old") return { error: found.message };
  return { path: found.path, relPath: relative(process.cwd(), found.path), rootDir: found.rootDir };
}

/** Where a flat directory can hold an old definition file. */
const FLAT_PLACES = [join("cinatra", "agent.json"), "agent.json"];
const FULL_NAME = /^@([^/]+)\/([^/]+)$/;

/** Whether this is neither a short name nor a full package name, `@vendor/name`. */
export function isInvalidSourceName(name: string): boolean {
  if (name.includes("..") || name.includes("\\")) return true;
  const full = FULL_NAME.exec(name);
  return full ? !isSafePathSegment(full[1]) || !isSafePathSegment(full[2]) : name.includes("/");
}

/** A package.json in the folder names the package the folder stands for. */
export function manifestNamesPackage(dir: string, packageName: string): boolean {
  const manifest = join(dir, "package.json");
  try {
    if (!lstatSync(manifest, { throwIfNoEntry: false })) return true;
    return (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown } | null)?.name === packageName;
  } catch {
    return false;
  }
}

/**
 * The definition of the package a caller names, for a caller who may see its
 * source (`readSourceAccess`). A short name stands for the package of that name
 * of each vendor the readers walk; when the caller may see several of them, the
 * answer asks for the full name. `null` when there is none the caller may see.
 *
 * The disk is searched once, before the check, so that what is answered is what
 * the check was asked about. A source that appears meanwhile is not found.
 */
export async function resolveAgentSourceAsCaller(
  actor: PrimitiveActorContext | undefined, name: string,
): Promise<AgentOasRead | { error: string } | null> {
  const isFullName = name.includes("/");
  if (!isFullName && !isSafePathSegment(name)) return null;
  const root = resolveDevExtensionSourceRoot();
  const packageNames = isFullName ? [name] : safeVendorSegmentsForRead().map((vendor) => `@${vendor}/${name}`);
  const found = packageNames.flatMap((packageName) => {
    const [, vendor, slug] = FULL_NAME.exec(packageName)!;
    const dir = join(root, vendor, slug);
    const definition = findAgentDefinition({ root, vendors: [vendor], slug });
    // An old file in the flat directory belongs to no vendor's package.
    if (!definition || (definition.kind === "old" && definition.found !== join(dir, "cinatra", "agent.json"))) return [];
    return [{ packageName, dir, source: asRead(definition) }];
  });
  // The flat directory has no package name and is never read; only the message about its old file is given.
  const flat = found.length || isFullName ? null : findAgentDefinition({ root, vendors: safeVendorSegmentsForRead(), slug: name });
  const flatMessage = flat?.kind === "old" && FLAT_PLACES.some((place) => flat.found === join(root, name, place)) ? asRead(flat) : null;

  const { readSourceAccess } = await import("../agent-version-access");
  const { writesSources, answers } = await readSourceAccess(actor, found.map((f) => f.packageName), { named: true });
  if (!found.length) return writesSources ? flatMessage : null;
  // The agent of a package answers only for a folder that holds this package.
  const own = found.filter((f) => writesSources || manifestNamesPackage(f.dir, f.packageName));
  const visible = own.filter((f) => answers.get(f.packageName) === "allowed");
  if (visible.length > 1) {
    return { error: `Several packages have the name ${name}. Use the full package name: ${visible.map((f) => f.packageName).join(" or ")}.` };
  }
  if (visible.length) return visible[0].source;
  const refusal = own.map((f) => answers.get(f.packageName)).find((answer) => typeof answer === "object");
  return refusal ?? null;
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
