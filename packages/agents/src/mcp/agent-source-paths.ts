import "server-only";

// On-disk path resolution + vendor-segment derivation for the agent-source
// authoring pipeline. Extracted verbatim from handlers.ts (no behavior change)
// so the agent-source handlers stay under the file-size ratchet ceiling. The
// path-safety guard CALLS live both here (helper definitions) and at every
// join site in handlers.ts; only the definitions moved.

import { existsSync, lstatSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import { resolveDevExtensionSourceRoot } from "../agent-runtime-mount";
import { findAgentDefinition, oldDefinitionFileMessage, selectAgentDefinition } from "../agent-definition-order";
import { DEFINITION_PLACES } from "../agent-source-dirs";
import { isContainedRealpath } from "@/lib/fs-safety";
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
  if (!found) return null;
  if (found.kind === "old") return { error: found.message };
  return { path: found.path, relPath: relative(process.cwd(), found.path), rootDir: found.rootDir };
}

const FULL_NAME = /^@([^/]+)\/([^/]+)$/;

/** Whether this is neither a short name nor a full package name, `@vendor/name`. */
export function isInvalidSourceName(name: string): boolean {
  if (name.includes("..") || name.includes("\\")) return true;
  const full = FULL_NAME.exec(name);
  return full ? !isSafePathSegment(full[1]) || !isSafePathSegment(full[2]) : name.includes("/");
}

/** A package folder as it was read: once, and before anybody is asked who may see it. */
export type OpenedPackage = {
  dir: string;
  /** The folder itself, behind any link to it. */
  realDir: string;
  /** The name in its package.json, which is the folder's `@vendor/name`; null when it has no package.json. */
  name: string | null;
  manifest: Record<string, unknown>;
  /** Which of DEFINITION_PLACES it holds. */
  present: string[];
  /** The text of its `cinatra/oas.json`. */
  oas: string | null;
};

/**
 * Opens the folder of the package `@vendor/name`. The name to ask the check
 * about comes from what is read here: the package.json has to state the name the
 * folder stands for, and it and the definition have to be files of this folder,
 * also behind a link. Any other folder is null, for everyone.
 */
export async function openPackageFolder(root: string, vendor: string, slug: string): Promise<OpenedPackage | null> {
  const dir = join(root, vendor, slug);
  try {
    const realDir = await realpath(dir);
    /** The real path of a file of the folder, or null when there is none. Throws for a link that leads nowhere or out. */
    const own = async (place: string) => {
      const file = join(dir, place);
      if (!lstatSync(file, { throwIfNoEntry: false })) return null;
      const real = await realpath(file);
      if (!isContainedRealpath(real, realDir)) throw new Error(`${place} is outside its package`);
      return real;
    };
    const present: string[] = [];
    let oas: string | null = null;
    for (const place of DEFINITION_PLACES) {
      const file = await own(place);
      if (!file) continue;
      present.push(place);
      if (place === "cinatra/oas.json") oas = await readFile(file, "utf8");
    }
    if (!present.length) return null;
    const manifestFile = await own("package.json");
    if (!manifestFile) return { dir, realDir, name: null, manifest: {}, present, oas };
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as Record<string, unknown> | null;
    const name = `@${vendor}/${slug}`;
    return manifest?.name === name ? { dir, realDir, name, manifest, present, oas } : null;
  } catch {
    return null;
  }
}

/** The packages the caller may see. One without a name is for those who may read every source. */
export async function packagesOfCaller(
  actor: PrimitiveActorContext | undefined, opened: readonly OpenedPackage[], options: { named: boolean },
) {
  const { readSourceAccess } = await import("../agent-version-access");
  const access = await readSourceAccess(actor, opened.flatMap((p) => p.name ?? []), options);
  if ("error" in access) return access;
  const { readsEverySource, answers } = access;
  const visible = opened.filter((p) => (p.name ? answers.get(p.name) === "allowed" : readsEverySource));
  const refusal = [...answers.values()].find((answer) => typeof answer === "object");
  return { readsEverySource, visible, refusal };
}

export type AgentSource = { text: string; relPath: string; rootDir: string };

/**
 * The source of the package a caller names, for a caller who may see it. A short
 * name stands for the package of that name of each vendor the readers walk; when
 * the caller may see several of them, the answer asks for the full name. `null`
 * when there is none the caller may see.
 *
 * The disk is read once, before the check, and the answer is the text read then.
 */
export async function readAgentSourceAsCaller(
  actor: PrimitiveActorContext | undefined, name: string,
): Promise<AgentSource | { error: string } | null> {
  const root = resolveDevExtensionSourceRoot();
  const [, vendor, slug] = FULL_NAME.exec(name) ?? [undefined, undefined, name];
  const vendors = vendor ? [vendor] : safeVendorSegmentsForRead();
  const opened: OpenedPackage[] = [];
  let flat: ReturnType<typeof findAgentDefinition> = null;
  if (isSafePathSegment(slug)) {
    for (const v of vendors) {
      const found = await openPackageFolder(root, v, slug);
      // A lone agent.json beside package.json is reported by the list only.
      if (found?.present.some((place) => place !== "agent.json")) opened.push(found);
    }
    // A flat directory is no package and is never read; only the message about its old file is given.
    const places = ["cinatra/agent.json", "agent.json"].map((place) => join(root, slug, place));
    if (!vendor) flat = selectAgentDefinition({ root, vendors, slug }, (file) => places.includes(file) && existsSync(file));
  }

  const access = await packagesOfCaller(actor, opened, { named: true });
  if ("error" in access) return access;
  const { visible, readsEverySource, refusal } = access;
  if (visible.length > 1) {
    const names = visible.map((p) => p.name ?? `@${relative(root, p.dir)}`);
    return { error: `Several packages have the name ${name}. Use the full package name: ${names.join(" or ")}.` };
  }
  if (visible.length) {
    const [{ dir, realDir, oas }] = visible;
    const required = join(dir, "cinatra", "oas.json");
    if (oas === null) return { error: oldDefinitionFileMessage(join(dir, "cinatra", "agent.json"), required) };
    return { text: oas, relPath: relative(process.cwd(), required), rootDir: realDir };
  }
  if (refusal) return refusal;
  return readsEverySource && flat?.kind === "old" ? { error: flat.message } : null;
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
