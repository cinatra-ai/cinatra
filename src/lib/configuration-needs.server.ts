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
// (*-oauth / social-media / …) default to not-connected — folding or descending
// into them would leave every facade perpetually not-ready. Each base's readiness
// is surfaced as its OWN row on the /connectors grid, never folded here.
//
// FAIL-SOFT: an absent probe reads as not connected, and a failed one as
// unknown. Both are surfaced as a Configure affordance instead of crashing the
// screen, but an unknown connection does not refuse a start.

import type { ActorContext } from "@/lib/authz/actor-context";
import {
  getConnectorRegistryEntryByPackageId,
  resolveConnectorBadgeState,
  type ConnectorReadiness,
  type ConnectorReadinessContext,
} from "@/lib/connectors-registry.server";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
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

type ConfigurationNeedsContext = ConnectorReadinessContext & { actor?: ActorContext };

/**
 * Resolve the "needs configuration" summary for one installed extension.
 *
 * Only an AGENT root is in scope: a non-agent kind short-circuits to an empty
 * summary without probing. Archived connectors are missing. For other required
 * connectors, check the catalog probe or the actor's install if unlisted.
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
 * Share each check across agents and preserve declared dependency order.
 * `probeOnce` caches a rejection as unknown for that connector alone.
 */
async function resolveConfigurationNeedsBatch(
  targets: readonly AgentConfigurationTarget[],
  ctx: ConfigurationNeedsContext,
): Promise<ConfigurationNeedsSummary[]> {
  const cache: ProbeCache = new Map();
  const connectors = new Map<string, {
    slug: string; displayName: string; listed: boolean; settingsHref: string | null;
  }>();

  // Plan first (pure): which connectors each root requires,
  // in declared order, deduped WITHIN the root exactly as before.
  const plans = targets.map((target) => {
    const edges = new Set<string>();
    if (target.kind !== "agent") return { target, edges };
    for (const dep of target.dependencies) {
      if (!isRequiredEdge(dep)) continue; // optional/peer never gates the agent
      const { packageName } = dep;
      const known = connectors.get(packageName);
      if (known) {
        if (known.listed || dep.kind === "connector") edges.add(packageName);
        continue;
      }
      const entry = getConnectorRegistryEntryByPackageId(packageName);
      if (!entry) {
        if (dep.kind !== "connector" || !ctx.actor) continue;
        const record = STATIC_EXTENSION_MANIFEST[packageName];
        connectors.set(packageName, {
          listed: false,
          settingsHref: "/connectors",
          slug: connectorKeyFromPackageName(packageName),
          displayName: record?.kind === "connector" && record.displayName?.trim() ? record.displayName : packageName,
        });
        edges.add(packageName);
        continue;
      }
      edges.add(packageName);
      connectors.set(packageName, {
        listed: true,
        settingsHref: entry.setupHref,
        slug: entry.slug,
        displayName: entry.displayName || entry.slug,
      });
    }
    return { target, edges };
  });

  // Probe every distinct connector ONCE, at BOUNDED concurrency. Unbounded
  // would trade one amplifier for another: these probes hit the database and
  // the connection broker, and a catalog with many distinct connectors would
  // burst that many simultaneous calls. A small window keeps the fan-out
  // parallel without becoming a thundering herd.
  const distinctPackageIds = [...connectors.keys()];
  const statuses = distinctPackageIds.length
    ? await import("@cinatra-ai/extensions/canonical-store")
        .then((store) => store.readEffectiveStatusByPackageNames(distinctPackageIds))
        .catch(() => undefined)
    : undefined;
  let next = 0;
  const workers = Array.from(
    { length: Math.min(PROBE_CONCURRENCY, distinctPackageIds.length) },
    async () => {
      while (next < distinctPackageIds.length) {
        const packageId = distinctPackageIds[next++]!;
        if (statuses?.get(packageId) === "archived") {
          cache.set(packageId, Promise.resolve({ connected: false }));
        } else if (!connectors.get(packageId)!.listed && ctx.actor) {
          const { isConnectorInstalledForOrganization } = await import("@/lib/extension-install-resolution");
          const connected = await isConnectorInstalledForOrganization(packageId, ctx.actor);
          cache.set(packageId, Promise.resolve({ connected }));
        } else {
          await probeOnce(cache, packageId, { userId: ctx.userId });
        }
      }
    },
  );
  await Promise.all(workers);

  return Promise.all(
    plans.map(async ({ target, edges }) => {
      const rows: ConnectorReadinessRow[] = [];
      for (const packageName of edges) {
        const readiness = await cache.get(packageName)!;
        const { displayName, slug, settingsHref } = connectors.get(packageName)!;
        rows.push({
          packageName,
          displayName,
          slug,
          connected: readiness.connected,
          ...(readiness.unknown && { unknown: readiness.unknown }),
          settingsHref,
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
