import "server-only";
// cinatra#5317: the readings of the ownership decision of every road that changes a connection.
import "@/lib/register-connection-ownership-readers";

// The host `ExtensionHostContext` factory.
//
// Builds the privileged port surface the host passes to an extension's
// `register(ctx)` (via the StaticBundleLoader / activateExtensionModule). It is
// GRANT-AWARE: a privileged port is the real wired impl ONLY when the extension
// declared it in `requestedHostPorts`; otherwise it is FAIL-LOUD (throws on
// access) — distinguishing "not granted" (least-privilege denial) from
// "not implemented" (a granted `reserved`-tier port the host factory has not
// wired; driven by the canonical HOST_PORT_TIER table). Ambient ports
// (logger/runtime) are always available.
//
// The prototype is now the REAL host. Every privileged port
// connectors consume is wired to its host service through trusted, org-scoped
// resolution — `settings`/`secrets`/`nango`/`objects`/`mcp`/`jobs`/`notifications`/
// `telemetry` derive the actor + organization from the request/run context
// (`@/lib/extension-host-actor`), NOT from caller input, under any invocation
// path (cookie / MCP / worker / A2A). `capabilities` is a GENERIC, host-owned
// provider registry (`@/lib/extension-capabilities-registry`) that imports no
// connector — replacing the prototype that hardcoded `email-send` and imported
// `@cinatra-ai/email-connector` (the host itself used to violate the boundary).

import type {
  ExtensionDevSetupStatus,
  ExtensionHostContext,
  HostLoggerPort,
  HostRuntimePort,
  HostChosenCapabilityProvider,
  HostDevInstanceIsolation,
  HostPortName,
  HostUsageEvent,
} from "@cinatra-ai/sdk-extensions";
// (no separate EnvOverrideMap import needed — the port factories consume the
// plain per-port `Record<string,string>` shape `splitEnvOverridesByPort` returns)
// The per-port ABI tier table — the canonical source for the fail-loud
// "not-implemented" branch below (a granted `reserved`-tier port is
// wired-but-unavailable until a future MINOR flips its tier to `stable`).
import { HOST_PORT_TIER, SDK_EXTENSIONS_ABI_VERSION } from "@cinatra-ai/sdk-extensions";
// Manifest-declared env-override layer (cinatra#982): validates the RAW
// `cinatra.envOverrides` pass-through carried on the loader record (the
// namespaced-vs-legacy security guard) and splits it into per-port
// (settings/secrets) reverse lookup maps the port factories below consume.
import { validateEnvOverrides, splitEnvOverridesByPort } from "@cinatra-ai/sdk-extensions";
// cinatra#5115: the tolerant reader of a connector's `cinatra.llmProvider` block,
// and the process-wide store of the ACTIVATED declarations it feeds.
import { parseLlmProvider } from "@cinatra-ai/sdk-extensions";
import {
  recordActivatedLlmProviderDeclaration,
  clearActivatedLlmProviderDeclarationForPackage,
  recordRefusedSkillDeliveryTransport,
} from "@cinatra-ai/agents/llm-provider-policy";
import { getAppRuntimeMode } from "@/lib/runtime-mode";
import { assertPrimitiveDeclared, type ConsumesDeclaration } from "@/lib/extension-declared-consumes";
import { registerExtensionMcpTool } from "@/lib/extension-mcp-registry";
import { deleteConnectorConfig, readConnectorConfigFromDatabase, writeConnectorConfigToDatabase } from "@/lib/database";
import { devFixtureProvenanceKey } from "@/lib/extension-fixture-provenance";
import { chosenCapabilityProviderId } from "@/lib/pm-work-store-selection";
import {
  registerCapabilityProvider,
  registerExtensionJobWorker,
  copyArguments,
  savedConnectionId,
  providersForCaller,
  resolveCapabilityProviders,
  isLoadedExtensionIdentityCurrent,
  isLoadedExtensionIdentityMinted,
  type LoadedExtensionIdentity,
  type RegistrationCommit,
} from "@/lib/extension-capabilities-registry";
// The host-internal SYSTEM capability id(s) — fenced behind the `/internal`
// subpath (host modules are the sanctioned value-importer; see
// packages/sdk-extensions/src/internal.ts). Used to build
// RESERVED_SYSTEM_CAPABILITIES below.
import {
  NANGO_SYSTEM_CAPABILITY,
  HOST_CONNECTOR_SERVICE_CAPABILITIES,
  LLM_PROVIDER_ADAPTER_CAPABILITY,
  LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY,
  CONNECTION_SERVICE_SETUP_CAPABILITY,
  SIGN_IN_CLIENT_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
// The packages this image holds. Pure data, boot-safe: no connector code is reached through it.
import {
  STATIC_EXTENSION_MANIFEST,
  GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
} from "@/lib/generated/extensions.server";
import {
  registerExtensionSetupSurface,
  registerExtensionSettingsSurface,
  registerExtensionUiAction,
} from "@/lib/extension-ui-registry";
// Version-keyed serving retention for NON-DEFAULT side-by-side versions
// (cinatra#1392 Gap 1). A non-default sibling's register-channel registrations
// are retained into a version-keyed SINK (owned by the host loader, which threads
// its commit/abort settle) — for edge-bound serving by a resolved dependent —
// instead of being discarded into an inert probe recorder.
import type { VersionKeyedRegistrationSink } from "@/lib/extension-version-keyed-serving";
import { readExtensionUsageEvent } from "@/lib/extension-usage-event";
// cinatra#1392 S8 — the two edge-bound consume seams of the host ctx:
//   - `runWithExtensionCtxIdentity` wraps `ctx.mcp.callPrimitive` so the
//     CALLING extension record's identity (not the outer run's) drives the
//     edge-bound version resolution of the invoked primitive;
//   - `substituteEdgeBoundCapabilityProviders` applies the record's
//     loader-published pre-resolved versioned pins to the SYNC
//     `resolveProviders` (the version-keyed retained provider replaces the
//     default's global registration, fail-closed on torn retention).
import { runWithExtensionCtxIdentity } from "@/lib/extension-ctx-dependent-identity";
import { substituteEdgeBoundCapabilityProviders } from "@/lib/extension-pre-resolved-edges";
import {
  resolveExtensionActorContext,
  resolveExtensionActorSummary,
  requireExtensionOrganizationId,
} from "@/lib/extension-host-actor";
// Imported from the NARROW registry entry point (`@cinatra-ai/objects/registry` —
// zero React / DB / server-only imports per its module header) so object-type
// registration is SYNCHRONOUS. A dynamic `import().then(register)` returns a
// Promise the loader does NOT await (the `HostObjectsPort.registerType` SDK
// contract is `void`, so `register(ctx){ ctx.objects.registerType(...) }` never
// awaits it) — the registration could float past activation. A synchronous
// register completes (and surfaces a failure as a thrown `register-threw`)
// BEFORE `await server.register(ctx)` resolves.
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
// Host-owned request/response capture backing `HostLoggerPort.capture` /
// `captureDirectory` (cinatra#981) — see the module header there for the full
// rationale (retires extension-side `node:fs` logging).
import { captureExtensionLogEntry, resolveExtensionCaptureDirectory } from "@/lib/extension-log-capture";

// `ctx.abiVersion` is the host's SDK ABI: the same constant the loader admits
// an extension's `sdkAbiRange` against, so the two cannot drift (cinatra#5319).
const ABI_VERSION = SDK_EXTENSIONS_ABI_VERSION;

function makeLogger(packageName: string): HostLoggerPort {
  const tag = `[ext:${packageName}]`;
  return {
    // `tag` embeds the extension-supplied packageName, so it is passed as an
    // ARGUMENT to a constant "%s" format, never as the format string itself
    // (js/tainted-format-string, CWE-134): a packageName containing "%s"/"%d"
    // would otherwise consume the caller's msg/fields and forge log lines.
    // Rendered output is unchanged for every non-format-specifier packageName.
    debug: (msg, fields) => console.debug("%s", tag, msg, fields ?? ""),
    info: (msg, fields) => console.info("%s", tag, msg, fields ?? ""),
    warn: (msg, fields) => console.warn("%s", tag, msg, fields ?? ""),
    error: (msg, fields) => console.error("%s", tag, msg, fields ?? ""),
    // Host-owned capture (cinatra#981): storage/rotation only — the
    // extension gates enabled/opt-in + any redaction itself before calling.
    capture: (channel, entry) => captureExtensionLogEntry(packageName, channel, entry),
    captureDirectory: (channel) => resolveExtensionCaptureDirectory(packageName, channel),
  };
}

// A development instance's isolation inputs, served on the ambient runtime
// port (`devInstanceIsolation`). The host reads its own three settings and
// answers only credential-free values: the database endpoint as
// `host:port/database`, the schema name and the development-main declaration.
const DEV_ISOLATION_DEFAULT_PORT = "5432";
// Query parameters that name another host, port or database than the
// authority does; a connection string carrying one has no single endpoint.
const DEV_ISOLATION_REDIRECTING_QUERY_KEYS = new Set(["host", "hostaddr", "port", "dbname", "database"]);

function settingValue(value: string | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

// Resolves a database connection string to `host:port/database`, or null when
// it does not name exactly one endpoint. The answer is built from the parsed
// host, port and database only: user info and the query never enter it.
function devIsolationEndpoint(connection: string): string | null {
  try {
    const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([\s\S]*)$/.exec(connection);
    if (!schemeMatch) return null;
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "postgres" && scheme !== "postgresql") return null;

    let rest = schemeMatch[2];
    // User info belongs to the authority only; a fragment names no endpoint.
    const authorityEnd = rest.search(/[/?]/);
    if (authorityEnd !== -1 && rest.indexOf("@", authorityEnd) !== -1) return null;
    if (rest.includes("#")) return null;
    const queryAt = rest.indexOf("?");
    if (queryAt !== -1) {
      for (const pair of rest.slice(queryAt + 1).split("&")) {
        const key = decodeURIComponent(pair.split("=", 1)[0] ?? "").trim().toLowerCase();
        if (DEV_ISOLATION_REDIRECTING_QUERY_KEYS.has(key)) return null;
      }
      rest = rest.slice(0, queryAt);
    }

    const pathAt = rest.indexOf("/");
    if (pathAt === -1) return null;
    const authority = rest.slice(0, pathAt);
    let database = rest.slice(pathAt + 1);
    if (database.endsWith("/")) database = database.slice(0, -1);
    if (database.length === 0 || database.includes("/")) return null;

    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    let host: string;
    let port: string | null;
    if (hostPort.startsWith("[")) {
      const close = hostPort.indexOf("]");
      if (close === -1) return null;
      host = hostPort.slice(0, close + 1).toLowerCase();
      if (!/^\[[0-9a-f:.]+\]$/.test(host)) return null;
      const after = hostPort.slice(close + 1);
      if (after.length > 0 && !after.startsWith(":")) return null;
      port = after.length > 0 ? after.slice(1) : null;
    } else {
      const colonAt = hostPort.indexOf(":");
      if (colonAt !== -1 && hostPort.indexOf(":", colonAt + 1) !== -1) return null;
      host = (colonAt === -1 ? hostPort : hostPort.slice(0, colonAt)).toLowerCase();
      if (host.endsWith(".")) host = host.slice(0, -1);
      if (!/^[a-z0-9._~-]+$/.test(host)) return null;
      port = colonAt === -1 ? null : hostPort.slice(colonAt + 1);
    }

    if (port !== null && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) return null;
    return `${host}:${port ?? DEV_ISOLATION_DEFAULT_PORT}/${database}`;
  } catch {
    return null;
  }
}

/**
 * The runtime port's `devInstanceIsolation` answer: in a development runtime a
 * frozen, credential-free record of this instance's database endpoint, schema
 * and development-main declaration; null in any other runtime. Never throws.
 */
export function readDevInstanceIsolation(
  env: Readonly<Record<string, string | undefined>>,
  mode: "development" | "production",
): HostDevInstanceIsolation | null {
  if (mode !== "development") return null;
  const connection = settingValue(env.SUPABASE_DB_URL);
  const declaration = settingValue(env.CINATRA_DEV_MAIN_DATABASE);
  // A declaration without a scheme is read as `host[:port]/database`; a bare
  // database name names no endpoint.
  const declaredEndpoint =
    declaration === null
      ? null
      : /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(declaration)
        ? devIsolationEndpoint(declaration)
        : declaration.includes("/")
          ? devIsolationEndpoint(`postgresql://${declaration}`)
          : null;
  return Object.freeze({
    databaseConfigured: connection !== null,
    databaseEndpoint: connection === null ? null : devIsolationEndpoint(connection),
    schema: settingValue(env.SUPABASE_SCHEMA),
    mainDeclared: declaration !== null,
    mainEndpoint: declaredEndpoint,
  });
}

function makeRuntime(): HostRuntimePort {
  const mode = getAppRuntimeMode();
  return {
    mode,
    flag: (name) => {
      if (/SECRET|KEY|TOKEN|PASSWORD|CREDENTIAL|PRIVATE/i.test(name)) return false;
      return process.env[name] === "true" || process.env[name] === "1";
    },
    publicBaseUrl: () =>
      process.env.NEXT_PUBLIC_APP_URL ?? process.env.NEXT_PUBLIC_SITE_URL ?? process.env.BETTER_AUTH_URL ?? null,
    devInstanceIsolation: () => readDevInstanceIsolation(process.env, mode),
  };
}

// ---------------------------------------------------------------------------
// capabilities — generic, host-owned provider registry (no connector import).
// ---------------------------------------------------------------------------

// The reserved provider-identity namespace for HOST-published services. Only
// host-trusted DIRECT callers of `registerCapabilityProvider`
// (`register-host-connector-services` / `register-email-providers`) may claim
// it — never an extension via the
// `ctx.capabilities` port. The exact `@cinatra-ai/host` package and any
// `@cinatra-ai/host:<service>` id are both reserved.
const HOST_RESERVED_PROVIDER_NAMESPACE = "@cinatra-ai/host";

function isReservedHostProviderIdentity(packageName: string): boolean {
  return (
    packageName === HOST_RESERVED_PROVIDER_NAMESPACE ||
    packageName.startsWith(`${HOST_RESERVED_PROVIDER_NAMESPACE}:`)
  );
}

/**
 * Bind a capability registration to the HOST-INJECTED `packageName` — the only
 * authoritative provider identity (cinatra#150). Any caller-supplied
 * `provider.packageName` is UNTRUSTED extension input and is OVERRIDDEN, never
 * trusted: without this, an extension could register a provider claiming
 * ANOTHER package's identity (impersonation) or shadow a host
 * `@cinatra-ai/host:*` service. The `impl` is preserved; only the identity is
 * forced. Registering under the reserved host namespace from the extension port
 * is REJECTED (a real extension's `packageName` can never be the host namespace,
 * so this is defense-in-depth). Scope: provider-IDENTITY forgery only —
 * capability-ID squatting (same id, different provider) is out (cinatra#155).
 */
function bindProviderIdentity(
  packageName: string,
  provider: { packageName: string; impl: unknown },
): { packageName: string; impl: unknown } {
  if (isReservedHostProviderIdentity(packageName)) {
    throw new Error(
      `[capabilities] "${packageName}" may not register a capability provider via the extension port: the "${HOST_RESERVED_PROVIDER_NAMESPACE}" namespace is reserved for host-published services`,
    );
  }
  // Authoritative identity is the host-injected packageName — caller-supplied
  // provider.packageName is ignored (override, not merge of identity).
  return { ...provider, packageName };
}

/**
 * Why a copy from the runtime package store may not run under this name, or
 * `null` when it may (cinatra#6790). A pinned extension (`resolution:
 * "required"`) runs only the code compiled into the image, so a store copy with
 * code under its name is never imported: it would replace part of what the image
 * copy registered and fail at the first reserved capability. A pinned package
 * without code of its own is served from its files and is not affected, unless
 * its store copy brings a server entry.
 *
 * The text is read by `classifyActivationFailure`: it must stay a configuration
 * refusal, so that no install is archived over it.
 */
export function storeCopyRefusal(packageName: string, storeServerEntry: string | null | undefined): string | null {
  const pinned = Object.prototype.hasOwnProperty.call(STATIC_EXTENSION_MANIFEST, packageName)
    ? STATIC_EXTENSION_MANIFEST[packageName]
    : undefined;
  if (pinned?.resolution !== "required" || !(pinned.serverEntry || storeServerEntry)) return null;
  return (
    `"${packageName}" runs only the copy built into this image; its store copy is not loaded. ` +
    `It updates with a new image`
  );
}

/**
 * Host-internal SYSTEM capability ids that expose RAW tenant credentials and are
 * published for HOST + FIRST-PARTY consumption ONLY. `nango-system` carries
 * `getNangoCredentials(providerConfigKey, connectionId)` — a connectionId-
 * addressed credential reader with NO per-tenant binding — so an ungated
 * in-process connector holding this surface can read ANY stored connection's
 * credentials.
 *
 * Fail-closed at the extension-facing `ctx.capabilities` port for a NON-first-
 * party (third-party marketplace) extension: RESOLVE → `[]` (the connector never
 * obtains the credential surface) and REGISTER → throw (a third-party digest
 * cannot POISON the id with a shadow provider the host might resolve). FIRST-
 * PARTY connectors (which legitimately register/resolve `nango-system` — e.g.
 * the nango gateway registers it and apollo/gmail/anthropic/… resolve it to
 * build their deps) and HOST-INTERNAL resolution (`@/lib/nango-system.ts` via
 * `resolveCapabilityProviders`, which does NOT go through this port) are
 * UNAFFECTED.
 *
 * Extensible: add other host-consumed raw-credential system ids here. The
 * forward design (issue-tracked) is a host-owned, per-package explicit GRANT so
 * a specific third-party connector can be re-permitted a specific reserved
 * capability without re-opening the surface to arbitrary marketplace code.
 */
const RESERVED_SYSTEM_CAPABILITIES: ReadonlySet<string> = new Set<string>([
  NANGO_SYSTEM_CAPABILITY,
  // The per-instance connection use-gate seam (#975 Wave 3, epic #978):
  // identity-row SEEDING is an authz-adjacent mutation (it establishes the
  // ownership/grant material the use-gate later evaluates), so the surface is
  // first-party-only like the credential reader above — a marketplace
  // extension must not ambiently seed identities or probe authorization
  // (codex round-0 finding on the instance-connection-gate contract).
  HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceConnectionGate,
  // The LLM provider ADAPTER surface (llm-providers S4, cinatra#1715): a
  // registered adapter IS the LLM dispatch data plane for its provider — it
  // builds requests with the connector's tenant API credential and sees every
  // prompt/response. A third-party marketplace extension registering it could
  // intercept or exfiltrate the entire LLM data plane, so it is first-party
  // ONLY (epic #1711 non-goal: no runtime-installed third-party provider
  // adapters). Anti-poisoning: a non-first-party REGISTER throws (the shadow
  // adapter never enters the registry) and RESOLVE returns [] at the port.
  LLM_PROVIDER_ADAPTER_CAPABILITY,
  // The LLM SKILL-DELIVERY adapter surface (llm-providers S4.x, cinatra#1964):
  // a registered skill-delivery adapter sees every agent's skill set + skill
  // content and builds the tools/system-prompt that reach the model, so — like
  // the request-translation adapter above — it is a first-party-ONLY data-plane
  // seam (epic #1711 non-goal: no runtime-installed third-party provider
  // adapters). Same anti-poisoning fence: a non-first-party REGISTER throws and
  // RESOLVE returns [].
  LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY,
  // The connection-service setup step (cinatra#5329 S2, cinatra#5500): its
  // provider draws the setup secrets step and SAVES the connection service's
  // secret key. A third-party provider could replace the step's form and
  // capture the key, and a third-party reader could save over it, so the id is
  // first-party only. Same fence: a non-first-party REGISTER throws and RESOLVE
  // returns [].
  CONNECTION_SERVICE_SETUP_CAPABILITY,
  // The sign-in client (cinatra#5329 S3): its provider returns the OAuth CLIENT
  // SECRET of a sign-in method. A third-party extension must neither read that
  // secret nor supply a shadow client the sign-in would trust, so the id is
  // first-party only. Same fence.
  SIGN_IN_CLIENT_CAPABILITY,
]);

/** True when `capability` is a host-internal system credential surface that a
 * NON-first-party extension may neither resolve nor register through the
 * `ctx.capabilities` port. First-party is code compiled into the image, stated
 * by the caller that runs it; the package name decides nothing (cinatra#6790). */
function isReservedSystemCapabilityDeniedFor(
  identity: ExtensionRecordIdentityInput | undefined,
  capability: string,
): boolean {
  return RESERVED_SYSTEM_CAPABILITIES.has(capability) && identity?.imageCode !== true;
}

/** Fail-loud denial for a non-first-party attempt to REGISTER a reserved system
 * capability (anti-poisoning: the shadow provider never enters the registry). */
function denyReservedSystemCapabilityRegister(packageName: string, capability: string): never {
  throw new Error(
    `[capabilities] "${packageName}" (not a first-party host-build extension) may not register ` +
      `the host-internal system capability "${capability}" via the extension port — it is a ` +
      `host/first-party credential surface.`,
  );
}

// ---------------------------------------------------------------------------
// Record identity (cinatra#1392 S8) — the (version | default) axis of the ctx-
// owning record, injected by the loaders. Optional + defaulted so every legacy
// caller (static bundle, destroy hooks, tests) keeps the pre-S8 DEFAULT
// identity, under which both consume seams below are byte-identical no-ops
// (no pre-resolved pins are ever published for a package with no versioned
// edges, and the ctx-identity frame resolves to the same default row the
// run-lineage path would).
// ---------------------------------------------------------------------------

export type ExtensionRecordIdentityInput = {
  /**
   * The EXACT canonical install-row id (from the trusted anchor). Binds the
   * edge-bound consume seams to THIS row — never a same-shape sibling's
   * (cinatra#1392 S8 codex round-0 #1). Omit for legacy/dev ctxs.
   */
  installId?: string | null;
  /** The record's version; omit/null for a legacy/unversioned record. */
  version?: string | null;
  /** Whether the record is the DEFAULT version of its package (default: true). */
  isDefault?: boolean;
  /**
   * cinatra#3745: the loaded identity the host's loader stamped for THIS load
   * attempt (host loader only; omit for legacy/dev ctxs). Every MCP tool this
   * ctx registers carries it beside its handler.
   */
  loadedIdentity?: LoadedExtensionIdentity | null;
  /**
   * cinatra#4894: the record's raw `cinatra.consumes` declaration, handed over
   * by a loader that read the pack's own manifest (the runtime package store).
   * `ctx.mcp.callPrimitive` refuses every primitive this declaration does not
   * name. `null` = the loader could not read it (every call is refused); omit
   * it for a compiled-in pack, whose declaration comes from the generated map.
   */
  consumesDeclaration?: ConsumesDeclaration | null;
  /**
   * cinatra#5115: the record's RAW `cinatra.llmProvider` block, handed over by a
   * loader that read the pack's own manifest (the runtime package store). `null`
   * = the loader read the manifest and it declares no block. Omit it for a
   * compiled-in pack, whose block comes from the generated map
   * `GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS`.
   */
  llmProviderDeclaration?: unknown;
  /**
   * cinatra#4859: the RAW `cinatra.dependencies` of the manifest of the code that
   * gets this context, handed over by a loader that read it (the runtime package
   * store). A tool's records are stored only where it names the type's package.
   */
  declaredDependencies?: unknown;
  /**
   * cinatra#6790: `true` = the code that gets this context is compiled into the
   * host image. Only the caller that runs that code states it, and it is what
   * makes an extension first-party. Omitted = not first-party.
   */
  imageCode?: boolean;
  /**
   * cinatra#4893: whether the load attempt this ctx belongs to was registered,
   * from the loader's `createRegistrationCommits`. `ctx.mcp.readStoredFile`
   * works only with it. Omit it for a ctx that registers nothing.
   */
  registration?: RegistrationCommit;
};

function effectiveIdentity(identity: ExtensionRecordIdentityInput | undefined): {
  installId: string | null;
  version: string | null;
  isDefault: boolean;
} {
  return {
    installId: identity?.installId ?? null,
    version: identity?.version ?? null,
    isDefault: identity?.isDefault !== false,
  };
}

// ---------------------------------------------------------------------------
// Connector-save identity registration (cinatra#3460) — the HOST half of the
// ONE connection-identity road.
//
// The Sharing tab lists connection IDENTITY rows (`cinatra.nango_connection`,
// read by `listNangoConnectionsByOwner`). Until now an identity row was
// written ONLY by the host's own save roads (the Nango user-connect save
// route, the managed-api/WordPress cards, the instance-connection actor),
// each calling `registerSavedConnectionIdentity` explicitly. A schema-config
// connector's OWN Setup form saves through its own deps instead — it persists
// the verified pointer with the `nango-system` capability's
// `saveNangoConnectionRecord` — so its connections were born identity-less
// and its Sharing tab listed nothing to share.
//
// The fix is ONE road, not a per-connector special case: the host DECORATES
// the `nango-system` surface it hands to an extension through
// `ctx.capabilities.resolveProviders` so that a successful
// `saveNangoConnectionRecord` registers the connection's identity row with the
// SAME seam call the user-connect save route makes. Every connector that
// persists a connection pointer — today's six ceiling-declaring connectors and
// every future one — travels it, and no connector package changes.
//
// WHY THE EXTENSION PORT AND NOT THE REGISTRY: the host's own consumers reach
// the surface through `@/lib/nango-system` (`resolveCapabilityProviders`
// directly), which does NOT pass this port — so the save route's existing
// explicit `registerSavedConnectionIdentity` call is neither duplicated nor
// re-ordered, and its APP-scope `workspace` seed keeps winning on its own
// road. The connector road is the only road decorated here.
//
// The registration is a NO-OP (never a save failure) where it cannot be
// truthful:
//   • no string connection id on the record — nothing to address;
//   • a connector key no installed connector declares in its manifest
//     (`connectorPackageForKey`) — the seam would hard-fail a save that
//     worked before this decoration existed;
//   • no validated session (a boot/background save such as the dev
//     auto-connect) — an identity row's owner must come from a VALIDATED
//     session, never from caller input.
// A registration that CANNOT be completed — a foreign-identity conflict, an
// identity-store failure — is reported and left unwritten rather than thrown:
// it runs inside the connector's own save, after the credential import and the
// pointer write, where a throw is caught by the connector's sync-failure road
// and turned into a pointer clear plus a best-effort REMOTE DELETE of the
// connection (converge round 1, finding 2). The route's 409 has no equivalent
// here because the route rejects BEFORE it mutates anything.
//
// The seed follows the SAVED SCOPE, the same choice the save route makes: an
// app-scope connection (the default, and what every schema-config Setup form
// saves) is org-shared by construction and seeded `workspace`; a user-scope
// connection keeps the never-auto-share OWNER default. The connector's declared
// ceiling is a read-side treatment of that row
// (`decideConnectionShareSurface`), not a wider grant.
//
// The registration lives in THIS host module rather than a module of its own:
// `extension-host-context` is already on the instrumentation boot path and on
// every tracked route graph, so a separate leaf would add a module to each of
// them for nothing. Its imports of the seam and the session stay DYNAMIC —
// the seam/session graphs (identity store, permissions store, better-auth)
// must not be dragged onto the boot path at module eval.
// ---------------------------------------------------------------------------

/** The `nango-system` member whose success writes a connection pointer. */
const SAVE_CONNECTION_RECORD = "saveNangoConnectionRecord";

/**
 * The scope the gateway ACTUALLY persisted the pointer under, read the way the
 * gateway itself normalizes it (converge round 2, finding 2). The pinned writer
 * builds its stored record as
 *   `{ scope: options?.scope ?? record.scope ?? "app", ...record }`
 * — the record is spread LAST, so a `scope` carried on the RECORD overrides the
 * one passed in the options, and the options' scope only decides the case where
 * the record carries none. An omitted scope on both is `"app"` (a connector that
 * saves without a scope — every schema-config Setup form today — saves an
 * APP-scope connection).
 *
 * This mirror must follow the writer and not the other way round: the seed this
 * scope chooses is insert-if-absent, so reading a pointer as APP-scope that the
 * gateway stored as USER-scope would seed a workspace grant on a connection the
 * person saved for themselves — an over-share that no later save could correct.
 */
function effectiveSavedScope(record: unknown, options: unknown): "app" | "user" {
  const fromRecord =
    typeof record === "object" && record !== null
      ? (record as { scope?: unknown }).scope
      : undefined;
  if (fromRecord === "user" || fromRecord === "app") return fromRecord;
  const fromOptions =
    typeof options === "object" && options !== null
      ? (options as { scope?: unknown }).scope
      : undefined;
  if (fromOptions === "user" || fromOptions === "app") return fromOptions;
  return "app";
}

type CapabilityProviderLike = { packageName: string; impl: unknown };

/**
 * Register the identity row for a connection a connector's own save road just
 * persisted — the same `registerSavedConnectionIdentity` call the user-connect
 * save route makes, with the acting user/org taken from the VALIDATED session.
 */
async function registerConnectorSavedConnectionIdentity(input: {
  connectorKey: unknown;
  record: unknown;
  /** The EFFECTIVE scope the gateway persisted the pointer under. */
  scope: "app" | "user";
  leftRegistrationId: string | null;
}): Promise<void> {
  const connectorKey = typeof input.connectorKey === "string" ? input.connectorKey : null;
  const connectionId = savedConnectionId(input.record);
  if (!connectorKey || !connectionId) return;

  const { connectorPackageForKey, registerSavedConnectionIdentity } = await import(
    "@/lib/connection-identity-seam"
  );
  if (!(await connectorPackageForKey(connectorKey))) {
    // No connector package is known for this key, so no identity row can name
    // its owner package. Never fail the connector's save over it — warn and
    // leave the pointer as it was before this decoration existed.
    console.warn(
      `[connection-identity] a connector saved a "${connectorKey}" connection record, but no ` +
        `connector package is known for that key — the connection has NO identity row and will ` +
        `not be listed on the connector's Sharing tab.`,
    );
    return;
  }

  const { getAuthSession } = await import("@/lib/auth-session");
  // A save can also come from a BOOT/background road with no request context
  // at all (the dev A2A peer auto-connect imports its peers at activation),
  // where reading the session throws rather than returning null. Both shapes
  // mean the same thing here — no validated actor, so no identity row can be
  // written truthfully — and neither may fail a save that worked before this
  // decoration existed.
  let session: Awaited<ReturnType<typeof getAuthSession>> | null = null;
  try {
    session = await getAuthSession();
  } catch {
    return;
  }
  const ownerUserId = session?.user?.id ?? null;
  if (!ownerUserId) return;

  await registerSavedConnectionIdentity({
    connectorKey,
    connectionId,
    ownerUserId,
    organizationId: session?.session?.activeOrganizationId ?? null,
    // SCOPE-AWARE SEED (converge round 1, finding 1) — the same choice the
    // user-connect save route makes for the same connection kind. An APP-scope
    // connection is org-shared BY CONSTRUCTION (the connector's own Setup form
    // is admin-gated by its declared ceiling exactly as the route admin-gates
    // an app-scope save), and the seam's docs are explicit that such a row is
    // minted for org-bound principals an owner-only grant would DENY. Seeding
    // is insert-if-absent, so an owner-only seed written here could never be
    // corrected by a later save through the route. A USER-scope save keeps the
    // never-auto-share OWNER default. (A null-org row is force-narrowed to
    // owner-only inside the seam regardless of what is asked for here.)
    seed: input.scope === "user" ? "owner" : "workspace",
    leftRegistrationId: input.leftRegistrationId,
  });
}

/**
 * The registration this connection left behind when its saved record went
 * (cinatra#5114), looked up before the save. A lookup that fails finds none: the
 * save goes on, and a registration of another person refuses it as before.
 */
async function leftRegistrationBeforeSave(connectorKey: unknown, record: unknown): Promise<string | null> {
  const connectionId = savedConnectionId(record);
  if (typeof connectorKey !== "string" || !connectionId) return null;
  try {
    const { findLeftRegistration } = await import("@/lib/connection-identity-seam");
    return await findLeftRegistration(connectorKey, connectionId);
  } catch {
    return null;
  }
}

/**
 * Decorate the resolved `nango-system` providers so a connector's own
 * successful `saveNangoConnectionRecord` also registers the connection's
 * identity row. Every other member is passed through to the real surface with a
 * STABLE identity (bound once, cached), so `this`-using impls and the live
 * key-map Proxies behave identically and reference comparisons still hold.
 */
function withConnectorSaveIdentityRegistration<P extends CapabilityProviderLike>(
  providers: readonly P[],
): P[] {
  return providers.map((provider) => {
    const impl = provider.impl;
    if (typeof impl !== "object" || impl === null) return provider;
    const target = impl as Record<string | symbol, unknown>;
    const save = target[SAVE_CONNECTION_RECORD];
    if (typeof save !== "function") return provider;

    const wrappedSave = async (...given: unknown[]): Promise<unknown> => {
      // One copy for the save and for the registration: the caller's object may change meanwhile.
      const [connectorKey, record, options] = copyArguments(SAVE_CONNECTION_RECORD, given);
      const leftRegistrationId = await leftRegistrationBeforeSave(connectorKey, record);
      const result = await (save as (...a: unknown[]) => unknown).call(
        target,
        connectorKey,
        record,
        options,
      );
      // NEVER THROW OUT OF THE DECORATION (converge round 1, finding 2). The
      // registration runs INSIDE the connector's own save, AFTER the credential
      // import and the pointer write. A throw here does not undo either — it is
      // caught by the connector's own sync-failure road, which clears the local
      // pointer and BEST-EFFORT DELETES THE REMOTE CONNECTION. On a foreign
      // identity conflict that road would destroy the very connection the
      // conflict exists to protect, and a transient identity-store failure would
      // destroy a healthy one. So a registration that cannot be completed leaves
      // the connection exactly as it was born before this decoration existed:
      // pointer saved, no identity row, not listed on the Sharing tab, and the
      // save itself unharmed. It is reported loudly instead.
      try {
        await registerConnectorSavedConnectionIdentity({
          connectorKey,
          record,
          scope: effectiveSavedScope(record, options),
          leftRegistrationId,
        });
      } catch (error) {
        console.error(
          `[connection-identity] a connector saved a connection record but its identity row ` +
            `could not be registered — the connection is NOT listed on the connector's ` +
            `Sharing tab. The save itself was left intact.`,
          error,
        );
      }
      return result;
    };

    // STABLE MEMBER IDENTITY (converge round 1, finding 3): the bound
    // forwarder for a member is minted ONCE, so reading the same member twice
    // returns the SAME function object. A fresh `bind` per read would make
    // `surface.getNangoStatus !== surface.getNangoStatus`, which breaks every
    // caller that memoizes, compares or de-duplicates a member by reference.
    // The binding itself stays: without it a member invoked as
    // `surface.member()` would run with the PROXY as `this` (private class
    // fields on a real impl throw on a proxy receiver, and a member reaching a
    // sibling through `this` would re-enter this trap).
    const boundMembers = new Map<string | symbol, unknown>();
    const decorated = new Proxy(impl as object, {
      get: (raw, prop) => {
        if (prop === SAVE_CONNECTION_RECORD) return wrappedSave;
        if (boundMembers.has(prop)) return boundMembers.get(prop);
        // `raw` (never the proxy) is the receiver, so a getter reaches the REAL
        // surface and can never recurse back through this trap.
        const value = Reflect.get(raw, prop, raw);
        if (typeof value !== "function") return value;
        const bound = value.bind(raw);
        boundMembers.set(prop, bound);
        return bound;
      },
    });

    return { ...provider, impl: decorated };
  });
}

/** The SYNC edge-bound substitution over the global registry's resolution. */
function resolveProvidersEdgeBound(
  packageName: string,
  identity: ExtensionRecordIdentityInput | undefined,
  capability: string,
) {
  // cinatra#5317: a connector changes connections only under a key it owns.
  const providers = providersForCaller(
    capability,
    substituteEdgeBoundCapabilityProviders(
      packageName,
      effectiveIdentity(identity),
      capability,
      resolveCapabilityProviders(capability),
    ),
    packageName,
  );
  // cinatra#3460 — the connection-identity road for a connector's OWN save.
  // A schema-config connector's Setup form persists its verified connection
  // pointer through this surface (`saveNangoConnectionRecord`), so the host
  // registers the connection's identity row on a successful save exactly as
  // the user-connect save route does — one road, no per-connector special
  // case, and no connector package changes. Host-internal consumers resolve
  // through `resolveCapabilityProviders` directly and are untouched (their own
  // explicit seam call keeps its scope-aware seed).
  if (capability === NANGO_SYSTEM_CAPABILITY) {
    return withConnectorSaveIdentityRegistration(providers);
  }
  return providers;
}

/**
 * cinatra#5115 — record the `cinatra.llmProvider` declaration of a connector that
 * has just registered its LLM provider ADAPTER on the live port (never from a
 * register probe or a non-default side-by-side version: those use their own
 * `registerProvider`). The block is the one the loader handed over (store road)
 * or, when none was handed over, the generated map's entry (compiled-in pack).
 *
 * Recorded only when the block parses AND names the provider the adapter itself
 * serves (`impl.providerId`). A malformed block or a provider mismatch records
 * nothing and logs one diagnostic; nothing here ever makes activation fail.
 *
 * The package's record always ends up as exactly what THIS registration yields:
 * every path that records nothing CLEARS an earlier record. At boot the store
 * version of a package replaces its bundled adapter without a teardown, so a
 * store manifest without a (usable) block must not leave the bundled one behind.
 */
function recordLlmProviderDeclarationOnAdapterRegister(
  packageName: string,
  identity: ExtensionRecordIdentityInput | undefined,
  impl: unknown,
  logger: HostLoggerPort,
): void {
  let raw: unknown;
  // cinatra#5112: a refused block that CARRIES the `skillDeliveryTransport` key
  // is recorded as refused for the provider the adapter serves, so skill
  // delivery fails closed instead of falling back to core's provider map. A
  // refused block without the key keeps its earlier behaviour (nothing recorded).
  const refuseDeclaredTransport = () => {
    if (typeof raw !== "object" || raw === null || !Object.prototype.hasOwnProperty.call(raw, "skillDeliveryTransport")) {
      return;
    }
    const adapterProviderId =
      typeof impl === "object" && impl !== null ? (impl as { providerId?: unknown }).providerId : undefined;
    const rawProvider = (raw as { provider?: unknown }).provider;
    const provider =
      typeof adapterProviderId === "string" ? adapterProviderId : typeof rawProvider === "string" ? rawProvider : undefined;
    if (provider !== undefined) recordRefusedSkillDeliveryTransport(packageName, provider);
  };
  try {
    if (identity?.llmProviderDeclaration !== undefined) {
      raw = identity.llmProviderDeclaration;
    } else if (Object.prototype.hasOwnProperty.call(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS, packageName)) {
      raw = GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS[packageName];
    }
    if (raw === undefined || raw === null) {
      clearActivatedLlmProviderDeclarationForPackage(packageName);
      return;
    }
    const parsed = parseLlmProvider(raw);
    if (!parsed.ok) {
      clearActivatedLlmProviderDeclarationForPackage(packageName);
      refuseDeclaredTransport();
      logger.warn(`cinatra.llmProvider not recorded: ${parsed.diagnostic}`);
      return;
    }
    const adapterProviderId =
      typeof impl === "object" && impl !== null ? (impl as { providerId?: unknown }).providerId : undefined;
    if (parsed.declaration.provider !== adapterProviderId) {
      clearActivatedLlmProviderDeclarationForPackage(packageName);
      refuseDeclaredTransport();
      logger.warn(
        `cinatra.llmProvider not recorded: it declares provider "${parsed.declaration.provider}", ` +
          `but the registered LLM provider adapter serves ${JSON.stringify(adapterProviderId ?? null)}`,
      );
      return;
    }
    recordActivatedLlmProviderDeclaration(packageName, parsed.declaration);
  } catch (err) {
    try {
      clearActivatedLlmProviderDeclarationForPackage(packageName);
      refuseDeclaredTransport();
    } catch {
      // The clear is a Map delete; never let it make activation fail.
    }
    logger.warn(`cinatra.llmProvider not recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function makeCapabilities(
  packageName: string,
  identity: ExtensionRecordIdentityInput | undefined,
  logger: HostLoggerPort,
): ExtensionHostContext["capabilities"] {
  return {
    registerProvider: (capability, provider) => {
      if (isReservedSystemCapabilityDeniedFor(identity, capability)) {
        denyReservedSystemCapabilityRegister(packageName, capability);
      }
      registerCapabilityProvider(capability, bindProviderIdentity(packageName, provider));
      if (capability === LLM_PROVIDER_ADAPTER_CAPABILITY) {
        recordLlmProviderDeclarationOnAdapterRegister(packageName, identity, provider?.impl, logger);
      }
    },
    resolveProviders: (capability) => {
      if (isReservedSystemCapabilityDeniedFor(identity, capability)) {
        console.warn(
          `[capabilities] "${packageName}" (not a first-party host-build extension) attempted to ` +
            `resolve the host-internal system capability "${capability}" via the extension port — ` +
            `DENIED (returning []). This surface exposes raw tenant credentials and is host/first-party only.`,
        );
        return [];
      }
      // cinatra#1392 S8: a versioned pin on the resolved target substitutes the
      // pinned version's retained provider for the default's global entry,
      // fail-closed (torn retention throws; no pins = the global set unchanged).
      return resolveProvidersEdgeBound(packageName, identity, capability);
    },
    resolveChosenProvider: (capability) => resolveChosenProviderFor(identity, capability),
  };
}

/**
 * `ctx.capabilities.resolveChosenProvider` (cinatra#5120): the core chooser's
 * answer for a capability (`chosenCapabilityProviderId`, the same rule the
 * host's own facades use), as a provider id only. A capability this package
 * may not resolve on the port answers "none", as `resolveProviders` answers [].
 */
function resolveChosenProviderFor(
  identity: ExtensionRecordIdentityInput | undefined,
  capability: string,
): HostChosenCapabilityProvider {
  if (typeof capability !== "string" || isReservedSystemCapabilityDeniedFor(identity, capability)) {
    return { kind: "none" };
  }
  return chosenCapabilityProviderId(capability);
}

// ---------------------------------------------------------------------------
// mcp — registerTool (host extension-MCP registry) + callPrimitive (host self
// invoker) + listExternalServers (global external MCP registry).
// ---------------------------------------------------------------------------

/**
 * The dispatch-time `callPrimitive` impl, shared by the default ctx and the
 * sink-carrying non-default ctx (cinatra#1392 S8). Runs the whole invocation
 * inside the extension-ctx identity ALS frame so the edge-bound resolver binds
 * the CALLING record's dependency edges (highest-precedence identity source),
 * never the outer run's.
 */
function makeCallPrimitive(
  packageName: string,
  identity: ExtensionRecordIdentityInput | undefined,
): ExtensionHostContext["mcp"]["callPrimitive"] {
  const ctxIdentity = { packageName, ...effectiveIdentity(identity) };
  return async (primitiveName, input) => {
    // cinatra#4894: a pack may call only the host primitives it declares in
    // `cinatra.consumes`. Checked on the run-time name, before anything runs.
    await assertPrimitiveDeclared(packageName, primitiveName, identity?.consumesDeclaration);
    const [{ callHostPrimitive }, actor] = await Promise.all([
      import("@/lib/extension-self-mcp"),
      resolveExtensionActorContext(),
    ]);
    return runWithExtensionCtxIdentity(ctxIdentity, () =>
      callHostPrimitive(primitiveName, input, { actor }),
    );
  };
}

type StoredFileRequest = Parameters<NonNullable<ExtensionHostContext["mcp"]["readStoredFile"]>>[0];

/** The extension's request as it is at the call, each field read once: the extension can change its object while the
 *  read waits. Only unreadable fields leave us without a copy. */
function copiedStoredFileRequest(input: StoredFileRequest): StoredFileRequest | undefined {
  try {
    const { artifactId, representationRevisionId, mimeTypes, maxBytes } = input ?? {};
    return { artifactId, representationRevisionId, mimeTypes: Array.isArray(mimeTypes) ? [...mimeTypes] : [], maxBytes };
  } catch {
    return undefined;
  }
}

/**
 * `ctx.mcp.readStoredFile` (cinatra#4893), the one implementation of every host
 * context. The run of the call is judged in the read, never this package. A
 * context whose registration was not committed, or that no loader registers (a
 * probe, a teardown, a seeder), is refused there too, so the refusal is recorded.
 */
function makeReadStoredFile(
  packageName: string,
  identity: ExtensionRecordIdentityInput | undefined,
): NonNullable<ExtensionHostContext["mcp"]["readStoredFile"]> {
  return async (input) => {
    const request = copiedStoredFileRequest(input);
    const registered = identity?.registration?.isCommitted() === true;
    const reader = { packageName, version: identity?.version ?? null };
    const { readStoredFileForCall } = await import("@/lib/artifacts/extension-artifact-reads");
    return readStoredFileForCall({ reader, registered, request });
  };
}

function makeMcp(
  packageName: string,
  identity?: ExtensionRecordIdentityInput,
): ExtensionHostContext["mcp"] {
  return {
    // cinatra#2817 slice 1 — the record's EXACT version rides the registration
    // so the per-request plan can bind it to the version actually serving. A
    // legacy/dev ctx carries none; that registration is then unversioned, and
    // version-bound admission refuses it rather than guessing.
    registerTool: (tool) =>
      registerExtensionMcpTool(packageName, tool, {
        resolvedVersion: identity?.version ?? null,
        // cinatra#4859: what the right to store records is bound to: the record that registered.
        installId: identity?.installId ?? null,
        imageCode: identity?.imageCode === true,
        declaredDependencies: identity?.declaredDependencies,
        // cinatra#3745: the loaded identity of this load attempt, beside the handler.
        loadedIdentity: identity?.loadedIdentity ?? null,
      }),
    callPrimitive: makeCallPrimitive(packageName, identity),
    readStoredFile: makeReadStoredFile(packageName, identity),
    listExternalServers: async () => {
      const { listEnabledGlobalExternalMcpServers } = await import("@/lib/external-mcp-registry");
      return listEnabledGlobalExternalMcpServers();
    },
    getPublicBaseUrl: async () => {
      const { getMcpPublicBaseUrl } = await import("@cinatra-ai/mcp-server/credentials");
      const { publicBaseUrl } = getMcpPublicBaseUrl();
      return { publicBaseUrl };
    },
  };
}

// ---------------------------------------------------------------------------
// nango — the @/lib/nango surface, inverted. Arg order differs from the host
// helper (port: connectionId, providerConfigKey; host: providerConfigKey,
// connectionId).
// ---------------------------------------------------------------------------

function makeNango(packageName: string): ExtensionHostContext["nango"] {
  return {
    isConfigured: async () => {
      const { isNangoConfigured } = await import("@/lib/nango-system");
      return isNangoConfigured();
    },
    getConnection: async (connectionId, providerConfigKey) => {
      const { getNangoConnection } = await import("@/lib/nango-system");
      return getNangoConnection(providerConfigKey, connectionId);
    },
    ensureConnectSession: async (input) => {
      const { requireNangoSystem } = await import("@/lib/nango-system");
      // cinatra#5317: opened as this connector, so only for a key it owns.
      const [{ impl: gateway }] = providersForCaller(NANGO_SYSTEM_CAPABILITY, [{ impl: requireNangoSystem() }], packageName);
      return gateway.createNangoConnectSession(input as Parameters<typeof gateway.createNangoConnectSession>[0]);
    },
    // Render-time getters for connector setup/settings pages (ABI 2.2.0). The
    // SDK takes `connectorKey: string`; we narrow to the host roster union at the
    // boundary. `@/lib/nango` is `export * from "@cinatra-ai/nango-connector"`.
    getStatus: async () => {
      const { getNangoStatus } = await import("@/lib/nango-system");
      return getNangoStatus();
    },
    getFrontendConfig: async () => {
      const { getNangoFrontendConfig } = await import("@/lib/nango-system");
      return getNangoFrontendConfig();
    },
    getPrimarySavedConnection: async (connectorKey, opts) => {
      const { getPrimarySavedNangoConnection } = await import("@/lib/nango-system");
      return getPrimarySavedNangoConnection(
        connectorKey as Parameters<typeof getPrimarySavedNangoConnection>[0],
        opts,
      );
    },
    getPrimarySavedConnections: async (opts) => {
      const { getPrimarySavedNangoConnections } = await import("@/lib/nango-system");
      return getPrimarySavedNangoConnections(opts);
    },
    listConnectionRecords: async (connectorKey) => {
      const { listSavedNangoConnections } = await import("@/lib/nango-system");
      return listSavedNangoConnections(
        connectorKey as Parameters<typeof listSavedNangoConnections>[0],
      );
    },
    // Canonical OAuth callback URL (post-2.2.0 additive, optional on the port).
    // Delegates to the single canonical host helper so connector setup pages echo
    // the exact `redirect_uri` Nango sends — no connector-side normalization.
    getNangoOAuthCallbackUrl: async () => {
      const { getNangoOAuthCallbackUrl } = await import("@/lib/nango-system");
      return getNangoOAuthCallbackUrl();
    },
  };
}

// ---------------------------------------------------------------------------
// settings — non-secret, ORG + package-scoped config. Keys namespaced
// `ext:<packageName>:<orgId>:<key>` so one extension can't read another's config
// and one org can't read another's. The organization is REQUIRED from the
// trusted context: there is deliberately NO shared package-global fallback for
// extension config (a stale/absent actor must fail loud, never silently read or
// write a cross-tenant namespace). Workspace-global extension config, if ever
// needed, would be an explicit, separately-authorised host path — not an
// automatic default here.
// ---------------------------------------------------------------------------

/**
 * The settings and secrets ports for one run of a connector's dev setup hook
 * (cinatra#5574). The caller opens them only on a development or preview boot,
 * for the install owner's organization; environment overrides are not applied.
 * When the hook returns a status or throws, both ports close in that same step.
 * If it returns a promise, they close in the host's first step after it settles.
 * The host waits for calls already started to finish. Both ports refuse every
 * later call. A hook that never answers keeps its ports.
 * The host logs failed calls by package only and handles their rejections.
 */
export function openDevSetupPorts(packageName: string, organizationId: string) {
  const settings = makeSettings(packageName, {}, async () => organizationId);
  const secrets = makeSecrets(packageName, {}, async () => organizationId);
  const pending = new Set<Promise<unknown>>();
  let ended = false;

  function wrap<Args extends unknown[], T>(call: (...args: Args) => Promise<T>) {
    return (...args: Args) => {
      const result = ended
        ? Promise.reject<T>(new Error(`${packageName}: dev setup hook has ended`))
        : call(...args);
      if (!ended) pending.add(result);
      void result.then(
        () => pending.delete(result),
        () => {
          pending.delete(result);
          console.error(`[dev-auto-setup:${packageName}] dev setup port call failed`);
        },
      );
      return result;
    };
  }

  return {
    settings: { get: wrap(settings.get), set: wrap(settings.set), delete: wrap(settings.delete) },
    secrets: { get: wrap(secrets.get), set: wrap(secrets.set), delete: wrap(secrets.delete) },
    run(hook: () => ExtensionDevSetupStatus | PromiseLike<ExtensionDevSetupStatus>) {
      return new Promise<ExtensionDevSetupStatus>((resolve, reject) => {
        function finish(status: ExtensionDevSetupStatus) {
          ended = true;
          resolve(status);
        }
        function fail(error: unknown) {
          ended = true;
          reject(error);
        }
        try {
          const answer = hook();
          const then = "then" in answer ? answer.then : undefined;
          if (typeof then === "function") Reflect.apply(then, answer, [finish, fail]);
          else finish(answer as ExtensionDevSetupStatus);
        } catch (error) {
          fail(error);
        }
      }).finally(() => Promise.allSettled(pending));
    },
  };
}

/**
 * Env-first-else-DB precedence for a settings/secrets `get` (cinatra#982). When
 * `key` has a validated env-override mapping AND the env var is actually SET
 * (non-blank after trim), the env value wins and the DB is never consulted —
 * this is what lets a `get()` succeed with NO resolvable org/actor (boot-time /
 * webhook-time reads for a required systemExtension), matching nango's
 * pre-existing `?.trim() || stored` precedence exactly (a `KEY=` empty-string
 * env line is treated as unset, falling through to the DB). Returns `undefined`
 * (not a value) when there is no override or the env var is unset/blank, so the
 * caller falls through to its normal DB read.
 */
function readEnvOverride(envByKey: Record<string, string>, key: string): string | undefined {
  const envVar = envByKey[key];
  if (!envVar) return undefined;
  return process.env[envVar]?.trim() || undefined;
}

function makeSettings(
  packageName: string,
  envByKey: Record<string, string> = {},
  organizationId = () => requireExtensionOrganizationId(packageName),
): ExtensionHostContext["settings"] {
  async function settingsKey(key: string): Promise<string> {
    const orgId = await organizationId();
    return `ext:${packageName}:${orgId}:${key}`;
  }
  return {
    get: async <T = unknown>(key: string) => {
      const envValue = readEnvOverride(envByKey, key);
      if (envValue !== undefined) return envValue as unknown as T;
      return readConnectorConfigFromDatabase<T | null>(await settingsKey(key), null);
    },
    set: async <T = unknown>(key: string, value: T) => {
      const orgId = await organizationId();
      writeConnectorConfigToDatabase(`ext:${packageName}:${orgId}:${key}`, value);
      // A direct write makes this row USER-owned: drop any dev-fixture
      // provenance sidecar so the dev seeder never re-seeds/clobbers it.
      deleteConnectorConfig(devFixtureProvenanceKey(packageName, orgId, key));
    },
    delete: async (key: string) => {
      const orgId = await organizationId();
      // True row delete (not a write of JSON "null"), so an extension's config
      // surface is genuinely cleared and the lifecycle teardown leaves no residue.
      deleteConnectorConfig(`ext:${packageName}:${orgId}:${key}`);
      deleteConnectorConfig(devFixtureProvenanceKey(packageName, orgId, key));
    },
  };
}

// ---------------------------------------------------------------------------
// secrets — encrypted at rest (AES-256-GCM via @/lib/instance-secrets), ORG +
// package-scoped (org REQUIRED — no global fallback, same as settings),
// deliberately separate from non-secret settings. Stored under
// `ext-secret:<packageName>:<orgId>:<key>`; the FULL store key is bound as GCM
// additional-authenticated-data so a ciphertext row cannot be replayed under a
// different org / package / key and still decrypt.
// ---------------------------------------------------------------------------

function makeSecrets(
  packageName: string,
  envByKey: Record<string, string> = {},
  organizationId = () => requireExtensionOrganizationId(packageName),
): ExtensionHostContext["secrets"] {
  async function secretMeta(key: string): Promise<{ storeKey: string; aad: string }> {
    const orgId = await organizationId();
    const storeKey = `ext-secret:${packageName}:${orgId}:${key}`;
    return { storeKey, aad: storeKey };
  }
  return {
    get: async (key: string) => {
      const envValue = readEnvOverride(envByKey, key);
      if (envValue !== undefined) return envValue;
      const { storeKey, aad } = await secretMeta(key);
      const stored = readConnectorConfigFromDatabase<{ ciphertext: string; iv: string } | null>(storeKey, null);
      if (!stored) return null;
      const { decryptSecret } = await import("@/lib/instance-secrets");
      return decryptSecret(stored, aad);
    },
    set: async (key: string, value: string) => {
      const { storeKey, aad } = await secretMeta(key);
      const { encryptSecret } = await import("@/lib/instance-secrets");
      writeConnectorConfigToDatabase(storeKey, encryptSecret(value, aad));
    },
    delete: async (key: string) => {
      const { storeKey } = await secretMeta(key);
      // True row delete — never leave a decryptable-shaped residue behind.
      deleteConnectorConfig(storeKey);
    },
  };
}

// ---------------------------------------------------------------------------
// objects — object-type registration + org-scoped object store + history.
// ---------------------------------------------------------------------------

// The edge-bound object-type serve port (cinatra#1392) published by
// `extension-edge-bound-serving.ts` on the globalThis singleton surface. Read
// off globalThis rather than imported so this factory never adds the
// edge-bound-serving subgraph to the routes that reach it (route-graph ratchet
// is shrink-only); absent (that serve module never loaded) ⇒ `ctx.objects
// .resolveType` falls back to the global/default registration, the S7-consistent
// default-serving outcome. The Symbol key + this minimal port shape MUST match
// the publisher's `ExtensionObjectTypeServePort` (cross-compilation safe via
// `Symbol.for`).
const EXTENSION_OBJECT_TYPE_SERVE_KEY = Symbol.for(
  "@cinatra-ai/host:extension-object-type-serve/v1",
);
type PublishedObjectTypeServePort = {
  resolveObjectType(typeId: string): Promise<
    | { kind: "none" }
    | { kind: "default" }
    | { kind: "versioned"; descriptor: { typeId: string; ioSpec?: unknown; [k: string]: unknown } }
    | { kind: "refuse"; code: string; message: string }
  >;
};
function readObjectTypeServePort(): PublishedObjectTypeServePort | undefined {
  return (globalThis as unknown as { [k: symbol]: PublishedObjectTypeServePort | undefined })[
    EXTENSION_OBJECT_TYPE_SERVE_KEY
  ];
}

// ---------------------------------------------------------------------------
// Whose record an objects-port write is (cinatra#4859). A write made for a
// person, outside an agent run, is that person's own and private record. A call
// that names no person writes nothing. The port reads as the same person, so
// that the record can be read back. Inside an agent run the port keeps the run's
// rule. (A section of this module and not one of its own: the route graph of the
// chat page has no room for another module.)
// ---------------------------------------------------------------------------

/**
 * The person a write is made for, as the actor to save with, or `null` inside an
 * agent run. Throws where the call names no person who is a member now.
 */
async function resolveOwnWriter(packageName: string): Promise<ActorContext | null> {
  const frame = mcpRequestContextStorage.getStore();
  if (isRunCall(frame)) return null;
  const refuse = (why: string): never => {
    throw new Error(`[ExtensionHostContext] ${packageName}: ctx.objects.write stores nothing: ${why}.`);
  };
  const person = await personOfWrite(frame);
  if (!person) return refuse("the call names no person whose record it would be");
  return (await memberActor(person)) ?? refuse("the person is no member of the organisation");
}

/**
 * The person a read inside a request is made for: the one a write there would be
 * made for. `null` where the call names no such member, inside an agent run and
 * outside a request; the port then reads with the context's ordinary actor.
 */
async function resolveOwnReader(): Promise<ActorContext | null> {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame || isRunCall(frame)) return null;
  const person = await personOfWrite(frame);
  if (!person) return null;
  const actor = await memberActor(person);
  if (!actor) return null;
  // The platform role the transport states for the request stays with its reads.
  const platformRole = frame.delegatedActor?.delegation === "chat" ? frame.delegatedActor.platformRole : frame.platformRole;
  return platformRole ? { ...actor, platformRole } : actor;
}

function isRunCall(frame: ReturnType<typeof mcpRequestContextStorage.getStore>): boolean {
  return Boolean(
    frame && (frame.runId || frame.runAttempt || frame.oboCeiling || frame.delegatedActor?.delegation === "agent_run"),
  );
}

async function memberActor({ userId, orgId, authSource }: Person): Promise<ActorContext | null> {
  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const { betterAuthDb } = await import("@/lib/better-auth-db");
  // Read on the database itself, so that nothing comes from the cache of the request.
  const { orgRole } = await resolveActorGrantsForUserInOrg(userId, orgId, betterAuthDb);
  if (!orgRole) return null;
  return {
    principalType: "HumanUser",
    principalId: userId,
    organizationId: orgId,
    orgRole,
    authSource,
    policyVersion: POLICY_VERSION,
  };
}

/** A person a call names, and the trusted source of that call. */
type Person = { userId: string; orgId: string; authSource: ActorContext["authSource"] };

/**
 * Inside a request of the transport, the person it states for this call: of a
 * chat turn, or of their own session or token. A service account and a call
 * between agents name none. Outside a request, a signed-in person's own context.
 */
async function personOfWrite(
  frame: ReturnType<typeof mcpRequestContextStorage.getStore>,
): Promise<Person | null> {
  if (!frame) {
    const actor = await resolveExtensionActorContext();
    return actor?.principalType === "HumanUser" && actor.organizationId
      ? { userId: actor.principalId, orgId: actor.organizationId, authSource: actor.authSource }
      : null;
  }
  if (frame.a2aActorContext) return null;
  const chat = frame.delegatedActor?.delegation === "chat" ? frame.delegatedActor : null;
  const userId = chat ? chat.userId : frame.personOfCall?.userId;
  const orgId = chat ? chat.orgId : frame.personOfCall?.organizationId;
  return userId && orgId ? { userId, orgId, authSource: "mcp" } : null;
}

// ---------------------------------------------------------------------------
// The objects port inside an agent run (cinatra#4859). The actor built from the
// request frame carries no scope ceiling of the run, and as a model call it is no
// person who could read back a team, project or private record of the run. A save
// states the ceiling and nothing else: the rights are those of the calling actor.
// (A section of this module for the same reason as the one above.)
// ---------------------------------------------------------------------------

/** The scope ceiling of the agent run this call is made in, when it is made in one. */
function runCeiling(): ActorContext["oboCeiling"] {
  return mcpRequestContextStorage.getStore()?.oboCeiling;
}

/**
 * The person of the run, as a reader of what the run's own scope names: of the teams and
 * project grants only those in the ceiling. Null outside a run, for a person who is no
 * member of the organisation, and for a run of an organisation or the workspace, whose
 * records the plain read finds.
 */
async function readerOfRun(): Promise<ActorContext | null> {
  const frame = mcpRequestContextStorage.getStore();
  const { oboCeiling, userId, orgId } = frame ?? {};
  if (!oboCeiling || !userId || !orgId) return null;
  const named = (tier: string) => oboCeiling.filter((entry) => entry.tier === tier).map((entry) => entry.id);
  const projects = named("project");
  const teams = named("team");
  if (projects.length === 0 && teams.length === 0 && named("user").length === 0) return null;
  const [{ resolveActorGrantsForUserInOrg }, { betterAuthDb }] = await Promise.all([
    import("@/lib/auth-session"),
    import("@/lib/better-auth-db"),
  ]);
  const grants = await resolveActorGrantsForUserInOrg(userId, orgId, betterAuthDb);
  if (!grants.orgRole) return null;
  return {
    principalType: "HumanUser",
    principalId: userId,
    organizationId: orgId,
    orgRole: grants.orgRole,
    teamIds: grants.teamIds.filter((id) => teams.includes(id)),
    projectGrants: grants.projectGrants.filter((entry) => projects.includes(entry.projectId)),
    oboCeiling,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
}

function makeObjects(
  packageName: string,
  identity?: ExtensionRecordIdentityInput,
): ExtensionHostContext["objects"] {
  // The CALLING record's ctx-identity (cinatra#1392 S8) — the same frame
  // `makeCallPrimitive` establishes so an edge-bound resolve binds THIS
  // extension's dependency edges (highest-precedence identity source), never the
  // outer run's. Used by `resolveType` below.
  const ctxIdentity = { packageName, ...effectiveIdentity(identity) };
  const requireClient = async (oboCeiling?: import("@/lib/authz/actor-context").ActorContext["oboCeiling"]) => {
    const actor = await resolveExtensionActorContext();
    if (!actor) {
      throw new Error(
        `[ExtensionHostContext] ${packageName}: ctx.objects used with no resolvable actor — ` +
          `the object store is organization-scoped and needs a trusted request/run context.`,
      );
    }
    const { createSessionObjectsClient } = await import("@cinatra-ai/objects");
    return createSessionObjectsClient(oboCeiling ? { ...actor, oboCeiling } : actor);
  };
  return {
    registerType: (descriptor) => {
      // Object-type registration is process-global (replace-by-id), not
      // org-scoped. Register SYNCHRONOUSLY against the eagerly-imported registry
      // (see the narrow `@cinatra-ai/objects/registry` import at the top of this
      // file) so the type is guaranteed registered — and any registration failure
      // surfaces (it is NOT swallowed) — BEFORE `register(ctx)` returns and the
      // loader's `await server.register(ctx)` resolves. The previous
      // dynamic-import-then-register returned a Promise the loader could not await
      // (the SDK `HostObjectsPort.registerType` contract is `void`), so the
      // registration floated past activation completion.
      //
      // The SDK keeps the descriptor opaque (`{ typeId, ioSpec?, [k]: unknown }`)
      // so it never depends on `@cinatra-ai/objects`; the concrete
      // `ObjectTypeDefinition` shape is validated host-side at registration. Pass
      // `packageName` as provenance so the teardown hook can deregister exactly
      // this package's types on archive/uninstall.
      objectTypeRegistry.register(
        descriptor as unknown as Parameters<typeof objectTypeRegistry.register>[0],
        packageName,
      );
    },
    resolveType: async (typeId: string) => {
      // The CONSUME side of registerType, edge-bound (cinatra#1392): when the
      // CALLING extension's resolved edge pins a NON-DEFAULT version of the
      // type's owning package, serve THAT version's retained descriptor; a torn
      // edge-bound retention REJECTS with evidence (never the default's). Absent
      // seam / no pin / a default edge falls back to the global registration.
      //
      // The port call runs inside THIS record's ctx-identity ALS frame (exactly
      // as `makeCallPrimitive` does) so the edge-bound resolver binds the CALLING
      // extension's dependency edges — never the outer agent/run's. Without the
      // frame, extension B calling `ctx.objects.resolveType` would be served the
      // version A's (the outer run's) edges select (codex convergence).
      const port = readObjectTypeServePort();
      if (port) {
        const decision = await runWithExtensionCtxIdentity(ctxIdentity, () =>
          port.resolveObjectType(typeId),
        );
        if (decision.kind === "refuse") {
          throw new Error(
            `[ExtensionHostContext] ${packageName}: ctx.objects.resolveType("${typeId}") refused — ${decision.message}`,
          );
        }
        if (decision.kind === "versioned") return decision.descriptor;
      }
      const def = objectTypeRegistry.resolve(typeId);
      if (!def) return null;
      // The global registry stores the host `ObjectTypeDefinition`; surface it
      // through the opaque SDK descriptor contract with an explicit `typeId`.
      return { typeId, ...(def as unknown as Record<string, unknown>) };
    },
    read: async <T = unknown>(typeId: string, id: string) => {
      const reader = await resolveOwnReader();
      const client = reader
        ? (await import("@cinatra-ai/objects")).createSessionObjectsClient(reader)
        : await requireClient();
      // `objects_get` returns a `{ object: StoredObject | null }` envelope —
      // unwrap it (returning the envelope would be wrong) and REFUSE a type
      // mismatch so a caller can't request one typeId and receive a different
      // object by id (no type confusion across the shared id space).
      type Read = { object?: { type?: string } | null } | null;
      let obj = ((await client.get(id)) as Read)?.object ?? null;
      if (!obj) {
        // A record of the run's own scope: read as the run's person, inside its ceiling.
        const reader = await readerOfRun();
        if (reader) {
          const { createSessionObjectsClient } = await import("@cinatra-ai/objects");
          obj = ((await createSessionObjectsClient(reader).get(id)) as Read)?.object ?? null;
        }
      }
      if (!obj) return null;
      if (typeId && obj.type != null && obj.type !== typeId) return null;
      return obj as T;
    },
    write: async <T = unknown>(typeId: string, value: T) => {
      // Made for a person, the record is that person's own, and no project of the request opens it.
      const writer = await resolveOwnWriter(packageName);
      const objects = writer ? await import("@cinatra-ai/objects") : null;
      // Inside an agent run the save keeps the scope of the run. A project of that scope is named,
      // so that a type which carries no project is refused; the right to write it is the actor's.
      const ceiling = writer ? undefined : runCeiling();
      const projectId = ceiling?.find((entry) => entry.tier === "project")?.id;
      const client = writer && objects ? objects.createSessionObjectsClient(writer) : await requireClient(ceiling);
      const saved = await client.save({
        rawData: value as Record<string, unknown>,
        typeHint: typeId,
        ...(projectId ? { projectId } : {}),
        // Stated, so that a record of the same key with another scope is refused, not written onto.
        ...(writer && objects
          ? {
              ownerLevel: "user" as const,
              // Some types take their owner from the caller and refuse one that is named.
              ...(objects.takesOwnerFromActor(typeId) ? {} : { ownerId: writer.principalId }),
              visibility: "private" as const,
              projectId: null,
            }
          : {}),
      });
      return { id: saved.objectId };
    },
    history: async (_typeId: string, id: string) => {
      const [{ callHostPrimitive }, actor] = await Promise.all([
        import("@/lib/extension-self-mcp"),
        resolveExtensionActorContext(),
      ]);
      const result = (await callHostPrimitive("object_history_list", { objectId: id }, { actor })) as
        | { items?: unknown[] }
        | unknown[]
        | null;
      if (Array.isArray(result)) return result;
      return result?.items ?? [];
    },
  };
}

// ---------------------------------------------------------------------------
// jobs — background job enqueue (the BullMQ queue) and, for the package's own
// namespaced job names, worker registration (cinatra#5075). The dispatcher runs
// a package job's worker as the person whose action queued it.
// ---------------------------------------------------------------------------

// cinatra#5249: a package may pass scheduling values only. Every other key of
// `enqueueBackgroundJob`'s options is refused by name: `actorContext` and
// `inheritActorContext` would let the package choose the job's actor; `jobId`,
// `skipWorker` and `overwriteIfStale` are host bootstrap/dedup controls. The
// actor is the one the host already knows for the calling frame (the
// auto-attribution cascade in `enqueueBackgroundJob`).
const EXTENSION_JOB_OPTION_KEYS: ReadonlySet<string> = new Set(["delay", "attempts", "backoff", "priority"]);

function extensionJobOptions(packageName: string, opts: Record<string, unknown> | undefined): Record<string, unknown> {
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(opts ?? {})) {
    if (!EXTENSION_JOB_OPTION_KEYS.has(key)) {
      throw new Error(
        `[ExtensionHostContext] ${packageName}: ctx.jobs.enqueue option "${key}" is not allowed — a package may ` +
          `pass only delay, attempts, backoff and priority; the host attaches the job's actor.`,
      );
    }
    allowed[key] = value;
  }
  return extensionJobPlainData(packageName, "options", allowed) as Record<string, unknown>;
}

// cinatra#5249: the package's value is read ONCE, through JSON, and only that
// plain copy is handed on. An own `toJSON`, a getter or a Proxy therefore cannot
// put different data (a forged `__actorContext`) on the queue's wire than the
// host checked. A value that JSON cannot carry (a cycle, a BigInt) is refused.
function extensionJobPlainData(packageName: string, what: string, value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    throw new Error(
      `[ExtensionHostContext] ${packageName}: ctx.jobs.enqueue ${what} cannot be serialised as JSON ` +
        `(${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  return text === undefined ? undefined : JSON.parse(text);
}

// cinatra#5249: the payload is plain JSON data and a plain object (undefined
// stays `{}` as before; null, an array or a primitive is refused). A top-level
// `__actorContext` is refused: the host attaches the job's actor. Nested
// occurrences are inert data.
function extensionJobPayload(packageName: string, payload: unknown): Record<string, unknown> {
  const data = extensionJobPlainData(packageName, "payload", payload === undefined ? {} : payload);
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(
      `[ExtensionHostContext] ${packageName}: ctx.jobs.enqueue payload must be a plain JSON object.`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(data, "__actorContext")) {
    throw new Error(
      `[ExtensionHostContext] ${packageName}: ctx.jobs.enqueue payload key "__actorContext" is not allowed — ` +
        `the host attaches the job's actor.`,
    );
  }
  // cinatra#6459: the agent run a job was queued from is recorded by the host only.
  if (Object.prototype.hasOwnProperty.call(data, "__agentRun")) {
    throw new Error(
      `[ExtensionHostContext] ${packageName}: ctx.jobs.enqueue payload key "__agentRun" is not allowed — ` +
        `the host records the agent run a job was queued from.`,
    );
  }
  return data as Record<string, unknown>;
}

// cinatra#5249: a package queues jobs in its OWN namespace. It passes a LOCAL
// name; the host queues `<package name>/<local name>`. A local name is lowercase
// letters, digits and single hyphens (no `/`, `@`, `:`, `.`), so the full name
// splits back unambiguously: an npm package name holds at most one `/` and only
// after a leading `@scope`, and a local name holds none. A full name always
// contains `/`; no core job name (`BACKGROUND_JOB_NAMES`) does, so no package job
// can equal a core job, and two packages' full names differ in their prefix.
const EXTENSION_JOB_LOCAL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EXTENSION_JOB_LOCAL_NAME_MAX = 64;

function extensionJobRefusal(packageName: string, message: string): Error {
  return new Error(`[ExtensionHostContext] ${packageName}: ctx.jobs.enqueue ${message}`);
}

/**
 * cinatra#5249: the full job name a package's `ctx.jobs.enqueue(jobName, …)`
 * queues. A core job name is admitted only when that core job opts in with a
 * generic `queueableByPackage` rule: the package must currently provide the
 * capability the job calls back into, and the payload's principal fields must
 * equal the organisation and person of the trusted actor the host resolves for
 * the call (`resolveExtensionActorSummary`, the store `ctx.authSession` reads).
 * Every other core job name is refused. Any other name is a local name.
 */
async function extensionJobFullName(
  packageName: string,
  jobName: unknown,
  data: Record<string, unknown>,
  corePackageQueueRule: (name: string) => {
    readonly rule: {
      readonly providerOfCapability: string;
      readonly payloadPrincipal: { readonly orgField: string; readonly userField: string };
    } | null | undefined;
  } | null,
): Promise<string> {
  if (typeof jobName !== "string") throw extensionJobRefusal(packageName, "job name must be a string.");
  const core = corePackageQueueRule(jobName);
  if (core) {
    const rule = core.rule;
    if (!rule) {
      throw extensionJobRefusal(packageName, `cannot queue the core job "${jobName}" — a package queues only its own jobs.`);
    }
    const provides = resolveCapabilityProviders(rule.providerOfCapability).some((p) => p.packageName === packageName);
    if (!provides) {
      throw extensionJobRefusal(
        packageName,
        `cannot queue the core job "${jobName}" — only a provider of the capability it calls may queue it.`,
      );
    }
    const actor = await resolveExtensionActorSummary();
    const { orgField, userField } = rule.payloadPrincipal;
    if (
      !actor?.organizationId ||
      !actor.userId ||
      data[orgField] !== actor.organizationId ||
      data[userField] !== actor.userId
    ) {
      throw extensionJobRefusal(
        packageName,
        `cannot queue the core job "${jobName}" — its payload "${orgField}" and "${userField}" must be the ` +
          `organisation and person of the current actor.`,
      );
    }
    return jobName;
  }
  if (jobName.length > EXTENSION_JOB_LOCAL_NAME_MAX || !EXTENSION_JOB_LOCAL_NAME.test(jobName)) {
    throw extensionJobRefusal(
      packageName,
      `job name "${jobName}" is not a local job name — use lowercase letters, digits and single hyphens ` +
        `(at most ${EXTENSION_JOB_LOCAL_NAME_MAX}); the host adds the package's namespace.`,
    );
  }
  return `${packageName}/${jobName}`;
}

/** cinatra#6459: the agent run of the current request frame, as a queued job
 * records it, or null off a run frame. The decision is the one the run's
 * runtime verified for the current visit (`verifiedPublishDecisionId`).
 * The frame of the run's own execution job names the run in `runAttempt` and no
 * organisation: there it is the one of the current actor, and there is no decision. */
async function packageJobAgentRunAtEnqueue(): Promise<{ runId: string; orgId: string; publishDecisionId: string | null } | null> {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame || typeof frame !== "object") return null;
  const runId = ownString(frame, "runId") ?? frame.runAttempt?.runId;
  if (!runId) return null;
  const orgId = ownString(frame, "orgId") ??
    (frame.runAttempt?.runId === runId ? (await resolveExtensionActorSummary())?.organizationId : undefined);
  if (!orgId) throw new Error("[ExtensionHostContext] ctx.jobs.enqueue: the agent run's frame names no organisation.");
  return { runId, orgId, publishDecisionId: ownString(frame, "verifiedPublishDecisionId") ?? null };
}

function makeJobs(packageName: string): ExtensionHostContext["jobs"] {
  return {
    enqueue: async (jobName, payload, opts) => {
      const data = extensionJobPayload(packageName, payload);
      const options = extensionJobOptions(packageName, opts);
      // cinatra#5075: a job queued from inside a job worker is no person's
      // action (owner decision 1371 A) — a worker cannot re-queue itself or
      // chain. The package-job dispatcher (`extension-job-dispatch.ts`) marks a
      // worker's run in an AsyncLocalStorage held on this globalThis key; it is
      // read structurally (no import edge).
      const runningJob = (
        globalThis as unknown as Record<symbol, { getStore(): { jobName: string } | undefined } | undefined>
      )[Symbol.for("@cinatra-ai/host:package-job-worker-frame")]?.getStore()?.jobName;
      if (runningJob) {
        throw extensionJobRefusal(
          packageName,
          `a job cannot be queued from inside a job worker (running: "${runningJob}").`,
        );
      }
      const { enqueueBackgroundJob } = await import("@/lib/background-jobs");
      const { corePackageQueueRule } = await import("@/lib/background-jobs-registry");
      const fullName = await extensionJobFullName(packageName, jobName, data, corePackageQueueRule);
      const ownJob = fullName.startsWith(`${packageName}/`);
      // cinatra#6310: a core job carries no run, so a test run queues none.
      if (!ownJob) {
        const frame = mcpRequestContextStorage.getStore();
        const runId = frame?.runId ?? frame?.runAttempt?.runId;
        const { TEST_RUN_REFUSED_SENTENCE, isTestAgentRun } = await import("@/lib/authz/test-agent-run");
        if (runId && (await isTestAgentRun(runId))) throw extensionJobRefusal(packageName, TEST_RUN_REFUSED_SENTENCE);
      }
      // cinatra#6459 (maintainer decision of 2026-12-22): a package job queued
      // during an agent run runs later, outside the run. It carries the run and
      // the person's decision of the run's visit (null: none), so the MCP
      // boundary admits the job's outward calls only on that decision.
      const agentRun = ownJob ? await packageJobAgentRunAtEnqueue() : null;
      const queued = agentRun ? { ...data, __agentRun: agentRun } : data;
      const id = await enqueueBackgroundJob(
        fullName as Parameters<typeof enqueueBackgroundJob>[0],
        queued,
        options as Parameters<typeof enqueueBackgroundJob>[2],
      );
      return { id };
    },
    // cinatra#5075: the worker for the package's own job `<package name>/<local
    // name>` (the name `enqueue` queues for the same local name). The dispatcher
    // hands it the job's plain payload, run as the person who queued the job.
    registerWorker: (jobName, handler) => {
      assertExtensionJobWorker(packageName, jobName, handler);
      registerExtensionJobWorker(`${packageName}/${jobName}`, { packageName, handler });
    },
  };
}

function assertExtensionJobWorker(packageName: string, jobName: unknown, handler: unknown): void {
  if (
    typeof jobName !== "string" ||
    jobName.length > EXTENSION_JOB_LOCAL_NAME_MAX ||
    !EXTENSION_JOB_LOCAL_NAME.test(jobName)
  ) {
    throw new Error(
      `[ExtensionHostContext] ${packageName}: ctx.jobs.registerWorker job name "${String(jobName)}" is not a ` +
        `local job name — use lowercase letters, digits and single hyphens (at most ` +
        `${EXTENSION_JOB_LOCAL_NAME_MAX}); the host adds the package's namespace.`,
    );
  }
  if (typeof handler !== "function") {
    throw new Error(`[ExtensionHostContext] ${packageName}: ctx.jobs.registerWorker handler must be a function.`);
  }
}

// ---------------------------------------------------------------------------
// notifications — host notification emission, addressed to the resolved actor
// (user → org → admins fallback). SDK `level` (info|warn|error) maps to the
// host `NotificationKind` (info|warning|error).
// ---------------------------------------------------------------------------

function makeNotifications(packageName: string): ExtensionHostContext["notifications"] {
  return {
    emit: async ({ level, title, body }) => {
      const summary = await resolveExtensionActorSummary();
      const recipient = summary?.userId
        ? ({ kind: "user", userId: summary.userId } as const)
        : summary?.organizationId
          ? ({ kind: "organization", organizationId: summary.organizationId } as const)
          : ({ kind: "admins" } as const);
      const kind = level === "warn" ? "warning" : level;
      const { createNotificationForRecipient } = await import("@cinatra-ai/notifications/server");
      await createNotificationForRecipient(recipient, {
        title,
        ...(body !== undefined ? { body } : {}),
        kind,
        metadata: { source: "extension", packageName },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// ui — registration channel (setup/settings surfaces + named actions). Records
// into the host UI registry; the schema-driven runtime installer reads
// it. NOT a host-component bag.
// ---------------------------------------------------------------------------

function makeUi(packageName: string): ExtensionHostContext["ui"] {
  return {
    registerSetupSurface: (surface) => registerExtensionSetupSurface(packageName, surface),
    registerSettingsSurface: (surface) => registerExtensionSettingsSurface(packageName, surface),
    registerAction: (action) => registerExtensionUiAction({ packageName, id: action.id, handler: action.handler }),
  };
}

// ---------------------------------------------------------------------------
// telemetry — usage/cost emission (the @cinatra-ai/metric-usage-api surface,
// inverted). Fire-and-forget by contract: never throws, never blocks.
// ---------------------------------------------------------------------------

/** Usage events dropped since the process started, by package. */
const droppedUsageEvents = new Map<string, number>();

function makeTelemetry(packageName: string, logger: HostLoggerPort): ExtensionHostContext["telemetry"] {
  return {
    emitUsage: (emitted: HostUsageEvent) => {
      // Read now: the emitter loads later, and the object is the extension's.
      const reading = readExtensionUsageEvent(packageName, emitted);
      if (!reading.ok) {
        const dropped = (droppedUsageEvents.get(packageName) ?? 0) + 1;
        droppedUsageEvents.set(packageName, dropped);
        logger.warn("telemetry.emitUsage dropped a malformed event", { field: reading.field, dropped });
        return;
      }
      void import("@cinatra-ai/metric-usage-api")
        .then(({ emitUsageEvent }) => emitUsageEvent(reading.event))
        .catch((err) =>
          logger.warn(`telemetry.emitUsage failed (swallowed)`, {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    },
  };
}

// ---------------------------------------------------------------------------
// authSession — resolve the actor across cookie / MCP / worker / A2A contexts
// (NOT cookie-only). The summary is `{ userId, organizationId, orgRole }`.
// ---------------------------------------------------------------------------

function makeAuthSession(packageName: string): ExtensionHostContext["authSession"] {
  return {
    getActor: async () => resolveExtensionActorSummary(),
    requireOrganizationId: async () => {
      const summary = await resolveExtensionActorSummary();
      const orgId = summary?.organizationId;
      if (!orgId) {
        throw new Error(
          `[ExtensionHostContext] ${packageName}: ctx.authSession.requireOrganizationId() — ` +
            `no organizationId on the current actor (cookie / MCP / worker context).`,
        );
      }
      return orgId;
    },
  };
}

// ---------------------------------------------------------------------------

const AMBIENT_PORTS: readonly HostPortName[] = ["logger", "runtime"];

// Well-known hooks that serialization / inspection infrastructure probes on
// EVERY value it touches — React's RSC Flight serializer (`toJSON`, the
// thenable check, the `$$typeof` element check), `JSON.stringify`, and
// console/inspect. Reading one of these is NOT an extension using the port, so
// the fail-loud proxy must answer them inertly (undefined) instead of throwing;
// otherwise a host route that merely passes `ctx` as a prop to a server
// component crashes when the framework serializes the element tree (the setup
// page renders 200, then the browser's Flight client throws on
// `ctx.<ungranted-port>.toJSON`). Real port methods (query/get/registerTool/…)
// are never in this set and still fail loud below.
const SERIALIZATION_PROBE_PROPS: ReadonlySet<string> = new Set([
  "toJSON",
  "then",
  "catch",
  "finally",
  "$$typeof",
]);

/**
 * Fail-loud placeholder for a privileged port the extension cannot use. Any
 * property access throws. Two distinct reasons:
 *  - "not-granted": the port is not in the extension's `requestedHostPorts`.
 *  - "not-implemented": granted, but its ABI tier is `reserved` — declared in the
 *    frozen surface yet not wired (driven by HOST_PORT_TIER; today only `db`, the
 *    scoped escape hatch, which stays unwired until a real consumer needs it).
 */
function unavailablePort(
  packageName: string,
  port: HostPortName,
  reason: "not-granted" | "not-implemented",
): unknown {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        // Answer serialization/inspection probes inertly so a passed-but-unused
        // ungranted/unwired port survives framework serialization (RSC Flight,
        // JSON, console) instead of hard-crashing the page. All symbol-keyed
        // access (Symbol.toPrimitive / toStringTag / iterator / inspect.custom,
        // the React element symbols) is infrastructure, never a port method.
        if (typeof prop === "symbol" || SERIALIZATION_PROBE_PROPS.has(prop)) {
          return undefined;
        }
        if (reason === "not-granted") {
          throw new Error(
            `[ExtensionHostContext] ${packageName}: host port "${port}".${String(prop)} accessed but NOT GRANTED — ` +
              `add "${port}" to the extension manifest's cinatra.requestedHostPorts (least-privilege).`,
          );
        }
        throw new Error(
          `[ExtensionHostContext] ${packageName}: host port "${port}".${String(prop)} is not implemented in the host factory.`,
        );
      },
    },
  );
}

/**
 * The manifest-declared env-override input a caller MAY pass to
 * `createExtensionHostContext` (cinatra#982) — the RAW `cinatra.envOverrides`
 * pass-through plus the `resolution` classification needed to decide legacy
 * (non-namespaced) env-name eligibility. Both optional; an omitted/empty input
 * yields NO env overrides (behavior-preserving default).
 */
export type ExtensionEnvOverrideInput = {
  envOverrides?: Record<string, string> | null;
  resolution?: "required" | "guardedOptional";
};

/**
 * Build the host ctx for one extension, GRANT-AWARE: a privileged port is the
 * real wired impl only when the extension granted it via `requestedHostPorts`;
 * ungranted privileged ports are fail-loud. Ambient ports (`logger`/`runtime`)
 * are always real. Org/actor-scoped ports resolve the trusted context PER CALL.
 *
 * `envInput` (cinatra#982) carries the extension's manifest-declared
 * `cinatra.envOverrides` + its generator-owned `resolution`. Validated here
 * (namespaced-vs-legacy security guard) BEFORE the settings/secrets ports are
 * built — a rejected entry is logged via the extension's own logger and never
 * activates a mapping.
 */
export function createExtensionHostContext(
  packageName: string,
  grantedPorts: readonly HostPortName[] = [],
  envInput: ExtensionEnvOverrideInput = {},
  // cinatra#1392 S8: the record's (version | default) identity, threaded by the
  // loaders into the two edge-bound consume seams (callPrimitive identity frame
  // + sync capability substitution). Omitted = the legacy DEFAULT identity.
  identity?: ExtensionRecordIdentityInput,
): ExtensionHostContext {
  const granted = new Set<HostPortName>([...grantedPorts, ...AMBIENT_PORTS]);
  const logger = makeLogger(packageName);

  const envValidation = validateEnvOverrides(packageName, envInput.envOverrides ?? null, {
    allowLegacyNames: envInput.resolution === "required",
  });
  for (const rejection of envValidation.rejected) {
    logger.warn(`cinatra.envOverrides["${rejection.envKey}"] rejected: ${rejection.reason}`);
  }
  const envByPort = splitEnvOverridesByPort(envValidation.overrides);

  // A privileged port is the real wired impl only when GRANTED and its ABI tier
  // is `stable`. Three states (see the ABI-evolution port-tiering policy):
  //   - not granted                  → fail-loud "not-granted" (least-privilege).
  //   - granted + `reserved` tier     → fail-loud "not-implemented" (declared in
  //                                     the frozen surface but not wired yet).
  //   - granted + `stable` tier       → the real impl.
  // Today only `db` is `reserved`, so this is behavior-preserving; wiring it later
  // is a one-line tier flip in HOST_PORT_TIER (no host-factory edit needed).
  const gated = <K extends HostPortName>(port: K, build: () => ExtensionHostContext[K]): ExtensionHostContext[K] => {
    if (!granted.has(port)) return unavailablePort(packageName, port, "not-granted") as ExtensionHostContext[K];
    if (HOST_PORT_TIER[port] === "reserved")
      return unavailablePort(packageName, port, "not-implemented") as ExtensionHostContext[K];
    return build() as ExtensionHostContext[K];
  };

  return {
    abiVersion: ABI_VERSION,
    packageName,
    logger,
    runtime: makeRuntime(),
    // `db` is the deliberate scoped escape hatch — a `reserved`-tier port, unwired
    // until a real consumer needs it. The tier-aware `gated` helper fail-louds it
    // ("not-implemented" when granted, "not-granted" otherwise); the `build()`
    // throws so a future wiring never silently activates an un-flipped reserved port.
    db: gated("db", () => {
      throw new Error(
        `[ExtensionHostContext] ${packageName}: reserved port "db" has no wired impl — flip HOST_PORT_TIER.db to "stable" when wiring it.`,
      );
    }),
    settings: gated("settings", () => makeSettings(packageName, envByPort.settings)),
    secrets: gated("secrets", () => makeSecrets(packageName, envByPort.secrets)),
    nango: gated("nango", () => makeNango(packageName)),
    authSession: gated("authSession", () => makeAuthSession(packageName)),
    mcp: gated("mcp", () => makeMcp(packageName, identity)),
    objects: gated("objects", () => makeObjects(packageName, identity)),
    jobs: gated("jobs", () => makeJobs(packageName)),
    notifications: gated("notifications", () => makeNotifications(packageName)),
    ui: gated("ui", () => makeUi(packageName)),
    capabilities: gated("capabilities", () => makeCapabilities(packageName, identity, logger)),
    telemetry: gated("telemetry", () => makeTelemetry(packageName, logger)),
  };
}

/**
 * Build a PROBE host ctx for the hot-UPDATE pre-verify (`verifyNewDigest-
 * Activatable`). It is identical to `createExtensionHostContext` EXCEPT the four
 * register-CHANNEL ports (`mcp` / `capabilities` / `objects` / `ui`) are replaced
 * by INERT recorders that touch NO live host registry. Running the new digest's
 * `register(ctx)` against this probe PROVES it does not throw — the invariant
 * "verify the new digest ACTIVATES (register succeeds) BEFORE teardown+GC of the
 * old" — without mutating any in-memory registration (the live state stays the OLD
 * digest's until the real activation pass runs after teardown).
 *
 * GRANT-AWARE + FAIL-CLOSED PRESERVED: every OTHER port (settings / secrets / nango
 * / authSession / jobs / notifications / telemetry / db) is the REAL grant-gated
 * impl — so a register that reads settings sees real values, and a register that
 * accesses an UNGRANTED privileged port still fails loud exactly as it would during
 * the real activation. Only the four registration sinks are inert (a probe must not
 * register into the live process). The recorder is returned so a caller can inspect
 * what the probe register WOULD have registered.
 */
export function createExtensionProbeHostContext(
  packageName: string,
  grantedPorts: readonly HostPortName[] = [],
  envInput: ExtensionEnvOverrideInput = {},
  // cinatra#1392 S8: forwarded to the real base ctx + applied to the probe's
  // OWN capability reads, so a pre-verify resolves the same edge-bound
  // substituted providers the real activation would.
  identity?: ExtensionRecordIdentityInput,
): {
  ctx: ExtensionHostContext;
  recorder: {
    mcpTools: unknown[];
    capabilityProviders: Array<{ capability: string; provider: unknown }>;
    objectTypes: unknown[];
    uiSetupSurfaces: unknown[];
    uiSettingsSurfaces: unknown[];
    uiActions: unknown[];
  };
} {
  const real = createExtensionHostContext(packageName, grantedPorts, envInput, identity);
  const granted = new Set<HostPortName>([...grantedPorts, ...AMBIENT_PORTS]);

  const recorder = {
    mcpTools: [] as unknown[],
    capabilityProviders: [] as Array<{ capability: string; provider: unknown }>,
    objectTypes: [] as unknown[],
    uiSetupSurfaces: [] as unknown[],
    uiSettingsSurfaces: [] as unknown[],
    uiActions: [] as unknown[],
  };

  // Inert register-channel ports — built ONLY when GRANTED (else keep the real
  // fail-loud `unavailablePort` so an ungranted access throws during the probe
  // exactly as it would during real activation). Constructing them lazily matters:
  // referencing a method off the ungranted `real.<port>` fail-loud Proxy (e.g.
  // `real.jobs.registerWorker`) would itself THROW at ctx-build time, so each probe
  // port is self-contained and never reads off the ungranted real port.
  const probeMcp: ExtensionHostContext["mcp"] = {
    registerTool: (tool) => {
      recorder.mcpTools.push(tool);
    },
    callPrimitive: async () => {
      throw new Error(`[probe] ${packageName}: ctx.mcp.callPrimitive is not available during a register probe`);
    },
    listExternalServers: async () => [],
    getPublicBaseUrl: async () => ({ publicBaseUrl: null }),
    readStoredFile: makeReadStoredFile(packageName, identity),
  };
  const probeCapabilities: ExtensionHostContext["capabilities"] = {
    registerProvider: (capability, provider) => {
      // Identity enforcement (cinatra#150) applies to the probe too: a malicious
      // digest must not pass the hot-update pre-verify by claiming another
      // package's identity or the reserved host namespace, and the recorder must
      // reflect the FORCED (authoritative) identity the real activation would
      // register — so apply the same bind+reservation as the live port. The
      // reserved-system-capability guard applies identically (a non-first-party
      // digest must not pass pre-verify by registering a shadow `nango-system`).
      if (isReservedSystemCapabilityDeniedFor(identity, capability)) {
        denyReservedSystemCapabilityRegister(packageName, capability);
      }
      recorder.capabilityProviders.push({
        capability,
        provider: bindProviderIdentity(packageName, provider),
      });
    },
    // READS stay REAL (matching the probe contract: read ports are real, only
    // registration sinks are inert) — EXCEPT a reserved system credential
    // capability is fail-closed for a non-first-party package exactly as on the
    // live port, so the pre-verify cannot resolve a surface the real activation
    // would deny. A register(ctx) that resolves a legitimate host service
    // capability (e.g. the email/blog facades' `@cinatra-ai/host:*` routing)
    // still sees the same live providers the real activation would.
    resolveProviders: (capability) => {
      if (isReservedSystemCapabilityDeniedFor(identity, capability)) return [];
      // Same edge-bound substitution as the live port (cinatra#1392 S8) — the
      // pre-verify must resolve what the real activation would.
      return resolveProvidersEdgeBound(packageName, identity, capability);
    },
    resolveChosenProvider: (capability) => resolveChosenProviderFor(identity, capability),
  };
  const probeObjects: ExtensionHostContext["objects"] = granted.has("objects")
    ? {
        // Spread the REAL objects port (identity + env threaded — so a probe's
        // `resolveType` binds THIS record's ctx-identity, not the default;
        // cinatra#1392) and override ONLY registerType to record instead of
        // registering. Was a fresh identity-less ctx, which dropped the record
        // identity from the non-default ctx's inherited `resolveType`.
        ...real.objects,
        registerType: (descriptor) => {
          // Minimal shape validation mirrors the host registry's keying field so a
          // structurally-broken descriptor (the same input the real registry
          // throws on) still surfaces as a register-threw during the probe.
          if (descriptor == null || typeof descriptor !== "object") {
            throw new Error(
              `[probe] ${packageName}: ctx.objects.registerType received a non-object descriptor`,
            );
          }
          recorder.objectTypes.push(descriptor);
        },
      }
    : real.objects;
  const probeUi: ExtensionHostContext["ui"] = {
    registerSetupSurface: (surface) => {
      recorder.uiSetupSurfaces.push(surface);
    },
    registerSettingsSurface: (surface) => {
      recorder.uiSettingsSurfaces.push(surface);
    },
    registerAction: (action) => {
      recorder.uiActions.push(action);
    },
  };

  // Suppress WORLD-MUTATING action ports during the probe so a `register` that
  // (against contract) enqueues a job / emits a notification / emits telemetry
  // does NOT double-fire when the REAL activation re-runs `register` after
  // teardown. READS (settings/secrets/nango/authSession) stay the real impl so a
  // register that reads config to decide what to register still sees real values.
  const probeJobs: ExtensionHostContext["jobs"] = {
    enqueue: async () => ({ id: "probe-noop" }),
    // An inert registration sink, like the other register channels: the same
    // checks as the live port, nothing registered.
    registerWorker: (jobName, handler) => {
      assertExtensionJobWorker(packageName, jobName, handler);
    },
  };
  const probeNotifications: ExtensionHostContext["notifications"] = {
    emit: async () => {},
  };
  const probeTelemetry: ExtensionHostContext["telemetry"] = {
    emitUsage: () => {},
  };

  const ctx: ExtensionHostContext = {
    ...real,
    mcp: granted.has("mcp") ? probeMcp : real.mcp,
    capabilities: granted.has("capabilities") ? probeCapabilities : real.capabilities,
    objects: probeObjects,
    ui: granted.has("ui") ? probeUi : real.ui,
    jobs: granted.has("jobs") ? probeJobs : real.jobs,
    notifications: granted.has("notifications") ? probeNotifications : real.notifications,
    telemetry: granted.has("telemetry") ? probeTelemetry : real.telemetry,
  };

  return { ctx, recorder };
}

/**
 * Build the host ctx for a NON-DEFAULT side-by-side version (cinatra#1040 S4).
 *
 * A package may now be installed at several versions at once; the DEFAULT version
 * alone owns the package's unversioned GLOBAL names (MCP tool names, capability
 * providers, connector routes, agent mounts, object types, UI surfaces) and runs
 * bootstrap. A NON-DEFAULT sibling still `register(ctx)`s (proving it activates
 * and enforcing its own declared∩approved ports) but must claim NOTHING global
 * and mutate NO package-keyed shared state — otherwise it would clobber the
 * default version's registrations, settings, or credentials (settings/secrets are
 * keyed by packageName and SHARED across versions).
 *
 * This is the register-only, SIDE-EFFECT-FREE context: it starts from the probe
 * context (register-channel ports mcp/capabilities/objects.registerType/ui +
 * world-mutating action ports jobs/notifications/telemetry already inert) and
 * ADDITIONALLY inerts the package-keyed PERSISTENCE writers — settings/secrets
 * `set`/`delete`, `objects.write`, and `nango.ensureConnectSession`. Every READ
 * (settings/secrets `get`, nango status/connection getters, objects read/history,
 * authSession, logger, runtime) stays the REAL grant-gated impl, and an ungranted
 * privileged port still fails loud exactly as in real activation.
 *
 * VERSION-KEYED SERVING (cinatra#1392 Gap 1). When a version-keyed `sink` is
 * supplied (the host loader `begin`s one per non-default record and threads its
 * commit/abort settle), the four register-channel ports (mcp.registerTool /
 * capabilities.registerProvider / objects.registerType / ui.register*) no longer
 * discard into the probe's throwaway recorder — they RETAIN into that sink (keyed
 * by `(packageName, version)`), so a resolved dependent that is edge-bound to this
 * non-default version can be SERVED its handlers (without leaking the default's
 * global names — the retention is a separate store, never the global registries).
 * The SAME identity/authorization guards the live/probe capability port applies
 * are applied here BEFORE retaining (a non-default sibling must not impersonate
 * another package's provider identity, nor register a reserved host-system
 * capability). Grant-gating is preserved: an UNGRANTED register-channel port keeps
 * the probe's fail-loud `unavailablePort` proxy. Retention starts NON-servable;
 * the host's per-record settle hook commits the sink only on a fully-successful
 * register (see `extension-version-keyed-serving`). Without a `sink` (legacy /
 * single-version), the behavior is byte-for-byte the pre-Gap-1 inert probe.
 */
export function createNonDefaultVersionHostContext(
  packageName: string,
  grantedPorts: readonly HostPortName[] = [],
  envInput: ExtensionEnvOverrideInput = {},
  sink?: VersionKeyedRegistrationSink,
  // cinatra#1392 S8: the NON-DEFAULT record's own (version, isDefault:false)
  // identity. Threaded into the probe base (edge-bound capability reads bind
  // THIS version's pre-resolved pins, not the default's) and into the
  // dispatch-time `callPrimitive` below.
  identity?: ExtensionRecordIdentityInput,
): ExtensionHostContext {
  const { ctx: base } = createExtensionProbeHostContext(packageName, grantedPorts, envInput, identity);
  const granted = new Set<HostPortName>([...grantedPorts, ...AMBIENT_PORTS]);
  const inertVoid = async () => {};

  // Inert the package-keyed persistence writers ONLY when the port is granted —
  // touching an UNGRANTED port's fail-loud proxy would itself throw at build time
  // (same lazy-construction rule the probe follows), and an ungranted write must
  // keep failing loud exactly as in real activation.
  const settings: ExtensionHostContext["settings"] = granted.has("settings")
    ? { get: base.settings.get.bind(base.settings), set: inertVoid, delete: inertVoid }
    : base.settings;
  const secrets: ExtensionHostContext["secrets"] = granted.has("secrets")
    ? { get: base.secrets.get.bind(base.secrets), set: inertVoid, delete: inertVoid }
    : base.secrets;
  const objects: ExtensionHostContext["objects"] = granted.has("objects")
    ? { ...base.objects, write: async () => ({ id: "non-default-version-noop" }) }
    : base.objects;
  const nango: ExtensionHostContext["nango"] = granted.has("nango")
    ? { ...base.nango, ensureConnectSession: async () => ({}) }
    : base.nango;

  // No version-keyed sink → the pre-Gap-1 inert-recorder behavior (legacy /
  // single-version). Retention (and therefore edge-bound serving) is only for a
  // PINNED non-default sibling, for which the host provides a sink.
  if (!sink) {
    return { ...base, settings, secrets, objects, nango };
  }

  // Retain this non-default version's register-channel registrations into the
  // host-provided sink (a fresh, NON-servable entry keyed by (packageName,
  // version); the host commits/aborts it once register settles). The ports below
  // write into it, applying the same guards the live/probe ports apply.
  // Grant-gating preserved: an ungranted port keeps the probe's fail-loud proxy.
  const mcp: ExtensionHostContext["mcp"] = granted.has("mcp")
    ? {
        ...base.mcp,
        // cinatra#3745: the host's fields last, so the retained handler carries
        // this load attempt's loaded identity and never one the tool named.
        registerTool: (tool) =>
          sink.retainMcpTool({ ...tool, packageName, loadedIdentity: identity?.loadedIdentity ?? null }),
        // cinatra#1392 S8: a retained (edge-bound-served) handler of this
        // non-default version may itself call host primitives at DISPATCH time.
        // The probe base's callPrimitive throws unconditionally; with a sink
        // this ctx is a REAL activation, so wire the real invoker under THIS
        // record's identity frame — its own resolved edges (not the default's,
        // not the outer run's) drive the versions it is served. GATED on the
        // sink having SETTLED: during `register(ctx)` (pre-settle) dispatching
        // stays refused, preserving the register-only side-effect-free
        // contract this context exists for.
        callPrimitive: (primitiveName, input) => {
          // Gate on COMMITTED, not merely settled (codex S8 round-0 #5): a
          // FAILED/aborted registration's leaked callbacks must never
          // dispatch — only handlers of a successfully-registered attempt are
          // ever served, and only they may invoke primitives.
          if (!sink.isCommitted()) {
            throw new Error(
              `[non-default-version] ${packageName}: ctx.mcp.callPrimitive is not available ` +
                `during register(ctx) or after a failed registration — a non-default sibling's ` +
                `register must stay dispatch-free, and only a successfully-committed activation's ` +
                `retained handlers may call primitives.`,
            );
          }
          return makeCallPrimitive(packageName, identity)(primitiveName, input);
        },
      }
    : base.mcp;

  const capabilities: ExtensionHostContext["capabilities"] = granted.has("capabilities")
    ? {
        ...base.capabilities,
        registerProvider: (capability, provider) => {
          // Same anti-poisoning + anti-impersonation guards as the live port: a
          // non-default sibling must not register a reserved host-system
          // capability, and its provider identity is FORCED to the host-injected
          // packageName (caller-supplied provider.packageName is untrusted).
          if (isReservedSystemCapabilityDeniedFor(identity, capability)) {
            denyReservedSystemCapabilityRegister(packageName, capability);
          }
          sink.retainCapabilityProvider(
            capability,
            bindProviderIdentity(packageName, provider),
          );
        },
      }
    : base.capabilities;

  // `objects` already inerts `write` above; override registerType to retain
  // (read/history stay the real grant-gated impl). When objects is ungranted,
  // `objects` is the fail-loud proxy — keep it.
  const objectsVersionKeyed: ExtensionHostContext["objects"] = granted.has("objects")
    ? { ...objects, registerType: (descriptor) => sink.retainObjectType(descriptor) }
    : objects;

  const ui: ExtensionHostContext["ui"] = granted.has("ui")
    ? {
        registerSetupSurface: (surface) => sink.retainUiSetupSurface(surface),
        registerSettingsSurface: (surface) => sink.retainUiSettingsSurface(surface),
        registerAction: (action) =>
          sink.retainUiAction({ id: action.id, handler: action.handler }),
      }
    : base.ui;

  return { ...base, settings, secrets, objects: objectsVersionKeyed, nango, mcp, capabilities, ui };
}

// cinatra#3745: a run's tool call is prepared before any tool runs. The call's
// arguments are copied once into plain frozen JSON, the run's verified executing
// source must still be current, and the step's bound source must declare the tool.
import type { ActionJson } from "@cinatra-ai/sdk-extensions";
import { parseVerifiedExecutedRunSource, type VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { assertPassthroughStepTool, boundRunActionRowValues, consumeRunActionDecision, readBoundRunActionValues,
  readCurrentRunStepToolPolicy, readDecisionOfRun, readReviewedStepArguments, readTrustedOptionalModelStep,
  RunStepToolPolicyRefusal, type RunActionDecisionConsumption, type RunActionSubject, type RunActionToolIdentity }
  from "@cinatra-ai/agents/store";
import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, OUTWARD_BELONGS_TO_ARGUMENT,
  type PlannedOutwardDeclaration, type PlannedPassthroughStep }
  from "@cinatra-ai/mcp-server/capability-plan";
import { isProxy } from "node:util/types";

export class ArtifactActionCheckRefusal extends Error {
  constructor(readonly code: string) { super(code); this.name = "ArtifactActionCheckRefusal"; }
}
/** Reject accessors, prototypes, sparse arrays, cycles and unbounded input.
 * No getter/toJSON is called; checkers receive only deeply frozen JSON copies.
 * cinatra#3745: every own key is read, not only the enumerable ones: an array
 * must be a plain Array whose own keys are exactly its indexes and `length`;
 * an object's every own key must be an enumerable string-keyed data property.
 * A proxy is refused before any of its traps runs. */
export function immutableActionJson(value: unknown): ActionJson {
  const active = new Set<object>(); let nodes = 0;
  const refuse = (): never => { throw new ArtifactActionCheckRefusal("action_json_invalid"); };
  function copy(v: unknown, depth: number): ActionJson {
    if (++nodes > 10000 || depth > 32) throw new ArtifactActionCheckRefusal("action_json_limit");
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number" && Number.isFinite(v)) return Object.is(v, -0) ? 0 : v;
    if (typeof v !== "object" || !v || active.has(v) || isProxy(v)) return refuse();
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return refuse();
    const keys = Reflect.ownKeys(v);
    if (keys.some((k) => typeof k === "symbol")) return refuse();
    active.add(v);
    try {
      if (array) {
        const length = (v as unknown[]).length;
        if (keys.length !== length + 1) return refuse();
        const out: ActionJson[] = [];
        for (let i = 0; i < length; i++) {
          const d = Object.getOwnPropertyDescriptor(v, String(i));
          if (!d || !("value" in d) || !d.enumerable) return refuse();
          out.push(copy(d.value, depth + 1));
        }
        return Object.freeze(out);
      }
      const out: Record<string, ActionJson> = Object.create(null);
      for (const key of (keys as string[]).sort()) {
        const d = Object.getOwnPropertyDescriptor(v, key)!;
        if (!("value" in d) || !d.enumerable) return refuse();
        out[key] = copy(d.value, depth + 1);
      }
      return Object.freeze(out);
    } finally { active.delete(v); }
  }
  const result = copy(value, 0);
  if (Buffer.byteLength(JSON.stringify(result)) > 262144) throw new ArtifactActionCheckRefusal("action_json_limit");
  return result;
}
export class OutwardActionRefusal extends Error {
  constructor(readonly code: string) { super(code); this.name = "OutwardActionRefusal"; }
}

/** cinatra#3745: the loaded-identity check of an outward run action. The owner
 * of the tool that would act (the extension version that registered it) must
 * carry a loaded identity that the host's loader stamped from a verified install
 * id and digest, and that identity must still be the current one of its package
 * version. Refuses `action_loaded_identity_missing_or_stale` when there is no
 * such identity (a legacy or dev load has none; any value that is not
 * the very object the loader minted, a copy with equal fields included), and
 * `action_loaded_identity_stale` for a minted identity that was replaced,
 * retired or torn down. Returns the checked identity. It is one step of the admission
 * only and admits nothing by itself: `checkOutwardRunAction` below runs it on the
 * owner of an outward tool. */
export function assertOutwardActionLoadedIdentity(identity: unknown): LoadedExtensionIdentity {
  if (!isLoadedExtensionIdentityMinted(identity)) throw new OutwardActionRefusal("action_loaded_identity_missing_or_stale");
  if (!isLoadedExtensionIdentityCurrent(identity)) throw new OutwardActionRefusal("action_loaded_identity_stale");
  return identity;
}

/** cinatra#3745: the code of an error of one of the three classes that refuse a
 * run's tool call (the outward-action and action-check refusals here, the
 * step-tool policy refusal of the run store), matched by identity; null for
 * every other value and for a refusal without a nonempty code. It reads no
 * marker and loads nothing: `@/lib/run-action-refusal` asks it after its zod
 * precedence check, and the in-process host invoker asks it to keep a refusal
 * thrown by the preparation above unwrapped. Never a throw. */
export function runActionRefusalClassCode(err: unknown): string | null {
  try {
    if (!(err instanceof OutwardActionRefusal) && !(err instanceof ArtifactActionCheckRefusal) &&
        !(err instanceof RunStepToolPolicyRefusal)) return null;
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" && code.length > 0 ? code : null;
  } catch {
    return null;
  }
}

/** A legacy session has no run declaration. A run frame requires actual signed
 * loader proof and current durable run/attempt/source binding, even for reads.
 * `inner` (host only, set from the guarded call's wrapper, never from a request):
 * an extension module or connector wire call made inside an outer tool that
 * the step called. Its source is still proven; its own name is not the step's
 * tool offer. For an optional model step the host must attest that the
 * outer tool only reads (`onlyReads`, from the registration plan).
 * `outward` (host only): the tool's outward declaration as its registration
 * was planned. When it declares `bind` (cinatra#4860), the host fills the
 * call's arguments from the released decision (`fillBoundRunToolArguments`);
 * a tool without `bind` is prepared exactly as before.
 * `passthroughStep` (host only, cinatra#3745): the tool's own declaration, when a flow step calls it without a model.
 * The step of the bound flow must itself call this tool (`data.tool`), and the arguments of a "publishing" call are
 * the ones the host builds from the released decision (`readReviewedStepArguments`), never the ones that came in. */
export async function prepareDeclaredRunToolArguments(toolName: string, args: unknown,
  options?: { readonly inner?: true; readonly onlyReads?: boolean; readonly outward?: PlannedOutwardDeclaration | null;
    readonly passthroughStep?: PlannedPassthroughStep }): Promise<unknown> {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame?.runId) return args;
  // Capture before the first asynchronous source lookup; the effect and CHECK
  // see this exact detached value even if a caller retains the original object.
  // Absent MCP arguments are the empty argument object; every other value,
  // null included, is copied as it is or refused.
  const frozenArguments = immutableActionJson(args === undefined ? {} : args);
  // cinatra#4860: a bound call carries the item and its revision and nothing
  // else; anything more is refused here, before any store is read.
  const bound = options?.outward?.bind ? readBoundCall(options.outward, frozenArguments) : null;
  const proof = parseVerifiedExecutedRunSource(frame.verifiedExecutedSource);
  if (!frame.orgId || !proof || proof.stepId !== frame.verifiedStepId) {
    throw new OutwardActionRefusal("action_executed_source_missing_or_stale");
  }
  // cinatra#3745: ONE read proves the proof's attempt and source current and
  // returns the policy bound to them; any failure of that read refuses. A run
  // re-dispatched after this read keeps the same policy byte for byte (a rebind
  // to another graph is refused). The step's tool list (`metadata.cinatra.tools`)
  // is not read: the agent decides which tools it uses (cinatra#6459).
  let policy: Awaited<ReturnType<typeof readCurrentRunStepToolPolicy>>;
  try {
    policy = await readCurrentRunStepToolPolicy(frame.runId, frame.orgId, proof);
  } catch {
    throw new OutwardActionRefusal("action_executed_source_missing_or_stale");
  }
  if (options?.inner !== true && readTrustedOptionalModelStep(policy.source, proof.stepId) && options?.onlyReads !== true) {
    throw new RunStepToolPolicyRefusal("optional_step_only_reads");
  }
  if (options?.passthroughStep) {
    assertPassthroughStepTool(policy.source, proof.stepId, toolName);
    if (options.passthroughStep === "publishing") {
      return reviewedPassthroughArguments(frame, frame.runId, frame.orgId, proof, toolName, frozenArguments);
    }
  }
  if (bound === null) return frozenArguments;
  return fillBoundRunToolArguments({ frame, proof, toolName, bound });
}

/** The frozen arguments of a flow step's publishing call, as the host built them from the released decision, with that
 * decision (cinatra#3745). Only `reviewedPassthroughArguments` adds to it; held weakly. */
const REVIEWED_STEP_CALLS = new WeakMap<object, string>();

async function reviewedPassthroughArguments(frame: object, runId: string, orgId: string, proof: VerifiedExecutedRunSource,
  toolName: string, sent: ActionJson): Promise<ActionJson> {
  const authority = Object.getOwnPropertyDescriptor(frame, "orgWriteAuthority")?.value;
  if (!authority || typeof authority !== "object") throw new OutwardActionRefusal("action_write_authority_missing");
  const publishDecisionId = ownString(frame, "verifiedPublishDecisionId");
  const reviewed = immutableActionJson(await readReviewedStepArguments({ orgId, runId,
    authority: authority as OrgWriteAuthority, proof, toolName, publishDecisionId, sent }));
  REVIEWED_STEP_CALLS.set(reviewed as object, publishDecisionId as string);
  return reviewed;
}

/** A bound call (cinatra#4860): the tool's declared subject fields and bind, and the call's item and revision. */
type BoundRunCall = Readonly<{
  fields: OutwardActionSubjectFields;
  bind: NonNullable<PlannedOutwardDeclaration["bind"]>;
  subject: RunActionSubject;
}>;

/** The bound call of a tool that declares `bind`: its frozen arguments must be an object of exactly the two subject
 * fields, each a non-empty string (`readCallSubject`). Throws `action_bound_argument_refused` for any other argument
 * (one with an undefined value included), and the subject refusals of `readCallSubject`. */
function readBoundCall(outward: PlannedOutwardDeclaration, args: ActionJson): BoundRunCall {
  const fields = outward.subject;
  const bind = outward.bind;
  if (!bind || !fields || typeof fields !== "object") throw new OutwardActionRefusal("action_subject_invalid");
  const subject = readCallSubject(fields, args);
  const allowed = new Set([fields.artifactId, fields.representationRevisionId]);
  if (Object.keys(args as object).some((key) => !allowed.has(key))) {
    throw new OutwardActionRefusal("action_bound_argument_refused");
  }
  return Object.freeze({ fields, bind, subject });
}

/**
 * Fill a bound call's arguments (cinatra#4860), after the run's source and the step's tool were proven. In order:
 *   1. the frame names its visit's decision (`verifiedPublishDecisionId`), else `action_bound_decision_missing`, and
 *      carries the run's write authority, else `action_write_authority_missing`;
 *   2. the run store reads that decision with the consumption's own checks and takes each `bind.fromRow` value from a
 *      row the card draws (`readBoundRunActionValues`: its refusals pass on with their codes, any other failure is
 *      `action_person_decision_unavailable`). Only the fixed `belongsTo` argument may take an undrawn reference.
 *      Connector review must check that it changes neither what is sent nor who receives it.
 *      Each value must be text, else `action_bound_value_not_text`;
 *   3. for `bind.revisionText`, the item's pinned revision is read through the one text reader of a representation:
 *      `action_bound_revision_not_text` (not a text form), `action_bound_revision_cut_off` (longer than the cap),
 *      `action_bound_revision_unreadable` (any other failure, or an answer for another item or revision);
 *   4. the arguments are the item, its revision, the bound values and the revision text, copied once more as frozen
 *      plain JSON (`immutableActionJson`, with its size cap).
 * Nothing is consumed here: the boundary's consumption of the decision follows unchanged.
 */
async function fillBoundRunToolArguments(input: { frame: object; proof: VerifiedExecutedRunSource; toolName: string;
  bound: BoundRunCall }): Promise<ActionJson> {
  const { frame, proof, toolName, bound } = input;
  const publishDecisionId = Object.getOwnPropertyDescriptor(frame, "verifiedPublishDecisionId")?.value;
  if (typeof publishDecisionId !== "string" || publishDecisionId.length === 0) {
    throw new OutwardActionRefusal("action_bound_decision_missing");
  }
  const authority = Object.getOwnPropertyDescriptor(frame, "orgWriteAuthority")?.value;
  if (!authority || typeof authority !== "object") throw new OutwardActionRefusal("action_write_authority_missing");
  const orgId = ownString(frame, "orgId");
  const runId = ownString(frame, "runId");
  if (!orgId || !runId) throw new OutwardActionRefusal("action_executed_source_missing_or_stale");
  const belongsTo = Object.hasOwn(bound.bind, OUTWARD_BELONGS_TO_ARGUMENT) ? bound.bind.belongsTo : undefined;
  let values: unknown;
  // cinatra#7468: the revision the text is read from, when a person corrected the item before the Allow.
  let textRevision = bound.subject.representationRevisionId;
  try {
    const read: Parameters<typeof readBoundRunActionValues>[0] = { orgId, runId, authority: authority as OrgWriteAuthority,
      proof, toolName, publishDecisionId, subject: bound.subject, fromRow: bound.bind.fromRow,
      ...(belongsTo && { belongsTo }) };
    // Without pinned text, an external item needs both a release on the run's own review and current approval.
    values = bound.bind.revisionText !== null
      ? await readBoundRunActionValues(read, { contentFromRevision: true,
        onContentRevision: (representationRevisionId) => { textRevision = representationRevisionId; } })
      : await readBoundRunActionValues(read);
  } catch (err) {
    if (runActionRefusalClassCode(err)) throw err;
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
  const prepared = await boundCallArguments(orgId, bound, values, textRevision);
  // The boundary's consumption of this call uses up the pair (decision, item), not the decision: the frozen arguments
  // are recorded as filled, with the decision and item they were filled from (`checkOutwardRunAction`).
  if (prepared && typeof prepared === "object") {
    FILLED_BOUND_CALLS.set(prepared, Object.freeze({ publishDecisionId, subject: bound.subject,
      contentFromRevision: bound.bind.revisionText !== null }));
  }
  return prepared;
}

/** Steps 3 and 4 above: the arguments of a bound call from the values the released decision gives it, with the text of
 * `textRevision`. One function for the call itself and for the question the publish card asks before its Allow
 * (`boundRunCallCanBeFilled`), so the two never differ. */
async function boundCallArguments(orgId: string, bound: BoundRunCall, values: unknown, textRevision: string): Promise<ActionJson> {
  const belongsTo = Object.hasOwn(bound.bind, OUTWARD_BELONGS_TO_ARGUMENT) ? bound.bind.belongsTo : undefined;
  const names = Object.keys(bound.bind.fromRow);
  if (belongsTo && values && typeof values === "object" && Object.hasOwn(values, OUTWARD_BELONGS_TO_ARGUMENT)) {
    names.push(OUTWARD_BELONGS_TO_ARGUMENT);
  }
  if (!values || typeof values !== "object" || Reflect.ownKeys(values).length !== names.length ||
      names.some((name) => typeof Object.getOwnPropertyDescriptor(values, name)?.value !== "string")) {
    throw new OutwardActionRefusal("action_bound_value_not_text");
  }
  const filled: Record<string, unknown> = Object.create(null);
  filled[bound.fields.artifactId] = bound.subject.artifactId;
  filled[bound.fields.representationRevisionId] = bound.subject.representationRevisionId;
  for (const name of names) filled[name] = Object.getOwnPropertyDescriptor(values, name)!.value;
  if (bound.bind.revisionText !== null) {
    filled[bound.bind.revisionText] = await readBoundRevisionText(orgId,
      { artifactId: bound.subject.artifactId, representationRevisionId: textRevision });
  }
  return immutableActionJson(filled);
}

/**
 * cinatra#7468: would the host fill this bound call of one item, were the decision released with the item's text at
 * `textRevision`? Asked before a person's Allow, over the decision's own entries, with the very checks of the call: its
 * item and revision (`readBoundCall`), its place and its values in the decision's rows (`boundRunActionRowValues`), its
 * text and its size (`boundCallArguments`). False for every refusal, for a failed read, and for a blank text, which a tool
 * may refuse only after the item was used up. Consumes nothing.
 */
export async function boundRunCallCanBeFilled(input: { orgId: string; outward: PlannedOutwardDeclaration;
  decision: Parameters<typeof boundRunActionRowValues>[0]; subject: RunActionSubject; textRevision: string }): Promise<boolean> {
  const { orgId, outward, decision, subject, textRevision } = input;
  try {
    const fields = outward.subject as OutwardActionSubjectFields;
    const bound = readBoundCall(outward, immutableActionJson({ [fields.artifactId]: subject.artifactId,
      [fields.representationRevisionId]: subject.representationRevisionId }));
    const values = boundRunActionRowValues(decision, bound.subject, bound.bind.fromRow, bound.bind.belongsTo);
    const filled = (await boundCallArguments(orgId, bound, values, textRevision)) as Record<string, unknown>;
    const text = bound.bind.revisionText === null ? null : filled[bound.bind.revisionText];
    return typeof text !== "string" || text.trim().length > 0;
  } catch {
    return false;
  }
}

/** cinatra#4860: the frozen arguments of each call the host filled from a released decision, with that decision and
 * the item, and (cinatra#5649) whether the text it sends was read from the item's pinned revision. Only
 * `fillBoundRunToolArguments` adds to it; held weakly, so it keeps no call's arguments alive. */
const FILLED_BOUND_CALLS = new WeakMap<object, Readonly<{ publishDecisionId: string; subject: RunActionSubject;
  contentFromRevision: boolean }>>();

/** The text of the item's released revision, read through the one reader of a representation's text (capped, text forms
 * only, live revisions only, bound to the run's organization). A cut-off, non-text or failed read is refused. */
async function readBoundRevisionText(orgId: string, subject: RunActionSubject): Promise<string> {
  let read: { artifactId?: unknown; representationRevisionId?: unknown; text?: unknown; truncated?: unknown };
  try {
    const { readArtifactRepresentationText } = await import("@/lib/artifacts/artifact-representation-text");
    read = await readArtifactRepresentationText({ orgId, artifactId: subject.artifactId,
      representationRevisionId: subject.representationRevisionId });
  } catch (err) {
    const reason = err && typeof err === "object" ? Object.getOwnPropertyDescriptor(err, "reason")?.value : undefined;
    throw new OutwardActionRefusal(reason === "not-text" ? "action_bound_revision_not_text" : "action_bound_revision_unreadable");
  }
  if (!read || read.artifactId !== subject.artifactId ||
      read.representationRevisionId !== subject.representationRevisionId || typeof read.text !== "string") {
    throw new OutwardActionRefusal("action_bound_revision_unreadable");
  }
  if (read.truncated !== false) throw new OutwardActionRefusal("action_bound_revision_cut_off");
  return read.text;
}

// ---------------------------------------------------------------------------
// The guarded outward run action (cinatra#3745)
// ---------------------------------------------------------------------------
//
// An outward tool (it sends or publishes on a person's behalf) called on a run
// frame is admitted for exactly one call, and only in this order:
//   1. the frame's verified executing source (the step proof) is taken;
//   2. the tool's owner passes the loaded-identity check;
//   3. the person's recorded, affirmative decision for this run, step and tool
//      is consumed, once, before any effect;
//   4. `enforceMcpBoundary` admits this one call.
// Steps 1 and 2 are `checkOutwardRunAction`; step 3 is `consumeOutwardRunAction`,
// which the boundary runs after its other rules admitted the call, so a call
// that another rule refuses never uses the decision up. Every refusal is one of
// the refusal classes with a fixed code (the fixed 403 of a refused run call);
// no refusal carries store text.

/** The owner of an outward tool as the registration's plan resolved it (the
 * planned entry's dispatch target), or null when its identity failed. */
export type OutwardActionOwner = Readonly<{ kind: string; packageName: string; version: string;
  /** The loaded identity of the registration the dispatch invokes (carried with its handler). */
  loadedIdentity?: object }>;

/** The install id and digest of a host built-in tool's owner. A host built-in is
 * part of the host build, not a loaded install, so it has no loaded identity;
 * the consumption records it under this marker. Only a stamp-less registration
 * is owned by the host package (a stamp that names it is refused by the plan). */
export const HOST_BUILTIN_ACTION_OWNER = "host-builtin";

/** The run write authority the consumption runs under (the frame's own). */
type OrgWriteAuthority = Parameters<typeof consumeRunActionDecision>[0]["authority"];

export type CheckedOutwardRunAction = Readonly<{
  orgId: string;
  runId: string;
  authority: OrgWriteAuthority;
  proof: VerifiedExecutedRunSource;
  action: RunActionToolIdentity;
  /** The loaded identity checked for the owner (the object the loader minted), or
   * null for a host built-in; checked again, by object, before the consumption. */
  ownerIdentity: LoadedExtensionIdentity | null;
  /** The item and revision the call acts on, read from its arguments by the
   * tool's declared subject fields; null when the tool declares no subject. */
  subject: RunActionSubject | null;
  /** The publish decision of the call's own visit of the step, as the frame
   * verified it (`verifiedPublishDecisionId`, cinatra#3745); absent when the
   * runtime signed none. Passed to the consumption as it is, which applies the
   * rule for a call with and without one. */
  publishDecisionId: string | undefined;
  /** cinatra#4860: the call's arguments are ones the host filled from the decision (a tool that declares `bind`), so
   * its consumption uses up the pair (decision, item), one call per drawn item. */
  perItem: boolean;
  /** cinatra#5649: the host filled the text the call sends from the item's pinned revision (`bind.revisionText`); only
   * such a call may act on an item a person approved in an earlier run (a run with no review of its own). */
  contentFromRevision?: boolean;
  /** cinatra#3745: a flow step's own publishing call, with the arguments the host built from the decision. */
  passthroughStep?: boolean;
}>;

/** The names of a tool's two input fields that carry its item and revision (the
 * planned `outward.subject`). */
export type OutwardActionSubjectFields = Readonly<{ artifactId: string; representationRevisionId: string }>;

/**
 * The item and revision a call acts on, read from its own arguments by the
 * declared field names: each an own data property holding a non-empty string.
 * Throws `action_subject_missing` (an argument or a field is absent) or
 * `action_subject_invalid` (the declared names, or a value, are not strings).
 */
function readCallSubject(fields: unknown, args: unknown): RunActionSubject {
  if (!fields || typeof fields !== "object") throw new OutwardActionRefusal("action_subject_invalid");
  const artifactField = ownString(fields, "artifactId");
  const revisionField = ownString(fields, "representationRevisionId");
  if (!artifactField || !revisionField) throw new OutwardActionRefusal("action_subject_invalid");
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new OutwardActionRefusal("action_subject_missing");
  const read = (field: string): string => {
    const d = Object.getOwnPropertyDescriptor(args, field);
    if (!d || !("value" in d) || d.value === undefined || d.value === null) {
      throw new OutwardActionRefusal("action_subject_missing");
    }
    if (typeof d.value !== "string" || d.value.length === 0) throw new OutwardActionRefusal("action_subject_invalid");
    return d.value;
  };
  return Object.freeze({ artifactId: read(artifactField), representationRevisionId: read(revisionField) });
}

function ownString(value: object, key: string): string | undefined {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d && "value" in d && typeof d.value === "string" && d.value.length > 0 ? d.value : undefined;
}

/**
 * Steps 1 and 2 of the guarded outward run action. `frame` is the request's
 * run frame; `owner` is the planned owner of the tool. Throws
 * `action_executed_source_missing_or_stale` (no current step proof on the
 * frame), `action_write_authority_missing` (the frame carries no run write
 * authority), `action_owner_unresolved` (no owner identity), the loaded-
 * identity refusals, or, for a tool that declares a subject, `action_subject_missing`
 * / `action_subject_invalid` (the call's item or revision argument is absent or
 * not a string); returns the checked action otherwise. Reads no store.
 */
export function checkOutwardRunAction(input: {
  frame: unknown; toolName: string; owner: OutwardActionOwner | null | undefined;
  /** The tool's declared subject fields (null: the tool declares no subject;
   * `"malformed"`: it declares one that cannot be read, refused with
   * `action_subject_invalid`, never treated as no subject). */
  subject?: OutwardActionSubjectFields | "malformed" | null;
  /** The call's prepared arguments. */
  args?: unknown;
}): CheckedOutwardRunAction {
  const frame = input.frame;
  if (!frame || typeof frame !== "object") throw new OutwardActionRefusal("action_executed_source_missing_or_stale");
  const runId = ownString(frame, "runId");
  const orgId = ownString(frame, "orgId");
  const stepId = ownString(frame, "verifiedStepId");
  const proof = parseVerifiedExecutedRunSource(Object.getOwnPropertyDescriptor(frame, "verifiedExecutedSource")?.value);
  if (!runId || !orgId || !stepId || !proof || proof.stepId !== stepId) {
    throw new OutwardActionRefusal("action_executed_source_missing_or_stale");
  }
  const authority = Object.getOwnPropertyDescriptor(frame, "orgWriteAuthority")?.value;
  if (!authority || typeof authority !== "object") throw new OutwardActionRefusal("action_write_authority_missing");
  const owner = input.owner;
  if (typeof input.toolName !== "string" || input.toolName.length === 0 || !owner || typeof owner !== "object") {
    throw new OutwardActionRefusal("action_owner_unresolved");
  }
  const kind = ownString(owner, "kind");
  const packageName = ownString(owner, "packageName");
  const version = ownString(owner, "version");
  if (!kind || !packageName || !version) throw new OutwardActionRefusal("action_owner_unresolved");
  let action: RunActionToolIdentity;
  let ownerIdentity: LoadedExtensionIdentity | null = null;
  if (kind === "host" && packageName === HOST_PRIMITIVE_OWNER_PACKAGE) {
    action = Object.freeze({ toolName: input.toolName, packageName, version,
      installId: HOST_BUILTIN_ACTION_OWNER, digest: HOST_BUILTIN_ACTION_OWNER });
  } else {
    // Every other owner is an extension version. Its identity is the one carried
    // with the handler that will run (the registration's own stamp, captured in
    // the same entry as that handler), never one looked up again by package and
    // version: a same-version hot update between the capture and this check
    // makes that identity stale, so the call is refused rather than run under
    // the new install's name. A stamp-less registration (a dev or legacy load)
    // has none and is refused. A stamp-less host registration (a platform
    // module, or a bundled connector module, which also plans as a host
    // registration today) took the host branch above.
    const identity = assertOutwardActionLoadedIdentity(Object.getOwnPropertyDescriptor(owner, "loadedIdentity")?.value);
    if (identity.packageName !== packageName || identity.version !== version) {
      throw new OutwardActionRefusal("action_loaded_identity_missing_or_stale");
    }
    ownerIdentity = identity;
    action = Object.freeze({ toolName: input.toolName, packageName: identity.packageName, version: identity.version,
      installId: identity.installId, digest: identity.digest });
  }
  // A declared subject that could not be read never means "no subject": the
  // call would otherwise be bound to the decision alone, for any item.
  if (input.subject === "malformed") throw new OutwardActionRefusal("action_subject_invalid");
  // The item and revision the call acts on, read by the declared field names.
  const subject = input.subject === undefined || input.subject === null ? null : readCallSubject(input.subject, input.args);
  // The frame's verified decision of this visit, read once from its own data
  // property and handed on unchanged (the consumption refuses a malformed one).
  const publishDecisionId = Object.getOwnPropertyDescriptor(frame, "verifiedPublishDecisionId")?.value as string | undefined;
  // cinatra#4860: arguments the host filled from a released decision are consumed per item. They must be for the
  // decision this frame names and carry the item they were filled for, else the call is refused.
  const filled = input.args && typeof input.args === "object" ? FILLED_BOUND_CALLS.get(input.args) : undefined;
  if (filled && (filled.publishDecisionId !== publishDecisionId || !subject ||
      subject.artifactId !== filled.subject.artifactId ||
      subject.representationRevisionId !== filled.subject.representationRevisionId)) {
    throw new OutwardActionRefusal("action_bound_argument_refused");
  }
  const reviewed = input.args && typeof input.args === "object" ? REVIEWED_STEP_CALLS.get(input.args) : undefined;
  if (reviewed !== undefined && reviewed !== publishDecisionId) throw new OutwardActionRefusal("action_bound_argument_refused");
  return Object.freeze({ orgId, runId, authority: authority as OrgWriteAuthority, proof, action, ownerIdentity, subject,
    publishDecisionId, perItem: filled !== undefined, contentFromRevision: filled?.contentFromRevision === true,
    ...(reviewed !== undefined ? { passthroughStep: true } : {}) });
}

/**
 * Step 3 of the guarded outward run action: consume the person's decision for
 * the checked action, once. The owner's loaded identity is checked again right
 * before the consumption (it may have been replaced or torn down meanwhile).
 * Throws the consumption's refusal (its fixed code), and
 * `action_person_decision_unavailable` for any other failure.
 */
export async function consumeOutwardRunAction(checked: CheckedOutwardRunAction): Promise<RunActionDecisionConsumption> {
  const { action, ownerIdentity } = checked;
  const hostBuiltin = ownerIdentity === null && action.packageName === HOST_PRIMITIVE_OWNER_PACKAGE &&
    action.installId === HOST_BUILTIN_ACTION_OWNER && action.digest === HOST_BUILTIN_ACTION_OWNER;
  if (!hostBuiltin) {
    // The same object that was checked, still the current one of its version.
    const identity = assertOutwardActionLoadedIdentity(ownerIdentity);
    if (identity.installId !== action.installId || identity.digest !== action.digest) {
      throw new OutwardActionRefusal("action_loaded_identity_stale");
    }
  }
  try {
    return await consumeRunActionDecision({ orgId: checked.orgId, runId: checked.runId,
      authority: checked.authority, proof: checked.proof, action, subject: checked.subject,
      publishDecisionId: checked.publishDecisionId, ...(checked.perItem ? { perItem: true } : {}),
      ...(checked.perItem && checked.contentFromRevision ? { contentFromRevision: true } : {}),
      ...(checked.passthroughStep ? { passthroughStep: true } : {}) });
  } catch (err) {
    if (runActionRefusalClassCode(err)) throw err;
    throw new RunStepToolPolicyRefusal("action_person_decision_unavailable");
  }
}

/**
 * cinatra#6459: an outward call made by a package job that was queued from an agent run is admitted only on the
 * person's decision the job carries: the decision of the run's visit when the job was queued, still of the run's
 * current attempt, of the job's organisation, and released by a person; the decision of a stop for held calls
 * (cinatra#6469) is no such decision. Throws `job_decision_missing` when the job
 * carries none, `job_decision_not_released` when the decision is not such a decision, and
 * `action_person_decision_unavailable` when it cannot be read.
 */
export async function assertJobCarriedDecision(agentRun: {
  runId: string; orgId: string; publishDecisionId: string | null;
}): Promise<void> {
  if (!agentRun.publishDecisionId) throw new OutwardActionRefusal("job_decision_missing");
  let row: Awaited<ReturnType<typeof readDecisionOfRun>>;
  try {
    row = await readDecisionOfRun(agentRun.runId, agentRun.publishDecisionId);
  } catch {
    throw new OutwardActionRefusal("action_person_decision_unavailable");
  }
  if (!row || row.status !== "released" || row.orgId !== agentRun.orgId || !row.decidedBy || row.heldCallsLeg !== undefined) {
    throw new OutwardActionRefusal("job_decision_not_released");
  }
}

/**
 * cinatra#5196: the deterministic passthrough road's outward call under a released decision uses that decision up
 * once, as the model road's boundary does (`enforceMcpBoundary` step 3): the same checks of the request frame
 * (`checkOutwardRunAction`, with the host built-in owner the passthrough's direct handlers are) and the same
 * consumption (`consumeOutwardRunAction`). It runs inside the run's frame, after the arguments were prepared: before
 * the tool runs, or, for a handler that uses its release itself, from that handler right before it sends (the frame's
 * `spendPublishRelease`, cinatra#5196). A refusal, and any failure, throws one of the refusal classes with a fixed
 * code; the decision is then not used (the consumption writes nothing when it refuses). A handler that fails after a
 * consumption leaves the decision used, as on the model road.
 */
export async function consumePassthroughOutwardCall(toolName: string, args: unknown): Promise<RunActionDecisionConsumption> {
  const checked = checkOutwardRunAction({ frame: mcpRequestContextStorage.getStore(), toolName,
    owner: { kind: "host", packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION },
    subject: null, args });
  return consumeOutwardRunAction(checked);
}
