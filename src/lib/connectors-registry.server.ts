import "server-only";

import {
  CONNECTOR_DESCRIPTORS,
  getConnectorDescriptorByPackageId,
  getConnectorDescriptorBySlug,
  listConnectorDescriptors,
} from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import {
  getConnectorSetupPageLoader,
  type ConnectorSetupPageLoader,
} from "@/lib/connector-setup-pages";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import {
  asConnectorVendorKey,
  type ConnectorReadinessProvider,
  type ConnectorVendorKey,
  type ConnectorVendorIdentity,
} from "@cinatra-ai/sdk-extensions";
import { isConnectorInstalledFromRuntime } from "@cinatra-ai/extensions/connector-installed-predicate";
import {
  pickActiveInstallId,
  resolveActiveInstallForActor,
  isInstallRowAddressableByActor,
  buildActorScopeForPick,
  type InstallRowForPick,
} from "@/lib/extension-install-resolution";
import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { resolveVersionKeyedCapabilityProviders } from "@/lib/extension-version-keyed-serving";
import type { ActorContext } from "@/lib/authz/actor-context";

export type ConnectorDescriptor = (typeof CONNECTOR_DESCRIPTORS)[number];

export type ConnectorReadiness = {
  connected: boolean;
  /** The check failed. The badge shows disconnected, but this cannot block a start. */
  unknown?: true;
  connectedLabel?: string;
};

export type ConnectorReadinessContext = {
  userId: string | null;
  /**
   * The actor whose install of the connector is read. With an actor, a
   * connector-readiness provider is taken from the version installed for that
   * actor (a non-default install is served its own version's provider, never
   * the default's). Without one, the default version's provider is read.
   */
  actor?: ActorContext | null;
};

export type ConnectorReadinessProbe = (
  ctx: ConnectorReadinessContext,
) => Promise<ConnectorReadiness>;

export type ConnectorRegistryEntry = ConnectorDescriptor & {
  /**
   * The React setup-page loader, or `null` for a `schema-config` connector
   * (model B) that ships NO React page — the host renders it from
   * `cinatra.configSchema`. Only the bundled-react dispatch path consumes it;
   * the schema-config branch never touches it.
   */
  loadSetupPage: ConnectorSetupPageLoader | null;
  readinessProbe: ConnectorReadinessProbe;
  /**
   * The connector's vendor scope, resolved from the installed-extension
   * identity in the generated manifest (falling back to the packageId's scope
   * segment for a connector the static manifest does not cover).
   */
  vendor: string;
  /**
   * The connector's SELF-DECLARED vendor identity (`cinatra.vendor`, #12), or
   * `null` when the connector declares none. `key` is BRANDED as a
   * `ConnectorVendorKey` here — this registry is the host trust boundary that
   * accepts the connector's manifest-declared vendor identity (the SDK owns no
   * roster; authoritative shape/ownership/uniqueness/provider-mapping checks
   * run at the marketplace publish gate). Read-compat: the brand is a plain
   * string at runtime, so the value round-trips unchanged.
   */
  vendorIdentity: { key: ConnectorVendorKey; name: string } | null;
  /** Manifest-resolved dispatch-route href for the connector's setup surface. */
  setupHref: string;
};

/**
 * Whether a connector is BUNDLED in the running image (cinatra#607). The
 * generated `STATIC_EXTENSION_MANIFEST` is regenerated at every consuming surface
 * against the extension tree ACTUALLY PRESENT (`make setup`, the prod image build
 * stage), so an extension absent from the running image is OMITTED from the
 * manifest.
 *
 * cinatra#657 DEMOTION: this is no longer the SOLE installed predicate — it is
 * the BUNDLED-FALLBACK primitive. The runtime source of truth is a live canonical
 * `installed_extension` row for the actor's scope (see
 * `isConnectorInstalledForActor`). This sync, actor-less predicate is retained for
 * (a) the bundled fallback inside `isConnectorInstalledForActor`, and (b) the
 * existing sync card-filter render path (`packages/connectors/src/pages.tsx`),
 * which migrates to the actor-scoped predicate in Phase B (cinatra#658) — kept
 * intact here so PR-2 does not ripple the synchronous render path.
 *
 * Membership is own-key only — never an inherited prototype key (e.g.
 * "constructor") that `in` would falsely report as an installed connector.
 */
export function isConnectorInstalled(packageId: string): boolean {
  return Object.hasOwn(STATIC_EXTENSION_MANIFEST, packageId);
}

/**
 * The cinatra#657 RUNTIME-SOURCED connector "installed" predicate, scoped to the
 * actor. A connector is "installed" iff EITHER (a) a live (active|locked)
 * canonical `installed_extension` row addressable in the actor's scope exists
 * (the runtime source of truth, via `resolveActiveInstallIdForActor` →
 * `pickActiveInstallId`, which fail-closes on archived/cross-org/owner-less rows),
 * OR (b) the package is bundled in the running image (the bundled fallback —
 * `STATIC_EXTENSION_MANIFEST`).
 *
 * CG-1: the bundled fallback is LOAD-BEARING — but PRECISE. The boot seeder
 * (`static-bundle-lifecycle.ts`) anchors a canonical row only for bundled
 * serverEntry OR required-in-prod packages, so a bundled schema-config connector
 * that is neither has NO row on a fresh instance — a naive fail-closed flip would
 * blank it. So the bundled fallback applies for a bundled built-in that
 * LEGITIMATELY has no addressable row, AND for a canonical-store OUTAGE. It does
 * NOT apply when a bundled connector has an addressable ARCHIVED row: that is an
 * explicit operator disable, and the fallback must not resurrect a torn-down
 * surface. We therefore compute BOTH a live-row signal and a status-agnostic
 * addressable-row signal and hand them to the pure predicate.
 *
 * Store-outage handling: a canonical-store read failure is caught and treated as
 * "no addressable row at all" (we never invent a row). A bundled connector stays
 * visible because the static manifest is an in-image build-time constant; a
 * purely runtime-installed connector (no bundled entry) correctly fails closed —
 * its installed-ness cannot be proven during the outage.
 *
 * SECURITY: this predicate authorizes only LIST/CARD VISIBILITY. It is NOT render
 * or write authorization — rendering a runtime schema-config surface still passes
 * the full trust gate (`resolveRuntimeConnectorUiRecord`: anchor → integrity →
 * signature → trust classification), and action endpoints keep their own
 * install/action policy gates. A `true` here never grants render/execute.
 */
export async function isConnectorInstalledForActor(
  packageId: string,
  actor: ActorContext | undefined | null,
  deps: {
    /** Override the canonical-row reader (tests). */
    readRows?: (packageName: string) => Promise<InstallRowForPick[]>;
  } = {},
): Promise<boolean> {
  const bundledInStaticManifest = Object.hasOwn(STATIC_EXTENSION_MANIFEST, packageId);

  // A null actor can address no scoped row: only the bundled fallback can apply.
  if (!actor) {
    return isConnectorInstalledFromRuntime({
      hasAddressableLiveCanonicalRowForActor: false,
      hasAddressableCanonicalRowForActor: false,
      bundledInStaticManifest,
    });
  }

  const readRows = deps.readRows ?? readInstalledExtensionsByPackageName;
  let hasAddressableLiveCanonicalRowForActor = false;
  let hasAddressableCanonicalRowForActor = false;
  try {
    // DEFAULT-OWNS-GLOBAL-NAMES (cinatra#1040 S1): a package's unversioned global
    // identity — "is this connector installed for the actor" — is owned by the
    // DEFAULT version's row. A row is dropped ONLY when EXPLICITLY non-default
    // (isDefault === false); a legacy/single-version row (true, or an unset read)
    // is kept, so the predicate is behaviorally identical until a later slice
    // writes non-default versions.
    const rows = (await readRows(packageId)).filter((r) => r.isDefault !== false);
    const scope = buildActorScopeForPick(actor);
    // status-agnostic: ANY addressable row (live or archived) — distinguishes a
    // legitimate "no row" (bundled fallback applies) from an explicit archive
    // (bundled fallback must NOT resurrect it).
    hasAddressableCanonicalRowForActor = rows.some((r) =>
      isInstallRowAddressableByActor(r, scope),
    );
    // the live-row source of truth (active|locked, addressable).
    hasAddressableLiveCanonicalRowForActor = pickActiveInstallId(rows, scope) !== null;
  } catch (err) {
    // Canonical-store OUTAGE: treat as no addressable row — never invent one. A
    // runtime-only connector (no bundled entry) fails closed; a bundled connector
    // survives via the static manifest fallback in the pure predicate.
    // The packageId is a user-provided value, so it reaches console as DATA
    // behind a CONSTANT format string - never interpolated into the format
    // argument itself, where a slug carrying %s would consume the argument
    // that follows it (CWE-134). The error stays a TRAILING argument with no
    // placeholder of its own, so console renders it exactly as before.
    console.warn(
      "[connectors-registry] canonical install-row read failed for \"%s\" " +
        "(treating as no addressable row; bundled fallback still applies):",
      packageId,
      err instanceof Error ? err.message : err,
    );
    hasAddressableLiveCanonicalRowForActor = false;
    hasAddressableCanonicalRowForActor = false;
  }
  return isConnectorInstalledFromRuntime({
    hasAddressableLiveCanonicalRowForActor,
    hasAddressableCanonicalRowForActor,
    bundledInStaticManifest,
  });
}

/**
 * Whether a connector ships a React setup page (and therefore needs a loader).
 * A `schema-config` connector (its static manifest declares
 * `uiSurface: "schema-config"`) does NOT — it is listable/registerable with no
 * loader. Defaults to true for any package the static manifest doesn't cover
 * (legacy/bundled-react connectors), so existing behavior is unchanged.
 */
export function connectorRequiresSetupPageLoader(packageId: string): boolean {
  return STATIC_EXTENSION_MANIFEST[packageId]?.uiSurface !== "schema-config";
}

/** Slug → packageId, for the parity check (which is keyed by slug). */
function packageIdForSlug(slug: string): string | undefined {
  return getConnectorDescriptorBySlug(slug)?.packageId;
}

/**
 * Parity predicate keyed by SLUG (the loader map is slug-keyed). A schema-config
 * connector is exempt from needing a setup-page loader.
 */
export function slugRequiresSetupPageLoader(slug: string): boolean {
  const packageId = packageIdForSlug(slug);
  return packageId ? connectorRequiresSetupPageLoader(packageId) : true;
}

/**
 * Resolve the setup-page loader for a descriptor, or `null` when the connector
 * is `schema-config` (no React page). A bundled-react descriptor MUST have a
 * loader entry (the parity test guards drift), so a missing loader for a
 * non-schema-config connector is left to the strict dispatch path to surface.
 */
function resolveSetupPageLoader(
  packageId: string,
  slug: string,
): ConnectorSetupPageLoader | null {
  if (!connectorRequiresSetupPageLoader(packageId)) return null;
  return getConnectorSetupPageLoader(slug);
}

/**
 * The built-in probes by package name. A `Map`, not an object: the name can
 * come from the URL, and only a registered name may pick a probe. On a plain
 * object `constructor`, `toString` or `__proto__` would pick an inherited member.
 */
// One registry per process. Next.js compiles the boot code, the routes and the
// pages apart, so a plain module constant would hold the probes of one of them.
const READINESS_PROBES_KEY = Symbol.for("@cinatra-ai/host:connector-readiness-probes/v1");
const probesHolder = globalThis as unknown as {
  [k: symbol]: Map<string, ConnectorReadinessProbe> | undefined;
};
const READINESS_PROBES: Map<string, ConnectorReadinessProbe> =
  (probesHolder[READINESS_PROBES_KEY] ??= new Map());

export function registerConnectorReadinessProbe(
  packageId: string,
  probe: ConnectorReadinessProbe,
): void {
  READINESS_PROBES.set(packageId, probe);
}

/** The built-in probe registered under exactly this package name, if any. */
function builtInReadinessProbe(packageId: string): ConnectorReadinessProbe | undefined {
  const probe = READINESS_PROBES.get(packageId);
  return typeof probe === "function" ? probe : undefined;
}

const DEFAULT_PROBE: ConnectorReadinessProbe = async () => ({
  connected: false,
});

/**
 * The SDK capability a connector registers to state its own readiness
 * (`ConnectorReadinessProvider`, SDK ABI 2.13.0). The connector registers it
 * from its `register(ctx)` through `ctx.capabilities` under its own package
 * name; core finds it by that name and names no connector.
 */
export const CONNECTOR_READINESS_CAPABILITY_ID = "connector-readiness";

/** The provider value as core trusts it: `connected` a boolean, a label a
 *  string or absent. Any other field is dropped. `null` = malformed. A
 *  property read can throw (a getter): the caller reads it inside its
 *  fail-closed path. */
function toConnectorReadiness(value: unknown): ConnectorReadiness | null {
  if (typeof value !== "object" || value === null) return null;
  const { connected, connectedLabel } = value as {
    connected?: unknown;
    connectedLabel?: unknown;
  };
  if (typeof connected !== "boolean") return null;
  if (connectedLabel !== undefined && typeof connectedLabel !== "string") return null;
  return connectedLabel === undefined ? { connected } : { connected, connectedLabel };
}

/** The error NAME only: a provider may put a secret in the message. Reading
 *  the name can itself throw (a getter), so that is contained too. */
function errorName(err: unknown): string {
  try {
    return err instanceof Error ? String(err.name) : typeof err;
  } catch {
    return "unknown";
  }
}

/**
 * Which `connector-readiness` provider answers for this connector:
 *   - `provider`: the provider record of the version that answers;
 *   - `none`: that version registered no provider (the built-in probe, if
 *     any, answers);
 *   - `unreadable`: the install or its version could not be resolved (a failed
 *     check).
 */
type ReadinessProviderLookup =
  | { kind: "provider"; provider: unknown }
  | { kind: "none" }
  | { kind: "unreadable" };

/**
 * The provider of the version INSTALLED for the actor. A non-default install
 * is served its own version's provider from the version-keyed registrations
 * (`resolveVersionKeyedCapabilityProviders`); when that version registered
 * none, the answer is `none`, never the default version's provider; when the
 * version cannot be served, it is `unreadable`. A default install, or no
 * actor, reads the default registry. The log names the package and the error
 * NAME or the refusal code only.
 */
async function lookupReadinessProvider(
  packageId: string,
  actor: ActorContext | null | undefined,
): Promise<ReadinessProviderLookup> {
  try {
    if (actor) {
      const install = await resolveActiveInstallForActor(packageId, actor);
      if (install && !install.isDefault) {
        const served = resolveVersionKeyedCapabilityProviders(
          packageId,
          install.version,
          CONNECTOR_READINESS_CAPABILITY_ID,
        );
        if (served.kind === "refuse" && served.code !== "NO_SUCH_HANDLER") {
          console.warn(
            "[connectors-registry] the installed version of \"%s\" cannot be served " +
              "(reading not connected):",
            packageId,
            served.code,
          );
          return { kind: "unreadable" };
        }
        if (served.kind !== "serve" || served.value.length === 0) return { kind: "none" };
        return { kind: "provider", provider: served.value[0] };
      }
    }
    const provider = resolveCapabilityProviders(CONNECTOR_READINESS_CAPABILITY_ID).find(
      (candidate) => candidate.packageName === packageId,
    );
    return provider ? { kind: "provider", provider } : { kind: "none" };
  } catch (err) {
    console.warn(
      "[connectors-registry] connector-readiness provider lookup for \"%s\" failed " +
        "(reading not connected):",
      packageId,
      errorName(err),
    );
    return { kind: "unreadable" };
  }
}

/**
 * Read a `connector-readiness` provider. FAIL-CLOSED: every access of the
 * provider and of its answer happens here, inside one guard. A provider
 * without a `read` function, a `read` accessor or call that throws or
 * rejects, a getter on the answer that throws, and a malformed answer all
 * read "not connected" with `unknown`: the check failed, so it cannot block a
 * start. The log names the package and the error NAME only,
 * never the error message or the answer (a provider may put a secret there).
 */
async function readReadinessProvider(
  packageId: string,
  provider: unknown,
  ctx: ConnectorReadinessContext,
): Promise<ConnectorReadiness> {
  try {
    const impl = (provider as { impl?: unknown }).impl;
    const read =
      typeof impl === "object" && impl !== null ? (impl as { read?: unknown }).read : undefined;
    if (typeof read !== "function") {
      console.warn(
        "[connectors-registry] connector-readiness provider of \"%s\" has no read function " +
          "(reading not connected)",
        packageId,
      );
      return { connected: false, unknown: true };
    }
    const answer: unknown = await (read as ConnectorReadinessProvider["read"]).call(impl, {
      userId: ctx.userId,
    });
    const readiness = toConnectorReadiness(answer);
    if (!readiness) {
      console.warn(
        "[connectors-registry] connector-readiness provider of \"%s\" returned a malformed " +
          "value (reading not connected)",
        packageId,
      );
      return { connected: false, unknown: true };
    }
    return readiness;
  } catch (err) {
    console.warn(
      "[connectors-registry] connector-readiness provider of \"%s\" failed " +
        "(reading not connected):",
      packageId,
      errorName(err),
    );
    return { connected: false, unknown: true };
  }
}

/**
 * The readiness probe for a connector. A connector whose installed version
 * registered a `connector-readiness` provider is read through it; a connector
 * without one keeps its built-in probe where one exists, else "not connected".
 * The provider is looked up when the probe runs, for the actor in its context.
 */
export function getConnectorReadinessProbe(
  packageId: string,
): ConnectorReadinessProbe {
  return async (ctx) => {
    const lookup = await lookupReadinessProvider(packageId, ctx.actor);
    if (lookup.kind === "provider") return readReadinessProvider(packageId, lookup.provider, ctx);
    if (lookup.kind === "unreadable") return { connected: false, unknown: true };
    return (builtInReadinessProbe(packageId) ?? DEFAULT_PROBE)(ctx);
  };
}

/**
 * Whether the host has an ACTUAL registered readiness probe for this connector
 * (cinatra#3214): a `connector-readiness` provider the connector's installed
 * version registered (for `actor`, as `getConnectorReadinessProbe` reads it),
 * or a built-in probe. `getConnectorReadinessProbe` cannot answer this: it fail-softs
 * to `DEFAULT_PROBE`, which always reads "not connected". The setup page uses it
 * to decide whether the Connection status card gets a re-check road at all - a
 * connector with no registered probe gets Check in the drawing's disabled
 * treatment instead of a control that can only ever repeat "Disconnected".
 */
export async function hasConnectorReadinessProbe(
  packageId: string,
  actor?: ActorContext | null,
): Promise<boolean> {
  const lookup = await lookupReadinessProvider(packageId, actor);
  return lookup.kind === "provider" || builtInReadinessProbe(packageId) !== undefined;
}

/**
 * The HOST-side connection state + count for a single connector, resolved
 * through the SAME readiness-probe pipeline that feeds the `/connectors` card
 * grid (`packages/connectors/src/pages.tsx`). This is the source of
 * truth for the host-injected setup-page badge: the badge and the card stay in
 * lock-step because both read this probe.
 *
 * FAIL-SOFT (mirrors `resolveReadinessFailSoft` for the card grid): a connector
 * with no registered probe falls back to `DEFAULT_PROBE` ({connected:false}). A
 * probe that THROWS (the connector's host deps were never registered, a status
 * read fails) leaves the badge disconnected too rather than 500-ing the setup
 * page, and the answer says that the connection is unknown. A runtime-only
 * connector (no catalog descriptor, hence no built-in probe) reads its own
 * `connector-readiness` provider where it registered one, else a disconnected
 * badge — exactly as its card does.
 *
 * SECURITY: this is a READ-ONLY status read. It exposes nothing the card grid
 * does not already expose to the same actor, and it runs AFTER the dispatch
 * route's authorization/trust gates — it grants no render/write authority.
 */
export async function resolveConnectorBadgeState(
  packageId: string,
  ctx: ConnectorReadinessContext,
): Promise<ConnectorReadiness> {
  try {
    return await getConnectorReadinessProbe(packageId)(ctx);
  } catch (err) {
    // Same rule as the canonical-store read above: the user-provided
    // packageId is a positional argument, never part of the format string.
    // The error NAME only: a probe's message may carry a secret.
    console.warn(
      "[connectors-registry] setup-page readiness probe failed for \"%s\" " +
        "(rendering the badge as not connected):",
      packageId,
      errorName(err),
    );
    return { connected: false, unknown: true };
  }
}

/**
 * The connector's vendor scope. The generated manifest (installed-extension
 * identity) is authoritative; a connector the manifest does not cover derives
 * its vendor from the packageId's scope segment.
 */
export function connectorVendor(packageId: string): string {
  const manifestScope = STATIC_EXTENSION_MANIFEST[packageId]?.scope;
  if (manifestScope) return manifestScope;
  const match = /^@([^/]+)\//.exec(packageId);
  return match ? match[1] : "";
}

/**
 * The connector's SELF-DECLARED vendor identity (`cinatra.vendor`, #12) from
 * the generated manifest, or `null` when the connector declares none. This is
 * the host trust boundary: the connector AUTHORED its vendor key and the
 * marketplace publish gate verified it, so the accepted `string` key is BRANDED
 * to `ConnectorVendorKey` here via `asConnectorVendorKey`. The SDK performs no
 * roster/membership check (open marketplace); this function neither validates
 * nor enumerates a vendor list — it carries the manifest value through, branded.
 */
export function connectorVendorIdentity(
  packageId: string,
): { key: ConnectorVendorKey; name: string } | null {
  const declared: ConnectorVendorIdentity | null | undefined =
    STATIC_EXTENSION_MANIFEST[packageId]?.vendor;
  if (!declared) return null;
  return { key: asConnectorVendorKey(declared.key), name: declared.name };
}

function setupHrefFor(descriptor: ConnectorDescriptor): string {
  return `/connectors/${connectorVendor(descriptor.packageId)}/${descriptor.slug}/${descriptor.setupSubroute}`;
}

/**
 * Manifest-resolved setup href for a connector slug, or `null` for an unknown
 * slug. Redirect/link sites use this instead of hardcoding dispatch-route
 * paths.
 */
export function getConnectorSetupHref(slug: string): string | null {
  const descriptor = getConnectorDescriptorBySlug(slug);
  return descriptor ? setupHrefFor(descriptor) : null;
}

function toRegistryEntry(descriptor: ConnectorDescriptor): ConnectorRegistryEntry {
  return {
    ...descriptor,
    loadSetupPage: resolveSetupPageLoader(descriptor.packageId, descriptor.slug),
    // Resolved lazily so probes registered after this entry was built (e.g. a
    // late side-effect import of the built-in probe module) still apply.
    readinessProbe: (ctx) => getConnectorReadinessProbe(descriptor.packageId)(ctx),
    vendor: connectorVendor(descriptor.packageId),
    vendorIdentity: connectorVendorIdentity(descriptor.packageId),
    setupHref: setupHrefFor(descriptor),
  };
}

export function listConnectorRegistryEntries(): ConnectorRegistryEntry[] {
  return listConnectorDescriptors().map(toRegistryEntry);
}

export function getConnectorRegistryEntryBySlug(
  slug: string,
): ConnectorRegistryEntry | undefined {
  const descriptor = getConnectorDescriptorBySlug(slug);
  if (!descriptor) return undefined;
  return toRegistryEntry(descriptor);
}

export function getConnectorRegistryEntryByPackageId(
  packageId: string,
): ConnectorRegistryEntry | undefined {
  const descriptor = getConnectorDescriptorByPackageId(packageId);
  if (!descriptor) return undefined;
  return toRegistryEntry(descriptor);
}
