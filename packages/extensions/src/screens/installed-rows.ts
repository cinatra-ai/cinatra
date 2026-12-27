import "server-only";

// ---------------------------------------------------------------------------
// Installed-extension card rows (cinatra#948) — SHARED row model + loader.
//
// One row per installed extension: kind + lifecycle status + install identity
// come from the canonical `installed_extension` record; display fields (name,
// description, vendor, version) are hydrated from the per-kind native
// descriptors + the registry summary — the canonical record is never the
// display-data source.
//
// Extracted from registry-catalog-screen.tsx so the per-extension Settings
// page (design §V) resolves the SAME display/status/version/vendor as the
// installed card — a single package's header must never disagree with its
// card (displayName vs packageName). Both surfaces call `loadInstalledCardRows`
// and read one shared row; there is no second row-hydration code path.
// ---------------------------------------------------------------------------

import "@/lib/extensions";
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import { getEffectiveViewerScope } from "@/lib/marketplace-credentials";
import { registerAllObjectTypes } from "@/lib/register-all-object-types";
import { resolveExtensionDiscoveryContext } from "@/lib/extension-discovery-scope";
import { loadVerdaccioConfigForReads } from "@/lib/verdaccio-config";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import {
  manifestVisibleToScope,
  visibleManifestPackageNames,
} from "@cinatra-ai/extension-types";
import type { ExtensionDiscoveryScope } from "@cinatra-ai/extension-types";
import type { AgentTemplateRecord } from "@cinatra-ai/agents";
import {
  listExtensionPackages,
  CATALOG_PACKUMENT_TIMEOUT_MS,
  CATALOG_HYDRATION_BUDGET_MS,
} from "@cinatra-ai/registries";
import type { AgentPackageSummary } from "@cinatra-ai/registries";
import { comparePluginVersions, isExactVersion } from "@cinatra-ai/registries/src/version-compare";
import {
  discoverActiveExtensionCapabilities,
  discoverArchivedExtensionCapabilities,
  readActiveManifestsFromStore,
  readArchivedManifestsFromStore,
} from "../runtime-discovery-host";
import { listInstalledExtensions } from "../canonical-store";
import {
  isSuppliedDigestSource,
  type ExtensionKind,
  type InstalledExtension,
} from "../canonical-types";
import { applyInstallRowPrecedence } from "../static-bundle-anchor";
import { sourceVersion } from "../lifecycle-ui";
import { isRegistryUnreachable } from "./registry-failure-class";
import { declaredVendorNameForScope, resolveInstalledVendorName } from "./installed-vendor";
import { resolveInstalledRowVisibility } from "./installed-visibility";
import { resolveInstalledDisplayName } from "./installed-display-name";
// §VI source indicator (cinatra#1572) — the pure provenance classifier + the
// resolver that maps the instance-identity registry slots to the two
// authoritative identities the classifier compares against.
import {
  classifyRegistryUrl,
  resolveConfiguredRegistryIdentities,
  type ConfiguredRegistryIdentities,
} from "./extension-source-label";
// The per-extension Settings route builder lives in the pure model module
// (unit-testable without the server-only loader graph); re-exported here for
// the card + any existing importer.
import { settingsHrefFor } from "./extension-settings-model";

export { settingsHrefFor };

// The `workflow` entry is a transitional-bridge tail (cinatra#1035): the
// canonical `ExtensionKind` still carries "workflow" until Slice G retires the
// two static-manifest workflow dev-extensions, so this exhaustive
// `Record<ExtensionKind, …>` must keep the key. It is NEVER indexed at runtime —
// KIND_ORDER (below) excludes workflow, there is no workflow reader facet, and
// the core__0048 CHECK rejects new workflow rows — so no "Workflow" label is
// ever collected or rendered. The key is dropped with the ExtensionKind narrow
// in Slice G.
export const KIND_LABEL: Record<ExtensionKind, string> = {
  agent: "Agent",
  skill: "Skill",
  connector: "Connector",
  artifact: "Artifact",
  workflow: "Workflow",
};

/**
 * Stable render order: the four extension kinds in the platform's canonical
 * order, then name. The removed "workflow" kind is excluded (cinatra#1035), so
 * `loadInstalledCardRows` never collects a workflow row — a persisted workflow
 * install (which the core__0048 migration disposed of) surfaces nowhere.
 */
export const KIND_ORDER: ExtensionKind[] = [
  "agent",
  "skill",
  "connector",
  "artifact",
];

export type InstalledCardRow = {
  kind: ExtensionKind;
  packageName: string;
  displayName: string;
  description: string | null;
  /** Human-readable installed version (already formatted, e.g. with `v`). */
  versionLabel: string | null;
  /** Raw installed semver for update comparison (null when unknowable). */
  rawVersion: string | null;
  vendor: string | null;
  /** Representative canonical row (active > locked > archived precedence). */
  canonical: InstalledExtension | null;
  /** Effective display status. Missing canonical row ⇒ grandfathered active. */
  status: "active" | "locked" | "archived";
  requiredInProd: boolean;
  /**
   * The card's Settings destination — the per-extension Settings page (design
   * §V), one route for every kind. See {@link settingsHrefFor}.
   */
  settingsHref: string;
  visibility: "public" | "private";
};

/** `kind::packageName` — the per-package identity the card list collapses to. */
export function rowKey(kind: string, packageName: string): string {
  return `${kind}::${packageName}`;
}

/**
 * Vendor byline (§VI "{Type} by {Vendor}", cinatra#948 reopen gap 3): the
 * manifest-declared `cinatra.vendor` name, else the registry `author`, else
 * the vendor identity the package's own scope declares in that same manifest
 * (cinatra#3447 — no agent entry declares one of its own), else null (the
 * byline drops the "by"). The raw npm scope segment NEVER renders as the
 * vendor.
 */
export function vendorFor(
  summary: AgentPackageSummary | undefined,
  packageName: string,
): string | null {
  return resolveInstalledVendorName({
    manifestVendorName:
      STATIC_EXTENSION_MANIFEST[packageName]?.vendor?.name ?? summary?.vendorName ?? null,
    author: summary?.author ?? null,
    scopeVendorName: declaredVendorNameForScope(
      Object.values(STATIC_EXTENSION_MANIFEST),
      packageName,
    ),
  });
}

/** Raw installed semver from canonical source provenance. An uploaded package has
 *  no version in its source; its row carries the one that was installed. */
export function rawInstalledVersion(ext: InstalledExtension | null): string | null {
  if (!ext) return null;
  if (ext.source.type === "verdaccio" || ext.source.type === "bundled") {
    return ext.source.version;
  }
  return isSuppliedDigestSource(ext.source) ? (ext.version ?? null) : null;
}

// Minimal structural shapes of the per-kind native descriptors the reader
// facets return (`DiscoveredCapabilities.byKind` is `unknown[]` by design —
// each kind's native shape belongs to its own package).
type SkillDescriptorLike = {
  packageName?: string | null;
  name?: string;
  description?: string | null;
};
type ConnectorDescriptorLike = {
  packageId: string;
  slug: string;
  displayName: string;
};
type ArtifactDescriptorLike = {
  /** listActive returns object-type defs (`type: "@scope/pkg:slug"`) … */
  type?: string;
  /** … listArchived returns package-level fallback rows. */
  packageName?: string;
};

type CatalogContext = {
  ownScope: string | null;
  isMarketplace: boolean;
};

function isOwnPackage(catalog: CatalogContext, packageName: string): boolean {
  return catalog.ownScope != null && packageName.startsWith(`${catalog.ownScope}/`);
}

// Only visibility needs proof of publication. Keep the full summary for display.
function catalogVisibility(
  catalog: CatalogContext,
  packageName: string,
  installed: string | null,
  summary: AgentPackageSummary | undefined,
  nativeVisibility: InstalledCardRow["visibility"] | null,
): InstalledCardRow["visibility"] {
  const listed = summary?.packageVersion;
  const hasCatalogSummary = summary != null && (
    !isOwnPackage(catalog, packageName) ||
    (catalog.isMarketplace &&
      installed != null && isExactVersion(installed) &&
      listed != null && isExactVersion(listed) &&
      comparePluginVersions(installed, listed) !== "installed-newer")
  );
  return resolveInstalledRowVisibility({
    nativeVisibility,
    origin: hasCatalogSummary ? summary?.origin : null,
    hasCatalogSummary,
  });
}

/**
 * Collapse a kind's native descriptors into per-package card rows, hydrating
 * display fields from descriptor + registry summary.
 */
function collapseKindRows(input: {
  kind: ExtensionKind;
  descriptors: unknown[];
  catalog: CatalogContext;
  status: "active" | "archived";
  availableByName: Map<string, AgentPackageSummary>;
  canonicalByKey: Map<string, { row: InstalledExtension; requiredInProd: boolean }>;
}): InstalledCardRow[] {
  const { kind, descriptors, availableByName, canonicalByKey } = input;
  const byPackage = new Map<string, InstalledCardRow>();

  for (const descriptor of descriptors) {
    let packageName: string | null = null;
    let nativeName: string | null = null;
    let nativeDescription: string | null = null;
    let nativeVersion: string | null = null;
    let nativeVisibility: "public" | "private" | null = null;

    if (kind === "agent") {
      const t = descriptor as AgentTemplateRecord;
      packageName = t.packageName ?? null;
      nativeName = t.name ?? null;
      nativeDescription = t.description ?? null;
      nativeVersion = t.packageVersion ?? null;
      // The agent native row carries its registry origin — prefer it over the
      // summary (a private agent beyond the registry page cap must not render
      // a "public" badge).
      nativeVisibility = t.origin?.visibility === "private" ? "private" : t.origin ? "public" : null;
    } else if (kind === "skill") {
      const s = descriptor as SkillDescriptorLike;
      packageName = s.packageName ?? null;
      nativeName = s.name ?? null;
      nativeDescription = s.description ?? null;
    } else if (kind === "connector") {
      const c = descriptor as ConnectorDescriptorLike;
      packageName = c.packageId;
      nativeName = c.displayName;
    } else if (kind === "artifact") {
      const a = descriptor as ArtifactDescriptorLike;
      packageName = a.packageName ?? (a.type ? a.type.split(":")[0] : null);
    }
    // No `else`: KIND_ORDER only drives the four extension kinds. A descriptor
    // for any other (bridge-tolerated) kind leaves packageName null and is
    // skipped below — never crashing on an unexpected kind (cinatra#1035).
    if (!packageName) continue;

    const existing = byPackage.get(packageName);
    if (existing) {
      // Multiple native descriptors for one package (an agent pack's templates,
      // a skill pack's skills, an artifact pack's object types) collapse to ONE
      // card; a multi-descriptor package falls back to the registry title so
      // the card is not mislabeled with an arbitrary member's name.
      const summary = availableByName.get(packageName);
      if (summary?.title) {
        existing.displayName = resolveInstalledDisplayName({
          nativeName: null,
          registryTitle: summary.title,
          manifestDisplayName: STATIC_EXTENSION_MANIFEST[packageName]?.displayName,
          packageName,
        });
      }
      continue;
    }

    const summary = availableByName.get(packageName);
    const canonical = canonicalByKey.get(rowKey(kind, packageName)) ?? null;
    const canonicalRow = canonical?.row ?? null;
    const status: InstalledCardRow["status"] =
      input.status === "archived"
        ? "archived"
        : canonicalRow?.status === "locked"
          ? "locked"
          : "active";
    const rawVersion = nativeVersion ?? rawInstalledVersion(canonicalRow);
    const versionLabel = nativeVersion
      ? `v${nativeVersion}`
      : canonicalRow
        ? sourceVersion(canonicalRow)
        : summary?.packageVersion
          ? `v${summary.packageVersion}`
          : null;

    const settingsHref = settingsHrefFor(kind, packageName);

    byPackage.set(packageName, {
      kind,
      packageName,
      // §VI card title. The artifact-kind descriptor carries no name (unlike
      // agent/skill/connector), and a locked/system extension has no
      // marketplace catalog summary — so its self-declared `cinatra.displayName`
      // (the same generated static manifest `vendorFor` reads for the byline)
      // is the source that rescues it from falling to the raw package name
      // (cinatra#1570). Registry-listed packages keep their catalog title.
      displayName: resolveInstalledDisplayName({
        nativeName,
        registryTitle: summary?.title ?? null,
        manifestDisplayName: STATIC_EXTENSION_MANIFEST[packageName]?.displayName ?? null,
        packageName,
      }),
      description: nativeDescription ?? summary?.description ?? null,
      versionLabel,
      rawVersion,
      vendor: vendorFor(summary, packageName),
      canonical: canonicalRow,
      status,
      requiredInProd: canonical?.requiredInProd ?? false,
      settingsHref,
      visibility: catalogVisibility(input.catalog, packageName, rawVersion, summary, nativeVisibility),
    });
  }

  return [...byPackage.values()];
}

/**
 * Runtime-only connectors (no build-time catalog descriptor — e.g. a
 * runtime-installed schema-config connector) are invisible to the connector
 * reader facet, which lists the build-time catalog. Union them in from the
 * canonical gate under the SAME owner-scope visibility the connector facet
 * applies (the catalog carries no per-owner visibility of its own, so this is
 * visibility-equivalent, not a bypass).
 */
function runtimeOnlyConnectorRows(input: {
  manifests: Awaited<ReturnType<typeof readActiveManifestsFromStore>>;
  status: "active" | "archived";
  catalogPackageIds: Set<string>;
  catalog: CatalogContext;
  scope: ExtensionDiscoveryScope;
  availableByName: Map<string, AgentPackageSummary>;
  canonicalByKey: Map<string, { row: InstalledExtension; requiredInProd: boolean }>;
}): InstalledCardRow[] {
  const runtimeOnly = input.manifests.filter(
    (m) => m.kind === "connector" && !input.catalogPackageIds.has(m.packageName),
  );
  if (runtimeOnly.length === 0) return [];
  const visible = visibleManifestPackageNames(runtimeOnly, input.scope);

  const rows: InstalledCardRow[] = [];
  for (const packageName of visible) {
    const summary = input.availableByName.get(packageName);
    const canonical = input.canonicalByKey.get(rowKey("connector", packageName)) ?? null;
    const canonicalRow = canonical?.row ?? null;
    const rawVersion = rawInstalledVersion(canonicalRow);
    const scopedMatch = /^@([^/]+)\/(.+)$/.exec(packageName);
    rows.push({
      kind: "connector",
      packageName,
      displayName: summary?.title ?? (scopedMatch ? scopedMatch[2] : packageName),
      description: summary?.description ?? null,
      versionLabel: canonicalRow ? sourceVersion(canonicalRow) : null,
      rawVersion,
      vendor: vendorFor(summary, packageName),
      canonical: canonicalRow,
      status:
        input.status === "archived"
          ? "archived"
          : canonicalRow?.status === "locked"
            ? "locked"
            : "active",
      requiredInProd: canonical?.requiredInProd ?? false,
      settingsHref: settingsHrefFor("connector", packageName),
      visibility: isOwnPackage(input.catalog, packageName)
        ? catalogVisibility(input.catalog, packageName, rawVersion, summary, null)
        : summary?.origin?.visibility === "private" ? "private" : "public",
    });
  }
  return rows;
}

/**
 * SKILL, both sides (cinatra#3569). The skill reader facet
 * (`packages/skills/src/extension-handler.ts`) intersects the skill catalog
 * against the owner-visible lifecycle-live package set by PACKAGE NAME
 * (`live.has(skill.packageName)`). The allowlisted chat-successor skill packages
 * register their catalog rows under the privileged VIRTUAL `@cinatra-ai/chat`
 * name (`extension-skill-resolver.ts`), which is "never a real installable
 * package" and so is never in that set — the join therefore drops every one of
 * their rows and the facet resolves no descriptor for them, on the live side AND
 * the archived side, because both facets return through that one filter. Their
 * canonical `installed_extension` rows were then drawn nowhere, against §III.3
 * ("no row is dropped or double-counted across views, and every view's count is
 * exact").
 *
 * Give the kind the same package-level fallback the artifact kind was given in
 * cinatra#3533: one descriptor per scope-VISIBLE PACKAGE the surviving
 * descriptors do not already cover (several owner identities of one pack
 * collapse to a single descriptor), under the SAME shared owner-scope manifest
 * gate the facet applies — so a fallback row is never MORE visible than a
 * facet-resolved one.
 *
 * It carries NO per-skill content: no skill name, no description, no count.
 * That is deliberate, and it is the facet's own recorded reason: the skill
 * catalog holds per-owner PRIVATE rows joined to manifests only by package name,
 * so reading one back out on a package-name match would risk a cross-org leak
 * when two orgs author a private skill under a colliding name. The card says
 * only that the package is installed — which the actor already sees from the
 * same canonical row for every other kind — and everything it draws (name,
 * version, lifecycle status, kind label, settings href) comes from
 * `collapseKindRows`, the same road every other kind's row travels. No skill id,
 * namespace or reader-facet predicate changes.
 */
function skillDescriptorsWithFallback(input: {
  resolved: unknown[];
  manifests: Awaited<ReturnType<typeof readActiveManifestsFromStore>>;
  scope: ExtensionDiscoveryScope;
}): unknown[] {
  const descriptors = [...input.resolved];
  const resolvedPackages = new Set(
    (descriptors as SkillDescriptorLike[])
      .map((descriptor) => descriptor.packageName ?? null)
      .filter((packageName): packageName is string => packageName !== null),
  );
  const uncovered = visibleManifestPackageNames(
    input.manifests.filter((manifest) => !resolvedPackages.has(manifest.packageName)),
    input.scope,
  );
  for (const packageName of uncovered) {
    descriptors.push({ packageName } satisfies SkillDescriptorLike);
  }
  return descriptors;
}

function sortRows(rows: InstalledCardRow[]): InstalledCardRow[] {
  return rows.sort((a, b) => {
    const kindDelta = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind);
    if (kindDelta !== 0) return kindDelta;
    return a.displayName.localeCompare(b.displayName);
  });
}

export type LoadedInstalledCardRows = {
  ownScope: string | null;
  active: InstalledCardRow[];
  archived: InstalledCardRow[];
  /** Registry catalog entries by packageName (newest published version, author). */
  availableByName: Map<string, AgentPackageSummary>;
  /** Resolved per-actor discovery scope (the caller reuses `organizationId`). */
  scope: ExtensionDiscoveryScope;
  /**
   * The two authoritative configured registry identities (marketplace remote +
   * instance local slot) the §VI card's source indicator (cinatra#1572)
   * classifies each row's verdaccio registryUrl against. ADDITIVE — the §V
   * Settings page consumer ignores it, so that surface is unchanged (AC4).
   */
  registryIdentities: ConfiguredRegistryIdentities;
};

/**
 * Load and build the installed-extension rows (active + archived) for the
 * actor's session. The single source of truth for the installed card list AND
 * the per-extension Settings page — both must resolve the same row for a given
 * (kind, packageName), so neither surface re-hydrates display data on its own.
 */
export async function loadInstalledCardRows(
  session: Parameters<typeof resolveExtensionDiscoveryContext>[0],
  opts: { query?: string } = {},
): Promise<LoadedInstalledCardRows> {
  // Resolve VerdaccioConfig once and thread it through registry calls. Without
  // explicit config, ensureConfig inside listExtensionPackages fail-fast throws.
  const verdaccioConfig = await loadVerdaccioConfigForReads();

  // Resolve vendorScope for the visibility filter from approved-vendor state
  // (or legacy publish-token presence), not from the freely-editable
  // instanceNamespace, so an unapproved consumer can't impersonate a vendor.
  const identity = readInstanceIdentity();
  const ownScope = identity ? `@${identity.instanceNamespace}` : null;
  const vendorScope = getEffectiveViewerScope(identity);

  // §VI source indicator (cinatra#1572): resolve the two configured registry
  // identities ONCE from the CONFIGURED slots only (AC1: "from marketplace" is a
  // match against the *configured* marketplace identity). The marketplace
  // identity is the remote slot URL, else null — no product-default host guess;
  // the legacy top-level `registryUrl` is intentionally NOT threaded here (the
  // identity read shim already routes a legacy remote into `registries.remote`
  // and a legacy loopback into `registries.local`, so reusing it would collapse
  // both identities and mislabel a local-registry row as marketplace,
  // codex#1572). The instance identity is the local slot only. A verdaccio row
  // matching neither configured identity resolves to `unknown`.
  const registryIdentities = resolveConfiguredRegistryIdentities({
    remoteUrl: identity?.registries?.remote?.url ?? null,
    localUrl: identity?.registries?.local?.url ?? null,
  });
  const catalog = {
    ownScope,
    isMarketplace: classifyRegistryUrl(verdaccioConfig?.registryUrl, registryIdentities) === "marketplace",
  };

  // Resolve the per-actor discovery context once (session → actor + visibility
  // scope). Each per-kind reader facet applies this resolved scope.
  const { actor, scope } = await resolveExtensionDiscoveryContext(
    session,
    vendorScope ?? null,
  );

  // Warm the object-type registry so the artifact reader facet sees the
  // bundled artifact types even when this page is the first surface rendered
  // by a fresh server process.
  registerAllObjectTypes();

  // Kind-authoritative registry page (packument-level metadata for ALL kinds) —
  // the display hydration + update-detection source. Started FIRST so it
  // overlaps the canonical read below.
  //
  // FAIL-SOFT (cinatra#2539): the registry is an OPTIONAL hydration source —
  // every field it contributes (catalog title, description, author, published
  // version) already has a native-descriptor / static-manifest / package-name
  // fallback. Before this catch, a registry that was down or unreachable
  // rejected this promise, rejected the whole `Promise.all`, and took the
  // ENTIRE installed-extension catalog with it: an operator whose local
  // Verdaccio was not running could not see the extensions they had installed.
  // A registry failure now degrades to "no registry hydration" and the rows
  // still render.
  const availableOutcome_ = listExtensionPackages(
    {
      query: opts.query,
      limit: 200,
      viewerScope: vendorScope,
      // This is a PAGE RENDER, so it opts into the lossy bounds (they are not
      // defaults — a search tool that must not drop a matching package leaves
      // them off and keeps the answer-completely-or-throw contract).
      fetchTimeoutMs: CATALOG_PACKUMENT_TIMEOUT_MS,
      hydrationBudgetMs: CATALOG_HYDRATION_BUDGET_MS,
    },
    verdaccioConfig,
  ).then(
    // Settled into a NON-REJECTING outcome the moment the promise is created.
    // The decision (degrade vs rethrow) is made below, at the point of use —
    // but the handler must be attached HERE: this promise is started before the
    // canonical read is awaited, so a handler attached later would leave a
    // window in which a fast registry rejection is an unhandled rejection, and
    // would lose the registry error entirely if the canonical read rejected.
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  // Canonical rows ANNOTATE the discovered (already visibility-filtered) rows
  // with lifecycle status / requiredInProd / installed version.
  //
  // ONE read, threaded (cinatra#2539). `installed_extension` is the SAME input
  // for the two discovery dispatchers and the two coarse connector-manifest
  // reads below, so this page used to issue FIVE identical full-table reads per
  // render (one here, one per manifest read, one inside each dispatcher) —
  // measured at ~1.3 s each on a 89-row instance, ~6.8 s of duplicated database
  // work for a single page. The snapshot is read once and passed down; each
  // reader applies its kind filter in memory, which is what the SQL predicate
  // did.
  const canonicalRows = await listInstalledExtensions();

  const [
    availableOutcome,
    discoveredActive,
    discoveredArchived,
    activeManifests,
    archivedManifests,
    activeArtifactManifests,
    activeSkillManifests,
    archivedSkillManifests,
  ] = await Promise.all([
      availableOutcome_,
      // Active = canonical dispatcher across ALL kinds: installed_extension
      // (active|locked) gate ∩ each kind's visibility reader facet.
      discoverActiveExtensionCapabilities({ actor, scope, canonicalRows }),
      // Archived twin: archived candidate manifests ∩ each kind's listArchived
      // reader facet — the same actor-scoped per-kind visibility.
      discoverArchivedExtensionCapabilities({ actor, scope, canonicalRows }),
      // Coarse manifest reads for the runtime-only-connector union below (the
      // union re-applies the shared owner-scope gate before rendering).
      readActiveManifestsFromStore({ kind: "connector", canonicalRows }),
      readArchivedManifestsFromStore({ kind: "connector", canonicalRows }),
      // The artifact twin of that coarse read (cinatra#3533), for the
      // package-level artifact descriptors derived below. It rides the SAME
      // threaded canonical snapshot and applies its kind filter in memory, so
      // it costs no extra database read.
      readActiveManifestsFromStore({ kind: "artifact", canonicalRows }),
      // The SKILL twin of that coarse read (cinatra#3569). The skill reader
      // facet joins its catalog to the manifests by PACKAGE NAME, and the
      // allowlisted chat-successor packages' catalog rows carry the privileged
      // VIRTUAL `@cinatra-ai/chat` name instead of their own, so that join drops
      // them on BOTH the live and the archived side (`listActive` and
      // `listArchived` return through the one filter) — so both sides need the
      // read. Like the artifact twin it rides the SAME threaded canonical
      // snapshot and applies its kind filter in memory, so it costs no extra
      // database read.
      readActiveManifestsFromStore({ kind: "skill", canonicalRows }),
      readArchivedManifestsFromStore({ kind: "skill", canonicalRows }),
    ]);

  // FAIL-SOFT, narrowly (cinatra#2539). The registry is an OPTIONAL hydration
  // source: every field it contributes has a native-descriptor /
  // static-manifest / package-name fallback. Before this, a registry that was
  // down or unreachable rejected the whole `Promise.all` and took the ENTIRE
  // installed-extension catalog with it — an operator whose local Verdaccio was
  // not running could not see the extensions they had installed.
  //
  // Only the UNREACHABLE class degrades. A registry that answers 401/403/404,
  // or any failure shape this code does not positively recognise, still
  // propagates: see `isRegistryUnreachable`.
  let available: AgentPackageSummary[];
  if (availableOutcome.ok) {
    available = availableOutcome.value;
  } else {
    if (!isRegistryUnreachable(availableOutcome.error)) throw availableOutcome.error;
    console.warn(
      "[installed-rows] registry unreachable — rendering rows without registry hydration " +
        "(titles/descriptions/versions fall back to the native descriptors):",
      availableOutcome.error instanceof Error
        ? availableOutcome.error.message
        : availableOutcome.error,
    );
    available = [];
  }

  // Fail loud, never silent: an unmigrated kind means live/archived manifests
  // exist for it but no reader facet resolved — i.e. the `@/lib/extensions`
  // handler registration did not run in this runtime.
  for (const [label, discovered] of [
    ["active", discoveredActive],
    ["archived", discoveredArchived],
  ] as const) {
    if (discovered.unmigratedKinds.length > 0) {
      console.error(
        `[installed-rows] runtime discovery returned UNMIGRATED kinds for the ${label} ` +
          `list: ${discovered.unmigratedKinds.join(", ")}. Those kinds' rows are missing. ` +
          "Verify the `@/lib/extensions` side-effect import ran.",
      );
    }
  }

  // Registry catalog entries by packageName: display hydration + the
  // update-available comparison.
  const availableByName = new Map(available.map((entry) => [entry.packageName, entry]));

  // Canonical annotation map keyed kind::packageName, built ONLY from rows
  // whose install identity is visible to the actor's resolved scope. Within
  // the actor-visible identities: locked > active > archived (if ANY visible
  // identity is locked, the card carries the locked indicator). requiredInProd
  // ORs across the visible identities.
  const STATUS_RANK: Record<string, number> = { locked: 0, active: 1, archived: 2 };
  // cinatra#2698 (S4, change 5): the card is annotated from the package's
  // EFFECTIVE row. A live workspace install supersedes every organization row of
  // the same package, so a superseded row must not contribute its version,
  // status or required-in-prod flag to the ONE card the list draws — without
  // this filter a card could show the archived organization row's version beside
  // the workspace row's live status. The superseded row is still reachable in
  // its own right: it keeps its identity, so the ARCHIVED list surfaces it for
  // an authorized admin to restore once the workspace install is gone (change 4).
  const packagesWithLiveWorkspaceRow = new Set(
    canonicalRows
      .filter(
        (r) =>
          (r.status === "active" || r.status === "locked") &&
          r.ownerLevel === "workspace" &&
          (r.organizationId ?? null) === null,
      )
      .map((r) => r.packageName),
  );
  /** A row supersession has already ruled out: an organization row of a package
   *  that has a live workspace install. */
  const isSuperseded = (row: InstalledExtension): boolean =>
    (row.organizationId ?? null) !== null &&
    packagesWithLiveWorkspaceRow.has(row.packageName);

  // SOURCE PRECEDENCE (the shared policy): when a package ships in the image and
  // also has a product install, both rows are live, and which one the card
  // represents decides which version Archive / Activate / Reinstall act on. The
  // Settings card must name the SAME row setup, action dispatch and the provider
  // writer resolve.
  //
  // It runs AFTER supersession and only over what supersession leaves. The two
  // rules answer different questions and must not re-decide each other: which
  // PRODUCT-INSTALLED row is in force is supersession's answer (a live workspace
  // install beats every organization row), and precedence never revisits it.
  // Precedence answers only whether a product install outranks the copy bundled
  // in the image, and refuses to guess between rows that are genuinely peers.
  // Feeding it the superseded rows would make an org row and the workspace row
  // that replaced it look like competing peers, and the card would name neither.
  //
  // Applied over the LIVE rows only, so the archived-tombstone collapse below is
  // untouched. Precedence is a PER-PACKAGE policy, so the live rows are grouped
  // by the same kind::packageName key the card map uses before it is applied.
  const liveByKey = new Map<string, InstalledExtension[]>();
  for (const row of canonicalRows) {
    if (!manifestVisibleToScope(row, scope)) continue;
    if (STATUS_RANK[row.status] >= 2) continue;
    if (isSuperseded(row)) continue;
    const key = rowKey(row.kind, row.packageName);
    liveByKey.set(key, [...(liveByKey.get(key) ?? []), row]);
  }
  const rankedLiveIds = new Set<string>();
  for (const rows of liveByKey.values()) {
    for (const row of applyInstallRowPrecedence(rows)) rankedLiveIds.add(row.id);
  }
  const canonicalByKey = new Map<string, { row: InstalledExtension; requiredInProd: boolean }>();
  for (const row of canonicalRows) {
    if (!manifestVisibleToScope(row, scope)) continue;
    if (isSuperseded(row)) continue;
    if (STATUS_RANK[row.status] < 2 && !rankedLiveIds.has(row.id)) continue;
    const key = rowKey(row.kind, row.packageName);
    const existing = canonicalByKey.get(key);
    if (!existing) {
      canonicalByKey.set(key, { row, requiredInProd: row.requiredInProd });
      continue;
    }
    existing.requiredInProd = existing.requiredInProd || row.requiredInProd;
    if (STATUS_RANK[row.status] < STATUS_RANK[existing.row.status]) {
      existing.row = row;
    }
  }

  // Build-time connector catalog ids (for the runtime-only union).
  const catalogConnectorIds = new Set(
    ((discoveredActive.byKind.connector ?? []) as ConnectorDescriptorLike[])
      .concat((discoveredArchived.byKind.connector ?? []) as ConnectorDescriptorLike[])
      .map((c) => c.packageId),
  );

  // ARTIFACT, the active side (cinatra#3533). The artifact reader facet
  // (`artifact-handler.ts` `listActive`) resolves rows out of the IN-MEMORY
  // object-type registry, and that registry is populated only by the build-time
  // bundle scan — `registerArtifactExtensions` in
  // `packages/objects/src/integration/register-artifact-extensions.ts`, rooted
  // at the dev-bundle `extensions/` directory by
  // `src/lib/register-all-object-types.ts`. A pack installed at RUNTIME from
  // the marketplace is never copied into that scanned tree, so it registers no
  // descriptor, the facet returns nothing for it, and its row was dropped from
  // the list §III opens by saying it "manage[s] installed agents, skills,
  // connectors, and artifacts".
  //
  // The archived side of this same kind already has the fallback: `listArchived`
  // derives a package-level `{ packageName }` descriptor per scope-visible
  // archived manifest. Give the live side the same one — one descriptor per
  // scope-VISIBLE PACKAGE (several owner identities of one pack collapse to a
  // single descriptor, as they do on the archived side), under the SAME shared owner-scope
  // gate the facet applies (so a runtime-only row is never MORE visible than a
  // registered one), and only for packages the registry did not already
  // resolve. Everything the row draws — name, version, lifecycle status, kind
  // label, settings href — then comes from `collapseKindRows`, the same road
  // every other kind's row travels.
  const activeArtifactDescriptors = [...(discoveredActive.byKind.artifact ?? [])];
  const registeredArtifactPackages = new Set(
    (activeArtifactDescriptors as ArtifactDescriptorLike[])
      .map((a) => a.packageName ?? (a.type ? a.type.split(":")[0] : null))
      .filter((packageName): packageName is string => packageName !== null),
  );
  const runtimeOnlyArtifactPackages = visibleManifestPackageNames(
    activeArtifactManifests.filter((m) => !registeredArtifactPackages.has(m.packageName)),
    scope,
  );
  for (const packageName of runtimeOnlyArtifactPackages) {
    activeArtifactDescriptors.push({ packageName } satisfies ArtifactDescriptorLike);
  }

  const activeSkillDescriptors = skillDescriptorsWithFallback({
    resolved: discoveredActive.byKind.skill ?? [],
    manifests: activeSkillManifests,
    scope,
  });
  const archivedSkillDescriptors = skillDescriptorsWithFallback({
    resolved: discoveredArchived.byKind.skill ?? [],
    manifests: archivedSkillManifests,
    scope,
  });

  const active = sortRows([
    ...KIND_ORDER.flatMap((kind) =>
      collapseKindRows({
        kind,
        descriptors:
          kind === "artifact"
            ? activeArtifactDescriptors
            : kind === "skill"
              ? activeSkillDescriptors
              : (discoveredActive.byKind[kind] ?? []),
        status: "active",
        catalog,
        availableByName,
        canonicalByKey,
      }),
    ),
    ...runtimeOnlyConnectorRows({
      manifests: activeManifests,
      status: "active",
      catalogPackageIds: catalogConnectorIds,
      catalog,
      scope,
      availableByName,
      canonicalByKey,
    }),
  ]);

  // NOTE deliberately NOT filtered against the active rows: "live wins" is a
  // per-IDENTITY rule (readArchivedManifestsFromStore already excludes any
  // identity that also has a live row). A package live under ONE visible
  // identity while ARCHIVED under another must still surface here, or the
  // archived install's Restore becomes unreachable.
  const archived = sortRows([
    ...KIND_ORDER.flatMap((kind) =>
      collapseKindRows({
        kind,
        descriptors:
          kind === "skill"
            ? archivedSkillDescriptors
            : (discoveredArchived.byKind[kind] ?? []),
        status: "archived",
        catalog,
        availableByName,
        canonicalByKey,
      }),
    ),
    ...runtimeOnlyConnectorRows({
      manifests: archivedManifests,
      status: "archived",
      catalogPackageIds: catalogConnectorIds,
      catalog,
      scope,
      availableByName,
      canonicalByKey,
    }),
  ]);

  return { active, archived, availableByName, scope, registryIdentities, ownScope };
}
