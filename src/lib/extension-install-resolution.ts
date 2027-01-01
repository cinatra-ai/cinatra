import "server-only";

// Resolve the `installId` (the `installed_extension.id`) of the ACTIVE install
// row a connector setup surface should drive its named actions against.
//
// The schema-config renderer POSTs to `/api/extensions/{installId}/actions/...`.
// Without an install row there is no addressable id, and an action POST would
// 404 opaquely — so the dispatch route resolves the install id here and, when
// none exists, renders an explicit Install / Activate CTA instead (never a
// silent 404, never a silent auto-install).
//
// The PICK is pure + dependency-injected (`pickActiveInstallId`) so it is
// unit-testable without a DB; `resolveActiveInstallIdForActor` is the thin IO
// wrapper around the canonical install store.

import {
  type PackageStoreFs,
  type PackageStoreRecord,
} from "@cinatra-ai/sdk-extensions";
import { readFile, readdir, stat } from "node:fs/promises";
import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
import { applyInstallRowPrecedence } from "@cinatra-ai/extensions/static-bundle-anchor";
import { isWorkspaceAnchoredRow } from "@cinatra-ai/extensions/canonical-types";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorUiManifest } from "@/lib/connector-ui-render";
import {
  verifyMaterializedPackageIntegrity,
  type InstallTrustAnchor,
} from "@/lib/extension-package-store";
import { classifyExtensionTrust } from "@/lib/extension-trust";
import { resolveSignatureVerdict } from "@/lib/extension-signature";
import {
  trustedActivationHosts,
  allowMarketplaceBootstrapTrust,
} from "@/lib/extension-trust-config";
import { resolveDeclaredLogoInPackage } from "../../scripts/extensions/lib/declared-logo.mjs";

/** A live install row is `active` or `locked` — never `archived`. */
const LIVE_STATUSES = new Set(["active", "locked"]);

/** The minimal install-row + actor fields the pick needs (DI-friendly). */
export type InstallRowForPick = Pick<
  InstalledExtension,
  "id" | "status" | "organizationId" | "ownerId" | "ownerLevel" | "isDefault"
>;

export type ActorScopeForPick = {
  organizationId: string | null;
  ownerId: string | null;
  /** The team ids the actor is a member of (a team-owned row is addressable iff its ownerId is in here). */
  teamIds: readonly string[];
  /**
   * ADMIN-STANDING inputs (P3 catalog/list parity). A `platform_admin` addresses
   * every install row instance-wide; an `org_owner`/`org_admin` addresses every
   * row anchored to their active org regardless of user/team owner level — the
   * install-row mirror of the P1 evaluator's `hasAdminStandingOverExtension`.
   * Absent ⇒ a plain member (no admin standing). Callers MUST populate these
   * from the actor (see {@link buildActorScopeForPick}).
   */
  platformRole?: "platform_admin" | "member";
  orgRole?: "org_owner" | "org_admin" | "member";
};

/**
 * Build the pick scope from an actor, threading the ADMIN-STANDING role fields.
 * Every `isInstallRowAddressableByActor` / `pickActiveInstallId` caller resolves
 * its scope through here so a construction can never silently drop the role
 * inputs (which would revert an admin to plain-member addressability).
 */
export function buildActorScopeForPick(actor: {
  organizationId?: string | null;
  principalId?: string | null;
  teamIds?: readonly string[];
  platformRole?: "platform_admin" | "member";
  orgRole?: "org_owner" | "org_admin" | "member";
}): ActorScopeForPick {
  return {
    organizationId: actor.organizationId ?? null,
    ownerId: actor.principalId ?? null,
    teamIds: actor.teamIds ?? [],
    platformRole: actor.platformRole,
    orgRole: actor.orgRole,
  };
}

/**
 * Does the actor hold ADMIN STANDING over an install row owned by `rowOrgId`?
 * Mirrors `hasAdminStandingOverExtension` (`@cinatra-ai/extensions`) purely over
 * the pick scope: platform_admin over every row; org_owner/org_admin over every
 * row anchored to THEIR active org. Keyed on the row's own org (cross-org safe);
 * an org-less row yields standing only for a platform admin.
 */
function actorHasAdminStandingOverRow(
  actor: ActorScopeForPick,
  rowOrgId: string | null,
): boolean {
  if (actor.platformRole === "platform_admin") return true;
  return (
    rowOrgId != null &&
    actor.organizationId != null &&
    rowOrgId === actor.organizationId &&
    (actor.orgRole === "org_owner" || actor.orgRole === "org_admin")
  );
}

/**
 * Pure SCOPE predicate (status-agnostic): whether `row` is addressable in the
 * actor's scope, IGNORING lifecycle status. A row matches when its org equals the
 * actor's active org (cross-org rows are never addressable; a workspace-level row
 * with no org is addressable by any authenticated actor). A USER-owned row
 * requires the actor to be that user (a non-null `ownerId === actor.ownerId`);
 * a TEAM-owned row requires the actor to be a member of that team (a non-null
 * `ownerId ∈ actor.teamIds`) — a team install must surface to every team member.
 * Owner-scoped rows FAIL CLOSED on a null `ownerId`: the DB invariant is that a
 * user/team row always carries an owner, but this pure auth predicate never
 * trusts that invariant — a malformed owner-less user/team row is never
 * addressable.
 *
 * Factored out of `pickActiveInstallId` (cinatra#657) so a status-aware
 * read-model can distinguish `archived` (an addressable-but-not-live row) from
 * `absent` (no addressable row at all) WITHOUT re-implementing the scope rules;
 * `pickActiveInstallId` layers the live-status filter on top of this.
 */
export function isInstallRowAddressableByActor(
  row: InstallRowForPick,
  actor: ActorScopeForPick,
): boolean {
  // ADMIN-STANDING short-circuit (P3): a platform_admin addresses every row
  // (any org); an org_owner/org_admin addresses every row anchored to their
  // active org, regardless of user/team owner level. Checked BEFORE the
  // org/owner scoping so an admin is never blocked by not being the owning user
  // or a member of the owning team — the automatic, role-derived parity the
  // epic delivers. Cross-org safety for org admins is preserved: standing is
  // keyed on the row's own org matching the actor's.
  if (actorHasAdminStandingOverRow(actor, row.organizationId)) return true;

  // Org scoping: a row with an org must match the actor's active org; a row
  // with no org (workspace-level) is addressable by any authenticated actor.
  if (row.organizationId !== null && row.organizationId !== actor.organizationId) {
    return false;
  }
  // Owner scoping. user → only the owning user; team → any member of the
  // owning team; organization/workspace → already org-gated above (open).
  // Fail closed on a malformed owner-less user/team row regardless of the DB
  // invariant: a null owner can never be authorized against a concrete actor.
  if (row.ownerLevel === "user") {
    if (row.ownerId === null || row.ownerId !== actor.ownerId) return false;
  } else if (row.ownerLevel === "team") {
    if (row.ownerId === null || !actor.teamIds.includes(row.ownerId)) return false;
  }
  return true;
}

/**
 * Pure pick: from all install rows for a package, choose the id of the LIVE
 * (active|locked) row the actor can address. Layers the live-status filter on top
 * of `isInstallRowAddressableByActor` (the shared scope predicate). Returns the
 * first matching live row's id, or null when none exists.
 */
export function pickActiveInstall<T extends InstallRowForPick>(
  rows: readonly T[],
  actor: ActorScopeForPick,
): T | null {
  const live = rows.filter(
    (row) =>
      LIVE_STATUSES.has(row.status) && isInstallRowAddressableByActor(row, actor),
  );
  if (live.length === 0) return null;
  // DETERMINISM (P3): now that a platform_admin also addresses cross-org rows,
  // a bare "first addressable" pick could point setup actions at an arbitrary
  // OTHER org's install. Prefer a row in the actor's active org (or an org-less
  // workspace row) over a cross-org one; within that preferred set the original
  // array order is preserved, so the non-admin path (all rows already same-org
  // or workspace) is byte-for-byte unchanged.
  const isCrossOrg = (row: InstallRowForPick): boolean =>
    row.organizationId !== null &&
    actor.organizationId !== null &&
    row.organizationId !== actor.organizationId;
  const preferred = live.filter((row) => !isCrossOrg(row));
  // SUPERSESSION FIRST (cinatra#2698 S4). A live workspace install is the one row
  // in force and every organization row of that package is superseded, so the
  // superseded rows are dropped before anything else looks at them. This mirrors
  // `effectiveInstallRows` rather than re-deriving it: which PRODUCT-INSTALLED
  // row is in force is supersession's question, and this seam only consumes the
  // answer. It matters even though the install path archives the org rows,
  // because that archival deliberately skips a LOCKED organization row, which
  // therefore stays live beside the workspace row.
  const effective = <R extends InstallRowForPick>(rows: readonly R[]): readonly R[] =>
    rows.some((row) =>
      isWorkspaceAnchoredRow({
        ownerLevel: row.ownerLevel ?? "",
        ownerId: row.ownerId ?? null,
        organizationId: row.organizationId ?? null,
      }),
    )
      ? rows.filter((row) => (row.organizationId ?? null) === null)
      : rows;
  // SOURCE PRECEDENCE (the shared policy) runs over what supersession leaves.
  // It answers only whether a product install outranks the copy bundled in the
  // image, and refuses to guess between rows that are genuinely peers. Setup and
  // action dispatch must address the SAME row every other seam does, or the page
  // renders one version's surface and posts to the other one's id.
  const rankedPreferred = applyInstallRowPrecedence(effective(preferred));
  const rankedLive = applyInstallRowPrecedence(effective(live));
  return rankedPreferred[0] ?? rankedLive[0] ?? null;
}

/** Back-compat thin wrapper: the picked row's id, or null (delegates to `pickActiveInstall`). */
export function pickActiveInstallId(
  rows: readonly InstallRowForPick[],
  actor: ActorScopeForPick,
): string | null {
  return pickActiveInstall(rows, actor)?.id ?? null;
}

/**
 * Resolve the active `installId` for `packageName` and `actor`, or null when the
 * connector is not installed/active for the actor's scope (the caller renders an
 * Install / Activate CTA). Reads the canonical install store.
 */
export async function resolveActiveInstallIdForActor(
  packageName: string,
  actor: ActorContext | undefined | null,
): Promise<string | null> {
  return (await resolveActiveInstallForActor(packageName, actor))?.id ?? null;
}

export async function isConnectorInstalledForOrganization(
  packageId: string,
  actor: ActorContext,
): Promise<boolean> {
  try {
    // Platform privileges could select another organization's install.
    return (await resolveActiveInstallIdForActor(packageId, { ...actor, platformRole: undefined })) !== null;
  } catch (err) {
    // An unreadable store cannot confirm an install.
    console.warn(
      "[connector-install] could not read the install of %s:",
      packageId,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/** The addressable active install's id + VERSION IDENTITY (cinatra#1392 S9).
 *
 * The caller (schema-config setup hydration) needs `isDefault`/`version` so a
 * NON-DEFAULT addressed install is served ITS version's hydrate action — never
 * the default's (the same edge-bound ui-surface serve the generic action
 * dispatch route applies). `isDefault` normalizes the optional row flag
 * (`isDefault !== false` → default). Returns null when no addressable live
 * install exists (the caller renders the Install / Activate CTA). */
export async function resolveActiveInstallForActor(
  packageName: string,
  actor: ActorContext | undefined | null,
): Promise<{ id: string; isDefault: boolean; version: string | null } | null> {
  if (!actor) return null;
  const rows = await readInstalledExtensionsByPackageName(packageName);
  // buildActorScopeForPick threads the actor's team memberships AND the
  // admin-standing role fields (platformRole/orgRole) so an admin resolves the
  // install of a row they do not personally own.
  const row = pickActiveInstall(rows, buildActorScopeForPick(actor));
  if (!row) return null;
  return { id: row.id, isDefault: row.isDefault !== false, version: row.version ?? null };
}

// ---------------------------------------------------------------------------
// Runtime (marketplace-installed) connector-UI record resolution
// ---------------------------------------------------------------------------
//
// A MARKETPLACE-INSTALLED `schema-config` connector ships its setup surface as
// DATA in its `package.json` (`cinatra.uiSurface` + `cinatra.configSchema`), not
// in the host's static `STATIC_EXTENSION_MANIFEST` (which only covers the
// base-image bundle). The dispatch route must therefore consult the on-disk
// package store the runtime installer materializes into, OR a schema-config
// connector installed at runtime 404s / falls into the bundled-react path.
//
// Trust is non-negotiable: a store record is consumed ONLY when (a) the actor
// has an ACTIVE install for the package in the canonical store (reuses
// `resolveActiveInstallIdForActor` — never package-supplied scope), AND (b) the
// package resolves a TRUSTED install anchor sourced OUTSIDE the writable store
// AND the selected store record PASSES the SAME boot-loader trust gate
// (`verifyMaterializedPackageIntegrity` against the anchor + `classifyExtensionTrust`
// → `verdict.trusted`). A non-null anchor alone is NOT sufficient: the anchor can
// be pending / revoked / non-allowlisted, and the materialized files can be
// tampered. Without the full gate the runtime surface is ignored and the static
// manifest remains the only source (the route renders the Install/Activate CTA).

/**
 * A trusted-anchor resolver: returns the `InstallTrustAnchor` (the integrity +
 * content hash + registry + persisted trust decision the gate consumes), or null
 * when the package has no real-pipeline active install for the actor's org.
 */
export type RuntimeAnchorResolver = (
  packageName: string,
) => Promise<InstallTrustAnchor | null>;

export type RuntimeConnectorUiDeps = {
  /** Discover store records (override for tests); defaults to the real `/data` store. */
  discoverRecords?: (storeRoot: string) => Promise<readonly PackageStoreRecord[]>;
  /** Resolve the trusted install anchor (override for tests); defaults to the canonical resolver. */
  resolveTrustAnchor?: RuntimeAnchorResolver;
  /**
   * Re-verify the materialized package against the trusted anchor (override for
   * tests); defaults to the real on-disk integrity check the boot loader uses.
   */
  verifyIntegrity?: (
    record: PackageStoreRecord,
    anchor: InstallTrustAnchor,
  ) => Promise<boolean>;
  /** Classify trust (override for tests); defaults to the host trust classifier. */
  classifyTrust?: typeof classifyExtensionTrust;
  /** Package store root (override for tests); defaults to the container `/data` store. */
  storeRoot?: string;
};

/** The boot-loader trust gate, applied to ONE selected store record + its anchor. */
const defaultVerifyIntegrity = (
  record: PackageStoreRecord,
  anchor: InstallTrustAnchor,
): Promise<boolean> =>
  verifyMaterializedPackageIntegrity(record, {
    trustedIntegrity: anchor.integrity,
    trustedContentHash: anchor.contentHash,
  });

/**
 * Pure pick: from discovered store records, return the `ConnectorUiManifest`
 * (just `uiSurface` + `configSchema`) for `packageName`, or null when the store
 * holds no record for it. Only the two UI-render fields cross into the route —
 * the rest of the record (serverEntry, ports, digest) is never exposed here.
 */
export function pickRuntimeConnectorUiRecord(
  records: readonly PackageStoreRecord[],
  packageName: string,
): ConnectorUiManifest | null {
  const rec = records.find((r) => r.packageName === packageName);
  if (!rec) return null;
  return {
    uiSurface: rec.uiSurface ?? null,
    configSchema: rec.configSchema ?? null,
  };
}

/** Real filesystem surface for store discovery (mirrors the runtime loader's). */
const realStoreFs: PackageStoreFs = {
  exists: async (p) => {
    try {
      await stat(p);
      return true;
    } catch {
      return false;
    }
  },
  isDirectory: async (p) => {
    try {
      return (await stat(p)).isDirectory();
    } catch {
      return false;
    }
  },
  readdir: (p) => readdir(p),
  readFile: (p) => readFile(p, "utf8"),
};

/**
 * Resolve the runtime (marketplace-installed) connector-UI record for
 * `@${vendor}/${slug}` and `actor`, or null when there is no TRUSTED active
 * runtime install for it (the route then falls back to the static manifest /
 * renders the Install/Activate CTA).
 *
 * Gate order (fail-closed, mirrors the boot loader's trust gate exactly):
 *   (a) active canonical install for the actor's scope;
 *   (b) a non-null TRUSTED install anchor (sourced OUTSIDE the writable store);
 *   (c) a discovered store record for the package;
 *   (d) `verifyMaterializedPackageIntegrity(record, anchor)` — the on-disk files
 *       must match the anchor's integrity + content hash (tamper detection);
 *   (e) `classifyExtensionTrust(...).trusted === true` (vendor-agnostic) —
 *       integrity verified + a persisted (non-revoked) trust decision + the
 *       resolved host ∈ trustedActivationHosts + a verified signature OR
 *       marketplace-bootstrap. Rendering the connector UI is import-trust only, so
 *       `trusted-signed` OR `trusted-bootstrap` may render; scope is never read.
 * Any miss returns null. A non-null anchor is NEVER sufficient on its own: a
 * pending / revoked / non-allowlisted / tampered package fails (d)/(e) and the
 * route renders the Install/Activate CTA, never a package-store schema-config
 * form. The resolver is fully DI'd so it is unit-testable without a DB, a real
 * `/data` store, or on-disk tarballs.
 */
export async function resolveRuntimeConnectorUiRecord(
  packageName: string,
  actor: ActorContext | undefined | null,
  deps: RuntimeConnectorUiDeps = {},
): Promise<ConnectorUiManifest | null> {
  const record = await resolveTrustedRuntimeStoreRecord(packageName, actor, deps);
  if (!record) return null;
  // Only the two UI-render fields cross back to the route.
  return pickRuntimeConnectorUiRecord([record], packageName);
}

/**
 * The shared trust gate, returning the VERIFIED `PackageStoreRecord` (or null) so
 * BOTH the UI-render projection (`resolveRuntimeConnectorUiRecord`) and the
 * card/descriptor projection (`resolveRuntimeConnectorCardRecord`) consume the
 * exact same anchor → integrity → signature → trust-classification gate — no
 * second, weaker path can exist. Gate order (fail-closed, mirrors the boot
 * loader): (a) active canonical install for the actor's scope; (b) a non-null
 * TRUSTED install anchor sourced OUTSIDE the writable store; (c) a discovered
 * store record for the package; (d) integrity re-verification against the anchor;
 * (e) `classifyExtensionTrust(...).trusted`.
 *
 * Codex finding 5 (digest selection): the store may hold MULTIPLE digest snapshots
 * for one package name. Rather than `find()` the first (which might be a stale
 * digest that fails integrity while the current one would pass), we scan EVERY
 * candidate record for the package and return the FIRST that passes the full gate.
 * A package whose every candidate fails → null (fail-closed, never rendered).
 */
async function resolveTrustedRuntimeStoreRecord(
  packageName: string,
  actor: ActorContext | undefined | null,
  deps: RuntimeConnectorUiDeps = {},
): Promise<PackageStoreRecord | null> {
  if (!actor) return null;

  // (a) the actor must have an active install for this package (canonical store;
  // the SAME scoping the action endpoint addresses — never package-supplied).
  const installId = await resolveActiveInstallIdForActor(packageName, actor);
  if (!installId) return null;

  // (b) the package must resolve a non-null TRUSTED install anchor (sourced
  // OUTSIDE the writable store). Scope the anchor to the actor's active org so a
  // multi-org package never reads one org's record against another org's trust
  // decision. A null anchor = no real-pipeline install → refuse.
  //
  // cinatra#2694 / S3 #2697 — ORG-ROW-FIRST WITH WORKSPACE FALLBACK. An org
  // actor previously resolved the anchor at `exact-org` ONLY, so a connector
  // installed at "Workspace: All" (owner_level='workspace', organization_id
  // NULL) resolved a NULL anchor for every organization and its card could
  // never render — gate (a) admitted the row (the addressability predicate
  // already treats an org-less row as addressable by any authenticated actor,
  // see isInstallRowAddressableByActor above) while gate (b) refused it. The
  // `org-then-workspace` scope closes exactly that: the actor's own org row
  // still wins where it exists (byte-identical resolution), and only in its
  // absence does the workspace-anchored row serve — with the grant/journal read
  // at the workspace row's OWN scope, never the actor's org. Cross-ORG
  // resolution stays impossible: the fallback arm is org-NULL only.
  const resolveTrustAnchor =
    deps.resolveTrustAnchor ??
    (await (async () => {
      const { makeDefaultInstallAnchorResolver } = await import("@/lib/extension-install-anchor");
      const orgId = actor.organizationId ?? null;
      return makeDefaultInstallAnchorResolver(
        orgId,
        orgId == null ? "platform-global" : "org-then-workspace",
      );
    })());
  const anchor = await resolveTrustAnchor(packageName);
  if (!anchor) return null;

  // (c) discover the materialized store records for this package (ALL candidate
  // digests, not just the first).
  const storeRoot =
    deps.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();
  const discover =
    deps.discoverRecords ??
    (async (root: string) => (await import("@/lib/extension-store-io")).discoverStoreRecordsV2(root, realStoreFs));
  const records = await discover(storeRoot);
  let candidates = records.filter((r) => r.packageName === packageName);
  if (candidates.length === 0) return null;

  // cinatra#792 — ANCHOR KIND BINDING (same rule as the boot loader): the V2
  // store is kind-segregated, so the canonical row's kind (riding the anchor)
  // must agree with a record's PATH-derived kind — a record whose on-disk
  // placement contradicts the canonical row is refused (fail closed). Unbound
  // when either side carries no kind (legacy resolvers / injected test deps
  // whose records predate the V2 `kind` field) — no assertion then.
  if (anchor.kind != null) {
    candidates = candidates.filter((r) => {
      const recKind = (r as { kind?: string }).kind;
      return recKind === undefined || recKind === anchor.kind;
    });
    if (candidates.length === 0) return null;
  }

  // cinatra#792 — ANCHOR DIGEST NARROWING (same rule as the boot loader): a
  // digest-BOUND anchor selects exactly the on-disk record it pins; none on
  // disk → refuse (fail closed). Multi-digest discovery is normal once
  // retention lands (#796). A digest-UNBOUND (legacy) anchor proceeds only
  // when the on-disk record is unambiguous — >1 surviving candidate = refuse
  // (fail closed, never render an arbitrary digest; same rule as the boot
  // loader); the anchor's integrity/contentHash re-verify below remains the
  // backstop for the single survivor.
  if (anchor.digest) {
    candidates = candidates.filter((r) => r.declaredDigest === anchor.digest);
    if (candidates.length === 0) return null;
  } else if (candidates.length > 1) {
    return null;
  }

  const verifyIntegrity = deps.verifyIntegrity ?? defaultVerifyIntegrity;
  const classifyTrust = deps.classifyTrust ?? classifyExtensionTrust;

  // (d) + (e) apply the SAME trust gate the boot loader applies before importing
  // a package, scanning candidates until ONE passes (codex finding 5). A
  // revoked/non-trusted-host/tampered/unsigned-when-required package → not
  // trusted → skipped; if none passes → null.
  for (const record of candidates) {
    const integrityVerified = await verifyIntegrity(record, anchor);
    const verdict = classifyTrust({
      packageName,
      registryUrl: anchor.registryUrl,
      integrityVerified,
      persistedTrustDecision: anchor.trustDecision,
      // THE ORIGIN FACTOR, threaded from the anchor (cinatra#3204). The
      // classifier answers the origin question either with a registry host on
      // the deployment allowlist or with the operator-supplied act itself, and
      // the anchor records which one this row was installed by. Omitting it
      // here made this gate ask a DIFFERENT question than the boot loader and
      // the admission-time classification ask of the same row: an
      // operator-supplied connector installed, its post-install address
      // resolved, and then its own setup page refused to render it because
      // this call had no allowlisted registry host to offer. Spread, never a
      // bare false, so a registry anchor stays byte-identical to what it
      // classified before.
      ...(anchor.operatorSuppliedOrigin ? { operatorSuppliedOrigin: true } : {}),
      // Same signature gate as the boot loader — a require-signatures host
      // (or a present-but-invalid signature) must not render the package either.
      signatureVerified: resolveSignatureVerdict({
        packageName,
        version: anchor.version ?? "",
        integrity: anchor.integrity,
        signature: anchor.signature,
        // cinatra#181: same closure downgrade-refusal as the boot loader.
        closureHash: anchor.closureHash ?? null,
      }),
      // Vendor-agnostic trust: same host allowlist + bootstrap lever the boot
      // loader uses. Rendering the connector UI is import-trust only (no
      // privileged capability), so `trusted-signed` OR `trusted-bootstrap` may
      // render.
      trustedActivationHosts: trustedActivationHosts(),
      allowMarketplaceBootstrapTrust: allowMarketplaceBootstrapTrust(),
    });
    if (verdict.trusted) return record;
  }
  return null;
}

/**
 * A sanitized RUNTIME connector card/descriptor projection — the trusted store
 * record's identity needed to render a card + reach its setup route for a
 * connector that has NO build-time catalog descriptor (a purely runtime-installed
 * connector). Behind the SAME trust gate as the UI-render projection.
 *
 * codex finding 3: the route `vendor`/`slug` are DERIVED FROM THE PACKAGE NAME
 * (`@<vendor>/<slug>`), NEVER from self-described manifest metadata, so a
 * connector cannot spoof another connector's route. Only the DISPLAY-only fields
 * (displayName, logo, pairedBrand) come from the manifest — and only AFTER the trust gate
 * passes — and the logo is sanitized to a safe data-URI by the reader the
 * manifest generator uses.
 */
export type RuntimeConnectorCardRecord = {
  packageName: string;
  /** Derived from the package name scope (`@<vendor>/…`). */
  vendor: string;
  /** Derived from the package name path (`@…/<slug>`). */
  slug: string;
  /** Trusted manifest display name, or the slug as a safe fallback. */
  displayName: string;
  /** Sanitized data-URI logo, or null. */
  logo: string | null;
  /** The brand named beside the Cinatra mark (`cinatra.pairedBrand`), or null. */
  pairedBrand: string | null;
  /** The connector's declared UI surface (schema-config / bundled-react / null). */
  uiSurface: ConnectorUiManifest["uiSurface"];
};

/** Derive `{ vendor, slug }` from a scoped package name `@<vendor>/<slug>`. */
export function deriveVendorSlugFromPackageName(
  packageName: string,
): { vendor: string; slug: string } | null {
  const m = /^@([^/]+)\/([^/]+)$/.exec(packageName);
  if (!m) return null;
  return { vendor: m[1], slug: m[2] };
}

export async function resolveRuntimeConnectorCardRecord(
  packageName: string,
  actor: ActorContext | undefined | null,
  deps: RuntimeConnectorUiDeps & {
    /** Read a materialized package's manifest JSON (override for tests). */
    readManifest?: (storeDir: string) => Promise<Record<string, unknown> | null>;
  } = {},
): Promise<RuntimeConnectorCardRecord | null> {
  const record = await resolveTrustedRuntimeStoreRecord(packageName, actor, deps);
  if (!record) return null;
  const derived = deriveVendorSlugFromPackageName(packageName);
  if (!derived) return null;

  // Display-only metadata from the TRUSTED materialized manifest (read only AFTER
  // the gate passed). On any read failure, fall back to the derived slug — never
  // fail the card over missing cosmetic metadata.
  const readManifest =
    deps.readManifest ??
    (async (storeDir: string) => {
      try {
        const txt = await readFile(`${storeDir}/package.json`, "utf8");
        const parsed = JSON.parse(txt) as Record<string, unknown>;
        return parsed;
      } catch {
        return null;
      }
    });
  const manifest = await readManifest(record.storeDir);
  const cinatra = (manifest?.cinatra ?? null) as Record<string, unknown> | null;
  const displayName =
    typeof cinatra?.displayName === "string" && cinatra.displayName.trim()
      ? cinatra.displayName
      : derived.slug;
  // The declared SVG, read from the verified package through the generator's own
  // reader (containment, size cap, sanitizer). Anything it refuses is no logo.
  const { dataUri: logo } = resolveDeclaredLogoInPackage(record.storeDir, cinatra?.logo);

  return {
    packageName,
    vendor: derived.vendor,
    slug: derived.slug,
    displayName,
    logo,
    pairedBrand:
      typeof cinatra?.pairedBrand === "string" && cinatra.pairedBrand.trim()
        ? cinatra.pairedBrand.trim()
        : null,
    uiSurface: record.uiSurface ?? null,
  };
}
