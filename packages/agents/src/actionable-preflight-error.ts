// Actionable run-enqueue preflight failures, surfaced through the run-start
// action results (cinatra#1056 connector preflight, cinatra#1062 LLM-provider
// preflight). Duck-typed by `code` so the run-start server actions can turn a
// missing/unconfigured connector or LLM provider into a deep-linkable fix
// instead of a generic "enqueue failed" — WITHOUT importing the host preflight
// error classes (which would pull their heavy load graph, incl. the LLM
// package, into this leaf module).

export const ACTIONABLE_RUN_PREFLIGHT_CODES = [
  "CONNECTOR_NOT_CONFIGURED",
  "LLM_PROVIDER_NOT_CONFIGURED",
] as const;

const CODES: ReadonlySet<string> = new Set(ACTIONABLE_RUN_PREFLIGHT_CODES);

export type ActionablePreflightFailure = {
  /** Human-readable, already-actionable message (from the thrown error). */
  error: string;
  /** Stable machine code (`CONNECTOR_NOT_CONFIGURED` | `LLM_PROVIDER_NOT_CONFIGURED`). */
  code: string;
  /** Deep-link to the fix (connector/LLM settings), when the error carries one. */
  settingsHref?: string;
  /** Canonical connector identity, accepted only with its setup address or the connectors list. */
  packageId?: string;
};

/**
 * Map a thrown enqueue error to an actionable run-start failure, or `null` when
 * it is not a recognized preflight error (the caller keeps its generic
 * handling). Never throws.
 */
export function asActionablePreflightError(err: unknown): ActionablePreflightFailure | null {
  if (!err || typeof err !== "object" || !("code" in err)) return null;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== "string" || !CODES.has(code)) return null;
  const e = err as { message?: unknown; settingsHref?: unknown; packageId?: unknown };
  const route = code === "CONNECTOR_NOT_CONFIGURED" ? connectorSetupRoute(e.packageId) : null;
  return {
    error: typeof e.message === "string" ? e.message : "Agent run blocked",
    code,
    settingsHref: typeof e.settingsHref === "string" ? e.settingsHref : undefined,
    ...((route && e.settingsHref === route.settingsHref)
      || (code === "CONNECTOR_NOT_CONFIGURED" && e.settingsHref === "/connectors" && isConnectorPackageName(e.packageId))
      ? { packageId: e.packageId as string }
      : {}),
  };
}


export type ConnectorConfigurationRefusal = {
  packageId: string;
  /** Trusted declaration name, or its package identity when none is declared. */
  displayName: string;
  /** The permitted setup route or the connectors list for an unlisted package. */
  settingsHref: string | null;
};

const isSafeSegment = (value: string) =>
  value !== "." && value !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(value);

/** `@vendor/name`, or a name without a vendor, which a manifest accepts too. */
function isConnectorPackageName(value: unknown): value is string {
  return typeof value === "string" && (connectorSetupRoute(value) !== null || isSafeSegment(value));
}

/** The same safe route segments the connector preflight error accepts. */
export function connectorSetupRoute(packageId: unknown) {
  if (typeof packageId !== "string") return null;
  const match = /^@([^/]+)\/([^/]+)$/.exec(packageId);
  if (!match || !isSafeSegment(match[1]) || !isSafeSegment(match[2])) return null;
  const [, vendor, slug] = match;
  return { vendor, slug, settingsHref: `/connectors/${vendor}/${slug}/setup` };
}
