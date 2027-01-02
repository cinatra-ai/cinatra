import "server-only";

// ---------------------------------------------------------------------------
// Connector inventory (cinatra#2723) — the READ-ONLY answer to "which
// connectors are live in this workspace?", built for a POSSIBLY-INJECTED chat
// LLM rather than for a page.
//
// WHY A SEPARATE MODULE FROM THE PAGE. `/connectors` reads
// `listNangoConnectionsForScopeFilter(activeOrgId, actorUserId)` and folds the
// rows into aggregate scope-filter math. That reader is NOT an actor-authorized
// inventory: for an active org it returns EVERY live row of the org plus the
// actor's own rows (see `listNangoConnectionsForScopeFilter`). Aggregating them
// is fine; SERIALIZING them into a conversation would hand the model foreign,
// owner-only connections. So every row here passes the per-connection `use`
// authorization gate (`decideConnectionUse`) before anything about it is
// emitted, and the projector below is the ONLY place a result row is built.
//
// THE AUTHORIZATION BOUNDARY IS PER-ROW AUTHORIZATION, NOT ID SECRECY. Hiding
// ids would buy nothing: the invoker re-authorizes every call live, and the
// assistants directory already returns authorized instance ids by design. So
// the safe shape returns the POST-AUTHORIZATION connection ids and excludes
// credentials, tokens, secret refs, and the raw Nango connection identifier.
//
// THE RESULT SHAPE IS THE NARROW, DOCUMENTED CATALOG SHAPE — deliberately NOT
// a page-equivalent. `/connectors` derives its cards from connection policies,
// installed-extension state, actor visibility, runtime-only connector trust
// resolution, extension manifests, and per-connector readiness probes. This
// tool answers a smaller question with a stable contract:
//
//     connector key + display name + authorized-connection presence
//     (+ the authorized connection ids behind that presence, + the catalog's
//     MCP primitive-name prefixes for the connector)
//
// The prefixes are BUILD-TIME CATALOG DATA, not actor state (cinatra#2771):
// they are what lets a caller map an underscore-named primitive
// (`gmail_aliases_list`) onto the slug-named connector (`gmail-connector`)
// that gates it. They describe the catalog, never who may use it.
//
// EXPLICIT EXCLUSIONS of the narrow shape, so a reader never mistakes it for
// the page:
//   • no readiness-probe result — "connected" here means "you hold a `use`
//     grant on a live connection row", not "the connector's health probe says
//     the remote answered";
//   • no installed-extension / actor-visibility filtering of catalog rows —
//     every build-time catalog connector is listed, connected or not;
//   • no RUNTIME-ONLY connector (one installed at runtime with no build-time
//     catalog descriptor) — the result is strictly catalog-derived;
//   • no owner identity, no organization id, no connection counts for rows the
//     actor may not use, no per-connection grant material;
//   • no credential, token, secret ref, or raw Nango connection identifier.
//
// READING AN EMPTY ANSWER. `hasAuthorizedConnection: false` means "no
// connection YOU are authorized to use" — it never means "nobody has connected
// this". The tool description carries the same sentence, because the defect
// this ships against is an assistant implying the negative.
//
// A CONNECTOR THAT HOLDS NO CONNECTION OF ITS OWN (cinatra#3108). Some
// connectors work off another connector's connection and never write a
// connection row of their own. Keyed on their own package id such a connector
// is unconnected for EVERY person, FOREVER — which dropped its chat primitives
// from every turn and made this tool answer "not connected" for a connector
// with no connect road to offer. So the connector DECLARES the connection it
// consumes (`consumesConnectionFrom`, a catalog connector key) and this module
// judges it on that connection instead. The declaration is the connector's and
// the reading is generic: no connector is named in this file.
//
// The declaration only ever moves the QUESTION, never the answer. The consumed
// connection goes through the same per-row `use` gate as every other row here,
// so a person who may not use it does not get the consuming connector's tools
// either — the protection is preserved, not loosened. It is ONE hop and fails
// closed: a declaration naming a connector the catalog has not got, or naming
// itself, reads as no authorized connection.
// ---------------------------------------------------------------------------

import type { ActorContext } from "@/lib/authz/actor-context";
import type { NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";

/**
 * ONE result row — the connector catalog entry plus the actor's authorized
 * connection state for it. Every field is model-facing; adding one is a
 * security decision pinned by the field-allowlist snapshot test.
 */
export type ConnectorInventoryRow = {
  /**
   * The host's stable connector identity — the catalog slug that addresses the
   * connector's own surface at `/connectors/<vendor>/<slug>`.
   */
  connectorKey: string;
  /** The connector's user-facing label (its own manifest name when it declares one). */
  displayName: string;
  /**
   * Whether the actor holds a `use` grant on at least one live connection that
   * gates this connector. FALSE means "none you may use" — never "none exist".
   *
   * The gating connection is this connector's OWN unless it declares one it
   * consumes (`consumesConnectionFrom` below), in which case it is the declared
   * connector's — the connection this connector actually uses.
   */
  hasAuthorizedConnection: boolean;
  /**
   * The connection-identity ids the actor is authorized to `use`, POST
   * authorization. These are `nango_connection.id` values — the resource ids
   * the polymorphic permission tables grant against (`resource_kind`
   * `connection`), the same ids the connection-sharing surface addresses. They
   * are NOT the raw Nango connection identifier (the token-vault address) and
   * they are not credentials: every downstream use re-authorizes live.
   */
  authorizedConnectionIds: string[];
  /**
   * The catalog's MCP primitive-name prefixes for this connector (e.g.
   * `["gmail_"]`), verbatim from the descriptor's `mcpPrimitivePrefixes`.
   *
   * WHY IT IS ON THE ROW (cinatra#2771). The row is the ONE carrier from the
   * build-time catalog to a caller that must decide which primitives this
   * connector gates. Primitives are underscore-named (`gmail_aliases_list`)
   * while `connectorKey` is a SLUG (`gmail-connector`), so a caller holding
   * only the key cannot derive that mapping and silently gates nothing.
   *
   * MODEL-FACING, AND DELIBERATELY SO. This is public build-time catalog data
   * — the same strings the CLI-importable descriptor file ships — carrying no
   * actor, tenant, connection or credential material, and it grants nothing:
   * the transport re-authorizes every call. It widens the projection by one
   * field, which is why it is added to the allowlist below and to the
   * snapshot test in the same change, so a reviewer sees it.
   */
  mcpPrimitivePrefixes: string[];
  /**
   * The connector key whose connection gates this connector, when this
   * connector holds NONE of its own (cinatra#3108) — `null` for a connector
   * judged on its own connection, which is nearly all of them.
   *
   * WHY IT IS ON THE ROW. It is the difference between "no connection YOU are
   * authorized to use" and "this connector holds no connection at all", and a
   * reader holding only `hasAuthorizedConnection` cannot tell them apart. A
   * non-null value also says the connector has no connect road of its own: the
   * road to make it live is the NAMED connector's, so an assistant that reads
   * this row can never tell a person to connect something unconnectable.
   *
   * MODEL-FACING, AND DELIBERATELY SO — like `mcpPrimitivePrefixes` above, this
   * is public build-time CATALOG data (the same string the CLI-importable
   * descriptor file ships), carrying no actor, tenant, connection or credential
   * material, and it grants nothing.
   */
  consumesConnectionFrom: string | null;
};

export type ConnectorInventoryResult = {
  connectors: ConnectorInventoryRow[];
};

/**
 * The FIELD ALLOWLIST. The projector below emits exactly these keys, in this
 * order, and the snapshot test fails on any addition — so a future edit cannot
 * widen the model-facing surface without a reviewer seeing it.
 */
export const CONNECTOR_INVENTORY_ROW_FIELDS = [
  "connectorKey",
  "displayName",
  "hasAuthorizedConnection",
  "authorizedConnectionIds",
  "mcpPrimitivePrefixes",
  "consumesConnectionFrom",
] as const;

/** The allowlisted TOP-LEVEL result keys (same rule as the row fields). */
export const CONNECTOR_INVENTORY_RESULT_FIELDS = ["connectors"] as const;

/**
 * The one place a result row is built. Takes the catalog identity and the
 * ALREADY-AUTHORIZED ids — it cannot see a raw connection row, so it cannot
 * leak one. Keep this the only constructor of `ConnectorInventoryRow`.
 */
export function projectConnectorInventoryRow(input: {
  connectorKey: string;
  displayName: string;
  authorizedConnectionIds: string[];
  mcpPrimitivePrefixes?: readonly string[];
  /** The catalog's `consumesConnectionFrom` for this connector, if it declares one. */
  consumesConnectionFrom?: string | null;
  /**
   * Whether the CONSUMED connection is authorized for this actor — already
   * resolved by the caller through the same per-row `use` gate, exactly as
   * `authorizedConnectionIds` is. Meaningless without a declaration, and read
   * as `false` when absent, so an undeclared connector cannot be widened by it.
   */
  consumedConnectionAuthorized?: boolean;
}): ConnectorInventoryRow {
  return {
    connectorKey: input.connectorKey,
    displayName: input.displayName,
    // The connection that GATES this connector: its own when it has one, and
    // the declared connector's when it holds none. Written as a disjunction so
    // a connector with no declaration reads exactly as it did before
    // cinatra#3108 — the second operand is `false` for every one of them.
    //
    // The consumed operand is READ ONLY THROUGH A DECLARATION. This projector
    // is exported, so `consumedConnectionAuthorized: true` with no
    // `consumesConnectionFrom` is a malformed call, and it must not be able to
    // mint an available row that names no connector to connect. Guarded here
    // rather than trusted, so the two inputs can never disagree on a row.
    hasAuthorizedConnection:
      input.authorizedConnectionIds.length > 0 ||
      (input.consumesConnectionFrom != null && input.consumedConnectionAuthorized === true),
    // OWN connections only. A consuming connector owns none, so it carries no
    // ids: the ids behind its reading sit on the row of the connector its
    // declaration names, never duplicated onto this one.
    authorizedConnectionIds: [...input.authorizedConnectionIds],
    // Copied, never aliased: the catalog's array must not be mutable through
    // a serialized row (`listConnectorDescriptors` defends the same way).
    mcpPrimitivePrefixes: [...(input.mcpPrimitivePrefixes ?? [])],
    consumesConnectionFrom: input.consumesConnectionFrom ?? null,
  };
}

/** A catalog connector, reduced to what the inventory needs. */
export type ConnectorInventoryCatalogEntry = {
  packageId: string;
  connectorKey: string;
  displayName: string;
  /** The descriptor's `mcpPrimitivePrefixes`. Absent reads as "gates nothing". */
  mcpPrimitivePrefixes?: readonly string[];
  /**
   * The descriptor's `consumesConnectionFrom` — the connector key whose
   * connection gates this one. Absent reads as "judged on its own connection".
   */
  consumesConnectionFrom?: string | null;
};

/**
 * Injectable seams — production wiring lives in
 * {@link DEFAULT_CONNECTOR_INVENTORY_DEPS}. Tests drive the authorization
 * boundary directly through these.
 */
export type ConnectorInventoryDeps = {
  /** The TRUSTED actor for this invocation (MCP request frame first), or null. */
  resolveActor: () => Promise<{
    actor: ActorContext | null;
    subjectUserId: string | null;
    organizationId: string | null;
  }>;
  /** The build-time connector catalog. */
  listCatalog: () => Promise<ConnectorInventoryCatalogEntry[]>;
  /** The page's scope-filter reader — NOT actor-authorized; every row is gated below. */
  listConnectionRows: (
    organizationId: string | null,
    subjectUserId: string,
  ) => Promise<NangoConnectionIdentity[]>;
  /** The per-connection `use` decision. Non-throwing; a deny drops the row. */
  decideUse: (input: {
    identity: NangoConnectionIdentity;
    actor: ActorContext | undefined | null;
    subjectUserId: string | undefined;
  }) => Promise<{ allowed: boolean }>;
};

/**
 * Build the inventory for the CURRENT trusted actor.
 *
 * FAIL-CLOSED at every layer:
 *   • no trusted actor / no human subject ⇒ `{ connectors: [] }` (never the
 *     catalog with an implied state, never another tenant's rows);
 *   • a connection row whose `use` decision denies ⇒ DROPPED, so it can never
 *     reach the projector;
 *   • a `use` decision that THROWS ⇒ the row is dropped too (an evaluation
 *     fault is a deny, not a pass).
 */
export async function buildConnectorInventory(
  deps: ConnectorInventoryDeps,
): Promise<ConnectorInventoryResult> {
  const { actor, subjectUserId, organizationId } = await deps.resolveActor();
  if (!actor || !subjectUserId) return { connectors: [] };

  const rows = await deps.listConnectionRows(organizationId, subjectUserId);

  // PER-ROW AUTHORIZATION. `listConnectionRows` returned the org's live rows
  // plus the actor's own; only the subset the actor may `use` survives.
  const authorizedByPackageId = new Map<string, string[]>();
  await Promise.all(
    rows.map(async (identity) => {
      let allowed = false;
      try {
        allowed = (await deps.decideUse({ identity, actor, subjectUserId })).allowed;
      } catch {
        allowed = false; // an evaluation fault is a deny
      }
      if (!allowed) return;
      const ids = authorizedByPackageId.get(identity.connectorPackageId) ?? [];
      ids.push(identity.id);
      authorizedByPackageId.set(identity.connectorPackageId, ids);
    }),
  );

  const catalog = await deps.listCatalog();

  // THE DECLARED CONNECTION, RESOLVED (cinatra#3108). A connector that declares
  // one is judged on the AUTHORIZED state of the connector it names, which is
  // already computed above for every catalog connector — so the resolution is a
  // catalog lookup, not a second authorization road, and the connection still
  // passed the same per-row `use` gate.
  //
  // ONE HOP, AND FAIL-CLOSED. The named connector's OWN connection decides; a
  // declaration is never followed through a second one, which keeps the
  // derivation total and cycle-free by construction. A declaration naming a
  // connector this catalog has not got — or naming itself — CONTRIBUTES
  // NOTHING: it resolves to no authorized connection, so a malformed
  // declaration can only ever withhold, never widen. It does not force the row
  // false either — a connector that does hold an authorized connection of its
  // own still reads exactly as it did before this change, whatever it
  // declares, because the person genuinely holds that connection.
  const packageIdByConnectorKey = new Map(catalog.map((e) => [e.connectorKey, e.packageId]));
  const hasOwnAuthorized = (packageId: string | undefined) =>
    packageId != null && (authorizedByPackageId.get(packageId)?.length ?? 0) > 0;

  const connectors = catalog.map((entry) => {
    const consumesConnectionFrom = entry.consumesConnectionFrom ?? null;
    const declaresAnother =
      consumesConnectionFrom != null && consumesConnectionFrom !== entry.connectorKey;
    return projectConnectorInventoryRow({
      connectorKey: entry.connectorKey,
      displayName: entry.displayName,
      // Sorted so the same workspace state serializes identically turn to turn.
      authorizedConnectionIds: [...(authorizedByPackageId.get(entry.packageId) ?? [])].sort(),
      mcpPrimitivePrefixes: entry.mcpPrimitivePrefixes,
      consumesConnectionFrom,
      consumedConnectionAuthorized:
        declaresAnother &&
        hasOwnAuthorized(packageIdByConnectorKey.get(consumesConnectionFrom)),
    });
  });

  return { connectors };
}


// ---------------------------------------------------------------------------
// Capability-key derivation for the chat self-MCP catalog (cinatra#2771).
//
// HOMED HERE, NOT IN A NEW MODULE. This module already owns the row that
// carries `mcpPrimitivePrefixes` and is already on every locked route graph
// that reaches the chat catalog resolver, so a dedicated file would have cost
// +1 module on `/chat`, `/api/mcp`, `/api/a2a` and `/api/llm-bridge` (measured:
// the ratchet failed on exactly those four) to buy nothing. Same call the
// replay seams made in the previous round.
//
// THE QUESTION. Given a servable primitive name, which connector's authorized
// connection gates it — if any?
//
// THE ANSWER IS THE LIVE CATALOG, NOT A TABLE. Every connector descriptor
// declares `mcpPrimitivePrefixes` (`gmail-connector` -> `["gmail_"]`), which
// is precisely the primitive-name-space that connector owns. A connector added
// tomorrow gates its own primitives with no code change, and a primitive
// matching no catalog prefix is never gated.
//
// WHY NOT THE CONNECTOR KEY. The key is a SLUG (`gmail-connector`); primitives
// are underscore-named (`gmail_aliases_list`). Matching a primitive against the
// key admits nothing — no name is ever prefixed with a slug — so a key-based
// derivation silently gates NOTHING and hands every actor the whole list. That
// is the defect this derivation exists to make impossible.
//
// LONGEST PREFIX WINS. Prefixes may nest (`google_` vs `google_calendar_`), so
// the most specific declaration decides and the result is independent of
// catalog order. Ties on length break on connector key so the derivation is
// total and deterministic rather than order-dependent; a catalog declaring the
// SAME prefix on two connectors is a catalog defect, and picking arbitrarily
// would make it unreproducible instead of merely wrong.
//
// The returned key is the CONNECTOR KEY, because that is what the availability
// set is keyed by — the same `connectorKey` the row above carries.
// ---------------------------------------------------------------------------

/** The catalog identity this derivation needs — one inventory row's worth. */
export type CapabilityKeySource = {
  connectorKey: string;
  mcpPrimitivePrefixes?: readonly string[];
};

/**
 * Build the primitive-name -> capability-key resolver for a catalog.
 *
 * Returns `null` for a name no catalog prefix claims: NOT GATED, which keeps
 * host/platform primitives (`connector_inventory_list`, `projects_list`)
 * reachable without a connection, exactly as before.
 */
export function buildCapabilityKeyResolver(
  catalog: readonly CapabilityKeySource[],
): (primitiveName: string) => string | null {
  // Flattened to (prefix, key) pairs once, then ordered longest-first so
  // `find` below returns the most specific match. Empty prefixes are dropped:
  // `""` prefixes every name and would gate the entire catalog on one
  // connector.
  const ordered = catalog
    .flatMap((entry) =>
      (entry.mcpPrimitivePrefixes ?? [])
        .filter((prefix) => typeof prefix === "string" && prefix.length > 0)
        .map((prefix) => ({ prefix, connectorKey: entry.connectorKey })),
    )
    .sort(
      (a, b) =>
        b.prefix.length - a.prefix.length || a.connectorKey.localeCompare(b.connectorKey),
    );

  return (primitiveName: string): string | null =>
    ordered.find((entry) => primitiveName.startsWith(entry.prefix))?.connectorKey ?? null;
}

/**
 * The capability-key resolver for the LIVE MCP transport's request-scoped plan
 * (cinatra#2817 slice 1).
 *
 * CATALOG-ONLY, and that is the point: which connector OWNS a primitive-name
 * space is a property of the catalog, not of who is asking. The per-actor half
 * — whether this actor holds an authorized connection — stays where it belongs,
 * in the chat catalog's availability filter. So this resolver needs no actor
 * and is safe on the transport, where a chat-delegated request has no cookie
 * and the actor is resolved much later.
 *
 * Failure is NOT a refusal: an unreadable catalog yields a resolver that gates
 * nothing, exactly as a primitive matching no prefix is not gated. The gate
 * that decides what is CALLABLE is the admission evaluator, never this.
 */
export async function buildCatalogCapabilityKeyResolver(): Promise<
  (primitiveName: string) => string | null
> {
  try {
    const catalog = await DEFAULT_CONNECTOR_INVENTORY_DEPS.listCatalog();
    return buildCapabilityKeyResolver(
      catalog.map((entry) => ({
        connectorKey: entry.connectorKey,
        mcpPrimitivePrefixes: entry.mcpPrimitivePrefixes,
      })),
    );
  } catch {
    return () => null;
  }
}

// ---------------------------------------------------------------------------
// Production wiring — imported lazily by the MCP module so the heavy host graph
// (pg pool, permissions store, catalog registry) is not pulled into the MCP
// server's module graph at registration time.
// ---------------------------------------------------------------------------

export const DEFAULT_CONNECTOR_INVENTORY_DEPS: ConnectorInventoryDeps = {
  resolveActor: async () => {
    // Identity comes from the TRUSTED request/run context — the same resolver
    // the connector host ports use, which reads the MCP request frame (and the
    // worker/A2A frame) rather than a cookie session. A chat-delegated call has
    // no cookie at all, so a cookie-only resolution would silently degrade to
    // "no actor" and this tool would answer for nobody.
    const { resolveExtensionActorContext, resolveExtensionActorSummary } = await import(
      "@/lib/extension-host-actor"
    );
    const [actor, summary] = await Promise.all([
      resolveExtensionActorContext(),
      resolveExtensionActorSummary(),
    ]);
    const subjectUserId = summary?.userId ?? null;
    const organizationId = summary?.organizationId ?? null;
    if (!actor || !subjectUserId) return { actor: null, subjectUserId, organizationId };
    // The frame names the person; what the person may use is read as a call reads it.
    const { connectionPerson } = await import("@/lib/connection-use-gate");
    return {
      actor: await connectionPerson({ userId: subjectUserId, organizationId, authSource: actor.authSource }),
      subjectUserId,
      organizationId,
    };
  },
  listCatalog: async () => {
    // The build-time catalog, read through the HOST registry (the one place
    // that resolves a descriptor's host-side identity). `slug` is the stable
    // connector key — it addresses the connector's own surface — and
    // `displayName` is the catalog label the card falls back to.
    const { listConnectorRegistryEntries } = await import("@/lib/connectors-registry.server");
    return listConnectorRegistryEntries().map((entry) => ({
      packageId: entry.packageId,
      connectorKey: entry.slug,
      displayName: entry.displayName,
      mcpPrimitivePrefixes: entry.mcpPrimitivePrefixes,
      consumesConnectionFrom: entry.consumesConnectionFrom,
    }));
  },
  listConnectionRows: async (organizationId, subjectUserId) => {
    const { listNangoConnectionsForScopeFilter } = await import(
      "@cinatra-ai/extensions/connection-identity-store"
    );
    // A person's own rows come from every organization; one that serves only its own
    // organization does not make the connector connected in another.
    const { servesOrganization } = await import("@/lib/connection-use-gate");
    const rows = await listNangoConnectionsForScopeFilter(organizationId, subjectUserId);
    return rows.filter((row) => servesOrganization(row, organizationId));
  },
  decideUse: async (input) => {
    // The canonical per-connection `use` evaluator: owner short-circuit, the
    // polymorphic connection grant, and the connector's declared access-ceiling
    // clamp. Non-throwing and unaudited — the same call the resolver's
    // candidate discovery makes, which is exactly the list-filter posture.
    const { decideConnectionUse } = await import("@/lib/connection-use-gate");
    return decideConnectionUse(input);
  },
};

/** Build the inventory with the production wiring. */
export function buildConnectorInventoryForCurrentActor(): Promise<ConnectorInventoryResult> {
  return buildConnectorInventory(DEFAULT_CONNECTOR_INVENTORY_DEPS);
}
