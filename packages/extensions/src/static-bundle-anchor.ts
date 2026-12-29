// Static-bundle lifecycle ANCHOR provenance.
//
// A bundled (image-compiled) `serverEntry` extension has no install pipeline:
// its bytes ship with the host image, so without a canonical row the
// StaticBundleLoader cannot distinguish "never lifecycle-tracked" from
// "hard-uninstalled" (both read as "no `installed_extension` row"). The host
// boot seeder (src/lib/static-bundle-lifecycle.ts) therefore ensures ONE
// platform-scoped ANCHOR row per bundled serverEntry package, keyed by the
// provenance shape built here. The anchor is the durable "this package is
// lifecycle-tracked" memory:
//
//   - the loader's strict allow-list gate activates a bundled package only
//     when a live (active|locked) row exists;
//   - `uninstall` of the anchor row writes an archived TOMBSTONE instead of
//     deleting it (see lifecycle-primitive.ts), so a hard uninstall and an
//     archive converge on the same observable end-state and the boot seeder
//     can never resurrect an operator's uninstall decision.
//
// Provenance is carried IN the row (not via a host-injected predicate) so the
// tombstone decision is process-independent: any process that can run the
// lifecycle primitive tombstones correctly without host wiring.
//
// cinatra#792: the anchor is the TYPED `source.type === "bundled"` discriminant
// (`ExtensionSourceBundled`). The former stringly encoding — `type:"local"`
// with `path:"static-bundle:<name>"` and the version packed into
// `resolvedCommitOrTreeHash` as `bundled@<version>` — is RETIRED with no
// legacy-row reader shims: a legacy anchor row no longer matches
// `isStaticBundleAnchorSource`, so the boot seeder's platform-row adoption
// branch idempotently rewrites it to the typed shape (status preserved).
//
// Pure helpers — no DB, no host imports; testable in isolation.

import type { ExtensionSource, ExtensionSourceBundled } from "./canonical-types";
import { isWorkspaceAnchoredRow } from "./canonical-types";

/**
 * Build the anchor row's typed source block. The bundled package version is a
 * first-class field so the required-in-prod verifier checks the pin against a
 * CONCRETE version instead of treating the anchor as an unverifiable
 * non-registry source. `digest` is the image-recorded content hash of the
 * sealed payload (cinatra#795: recorded at image build by
 * scripts/extensions/record-bundled-digests.mjs and stamped at boot by the
 * lifecycle seeder) — it completes the `<kind>/<slug>/<digest>` identity
 * parity with store-installed packages. Omitted (never an empty string) when
 * no digest is known: every dev boot, and rows seeded before the image
 * recorded one.
 */
export function staticBundleAnchorSource(
  packageName: string,
  version: string,
  digest?: string,
): ExtensionSourceBundled {
  return {
    type: "bundled",
    packageName,
    version,
    ...(typeof digest === "string" && digest.length > 0 ? { digest } : {}),
  };
}

/** Is this row's provenance the static-bundle anchor shape? */
export function isStaticBundleAnchorSource(
  source: ExtensionSource | null | undefined,
): source is ExtensionSourceBundled {
  return !!source && source.type === "bundled";
}

/**
 * The bundled version recorded on an anchor row, or null when the source is
 * not an anchor (or carries no version — fail closed: the required-in-prod
 * verifier then treats it as a mismatch, never a silent pass).
 */
export function staticBundleAnchorVersion(
  source: ExtensionSource | null | undefined,
): string | null {
  if (!isStaticBundleAnchorSource(source)) return null;
  const version = source.version;
  return typeof version === "string" && version.length > 0 ? version : null;
}

// ---------------------------------------------------------------------------
// SOURCE-AWARE INSTALL-ROW PRECEDENCE (the single shared policy).
//
// A package can hold TWO live default rows at once: the platform-scoped BUNDLED
// anchor row for the implementation shipped in the image, and a marketplace
// (verdaccio) row for a version an operator installed. Every row-selection seam
// used to treat that pair as ambiguity and fail closed, so the marketplace
// install activated nothing and the bundled implementation stopped being served
// as well. Nothing was addressable and every UI action 404'd.
//
// The policy is one sentence: a marketplace install OVERRIDES the bundled
// fallback, and the bundled row is the fallback that stays available underneath
// it. It is expressed ONCE, here, and applied by every seam that picks a row
// (install/anchor resolution, setup and action addressing, the installed
// Settings representative row, and the provider-connection writer) so those
// surfaces can never disagree about which row is the package.
//
// WHAT THIS IS NOT. Precedence only SELECTS a candidate. It never makes an
// untrusted row trusted, and it never relaxes an integrity, signature, digest or
// journal gate: the selected row still has to pass every one of them, and when
// it does not, the bundled implementation is what remains. Ambiguity among
// overrides still fails closed, because guessing between two operator installs
// is exactly the case where a wrong answer is unrecoverable.
// ---------------------------------------------------------------------------

/** The row shape the precedence policy reads. Structural on purpose: each seam
 *  carries its own richer row type and passes it through unchanged. */
export type InstallRowForPrecedence = {
  // Structurally loose: every seam carries its own richer row type (and some
  // test fixtures carry a narrowed source union), so the policy reads only the
  // discriminant it actually needs.
  source?: { type?: string } | null;
  isDefault?: boolean;
};

/** A live DEFAULT marketplace row: the override candidate. */
function isMarketplaceOverrideRow(row: InstallRowForPrecedence): boolean {
  return row.isDefault !== false && row.source?.type === "verdaccio";
}

/** A live BUNDLED anchor row: the fallback the image always provides. */
function isBundledFallbackRow(row: InstallRowForPrecedence): boolean {
  return isStaticBundleAnchorSource(row.source as ExtensionSource | null | undefined);
}

/**
 * Winnow a set of LIVE candidate rows for ONE package by source precedence.
 *
 * The caller filters to live rows first (each seam has its own liveness and
 * scope rules) and then applies its own "exactly one" rule to the result, so
 * this function only ever REMOVES candidates:
 *
 *   - exactly one live marketplace default + one or more bundled fallback rows
 *     → just the marketplace row (the override wins);
 *   - more than one live marketplace default → EVERY candidate is dropped, so
 *     the caller's own rule fails closed. Two operator installs competing for
 *     one package is not something to resolve by guessing;
 *   - no marketplace default → the input unchanged (bundled-only, the state
 *     before any marketplace install);
 *   - any candidate whose source is neither bundled nor marketplace → the input
 *     unchanged. Legacy and fixture rows keep their previous behaviour exactly.
 *
 * Order is preserved, because two seams depend on first-match order among
 * equally-ranked rows.
 */
export function applyInstallRowPrecedence<T extends InstallRowForPrecedence>(
  liveRows: readonly T[],
): readonly T[] {
  if (liveRows.length < 2) return liveRows;
  // Conservative: the policy speaks only about the bundled-versus-marketplace
  // pair. A candidate of any other provenance means we do not know the ranking,
  // so nothing is reordered or dropped.
  const classified = liveRows.every(
    (row) => isBundledFallbackRow(row) || row.source?.type === "verdaccio",
  );
  if (!classified) return liveRows;

  const overrides = liveRows.filter(isMarketplaceOverrideRow);
  if (overrides.length === 0) return liveRows;
  if (overrides.length > 1) return [];
  // Exactly one override. It outranks the bundled fallback rows, and any
  // NON-default marketplace sibling stays out of a single-row selection just as
  // it did before.
  return overrides;
}

/**
 * Pick the SINGLE live canonical row for an exact (package, org) scope, or null
 * when none exists OR more than one does. A row is live when its status is
 * `active` OR `locked` (locked = removal-protected, still a live install).
 * Canonical identity is (organization_id, owner_level, owner_id, package_name),
 * so multiple live rows for one (package, org) are legal (different owners). The
 * runtime trust gate must resolve exactly ONE row, so an ambiguous match FAILS
 * CLOSED rather than trusting (and activating) an arbitrary owner's install.
 *
 * SIDE-BY-SIDE VERSIONS (cinatra#1040 S3): with versioned identity a scope can
 * also hold NON-DEFAULT sibling version rows (`isDefault === false`). Single-row
 * surfaces resolve the DEFAULT row — the picker selects EXACTLY ONE live default
 * (a legacy row/fixture without `isDefault` counts as default; the DB enforces
 * at most one default per (org, owner, package)):
 *   - one default + any number of non-default siblings → the default;
 *   - two defaults (cross-owner ambiguity) → null (fail closed, as before);
 *   - ZERO defaults (only non-default siblings remain) → null — a non-default
 *     version row is INVISIBLE to single-row runtime surfaces until the
 *     versioned-activation slice (S4); resolving one here would prematurely
 *     promote it.
 *
 * SUPERSESSION FIRST (cinatra#2698 S4), the same order the sibling seams apply
 * — `pickSingleLiveRowAcrossOrgs` below, `pickActiveInstall`, the installed-rows
 * model and the provider-connection writer. A live WORKSPACE install is the one
 * row in force and supersedes every organization row of the package, so those
 * rows are dropped BEFORE the scope filter and before precedence. Without it
 * this picker disagrees with every other seam about which row is the package:
 * `runInstallAnchorClaimBackstop`
 * (`src/lib/objects/artifact-claim-install-anchor.ts`) loops EVERY live org
 * scope and calls this picker once per scope, so a superseded organization row
 * resolved — and the backstop then activated a claim against a row the rest of
 * the system had already replaced. Scoping is what makes the omission invisible
 * here: the superseding workspace row lives at a DIFFERENT `orgId` than the row
 * it supersedes, so the exact-scope filter alone can never see the pair.
 *
 * SOURCE PRECEDENCE (the shared policy) runs over what supersession leaves, for
 * the same reason it runs in `pickSingleLiveRowAcrossOrgs`. A package that ships
 * in the image AND holds a product install has two live default rows in one
 * scope, and this picker is what the install pipeline's canonical-row deps
 * resolve through — so without the policy that pair reads as cross-owner
 * ambiguity and the install FAILS CLOSED at its own provenance write, rolling
 * back the very install that created the second row. The override wins; the
 * bundled row stays the fallback underneath it. Rows that are genuinely peers
 * still fail closed.
 */
export function pickSingleActiveRow<
  T extends {
    status: string;
    organizationId: string | null;
    ownerLevel?: string;
    ownerId?: string | null;
    isDefault?: boolean;
    source?: { type?: string } | null;
  },
>(rows: readonly T[], orgId: string | null): T | null {
  const live = rows.filter((r) => r.status === "active" || r.status === "locked");
  // Mirrors `effectiveInstallRows` rather than re-deriving it: with a live
  // workspace row present only the org-NULL rows remain candidates, so asking
  // this picker for a superseded organization scope now correctly resolves
  // NOTHING. A row set with no live workspace row is passed through untouched,
  // so every pre-S4 call is byte-identical.
  const effective = live.some((r) =>
    isWorkspaceAnchoredRow({
      ownerLevel: r.ownerLevel ?? "",
      ownerId: r.ownerId ?? null,
      organizationId: r.organizationId ?? null,
    }),
  )
    ? live.filter((r) => (r.organizationId ?? null) === null)
    : live;
  return pickExactOrgActiveRow(effective, orgId);
}

/**
 * THIS ORGANIZATION'S OWN live row — the pre-supersession pick, kept as its own
 * named function because one seam asks that question deliberately.
 *
 * `makeDefaultInstallAnchorResolver`'s `"exact-org"` arm binds the row the
 * install actor's org actually holds, and the owner's ruling of 2026-08-16 kept
 * that arm unchanged when the `org-then-workspace` arm was inverted to
 * workspace-first: the two arms answer different questions, and the install path
 * relies on the exact-scope one to bind the row its own pipeline just finalized.
 * `pickSingleActiveRow` (the EFFECTIVE-row pick, supersession applied) is what
 * every other caller wants; this is the narrow one, named for its question so
 * the distinction is legible instead of implicit.
 *
 * Everything else — scope equality, source precedence, the exactly-one-default
 * rule — is identical, because it is the same body.
 */
export function pickExactOrgActiveRow<
  T extends {
    status: string;
    organizationId: string | null;
    isDefault?: boolean;
    source?: { type?: string } | null;
  },
>(rows: readonly T[], orgId: string | null): T | null {
  const matching = rows.filter(
    (r) => (r.status === "active" || r.status === "locked") && (r.organizationId ?? null) === orgId,
  );
  const ranked = applyInstallRowPrecedence(matching);
  const defaults = ranked.filter((r) => r.isDefault !== false);
  return defaults.length === 1 ? defaults[0] : null;
}

/**
 * WORKSPACE-ANCHOR pick (cinatra#2694 / S3 #2697): the SINGLE live (active|
 * locked) canonical row at the PRODUCT-INSTALL WORKSPACE ANCHOR —
 * `owner_level='workspace'`, `organization_id IS NULL`, `owner_id='__platform__'`
 * — or null when none exists OR more than one does.
 *
 * This is the FALLBACK arm of the runtime card record's trust-anchor
 * resolution: an organization actor whose own org holds no row for the package
 * still resolves the ONE workspace-anchored row that serves every organization.
 *
 * It is deliberately NARROWER than `pickSingleActiveRow(rows, null)`, which
 * would also match `owner_level='platform'` bundled/system anchors at the same
 * org-NULL scope (the DB's org-NULL identity index keys on `owner_level`, so a
 * platform anchor and a workspace row may coexist for one package). That pair
 * no longer fails closed there — the shared source-precedence policy resolves
 * it to the product install — but this pick reaches the workspace row by
 * IDENTITY rather than by source discriminant, so it also resolves a row whose
 * provenance the policy deliberately leaves alone. Bundled/system rows keep
 * their existing path; this pick sees only the product-installed workspace
 * tier. Same exact-one-default rule as the other picks.
 */
export function pickSingleWorkspaceAnchoredActiveRow<
  T extends {
    status: string;
    organizationId: string | null;
    ownerLevel?: string;
    ownerId?: string | null;
    isDefault?: boolean;
  },
>(rows: readonly T[]): T | null {
  const matching = rows.filter(
    (r) =>
      (r.status === "active" || r.status === "locked") &&
      isWorkspaceAnchoredRow({
        ownerLevel: r.ownerLevel ?? "",
        ownerId: r.ownerId ?? null,
        organizationId: r.organizationId ?? null,
      }),
  );
  const defaults = matching.filter((r) => r.isDefault !== false);
  return defaults.length === 1 ? defaults[0] : null;
}

/**
 * The row an install or an update runs on: the host activation (which row the
 * pipeline writes to) and the dispatcher's version check (cinatra#7404) both ask
 * this, so the version that is compared is the version that would be replaced.
 *
 * `ownerLevel` is the tier the caller installs at. Only the workspace tier
 * changes the pick, and only where no organization is named: the workspace row
 * is then taken by identity. Every other call gets the effective row.
 */
export function pickRowForInstall<
  T extends {
    status: string;
    organizationId: string | null;
    ownerLevel?: string;
    ownerId?: string | null;
    isDefault?: boolean;
    source?: { type?: string } | null;
  },
>(rows: readonly T[], orgId: string | null, ownerLevel?: string): T | null {
  return orgId === null && ownerLevel === "workspace"
    ? pickSingleWorkspaceAnchoredActiveRow(rows)
    : pickSingleActiveRow(rows, orgId);
}
