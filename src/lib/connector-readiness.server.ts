import "server-only";

// Built-in readiness probes for the bundled connectors.
//
// Importing this module (side effect) registers a probe per connector into the
// server registry, keyed by the catalog descriptor's packageId. Probes read
// host-owned signals (saved Nango connections, instance settings, the Better
// Auth OAuth-client table) and, where the signal lives in the connector
// package, resolve the connector's server module through the generated
// manifest (`loadConnectorModule`) — the host names no connector package here.
//
// The slug-keyed export shapes below are the host↔connector readiness data
// contract until connectors register their own probes through their
// `register(ctx)` server entries. A connector without a probe falls back to
// the registry default (unknown).

import {
  getPrimarySavedNangoConnections,
  listSavedNangoConnections,
} from "@/lib/nango-system";
import {
  resolveDrupalInstanceAdmin,
  resolveWordPressInstanceAdmin,
} from "@/lib/connector-client-providers";
import { resolveWordPressWidgetAuth } from "@/lib/widget-auth-provider";
import { countExternalMcpOAuthClients } from "@/lib/better-auth-oauth-client";
import { getGoogleOAuthStatus } from "@cinatra-ai/google-oauth-connection";
import { loadConnectorModule } from "@/lib/connector-modules.server";
// cinatra#2073: Twenty + Plane are WORKSPACE-scoped connectors — their
// connection lives in an instance-global workspace row, NOT the viewer's
// personal Nango scope. Both readiness signals are HOST-owned (the same reads
// the connectors' own status pages reflect), so the grid badge resolves from
// the scope the connection actually lives in.
import {
  getExternalMcpServerById,
  TWENTY_WORKSPACE_ROW_ID,
} from "@/lib/external-mcp-registry";
import { readConnectorConfigFromDatabase } from "@/lib/database";
import {
  registerConnectorReadinessProbe,
  type ConnectorReadiness,
  type ConnectorReadinessContext,
  type ConnectorReadinessProbe,
} from "@/lib/connectors-registry.server";
import { getConnectorDescriptorBySlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";

const UNKNOWN: ConnectorReadiness = { connected: false, unknown: true };

type StatusModule = { status: string };

function connectedWhen(condition: boolean): ConnectorReadiness {
  return { connected: condition };
}

/** The two words of the connectors for a connection that is not set up, or only partly. */
const NOT_CONNECTED = ["not_connected", "incomplete"];

function statusReadiness(result: StatusModule | null | undefined): ConnectorReadiness {
  const status = result?.status;
  if (status === "connected") return connectedWhen(true);
  return typeof status === "string" && NOT_CONNECTED.includes(status) ? connectedWhen(false) : UNKNOWN;
}

function countReadiness(count: unknown): ConnectorReadiness {
  if (typeof count !== "number" || !Number.isFinite(count)) return UNKNOWN;
  return {
    connected: count > 0,
    connectedLabel: count > 0 ? String(count) : undefined,
  };
}

function listReadiness(items: unknown): ConnectorReadiness {
  return Array.isArray(items) ? countReadiness(items.length) : UNKNOWN;
}

function userConnection(ctx: ConnectorReadinessContext, key: keyof ReturnType<typeof getPrimarySavedNangoConnections>) {
  if (!ctx.userId) return UNKNOWN;
  const connections = getPrimarySavedNangoConnections({ scope: "user", userId: ctx.userId });
  // The store holds only connectors that saved one, so an absent key means none.
  return connectedWhen(Boolean(connections[key]));
}

// Probes keyed by connector SLUG. Each probe states the export shape it
// consumes from the connector's manifest-resolved server module.
const BUILT_IN_PROBES: Record<string, ConnectorReadinessProbe> = {
  "openai-connector": async () => {
    const mod = await loadConnectorModule<{
      getConfiguredOpenAIConnection: () => Promise<{ apiKey: string } | null>;
    }>("openai-connector");
    if (!mod) return UNKNOWN;
    const connection = await mod.getConfiguredOpenAIConnection();
    if (connection === null) return connectedWhen(false);
    const apiKey = connection?.apiKey;
    return typeof apiKey === "string" && apiKey.length > 0 ? connectedWhen(true) : UNKNOWN;
  },
  "anthropic-connector": async () => {
    const mod = await loadConnectorModule<{ getAnthropicAPIStatus: () => StatusModule }>(
      "anthropic-connector",
    );
    return statusReadiness(mod?.getAnthropicAPIStatus());
  },
  "gemini-connector": async () => {
    const mod = await loadConnectorModule<{ getGeminiAPIStatus: () => StatusModule }>(
      "gemini-connector",
    );
    return statusReadiness(mod?.getGeminiAPIStatus());
  },
  "apollo-connector": async () => {
    const mod = await loadConnectorModule<{ getApolloAPIStatus: () => StatusModule }>(
      "apollo-connector",
    );
    return statusReadiness(mod?.getApolloAPIStatus());
  },
  "apify-connector": async () => {
    const mod = await loadConnectorModule<{ getApifyStatus: () => StatusModule }>(
      "apify-connector",
    );
    return statusReadiness(mod?.getApifyStatus());
  },
  "tailscale-connector": async () => {
    const mod = await loadConnectorModule<{
      getTailscaleConnectionStatus: () => { connected: boolean };
    }>("tailscale-connector");
    return mod ? mod.getTailscaleConnectionStatus() : UNKNOWN;
  },
  // Inbound MCP-client readiness is a host-owned signal (the Better Auth
  // oauthClient table), so the probe needs nothing from the extension.
  "mcp-client-connector": async () => countReadiness(await countExternalMcpOAuthClients()),
  "gmail-connector": async (ctx) => userConnection(ctx, "gmail"),
  // PURE NANGO since cinatra#2367: appointment schedules left this connector
  // (they are their own connector below), so the calendar card's connection
  // signal is exactly the saved Google Calendar Nango connection — nothing
  // else. The old "N appt" label went with the schedules.
  "google-calendar-connector": async (ctx) =>
    userConnection(ctx, "googleCalendar"),
  // Appointment schedules (cinatra#2367): connected ⇔ the viewer has at least
  // one SAVED schedule. Without this entry the new card would read
  // "Not connected" forever — the connector holds no Nango connection of its
  // own (it borrows the calendar connection through the shared google-oauth
  // service), so its stored rows ARE its readiness signal. Schedules are
  // per-user, so without a user the count is unknown.
  "google-appointment-schedules-connector": async (ctx) => {
    if (!ctx.userId) return UNKNOWN;
    const mod = await loadConnectorModule<{
      getStoredGoogleAppointmentSchedules: (userId: string) => { schedules: unknown[] };
    }>("google-appointment-schedules-connector");
    if (!mod) return UNKNOWN;
    return listReadiness(mod.getStoredGoogleAppointmentSchedules(ctx.userId)?.schedules);
  },
  "linkedin-connector": async (ctx) => userConnection(ctx, "linkedin"),
  "youtube-connector": async (ctx) => userConnection(ctx, "youtube"),
  "wordpress-mcp-connector": async () =>
    listReadiness(resolveWordPressInstanceAdmin()?.getAPISettings()?.instances),
  // The WordPress widget connector's OWN readiness is whether its widget
  // credentials have been generated on this page (the API key + webhook secret
  // the WP plugin pastes) — the single thing this setup page controls. WordPress
  // instances belong to the wordpress connector (probed above); this page's own
  // connection signal is the generated credential pair. `resolveWordPressWidgetAuth`
  // returns null when the owning connector isn't installed/active or no unique
  // trusted owner resolves. `read()` returns null
  // until credentials are generated. Feeds both the /connectors grid badge and
  // the host Connection status card on this connector's Setup tab (ask-6).
  "wordpress-assistant-connector": async () => {
    const svc = await resolveWordPressWidgetAuth();
    const credentials = svc?.read();
    if (credentials === null) return connectedWhen(false);
    return typeof credentials?.apiKey === "string" && typeof credentials.webhookSecret === "string"
      ? connectedWhen(true)
      : UNKNOWN;
  },
  "drupal-mcp-connector": async () =>
    listReadiness(resolveDrupalInstanceAdmin()?.listInstances()),
  "a2a-server-connector": async () => countReadiness(listSavedNangoConnections("a2aServer").length),
  // Twenty CRM (cinatra#2073): a WORKSPACE-scoped external-MCP connector. Its
  // connection is the instance-global `external_mcp_servers` singleton
  // (TWENTY_WORKSPACE_ROW_ID), resolved by fixed row id — NEVER the viewer's
  // personal scope. `enabled` + a bound Nango connection = healthy (the same
  // signal `getTwentyConnectionState` reads for the connector's status page), so
  // an org member with no personal connection row still sees Connected.
  //
  // Fail-CLOSED on scope (codex): the fixed id is NOT reserved — the generic
  // external-MCP write handler accepts a caller-supplied `id` with a personal
  // (`user`) scope, so a spoofed personal row named `twenty-workspace` could
  // otherwise light the WORKSPACE badge for other viewers. Require the row be
  // genuinely `scope === "workspace"` (what `saveTwentyConnection` always
  // writes), so a personal row can never resolve the workspace badge.
  "twenty-connector": async () => {
    const row = getExternalMcpServerById(TWENTY_WORKSPACE_ROW_ID);
    return connectedWhen(
      row?.scope === "workspace" && row.enabled && Boolean(row.nangoConnectionId),
    );
  },
  // Plane (cinatra#2073): a WORKSPACE-scoped connector whose connection is the
  // instance-global connector-config row (encrypted PAT + workspace/project),
  // the SAME signal its setup page reflects via `loadInstanceConfig()`. Read
  // that row through the host connector-config store on the connector's OWN
  // namespaced key (`<packageId>:instance` — the exact path the connector's
  // `register(ctx)` deps bind to). The package id is DERIVED from the catalog
  // slug via the registry (never a hardcoded extension-instance literal — the
  // core-extension-instance-coupling-ban), so the badge stays workspace-scoped,
  // never personal, with no cross-org fail-open.
  "plane-connector": async () => {
    const descriptor = getConnectorDescriptorBySlug("plane-connector");
    if (!descriptor) return UNKNOWN;
    return connectedWhen(
      Boolean(
        readConnectorConfigFromDatabase<{ instanceId?: string } | null>(
          `${descriptor.packageId}:instance`,
          null,
        ),
      ),
    );
  },
  "google-oauth-connector": async () =>
    statusReadiness(await getGoogleOAuthStatus()),
};

let registered = false;

export function registerBuiltInConnectorReadinessProbes(): void {
  if (registered) return;
  registered = true;
  for (const [slug, probe] of Object.entries(BUILT_IN_PROBES)) {
    const descriptor = getConnectorDescriptorBySlug(slug);
    if (!descriptor) continue; // not in this image's catalog — nothing to probe
    registerConnectorReadinessProbe(descriptor.packageId, probe);
  }
}

// Self-register on import — readiness consumers import this module for the
// side effect (same pattern as @/lib/register-blog-providers).
registerBuiltInConnectorReadinessProbes();
