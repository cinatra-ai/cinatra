import "server-only";

// Post-install "needs configuration" resolver (cinatra #1057).
//
// The install closure is PRESENCE-only by design — an install never blocks on
// configuration. This resolver surfaces the follow-up: after an AGENT extension
// is installed, which of its REQUIRED connector dependencies still need to be
// CONFIGURED before the agent can actually run.
//
// SCOPE (owner ruling, #1057 (a)): this need arises for exactly one case — an
// agent whose required dependency set includes connectors. So the resolver only
// considers agent-kind roots and their REQUIRED (non-peer) connector
// dependencies; every other kind, and every optional/peer connector edge, is
// out of scope and carries no configuration-needs surface.
//
// DIRECT required catalog connectors, each by its OWN probe (ratified chaining, per-
// connector-AUTHORITATIVE): the agent's card surfaces the connectors the agent
// itself requires, each evaluated by that connector's OWN readiness probe — the
// SAME probe the /connectors card grid and setup-page badge read. It does NOT
// descend into a facade connector's transitive base/oauth dependencies. That is
// deliberate and is the ratified decision's core rationale: a facade's probe
// already reflects the real chained end-state (a saved connection cannot exist
// unless its required base is satisfied), while the probe-less base connectors
// (*-oauth / social-media / …) have unknown readiness. Folding or descending
// into them would leave every facade perpetually not-ready. Each base's readiness
// is surfaced as its OWN row on the /connectors grid, never folded here.
//
// A failed or absent probe leaves readiness unknown. The badge still offers
// setup, but only a confirmed missing connection can refuse a start.
//
// As the start does, the summary also names a needed connector that is archived,
// and one outside the catalog that is not installed for the person's
// organization. Such a connector has no setup page; it links to all connectors.

import type { ActorContext } from "@/lib/authz/actor-context";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import {
  getConnectorSetupHref,
  resolveConnectorBadgeState,
  type ConnectorReadiness,
  type ConnectorReadinessContext,
} from "@/lib/connectors-registry.server";
import { getConnectorDescriptorByPackageId } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { connectorKeyFromPackageName } from "@/lib/connector-connection-declaration";
import {
  summarizeConfigurationNeeds,
  type ConfigurationNeedsSummary,
  type ConnectorReadinessRow,
} from "@/lib/extension-dependency-ux";
import type {
  ExtensionDependency,
  ExtensionKind,
} from "@cinatra-ai/extensions/canonical-types";

/**
 * A required (non-peer) dependency edge that must be present to run — the SAME
 * predicate `dependency-closure.isInstallBlockingEdge` keys on. Inlined (rather
 * than imported) to keep this resolver off the closure module's heavier graph.
 */
function isRequiredEdge(dep: ExtensionDependency): boolean {
  return dep.requirement === "required" && dep.edgeType !== "peer";
}

/** The minimal installed-extension shape the resolver reads (kind + edges). */
export type AgentConfigurationTarget = {
  kind: ExtensionKind;
  packageName: string;
  dependencies: readonly ExtensionDependency[];
};

/** `actor` names the person's organization, which an install belongs to. */
type ConfigurationNeedsContext = ConnectorReadinessContext & { actor?: ActorContext };

/**
 * Resolve the "needs configuration" summary for one installed extension.
 *
 * Only an AGENT root is in scope: a non-agent kind short-circuits to an empty
 * summary without probing. For an agent, each DIRECT REQUIRED connector is
 * checked exactly once (dedup by packageId): an archived one is missing, a
 * catalog connector is asked through its own readiness probe, and one outside
 * the catalog is asked whether it is installed (not at all without `actor`).
 * Non-connector deps and optional/peer edges are skipped. Returns the pure
 * summary the card renders.
 */
export async function resolveAgentConfigurationNeeds(
  target: AgentConfigurationTarget,
  ctx: ConfigurationNeedsContext,
): Promise<ConfigurationNeedsSummary> {
  const [summary] = await resolveConfigurationNeedsBatch([target], ctx);
  return summary!;
}

/**
 * A probe cache for ONE resolution pass (cinatra#2539).
 *
 * `resolveConnectorBadgeState` is a live readiness probe — a database read, and
 * for most connectors a call out to the connection broker. Its result is a
 * property of the CONNECTOR and the viewer, not of the agent that happens to
 * depend on it, so within a single pass a given `packageId` is probed exactly
 * once and every agent that requires it reads the same answer. Keyed on the
 * promise so concurrent requesters share the in-flight probe rather than
 * starting a second one.
 */
type ProbeCache = Map<string, Promise<ConnectorReadiness>>;

/**
 * How many connector readiness probes may be in flight at once (cinatra#2539).
 * Enough to keep the page's probes overlapping; small enough that a catalog
 * full of distinct connectors cannot burst the database / connection broker.
 */
const PROBE_CONCURRENCY = 8;

function probeOnce(
  cache: ProbeCache,
  packageId: string,
  ctx: ConnectorReadinessContext,
): Promise<ConnectorReadiness> {
  const inFlight = cache.get(packageId);
  if (inFlight) return inFlight;
  const started = resolveConnectorBadgeState(packageId, ctx).catch(
    (): ConnectorReadiness => ({ connected: false, unknown: true }),
  );
  cache.set(packageId, started);
  return started;
}

/**
 * Resolve the summaries for a batch of roots against ONE shared probe cache,
 * with the probes issued concurrently (cinatra#2539).
 *
 * Behaviour is identical to the previous serialized shape — the same connectors
 * are probed, each row carries the same fields, and the declared dependency
 * order is preserved — but a page rendering N agents that share M connectors
 * now performs `|distinct connectors|` probes in parallel instead of `N × M`
 * probes one after another. `probeOnce` caches a rejection as unknown for
 * that connector alone.
 */
async function resolveConfigurationNeedsBatch(
  targets: readonly AgentConfigurationTarget[],
  ctx: ConfigurationNeedsContext,
): Promise<ConfigurationNeedsSummary[]> {
  const cache: ProbeCache = new Map();

  // Plan first (pure): which descriptor each root's required edges resolve to,
  // in declared order, deduped WITHIN the root exactly as before.
  const plans = targets.map((target) => {
    if (target.kind !== "agent") return { target, edges: [] as const };
    const seen = new Set<string>();
    const edges: { packageName: string; slug: string; packageId: string; displayName: string; listed: boolean }[] = [];
    for (const dep of target.dependencies) {
      if (!isRequiredEdge(dep)) continue; // optional/peer never gates the agent
      // An edge without a kind (an older row) is judged by its package name.
      if (dep.kind !== undefined && dep.kind !== "connector") continue;
      // By the full package name: another package may have the same short name.
      const descriptor = getConnectorDescriptorByPackageId(dep.packageName);
      // Outside the catalog only the install can be asked, for the person's organization.
      if (!descriptor && (dep.kind !== "connector" || !ctx.actor)) continue;
      const slug = connectorKeyFromPackageName(dep.packageName);
      const packageId = descriptor?.packageId ?? dep.packageName;
      if (seen.has(packageId)) continue;
      seen.add(packageId);
      const record = descriptor ? undefined : STATIC_EXTENSION_MANIFEST[dep.packageName];
      edges.push({
        packageName: dep.packageName,
        slug,
        packageId,
        // The connector's HUMAN-READABLE manifest name (the SAME `displayName`
        // the /connectors card grid and setup header render) is the primary
        // label — never the bare package name (cinatra #1234). Without one a
        // catalog connector is named by its slug, any other by its package.
        displayName: descriptor
          ? descriptor.displayName || slug
          : (record?.kind === "connector" && record.displayName?.trim()) || dep.packageName,
        listed: descriptor !== undefined,
      });
    }
    return { target, edges };
  });

  // Probe every distinct connector ONCE, at BOUNDED concurrency. Unbounded
  // would trade one amplifier for another: these probes hit the database and
  // the connection broker, and a catalog with many distinct connectors would
  // burst that many simultaneous calls. A small window keeps the fan-out
  // parallel without becoming a thundering herd.
  const listed = new Map(plans.flatMap(({ edges }) => edges.map((edge) => [edge.packageId, edge.listed] as const)));
  const distinctPackageIds = [...listed.keys()];
  // An unreadable status names nothing as archived, as the start does then.
  const statuses = distinctPackageIds.length
    ? await import("@cinatra-ai/extensions/canonical-store")
        .then((store) => store.readEffectiveStatusByPackageNames(distinctPackageIds))
        .catch(() => undefined)
    : undefined;
  const check = async (packageId: string): Promise<ConnectorReadiness> => {
    if (statuses?.get(packageId) === "archived") return { connected: false };
    if (listed.get(packageId)) return probeOnce(cache, packageId, { userId: ctx.userId, organizationId: ctx.organizationId });
    const { isConnectorInstalledForOrganization } = await import("@/lib/extension-install-resolution");
    return { connected: await isConnectorInstalledForOrganization(packageId, ctx.actor!) };
  };
  const checked = new Map<string, ConnectorReadiness>();
  let next = 0;
  const workers = Array.from(
    { length: Math.min(PROBE_CONCURRENCY, distinctPackageIds.length) },
    async () => {
      while (next < distinctPackageIds.length) {
        const packageId = distinctPackageIds[next++]!;
        checked.set(packageId, await check(packageId));
      }
    },
  );
  await Promise.all(workers);

  return Promise.all(
    plans.map(async ({ target, edges }) => {
      const rows: ConnectorReadinessRow[] = [];
      for (const edge of edges) {
        const readiness = checked.get(edge.packageId)!;
        rows.push({
          packageName: edge.packageName,
          displayName: edge.displayName,
          slug: edge.slug,
          connected: readiness.connected,
          ...(readiness.unknown && { unknown: readiness.unknown }),
          settingsHref: edge.listed ? getConnectorSetupHref(edge.slug) : "/connectors",
          required: true,
        });
      }
      return summarizeConfigurationNeeds({ rootKind: target.kind, connectors: rows });
    }),
  );
}

/** An installed extension row the screen wants a configuration summary for. */
export type InstalledAgentConfigurationInput = AgentConfigurationTarget;

/**
 * Resolve the configuration-needs summary for a set of installed extensions,
 * keyed by packageName. Non-agent rows are skipped entirely (never probed);
 * only agent rows that carry at least one UNCONFIGURED required connector appear
 * in the map, so the caller can look up `map[packageName]?.needs` and render the
 * needs-review strip only where there is something to configure.
 */
export async function resolveConfigurationNeedsForAgents(
  targets: readonly InstalledAgentConfigurationInput[],
  ctx: ConfigurationNeedsContext,
): Promise<Record<string, ConfigurationNeedsSummary>> {
  const out: Record<string, ConfigurationNeedsSummary> = {};
  // Non-agent roots are dropped before the batch so they are never probed.
  const agents = targets.filter((target) => target.kind === "agent");
  const summaries = await resolveConfigurationNeedsBatch(agents, ctx);
  agents.forEach((target, index) => {
    const summary = summaries[index]!;
    if (summary.needs.length > 0) out[target.packageName] = summary;
  });
  return out;
}
