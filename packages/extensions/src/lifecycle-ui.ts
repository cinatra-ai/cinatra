// Lifecycle-discovery UX logic.
//
// Pure (no React) so it is fully unit-testable. The badge descriptors map to
// shadcn <Badge variant> values; the component layer (lifecycle-badges.tsx)
// renders them, except the lifecycle states (`locked`, `archived`), which it
// draws as the Extensions marked-text chip instead of a Badge (cinatra#4296). Disabled-action reasons drive the marketplace's
// disabled-affordance copy.

import { canonicalSourceHost } from "@cinatra-ai/extension-types";
import type {
  ExtensionLifecycleStatus,
  ExtensionSourceType,
  InstalledExtension,
} from "./canonical-types";

// Dev-version prefix + detection. Mirrors DEV_VERSION_PREFIX / isDevVersion in
// ./dev-version, kept inline here on purpose: dev-version.ts is `server-only`
// (it imports node:child_process + the canonical store), and this module is the
// pure, client-renderable badge-descriptor layer consumed by the "use client"
// lifecycle-badges.tsx. Importing dev-version would drag server-only into the
// client bundle and break the build. The string contract ("0.0.0-dev.") is a
// stable, append-only convention; the verdaccio-immutability + dev-version unit
// tests pin the producing side.
const DEV_VERSION_PREFIX = "0.0.0-dev.";
function isDevVersion(version: string): boolean {
  return version.startsWith(DEV_VERSION_PREFIX);
}

// shadcn Badge variant union (see src/components/ui/badge.tsx).
export type BadgeVariant =
  | "default"
  | "secondary"
  | "destructive"
  | "success"
  | "warning"
  | "info"
  | "outline"
  | "ghost"
  | "link";

export type LifecycleBadgeDescriptor = {
  key: string;
  label: string;
  variant: BadgeVariant;
  title?: string;
};

/**
 * Compute the badge descriptors for an extension. Order is stable: locked →
 * required → source → version.
 */
export function lifecycleBadgesFor(ext: InstalledExtension): LifecycleBadgeDescriptor[] {
  const badges: LifecycleBadgeDescriptor[] = [];

  if (ext.status === "locked") {
    badges.push({
      key: "locked",
      label: "Locked",
      variant: "warning",
      title: "System extension — cannot be archived or uninstalled.",
    });
  }
  if (ext.status === "archived") {
    badges.push({ key: "archived", label: "Archived", variant: "secondary" });
  }
  if (ext.requiredInProd) {
    badges.push({
      key: "required",
      label: "Required",
      variant: "info",
      title: "Required in production — auto-locked.",
    });
  }

  badges.push(sourceBadge(ext.source));

  const version = sourceVersion(ext);
  if (version) {
    badges.push({ key: "version", label: version, variant: "outline" });
  }

  return badges;
}

function sourceBadge(source: InstalledExtension["source"]): LifecycleBadgeDescriptor {
  switch (source.type) {
    case "verdaccio":
      return { key: "source", label: "Verdaccio", variant: "outline" };
    case "git":
      // The label is the host the row records (cinatra#5070): core holds no host name.
      return { key: "source", label: source.host ? canonicalSourceHost(source.host) : "git", variant: "outline" };
    case "local":
      return { key: "source", label: "Local", variant: "outline" };
    case "bundled":
      return { key: "source", label: "Bundled", variant: "outline" };
  }
}

/**
 * Human-readable installed-version label for a canonical row (a semver with a
 * `v` prefix, or `dev / <short-sha>` for dev builds). Exported for the
 * Installed-extensions management surface (cinatra#948), which renders the
 * installed version of non-agent kinds from the canonical row's source
 * provenance (the registry summary only knows the LATEST published version).
 * The Extensions drawing's §III.2 notes explicitly distinguish local builds
 * and `0.0.0-dev.*` from registry-comparable versions. Keep that distinction
 * even when the same package also exists in a registry: the selected LOCAL
 * row describes the in-tree code, not the published package (cinatra#3571).
 */
export function sourceVersion(ext: InstalledExtension): string | null {
  if (ext.source.type === "verdaccio") {
    // A dev recompile records a verdaccio version of `0.0.0-dev.<sha>`; render
    // it as the human-readable "dev / <short-sha>" instead of the raw string.
    if (isDevVersion(ext.source.version)) {
      const sha = ext.source.version.slice(DEV_VERSION_PREFIX.length);
      return `dev / ${sha.slice(0, 7)}`;
    }
    return `v${ext.source.version}`;
  }
  if (ext.source.type === "git") return ext.source.ref;
  // A local source is always a dev / in-tree build — render "dev / <short-sha>"
  // rather than the bare 7-char hash so it reads as a dev version, not a tag.
  if (ext.source.type === "local") {
    return `dev / ${ext.source.resolvedCommitOrTreeHash.slice(0, 7)}`;
  }
  // A bundled (image-compiled) anchor row carries the bundled version directly.
  if (ext.source.type === "bundled") return `v${ext.source.version}`;
  return null;
}

/**
 * Pick the lifecycle badge status for a catalog row from its canonical install
 * rows (cinatra#957). Live-wins semantics mirroring
 * `aggregateEffectiveStatusByPackageName`, but WITHOUT collapsing locked into
 * active — the badge distinguishes a locked system extension from a plain
 * active one:
 *   any row locked   → "locked"
 *   else any active  → "active"
 *   else any archived→ "archived"
 *   no rows          → "active" (fail-live: the row reached the active surface
 *                      through the installed_extension (active|locked) gate)
 */
export function pickLifecycleBadgeStatus(
  rows: ReadonlyArray<{ status: string }> | undefined,
): ExtensionLifecycleStatus {
  let sawActive = false;
  let sawArchived = false;
  for (const row of rows ?? []) {
    if (row.status === "locked") return "locked";
    if (row.status === "active") sawActive = true;
    else if (row.status === "archived") sawArchived = true;
  }
  if (sawActive) return "active";
  if (sawArchived) return "archived";
  return "active";
}

export type LifecycleAction = "archive" | "activate" | "uninstall" | "force_delete" | "purge";

export type DisabledActionReasonOpts = {
  /**
   * The row belongs to the host-declared system-extension set
   * (`SYSTEM_EXTENSIONS`). When known, the copy is the exact, authoritative
   * "can be updated but not deleted" message; otherwise a locked row gets a
   * correct-but-generic refusal (this pure module cannot itself read the
   * server-only inventory to decide).
   */
  isSystem?: boolean;
};

/**
 * The INVARIANT half of {@link disabledActionReason}: the #1036 locked / system
 * rule, which no session, scope or standing can satisfy — this extension simply
 * cannot be removed from the live runtime.
 *
 * Split out for cinatra#2416 so a caller can express PRECEDENCE between this
 * package-level invariant and the weaker, session-dependent reasons: the
 * settings page ranks locked/system ABOVE the addressability capability, and the
 * capability above the status pair. Callers that want the whole verdict keep
 * calling `disabledActionReason`, whose behaviour is unchanged.
 */
export function lifecycleInvariantReason(
  ext: InstalledExtension,
  action: LifecycleAction,
  opts?: DisabledActionReasonOpts,
): string | null {
  const destructive: LifecycleAction[] = ["archive", "uninstall", "force_delete", "purge"];
  if (ext.status === "locked" && destructive.includes(action)) {
    // cinatra#1036 — a system extension can be UPDATED/reinstalled but never
    // removed from the live runtime. Mirrors SYSTEM_EXTENSION_REMOVAL_MESSAGE
    // (inlined: lifecycle-ui.ts is the pure, client-renderable layer and must
    // not import the `server-only` system-extension inventory).
    if (opts?.isSystem) {
      return "System extension — can be updated but not deleted.";
    }
    // Other locked rows (e.g. a required-in-prod lock with no system signal at
    // hand): every destructive affordance is still refused, but do not over-claim
    // "system extension". The earlier "archive instead" copy was wrong — archive
    // is blocked on a locked row too.
    const verb = action.replace("_", " ");
    return ext.requiredInProd
      ? `Cannot ${verb} — locked (required-in-prod); update is permitted.`
      : `Cannot ${verb} — locked; update is permitted.`;
  }
  return null;
}

/**
 * The STATUS half: the complementary Archive/Activate pair — a weak, purely
 * descriptive reason about the row's current lifecycle state.
 */
export function lifecycleStatusReason(
  ext: InstalledExtension,
  action: LifecycleAction,
): string | null {
  if (ext.status === "archived" && action === "archive") {
    return "Already archived";
  }
  if (ext.status === "active" && action === "activate") {
    return "Already active";
  }
  return null;
}

/**
 * Reason a lifecycle action is disabled for an extension, or null if the
 * action is permitted. The invariant rule outranks the status rule.
 */
export function disabledActionReason(
  ext: InstalledExtension,
  action: LifecycleAction,
  opts?: DisabledActionReasonOpts,
): string | null {
  return lifecycleInvariantReason(ext, action, opts) ?? lifecycleStatusReason(ext, action);
}

// ── Filter / search ────────────────────────────────────────────────────────

export type LifecycleFilter = {
  kind?: InstalledExtension["kind"];
  status?: ExtensionLifecycleStatus;
  sourceType?: ExtensionSourceType;
  requiredInProd?: boolean;
  locked?: boolean;
  search?: string; // free-text over package name + provenance
};

export function matchesLifecycleFilter(
  ext: InstalledExtension,
  filter: LifecycleFilter,
): boolean {
  if (filter.kind && ext.kind !== filter.kind) return false;
  if (filter.status && ext.status !== filter.status) return false;
  if (filter.sourceType && ext.source.type !== filter.sourceType) return false;
  if (filter.requiredInProd !== undefined && ext.requiredInProd !== filter.requiredInProd) {
    return false;
  }
  if (filter.locked !== undefined) {
    const isLocked = ext.status === "locked";
    if (isLocked !== filter.locked) return false;
  }
  if (filter.search) {
    const needle = filter.search.toLowerCase();
    const haystack = [
      ext.packageName,
      ext.source.type,
      ext.source.type === "verdaccio" ? ext.source.version : "",
      ext.source.type === "git" ? `${canonicalSourceHost(ext.source.host ?? "")} ${ext.source.repo} ${ext.source.ref}` : "",
      ext.source.type === "local" ? ext.source.path : "",
      ext.source.type === "bundled" ? ext.source.version : "",
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}
