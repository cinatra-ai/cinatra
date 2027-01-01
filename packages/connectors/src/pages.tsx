import { PageHeader } from "@/components/page-header";
import { PageContent } from "@/components/page-content";
import {
  requireAuthSession,
  getActorContext,
  isPlatformAdmin,
} from "@/lib/auth-session";
import {
  readOrgsWithTeamsForUserActiveOnly,
  readProjectsForUser,
} from "@/lib/better-auth-db";
import { GENERATED_CONNECTOR_PAIRED_BRANDS, STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import { Main } from "@/components/layout/main";
import {
  ConnectorsClient,
  type ConnectorCardData,
} from "./connectors-client";
import type { AvailableScopes } from "@/components/access-scope";
import {
  isDefaultScopeSelection,
  parseScopeFilterParam,
  scopeSelectionMatchesAny,
  type NormalizedResourceScope,
} from "@/lib/scope-filter";
import { buildConnectionScopeEntries } from "@/lib/connection-scope-entries";
import { servesOrganization } from "@/lib/connection-use-gate";
import { listNangoConnectionsForScopeFilter } from "@cinatra-ai/extensions/connection-identity-store";
import { readExtensionAccessPolicies } from "@cinatra-ai/extensions/permissions-store";
// Readiness comes from the registry's per-connector probes; importing the
// built-in probe module registers them (side effect).
import "@/lib/connector-readiness.server";
import { readConnectorReadiness } from "@/lib/connector-readiness-read.server";
import {
  listConnectorRegistryEntries,
} from "@/lib/connectors-registry.server";
import {
  resolveInstalledCatalogConnectorIds,
  listRuntimeOnlyConnectorCards,
  readRuntimeInstalledCatalogBrand,
} from "@/lib/installed-connectors.server";
import { isConnectorVisibleToActor } from "@/lib/connector-policy";
import { connectorCatalogDefaultVisibility } from "@/lib/connector-access-config-host";

import {
  resolveReadinessFailSoft,
  type ReadinessSnapshot,
} from "./readiness-fail-soft";

type ConnectorsPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

// cinatra#953 (W3): the scope filter matches REAL granted connections — the
// actor-visible `nango_connection` identity rows and their per-connection
// grant rows — via `buildConnectionScopeEntries` (the former hardcoded
// per-slug pseudo-scope map is deleted): Team/Project/Org selections
// genuinely narrow to connections granted to that concrete locus, and
// Personal shows the actor's own connections.

export async function ConnectorsPage({ searchParams }: ConnectorsPageProps) {
  const session = await requireAuthSession();
  const actor = await getActorContext();
  const resolvedSearchParams = searchParams ? await searchParams : undefined;

  // Build the actor's accessible scopes (organizations they belong to,
  // projects they can read). Used to populate the scope-filter Select.
  const actorUserId = session.user?.id ?? null;
  const orgs = actorUserId ? await readOrgsWithTeamsForUserActiveOnly(actorUserId) : [];
  const activeOrgId = session.session?.activeOrganizationId ?? null;
  const projects =
    actorUserId && activeOrgId ? await readProjectsForUser(actorUserId, activeOrgId) : [];

  // The scope picker shares the hierarchical access combobox with the
  // agent-run permissions page. As a FILTER (not a grant), "Workspace: All"
  // is available to everyone — server-side visibility (isConnectorVisibleToActor)
  // still bounds what each actor can see — so canGrantWorkspace is always true.
  const scopes: AvailableScopes = {
    orgs: orgs.map((org) => ({
      id: org.id,
      name: org.name,
      teams: org.teams.map((t) => ({ id: t.id, name: t.name })),
    })),
    projects: projects.map((p) => ({ id: p.id, name: p.name })),
    canGrantWorkspace: true,
  };

  // The scope tokens the actor may select. "personal" / "workspace" / "admin"
  // are always selectable filters; org / team / project tokens are gated to the
  // actor's memberships. `?scope=` is a comma-separated multi-value OR-filter
  // (cinatra#1074 W5) parsed by the ONE canonical parser: invalid / inaccessible
  // tokens are dropped — never honor a scope the actor can't see — and an empty
  // or workspace-containing selection collapses to the default (the broadest view).
  const accessibleScopeTokens = new Set<string>(["personal", "workspace", "admin"]);
  for (const org of orgs) {
    accessibleScopeTokens.add(`org:${org.id}`);
    for (const team of org.teams) accessibleScopeTokens.add(`team:${team.id}`);
  }
  for (const project of projects) accessibleScopeTokens.add(`project:${project.id}`);
  const effectiveScopeTokens = parseScopeFilterParam(
    resolvedSearchParams?.scope,
    accessibleScopeTokens,
  );

  // REAL granted-connection entries (cinatra#953 W3): one batched identity
  // read (the actor's org's rows + the actor's OWN rows — foreign null-org
  // rows are excluded fail-closed) + one batched grant read, folded into
  // per-connector NormalizedResourceScope entries. Each card also keeps its
  // visibility-tier axis (admin-only cards match the Admin filter), derived
  // from the connector's shipped cinatra/config.json (cinatra#955 — the
  // legacy hand-catalog tier is deleted).
  const connectionRows = actorUserId
    ? (await listNangoConnectionsForScopeFilter(activeOrgId, actorUserId)).filter((row) => servesOrganization(row, activeOrgId))
    : [];
  const connectionPolicies = await readExtensionAccessPolicies(
    "connection",
    connectionRows.map((row) => row.id),
  );
  const scopeEntriesByPackage = buildConnectionScopeEntries(
    connectionRows,
    connectionPolicies,
    actorUserId,
  );
  function connectorScopeEntries(packageId: string): NormalizedResourceScope[] {
    const entries = scopeEntriesByPackage.get(packageId) ?? [];
    return connectorCatalogDefaultVisibility(packageId) === "admin"
      ? [...entries, { locus: "workspace", adminOnly: true }]
      : entries;
  }

  // Readiness resolves through each registry entry's probe (registered by the
  // built-in probe module or at runtime); a connector without a probe reads
  // not connected, cause unknown. An installed version that is not the default one can answer
  // itself (`readConnectorReadiness`). Read only for the cards the actor can see.
  const readinessContext = { userId: session.user?.id ?? null, organizationId: activeOrgId };
  // cinatra#658 (F1): the card filter is now RUNTIME-SOURCED (the #657 payoff).
  // A catalog connector is shown iff it is "installed" for THIS actor — a live
  // (active|locked) addressable canonical `installed_extension` row OR (no
  // addressable row AND bundled in the image). So a runtime-installed catalog
  // connector becomes visible without a rebuild, and an operator-ARCHIVED bundled
  // connector disappears. The actor-scoped installed set is pre-resolved in ONE
  // batched canonical read (vs. one read per card), then the sync filter keys off
  // it (fail-closed for runtime rows + store outage; bundled fallback only for a
  // bundled built-in that legitimately has no row — CG-1).
  const catalogEntries = listConnectorRegistryEntries();
  const installedCatalogIds = await resolveInstalledCatalogConnectorIds(
    catalogEntries.map((entry) => entry.packageId),
    actor,
  );
  const visibleEntries = catalogEntries
    .filter((entry) => installedCatalogIds.has(entry.packageId))
    .filter((entry) => isConnectorVisibleToActor(entry.packageId, actor))
    .filter(
      (entry) =>
        isDefaultScopeSelection(effectiveScopeTokens) ||
        connectorScopeEntries(entry.packageId).some((scopeEntry) =>
          scopeSelectionMatchesAny(effectiveScopeTokens, scopeEntry),
        ),
    );
  // Runtime-ONLY connectors (installed at runtime, NO build-time catalog
  // descriptor) — resolved behind the full trust gate (anchor → integrity →
  // signature → trust). Their card metadata is sourced from the TRUSTED
  // materialized manifest; route vendor/slug are derived from the package name.
  // The scope filter applies to them too (cinatra#1074 W5 — pre-W5 they
  // bypassed the filter entirely): under a non-default selection a
  // runtime-only card shows only when one of its REAL granted-connection
  // entries OR-matches the selection. Deliberately NOT connectorScopeEntries():
  // the catalog default-visibility axis fail-closes an undeclared package to
  // "admin", which would misclassify EVERY runtime-only card as an admin-tier
  // match — the admin-tier axis is a catalog-card concept (codex round-2).
  const runtimeOnlyCards = (await listRuntimeOnlyConnectorCards(actor)).filter(
    (card) =>
      isDefaultScopeSelection(effectiveScopeTokens) ||
      (scopeEntriesByPackage.get(card.packageName) ?? []).some((scopeEntry) =>
        scopeSelectionMatchesAny(effectiveScopeTokens, scopeEntry),
      ),
  );
  const catalogCards: ConnectorCardData[] = await Promise.all(
    visibleEntries.map(async (entry) => {
      // FAIL-SOFT per connector (cinatra#110): one throwing probe degrades its
      // own card to "not connected" instead of 500-ing the whole index.
      const readiness: ReadinessSnapshot = await resolveReadinessFailSoft(entry.slug, () =>
        readConnectorReadiness(entry.packageId, { ...readinessContext, actor }, () =>
          entry.readinessProbe(readinessContext),
        ),
      );
      // Prefer the extension's own self-describing identity (manifest
      // displayName + sanitized logo data URI) over the static host catalog, so
      // a connector renders its own card. Falls back to the catalog displayName
      // (always present). A connector installed at run time is not in the
      // manifest; its declared logo and paired brand are read from its verified
      // package.
      const manifest = STATIC_EXTENSION_MANIFEST[entry.packageId];
      const installed = manifest ? null : await readRuntimeInstalledCatalogBrand(entry.packageId, actor);
      return {
        slug: entry.slug,
        name: manifest?.displayName ?? entry.displayName,
        logo: manifest?.logo ?? installed?.logo,
        pairedBrand: GENERATED_CONNECTOR_PAIRED_BRANDS[entry.packageId] ?? installed?.pairedBrand,
        connected: readiness.connected,
        connectedLabel: readiness.connectedLabel,
        href: entry.setupHref,
      };
    }),
  );
  // Runtime-only cards: their setup href is the dispatch route derived from the
  // trusted package-name identity. No catalog readiness probe exists for a
  // non-catalog connector, so its built-in answer is "not connected".
  const runtimeOnlyCardData: ConnectorCardData[] = await Promise.all(
    runtimeOnlyCards.map(async (card) => {
      const readiness = await readConnectorReadiness(card.packageName, { ...readinessContext, actor }, () => ({
        connected: false,
      }));
      return {
        slug: card.slug,
        name: card.displayName,
        logo: card.logo,
        pairedBrand: card.pairedBrand,
        connected: readiness.connected,
        connectedLabel: readiness.connectedLabel,
        href: `/connectors/${card.vendor}/${card.slug}/setup`,
      };
    }),
  );
  const cards: ConnectorCardData[] = [...catalogCards, ...runtimeOnlyCardData];

  // cinatra#2357 scope 4: both install affordances on this page (the toolbar's
  // "+ Connector" and the closing "Install more connectors" CTA) lead to
  // `/configuration/marketplace`, which is `requireAdminSession`-gated. Read
  // the SAME platform-admin fact that gate reads, from the session we already
  // hold, so a non-admin is never shown a control that leads nowhere.
  const canReachMarketplace = isPlatformAdmin(session);

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Connectors"
        description="Here's a list of your connected services and tools."
        divider={false}
      />
      <PageContent>
        <ConnectorsClient
          cards={cards}
          scopeValue={effectiveScopeTokens}
          scopes={scopes}
          canReachMarketplace={canReachMarketplace}
        />
      </PageContent>
    </Main>
  );
}
