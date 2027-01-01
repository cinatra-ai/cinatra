import "server-only";

import type {
  KnownCapabilityId,
  NangoConnectionMaterializer,
  NangoSystemSurface,
  ResolvedCapabilityProvider,
} from "@cinatra-ai/sdk-extensions";
import {
  HOST_CONNECTOR_SERVICE_CAPABILITIES,
  NANGO_CONNECTION_MATERIALIZER_CAPABILITY,
  NANGO_SYSTEM_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
// cinatra#5115: the activated `cinatra.llmProvider` declaration of a package
// lives exactly as long as the package's capability providers (cleared below).
import { clearActivatedLlmProviderDeclarationForPackage } from "@cinatra-ai/agents/llm-provider-policy";
import { withOneConnectorConfigReading } from "@/lib/connector-config-fresh-scope";

// Generic, host-owned capability-provider registry.
//
// A connector advertises what it can DO behind a CAPABILITY facade (e.g. the
// `email-send` capability is served by `resend` OR `gmail`) instead of dependents
// importing a concrete sibling package. At `register(ctx)` an extension calls
// `ctx.capabilities.registerProvider(capability, { packageName, impl })`; a
// consumer calls `ctx.capabilities.resolveProviders(capability)` to get the live
// providers — neither side imports the other's package.
//
// This registry is HOST-OWNED and imports NO connector. It REPLACES the prototype
// `makeCapabilities` that hardcoded the `email-send` capability and imported
// `@cinatra-ai/email-connector` directly (the host itself was violating the
// extension-boundary rule). Providers are now data, registered at activation —
// never baked into the host.
//
// Active-manifest gating is realized by the LIFECYCLE — not a resolve-time DB
// read (`resolveProviders` is synchronous by ABI):
//   - REGISTRATION is activation-gated: an archived/uninstalled extension never
//     activates (the StaticBundleLoader archived-row tombstone gate), so it never
//     calls `registerProvider` — its provider is never in the registry.
//   - TEARDOWN: `invalidateProvidersForPackage(pkg)` drops every provider a
//     package registered, across all capabilities. The host wires it into the
//     extension capability-teardown hook (`src/lib/extensions.ts`), which the
//     purge saga fires after the DB delete commits.
// Therefore the set of registered providers IS the set of live providers, and
// `resolveProviders` returns exactly that — mirroring the proven
// `extension-mcp-registry` (register-on-activate / removeByPackage-on-teardown)
// model. (Live archive-without-restart of a compiled extension is a
// runtime-installer concern; there is no such transition for a compiled extension.)

export type CapabilityProvider = {
  packageName: string;
  impl: unknown;
};

// capability -> (packageName -> provider). One provider per package per
// capability; a re-registration REPLACES (idempotent — boot may re-activate).
//
// CROSS-COMPILATION SINGLETON: Next.js 16 builds separate bundler compilations
// (instrumentation / route / RSC), each with its own module cache. Extensions
// register providers at boot/activation (instrumentation compilation); consumers
// resolve them at request time (route / RSC compilation) — so the registry MUST
// be a true per-process singleton, anchored on a namespaced+versioned
// `Symbol.for(...)` key (same pattern as `extension-mcp-registry`). A plain
// module-level `const` Map would be re-instantiated per compilation, so post-boot
// registrations would be invisible to the compilation that resolves them.
const CAPABILITY_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/host:extension-capabilities-registry/v1",
);
type CapabilityRegistryHolder = {
  [k: symbol]: Map<string, Map<string, CapabilityProvider>> | undefined;
};
const _holder = globalThis as unknown as CapabilityRegistryHolder;
const registry: Map<string, Map<string, CapabilityProvider>> =
  _holder[CAPABILITY_REGISTRY_KEY] ??
  (_holder[CAPABILITY_REGISTRY_KEY] = new Map<string, Map<string, CapabilityProvider>>());

/**
 * Register (or idempotently replace) a provider for a capability. Keyed by
 * `packageName` so re-activation of the same package is a no-op replace, never
 * a duplicate.
 */
export function registerCapabilityProvider(
  capability: string,
  provider: CapabilityProvider,
): void {
  if (!provider?.packageName) {
    throw new Error(
      `[capabilities] a provider for "${capability}" was registered with no packageName`,
    );
  }
  let byPackage = registry.get(capability);
  if (!byPackage) {
    byPackage = new Map<string, CapabilityProvider>();
    registry.set(capability, byPackage);
  }
  byPackage.set(
    provider.packageName,
    capability === NANGO_SYSTEM_CAPABILITY
      ? { ...provider, impl: ownershipGuardedGateway(provider.impl) }
      : provider,
  );
}

/**
 * Resolve the live providers for a capability. The registered set IS the live
 * set (registration is activation-gated; teardown invalidates), so this returns
 * a fresh array of the registered providers (callers may sort/filter without
 * mutating the registry).
 *
 * ADDITIVE typed overload (mirrors `HostCapabilitiesPort.resolveProviders`): for
 * a first-party capability id KNOWN to `CapabilityContractMap` the returned
 * `impl` is typed to the mapped surface, so the host's resolver modules stop
 * hand-writing `impl as Partial<TSurface>`. The open `string` overload is kept
 * (returns `impl: unknown`). This narrows the COMPILE type only — the registry
 * still stores `unknown`, so the structural `isXSurface` guards in those modules
 * remain the runtime trust boundary.
 */
export function resolveCapabilityProviders<Id extends KnownCapabilityId>(
  capability: Id,
): ResolvedCapabilityProvider<Id>[];
export function resolveCapabilityProviders(capability: string): CapabilityProvider[];
export function resolveCapabilityProviders(capability: string): CapabilityProvider[] {
  const byPackage = registry.get(capability);
  if (!byPackage) return [];
  return [...byPackage.values()];
}


/**
 * The error of a connection whose identity would conflict (cinatra#952). It
 * lives here so the ownership decision below needs no module beyond this one;
 * connection-identity-seam re-exports it.
 */
export class ConnectionIdentityConflictError extends Error {}

/**
 * The readings the ownership decision takes (two of the install records, one of the person), installed by
 * src/lib/register-connection-ownership-readers.ts (at boot, and by every module
 * that changes a connection). They are not imported here: this registry is on
 * every route, the sign-in page included, and the stores are not (cinatra#5317).
 */
export type ConnectionOwnershipReaders = {
  /** Every connector install record (any status). */
  listConnectorRecords(): Promise<
    readonly { packageName: string; kind: string; status: string; connectorConnectionDeclaration?: unknown }[]
  >;
  /** The live identity row of a connection, or null. */
  readConnectionIdentity(connectorKey: string, connectionId: string): Promise<{ connectorPackageId: string } | null>;
  /** Whether the person of this request manages the connector. No person, no request: false. So it is where nothing can tell. */
  mayManageConnector?(packageName: string): Promise<boolean>;
};
const OWNERSHIP_READERS = Symbol.for("cinatra.connection-ownership-readers");
type ReadersHolder = { [OWNERSHIP_READERS]?: ConnectionOwnershipReaders };

export function setConnectionOwnershipReaders(readers: ConnectionOwnershipReaders): void {
  (globalThis as ReadersHolder)[OWNERSHIP_READERS] = readers;
}

/** The readers, or a refusal: without them who owns a key is unknown, so nothing is changed. */
function ownershipReaders(): ConnectionOwnershipReaders {
  const readers = (globalThis as ReadersHolder)[OWNERSHIP_READERS];
  if (!readers) {
    throw new ConnectionKeyOwnershipError(
      "Who owns the connection key cannot be read in this process, so the connection is not changed.",
    );
  }
  return readers;
}

/**
 * Every connection key declared NOW with the packages that declare it, read from
 * the install records on every call (cinatra#5317): the live (`active` | `locked`)
 * connector records whose own manifest declares the key in `cinatra.connectionKeys`.
 */
export async function readDeclaredConnectionKeys(): Promise<Map<string, Set<string>>> {
  const declared = new Map<string, Set<string>>();
  for (const row of await ownershipReaders().listConnectorRecords()) {
    if (row.kind !== "connector" || (row.status !== "active" && row.status !== "locked")) continue;
    const keys = (row.connectorConnectionDeclaration as { connectionKeys?: unknown } | null | undefined)?.connectionKeys;
    for (const key of Array.isArray(keys) ? keys : []) {
      declared.set(key, (declared.get(key) ?? new Set()).add(row.packageName));
    }
  }
  return declared;
}

/** The packages that declare one connection key NOW. */
export async function readConnectionKeyDeclarers(connectorKey: string): Promise<string[]> {
  return [...((await readDeclaredConnectionKeys()).get(connectorKey) ?? [])];
}

/** A change of a connection was refused before anything was sent, stored or changed. */
export class ConnectionKeyOwnershipError extends ConnectionIdentityConflictError {}

/** A change some road is about to make to a connection. */
export type ConnectionChange = {
  /** The connection key, where the road names it. */
  connectorKey?: string;
  /** The gateway's integration, where the road names it: its connection key is judged too. */
  providerConfigKey?: string;
  /** The connections the road replaces, re-points or deletes. */
  connectionIds?: readonly (string | undefined)[];
  /** Set when the road stores a connection: it says which saved ones of the key the new one replaces. */
  stores?: { multiple: boolean; scope: "app" | "user"; userId?: string };
  /** Set for the provider's callback: no person makes it, and the gateway reads its signature. */
  fromProvider?: true;
};

/** What the decision reads of the connection gateway. */
type GatewayReadings = {
  providerConfigKeys?: Readonly<Record<string, string>>;
  /** `oneForInstallation: true` states that the key holds one connection, which everybody uses. */
  connectorDefinitions?: Readonly<Record<string, object>>;
  getPrimarySavedNangoConnection?(connectorKey: string): { scope?: "app" | "user" } | null;
  listSavedNangoConnections?(
    connectorKey: string,
  ): readonly { connectionId: string; scope?: "app" | "user"; userId?: string }[];
};

/** Whether the change is about the one connection that the whole installation uses. */
function holdsOneForAll(gateway: GatewayReadings | null, key: string, change: ConnectionChange): boolean {
  const definitions = (gateway?.connectorDefinitions ?? {}) as Record<string, { oneForInstallation?: unknown; multiple?: unknown } | undefined>;
  const states = (definition: (typeof definitions)[string]) => definition?.oneForInstallation === true;
  if (Object.values(definitions).some(states)) return states(definitions[key]);
  // This gateway states it for no key, so its answers have to tell. A read that names no person gets the connection of
  // the workspace, and a person's own only where everybody uses it.
  const forAll = gateway?.getPrimarySavedNangoConnection?.(key);
  if (forAll?.scope === "user") return true;
  // With the one of the workspace alone, no answer tells whether a person's own would stand beside it or replace it.
  return !!forAll && change.stores?.scope === "user" && definitions[key]?.multiple !== true &&
    (gateway?.listSavedNangoConnections?.(key) ?? []).every((saved) => saved.scope !== "user");
}

/**
 * THE OWNERSHIP DECISION of every road that changes a connection (cinatra#5317).
 * The guard on the gateway's surface (`GATEWAY_MEMBER_RULES`,
 * extension-capabilities-registry) asks it before anything is sent to the
 * gateway, stored or changed. It returns, or throws `ConnectionKeyOwnershipError`:
 *   - the key has exactly one owner now, read from the install records, and a
 *     connector that calls is that owner;
 *   - the one connection of an installation is changed by a manager of that connector only, whatever
 *     scope the road names;
 *   - every connection the road touches is recorded for that owner. That includes
 *     the saved ones a new connection would replace: the connection of an
 *     archived connector stays as it is until that connector is back.
 * A connection without an identity row counts as the owner's. The host's own key
 * and an integration no connection key stands for (external MCP servers, registry
 * credentials) keep the rule they have.
 */
export async function requireConnectionKeyOwner(
  change: ConnectionChange,
  gateway: GatewayReadings | null,
  callerPackage?: string,
): Promise<void> {
  // Whether the key holds one for all, and which saved ones a new connection would replace, come from one reading of
  // what is stored now: another process can save one meanwhile, or have saved one since this process read them.
  return withOneConnectorConfigReading(() => decideConnectionKeyOwner(change, gateway, callerPackage));
}

async function decideConnectionKeyOwner(change: ConnectionChange, gateway: GatewayReadings | null, callerPackage?: string): Promise<void> {
  const keys = new Set(change.connectorKey ? [change.connectorKey] : []);
  if (change.providerConfigKey) {
    for (const [key, value] of Object.entries(gateway?.providerConfigKeys ?? {})) {
      if (value === change.providerConfigKey) keys.add(key);
    }
  }
  // The host's own key keeps its rule.
  keys.delete("externalMcp");
  if (keys.size === 0) return;
  const { readConnectionIdentity, mayManageConnector } = ownershipReaders();
  for (const key of keys) {
    const [owner, ...others] = await readConnectionKeyDeclarers(key);
    if (owner === undefined) {
      throw new ConnectionKeyOwnershipError(
        `No installed connector owns the connection key "${key}". Install or restore its connector, then try again.`,
      );
    }
    if (others.length > 0) {
      throw new ConnectionKeyOwnershipError(
        `More than one installed connector declares the connection key "${key}". An admin must archive all but ` +
          `one of them before a connection can be changed.`,
      );
    }
    if (callerPackage !== undefined && callerPackage !== owner) {
      throw new ConnectionKeyOwnershipError(`The connector ${callerPackage} does not own the connection key "${key}".`);
    }
    if (holdsOneForAll(gateway, key, change) && !change.fromProvider && !(await mayManageConnector?.(owner))) {
      throw new ConnectionKeyOwnershipError(
        `The "${key}" connection serves the whole installation, so only an admin can change it.`,
      );
    }
    const touched = new Set((change.connectionIds ?? []).filter((id): id is string => !!id));
    const { stores } = change;
    if (stores) {
      for (const saved of gateway?.listSavedNangoConnections?.(key) ?? []) {
        const samePerson = stores.scope === "user" && saved.scope === "user" && saved.userId === stores.userId;
        if (!stores.multiple || samePerson) touched.add(saved.connectionId);
      }
    }
    for (const connectionId of touched) {
      const row = await readConnectionIdentity(key, connectionId);
      if (row && row.connectorPackageId !== owner) {
        throw new ConnectionKeyOwnershipError(
          `A saved "${key}" connection belongs to another connector that is not in use now. An admin can restore ` +
            `that connector and disconnect it there; until then it stays as it is.`,
        );
      }
    }
  }
}
// ---------------------------------------------------------------------------
// cinatra#5317 — WHO MAY CHANGE A CONNECTION. Every road by which a connection
// comes into being, is replaced, re-pointed or deleted ends at a member of the
// connection gateway's surface. The surface is guarded where it enters this
// registry, so no caller (a route, a server action, a connector, a dev setup
// hook, a background job) ever holds an unguarded one. Before a member changes
// anything, ONE decision (`requireConnectionKeyOwner`, below)
// reads who owns the connection key and whose connection is touched. The decision
// waits, so the member's arguments are copied before it (`copyArguments`): what is
// called is what was asked about, whatever the caller does with its objects meanwhile.
//
// `GATEWAY_MEMBER_RULES` names every member of the surface. A member the contract
// gains without a rule here does not compile; a member the contract does not name
// is refused when it is called. Co-located here (as the job workers below are) so
// that no new route-reachable module is added.
// ---------------------------------------------------------------------------

type GatewayMember = {
  [K in keyof NangoSystemSurface]-?: NonNullable<NangoSystemSurface[K]> extends (...args: never[]) => unknown
    ? K
    : never;
}[keyof NangoSystemSurface];
/** Members the gateway has beyond the typed contract. */
type StructuralGatewayMember = "getNangoSettingsEnvManaged" | "deleteNangoConnectionStrict";

type GuardedCall = {
  gateway: NangoSystemSurface;
  args: unknown[];
  /** The ownership decision; throws `ConnectionKeyOwnershipError` when it refuses. */
  decide: (change: ConnectionChange) => Promise<void>;
  proceed: () => Promise<unknown>;
};
type GatewayMemberRule =
  /** Reads, or changes no connection: the gateway's own address and secret, a page's settings. */
  | "no-connection-change"
  | ((call: GuardedCall) => Promise<unknown>);

type ScopeFields = { scope?: "app" | "user"; userId?: string };

/** What saving a connection under this key replaces: a key that holds one connection at a time replaces them all. */
const storedUnder = (gateway: NangoSystemSurface, connectorKey: string, scope: ScopeFields | undefined) => ({
  multiple: gateway.connectorDefinitions?.[connectorKey]?.multiple ?? false,
  scope: scope?.scope ?? "app",
  userId: scope?.userId,
});

/** A route member answers a refusal as the page's own error (409 with the reason); any other fault stays a fault. */
async function refusedAsConflict(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ConnectionKeyOwnershipError) return { status: 409, body: { error: err.message } };
    throw err;
  }
}

async function jsonBody(request: unknown): Promise<Record<string, unknown>> {
  const body: unknown = await (request as Request).clone().json().catch(() => null);
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}
const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** The connection a saved record names: a text that is not empty. Anything else names none. */
export const savedConnectionId = (record: unknown): string | undefined =>
  text((record as { connectionId?: unknown } | null | undefined)?.connectionId);

/**
 * What the contract declares at one place of a call: an entry for its type, with "?" where it can be left out.
 * `oneOf` names every text that is allowed there; such a text can always be left out. A type of the contract
 * without an entry here does not compile, nor does one that allows null, or a request that can be left out.
 */
type Entry<T, V = NonNullable<T>> =
  null extends T ? never
  : [V] extends [string] ? (string extends V ? Leavable<T, "text"> : undefined extends T ? { oneOf: { [K in V]: true } } : never)
  : [V] extends [boolean] ? Leavable<T, "yes or no">
  : [V] extends [Request] ? (undefined extends T ? never : "request" | "as given")
  : string extends keyof V ? Leavable<T, [V[string]] extends [string] ? "texts" : "json">
  : { canBeLeftOut: undefined extends T ? true : false; fields: { [K in keyof V]-?: Entry<V[K]> } };
type Leavable<T, Name extends string> = undefined extends T ? `${Name}?` : Name;
type Entries<M> = M extends (...args: infer A) => unknown ? { [N in keyof A]-?: Entry<A[N]> } : never;

/** The members that change a connection: those with a rule of their own. */
type ChangingMember = {
  [M in keyof typeof GATEWAY_MEMBER_RULES]: (typeof GATEWAY_MEMBER_RULES)[M] extends "no-connection-change" ? never : M;
}[keyof typeof GATEWAY_MEMBER_RULES];

const SCOPE = { scope: { oneOf: { app: true, user: true } }, userId: "text?" } as const satisfies Entries<NangoSystemSurface["clearNangoConnectionRecords"]>[1]["fields"];

/**
 * Every argument of each member that changes a connection, as the contract declares it, down to the last field.
 * A member, an argument or a field that the contract gains or changes does not compile until it stands here so.
 */
const ARGUMENTS: {
  [M in ChangingMember]: Entries<M extends GatewayMember ? NonNullable<NangoSystemSurface[M]> : NangoSystemSurface["deleteNangoConnection"]>;
} = {
  saveNangoConnectionRecord: [
    "text",
    { canBeLeftOut: false, fields: {
      ...SCOPE, connectionId: "text", providerConfigKey: "text", connectedAt: "text?",
      displayName: "text?", email: "text?", authMode: "text?", metadata: "json?",
    } },
    { canBeLeftOut: true, fields: { ...SCOPE, multiple: "yes or no?" } },
  ],
  removeNangoConnectionRecord: ["text", "text", { canBeLeftOut: true, fields: SCOPE }],
  clearNangoConnectionRecords: ["text", { canBeLeftOut: true, fields: SCOPE }],
  deleteNangoConnection: ["text", "text"],
  deleteNangoConnectionStrict: ["text", "text"],
  importNangoConnection: [{ canBeLeftOut: false, fields: {
    connectorKey: "text?", providerConfigKey: "text", connectionId: "text", credentials: "json", metadata: "json?", connectionConfig: "json?",
    endUser: { canBeLeftOut: true, fields: { id: "text", email: "text?", display_name: "text?" } },
    tags: "texts?",
  } }],
  createNangoConnectSession: [{ canBeLeftOut: false, fields: {
    ...SCOPE, connectorKey: "text", reconnectConnectionId: "text?", userEmail: "text?", userDisplayName: "text?",
  } }],
  handleNangoConnectSessionRequest: ["request", { canBeLeftOut: true, fields: { userId: "text?", userEmail: "text?", userDisplayName: "text?" } }],
  handleNangoConnectionSaveRequest: ["request", { canBeLeftOut: true, fields: { userId: "text?" } }],
  // Not copied yet: the next step of cinatra#7378.
  handleNangoWebhookRequest: ["as given"],
};
type AnyEntry = "text" | "text?" | "a text of any length" | "yes or no" | "yes or no?" | "json" | "json?" | "texts" | "texts?" | "request" | "as given"
  | { oneOf: Record<string, true> } | { canBeLeftOut: boolean; fields: Record<string, AnyEntry> };

const nested = (name: string, what: string) => `${name} in ${what[0].toLowerCase()}${what.slice(1)}`;
/**
 * An object literal, or one that JSON gave, with values only: nothing inherited, hidden or computed, which one reader
 * of the object sees and another one misses.
 */
function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: object | null = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  return Reflect.ownKeys(value).every((name) => {
    const field = Object.getOwnPropertyDescriptor(value, name);
    return typeof name === "string" && field?.enumerable === true && "value" in field;
  });
}

/**
 * A copy of `value`, which must be what `entry` says. The gateway makes a text of what it gets, and the decision
 * reads a text only: anything else would reach the gateway as a key or a connection that nobody was asked about.
 * What can be left out and is `null` counts as left out.
 */
function copyOf(value: unknown, entry: AnyEntry, what: string): unknown {
  const must = (is: boolean, be: string) => {
    if (!is) throw new TypeError(`${what} must be ${be}.`);
  };
  if (entry === "as given") return value;
  const canBeLeftOut = typeof entry === "string" ? entry.endsWith("?") : "oneOf" in entry || entry.canBeLeftOut;
  if (canBeLeftOut && (value === undefined || value === null)) return undefined;
  if (typeof entry === "object") {
    if ("fields" in entry) {
      must(isPlainObject(value), "a plain object");
      return copyFields(value as object, entry.fields, what);
    }
    must(typeof value === "string" && Object.hasOwn(entry.oneOf, value), Object.keys(entry.oneOf).map((one) => `"${one}"`).join(" or "));
    return value;
  }
  if (entry === "request") {
    must(value instanceof Request, "a request");
    return copyRequest(value as Request);
  }
  if (entry === "text" || entry === "text?" || entry === "a text of any length") {
    must(typeof value === "string", "a text");
    must(value !== "" || entry !== "text", "a text that is not empty");
    return value;
  }
  if (entry === "yes or no" || entry === "yes or no?") {
    must(typeof value === "boolean", "true or false");
    return value;
  }
  if (entry === "texts" || entry === "texts?") {
    must(isPlainObject(value), "a plain object");
    // A name without a value is left out, as in JSON.
    const texts = Object.entries(value as object).filter(([, inside]) => inside !== undefined);
    return Object.fromEntries(texts.map(([name, inside]) => [name, copyOf(inside, "a text of any length", nested(name, what))]));
  }
  // As the gateway sends and stores it: as JSON.
  const copy: unknown = isPlainObject(value) ? JSON.parse(JSON.stringify(value) ?? "null") : null;
  must(isPlainObject(copy), "a plain object");
  return copy;
}

/**
 * The declared fields of `given`, in the caller's order. A field without a value stays out: spread
 * over a default it would hide it from the gateway, and not from whoever asks for the field.
 */
function copyFields(given: object, fields: Record<string, AnyEntry>, what: string): Record<string, unknown> {
  const own = new Map(Object.entries(given).filter(([name]) => Object.hasOwn(fields, name)));
  for (const name of Object.keys(fields)) {
    const copy = copyOf(own.get(name), fields[name], nested(name, what));
    if (copy === undefined) own.delete(name);
    else own.set(name, copy);
  }
  return Object.fromEntries(own);
}

/** A POST request with the headers that `given` has now and its body, whose reading starts now: the caller's own is read once. */
function copyRequest(given: Request): Request {
  const read = given.arrayBuffer();
  const body = new ReadableStream({
    async start(controller) {
      // Bytes of its own: the caller can still have the buffer.
      controller.enqueue(new Uint8Array(await read).slice());
      controller.close();
    },
  });
  return new Request(given.url, { method: "POST", headers: given.headers, body, duplex: "half" } as RequestInit);
}

/**
 * The arguments of a member that changes a connection, copied before anything waits. Whoever saves a
 * connection and then registers who may use it takes this copy for both.
 */
export function copyArguments(member: ChangingMember, given: readonly unknown[]): unknown[] {
  const entries: readonly AnyEntry[] = ARGUMENTS[member];
  if (given.length > entries.length) throw new TypeError(`${member} takes no argument ${entries.length + 1}.`);
  return entries.map((entry, at) => copyOf(given[at], entry, `Argument ${at + 1} of ${member}`)).slice(0, given.length);
}

const deletesOne: GatewayMemberRule = async ({ args, decide, proceed }) => {
  await decide({ providerConfigKey: text(args[0]), connectionIds: [text(args[1])] });
  return proceed();
};

const GATEWAY_MEMBER_RULES = {
  listNangoConnectionAddresses: "no-connection-change",
  readNangoOAuthClientConfigurationPresence: "no-connection-change",
  isNangoConfigured: "no-connection-change",
  getNangoStatus: "no-connection-change",
  getNangoFrontendConfig: "no-connection-change",
  getNangoSettings: "no-connection-change",
  getNangoSettingsEnvManaged: "no-connection-change",
  getNangoOAuthCallbackUrl: "no-connection-change",
  listSavedNangoConnections: "no-connection-change",
  getPrimarySavedNangoConnection: "no-connection-change",
  getPrimarySavedNangoConnections: "no-connection-change",
  getNangoConnection: "no-connection-change",
  getNangoCredentials: "no-connection-change",
  getNangoOAuth2IntegrationCredentials: "no-connection-change",
  buildBearerAuthHeaderFromNango: "no-connection-change",
  // The gateway's own address and secret key (the Secrets page); admin-gated by the gateway.
  saveNangoConnectionAction: "no-connection-change",
  // An integration holds the provider's client settings, no connection. The
  // gateway recreates one only while no connection of its key is saved.
  ensureNangoIntegration: "no-connection-change",
  ensureNangoConnectorIntegration: "no-connection-change",

  saveNangoConnectionRecord: async ({ gateway, args, decide, proceed }) => {
    const [connectorKey, record, options] = args as Parameters<NangoSystemSurface["saveNangoConnectionRecord"]>;
    await decide({
      connectorKey,
      providerConfigKey: record.providerConfigKey,
      connectionIds: [record.connectionId],
      stores: {
        // A key that holds one connection holds one, whatever the caller says.
        multiple: options?.multiple === true && gateway.connectorDefinitions?.[connectorKey]?.multiple === true,
        // As the gateway stores it: the record's own fields win, and the options name a person only for their own scope.
        scope: record.scope ?? options?.scope ?? "app",
        userId: record.userId ?? (options?.scope === "user" ? options.userId : undefined),
      },
    });
    return proceed();
  },
  removeNangoConnectionRecord: async ({ args, decide, proceed }) => {
    await decide({ connectorKey: text(args[0]), connectionIds: [text(args[1])] });
    return proceed();
  },
  // Only the connections that the decision was asked about are removed. One that was saved meanwhile stays, also under
  // the id of another person's connection that it replaced. This relies on the gateway: it reads the list and writes it
  // without a wait in between.
  clearNangoConnectionRecords: async ({ gateway, args, decide, proceed }) => {
    const [connectorKey, options] = args as Parameters<NangoSystemSurface["clearNangoConnectionRecords"]>;
    const saved = () => gateway.listSavedNangoConnections(connectorKey, options).map(({ connectionId, scope, userId }) =>
      ({ connectionId, owner: scope === "user" ? { scope, userId } : { scope: "app" as const, userId: undefined } }));
    type Saved = ReturnType<typeof saved>[number];
    const isIn = (list: Saved[], one: Saved) => list.some(({ connectionId, owner }) =>
      connectionId === one.connectionId && owner.scope === one.owner.scope && owner.userId === one.owner.userId);
    const askedAbout = saved();
    await decide({ connectorKey, connectionIds: askedAbout.map(({ connectionId }) => connectionId) });
    if (saved().every((one) => isIn(askedAbout, one))) return proceed();
    // Read again before each: a removal waits too.
    for (const one of askedAbout) {
      if (isIn(saved(), one)) await gateway.removeNangoConnectionRecord(connectorKey, one.connectionId, one.owner);
    }
  },
  deleteNangoConnection: deletesOne,
  deleteNangoConnectionStrict: deletesOne,
  importNangoConnection: async ({ gateway, args, decide, proceed }) => {
    const [input] = args as Parameters<NangoSystemSurface["importNangoConnection"]>;
    await decide({
      connectorKey: input?.connectorKey,
      providerConfigKey: input?.providerConfigKey,
      connectionIds: [input?.connectionId],
      ...(input?.connectorKey ? { stores: storedUnder(gateway, input.connectorKey, undefined) } : {}),
    });
    return proceed();
  },
  createNangoConnectSession: async ({ gateway, args, decide, proceed }) => {
    const [input] = args as Parameters<NangoSystemSurface["createNangoConnectSession"]>;
    await decide({
      connectorKey: input.connectorKey,
      connectionIds: [input.reconnectConnectionId],
      stores: storedUnder(gateway, input.connectorKey, input),
    });
    return proceed();
  },
  handleNangoConnectSessionRequest: ({ gateway, args, decide, proceed }) =>
    refusedAsConflict(async () => {
      const [request, options] = args as Parameters<NangoSystemSurface["handleNangoConnectSessionRequest"]>;
      const body = await jsonBody(request);
      const connectorKey = text(body.connectorKey);
      // Without a key the gateway refuses the request itself.
      if (connectorKey) {
        await decide({
          connectorKey,
          connectionIds: [text(body.reconnectConnectionId)],
          stores: storedUnder(gateway, connectorKey, {
            scope: body.scope === "user" ? "user" : "app",
            userId: options?.userId,
          }),
        });
      }
      return proceed();
    }),
  handleNangoConnectionSaveRequest: ({ gateway, args, decide, proceed }) =>
    refusedAsConflict(async () => {
      const [request, options] = args as Parameters<NangoSystemSurface["handleNangoConnectionSaveRequest"]>;
      const body = await jsonBody(request);
      const connectorKey = text(body.connectorKey);
      if (connectorKey) {
        await decide({
          connectorKey,
          providerConfigKey: text(body.providerConfigKey),
          connectionIds: [text(body.connectionId)],
          stores: storedUnder(gateway, connectorKey, {
            scope: body.scope === "user" ? "user" : "app",
            userId: options?.userId,
          }),
        });
      }
      return proceed();
    }),
  // The provider's callback. It saves again only a connection that is saved
  // already, so only such a connection is judged. The caller is not
  // authenticated before the gateway has read the signature, so a refusal
  // answers as an unsigned request does; the reason goes to the log.
  handleNangoWebhookRequest: async ({ gateway, args, decide, proceed }) => {
    const body = await jsonBody(args[0]);
    const providerConfigKey = text(body.providerConfigKey);
    const connectionId = text(body.connectionId);
    const connectorKey = Object.entries(gateway.providerConfigKeys).find(([, value]) => value === providerConfigKey)?.[0];
    const saved = connectorKey
      ? gateway.listSavedNangoConnections(connectorKey).find((c) => c.connectionId === connectionId)
      : undefined;
    if (connectorKey && saved) {
      try {
        await decide({ connectorKey, connectionIds: [connectionId], stores: storedUnder(gateway, connectorKey, saved), fromProvider: true });
      } catch (err) {
        if (!(err instanceof ConnectionKeyOwnershipError)) throw err;
        console.warn("[connection-gateway] a provider callback was refused:", err.message);
        return { status: 401, body: { error: "Invalid webhook signature." } };
      }
    }
    return proceed();
  },
} satisfies Record<GatewayMember | StructuralGatewayMember, GatewayMemberRule>;

const unguardedGateways = new WeakMap<object, object>();

/** The connection gate as one connector sees it: the host names that connector to it. */
function callerBoundConnectionGate(impl: unknown, callerPackage: string): unknown {
  if (typeof impl !== "object" || impl === null) return impl;
  const ask = (impl as { withConnectionForCurrentCall?: unknown }).withConnectionForCurrentCall;
  if (typeof ask !== "function") return impl;
  return {
    ...impl,
    // Two values are taken from the caller; the third is always the host's.
    withConnectionForCurrentCall: (input: unknown, read: unknown) => ask(input, read, callerPackage),
  };
}

/** The gateway surface with the ownership decision in front of every member that changes a connection. */
function ownershipGuardedGateway(impl: unknown, callerPackage?: string): unknown {
  if (typeof impl !== "object" || impl === null) return impl;
  const target = unguardedGateways.get(impl) ?? impl;
  const gateway = target as NangoSystemSurface;
  // One stable function per member, so a caller may compare or memoize it.
  const members = new Map<string, { value: unknown; member: unknown }>();
  const guard = (name: string, value: (...args: unknown[]) => unknown): unknown => {
    if (!Object.hasOwn(GATEWAY_MEMBER_RULES, name)) {
      return () => {
        throw new Error(
          `The connection gateway member "${name}" has no ownership rule in GATEWAY_MEMBER_RULES, so it cannot be called.`,
        );
      };
    }
    const rule: GatewayMemberRule = GATEWAY_MEMBER_RULES[name as keyof typeof GATEWAY_MEMBER_RULES];
    if (rule === "no-connection-change") return value.bind(target);
    return async (...given: unknown[]) => {
      const args = copyArguments(name as ChangingMember, given);
      return rule({
        gateway,
        args,
        decide: async (change) => {
          await requireConnectionKeyOwner(change, gateway, callerPackage);
        },
        proceed: async () => value.apply(target, args),
      });
    };
  };
  const guarded = new Proxy(target, {
    get: (raw, prop) => {
      const value: unknown = Reflect.get(raw, prop, raw);
      if (typeof prop === "symbol" || typeof value !== "function") return value;
      const known = members.get(prop);
      if (known?.value === value) return known.member;
      const member = guard(prop, value as (...args: unknown[]) => unknown);
      members.set(prop, { value, member });
      return member;
    },
  });
  unguardedGateways.set(guarded, target);
  return guarded;
}

/**
 * One save handler for each connection key (cinatra#7378). A save asks every
 * registered handler and takes each yes, so a handler is asked only for a key
 * that its own package alone declares. A second handler of a key takes no part
 * in the save, and neither does one of core's own: core declares no key. The
 * caller never gets the object itself: what it has under `materialize` is read
 * once, after the key's owner is known. Without a function there it takes no part.
 * The question and the call read one copy of the declared fields, taken before the
 * first wait: a caller that changes its object meanwhile changes neither the key
 * nor the connection.
 */
function saveHandlerOfOwnKeys(packageName: string | undefined, impl: unknown): NangoConnectionMaterializer {
  return {
    async materialize(given) {
      // By name, so that a field which a class inherits or computes is read too, once.
      const { connectorKey, providerConfigKey, connectionId, siteUrl, scope, userId } = given;
      const input = Object.freeze({ connectorKey, providerConfigKey, connectionId, siteUrl, scope, userId });
      const [owner, ...others] = await readConnectionKeyDeclarers(input.connectorKey);
      if (owner !== undefined && owner === packageName && others.length === 0) {
        const materialize = (impl as Partial<NangoConnectionMaterializer> | null | undefined)?.materialize;
        return typeof materialize === "function" ? materialize.call(impl, input) : { handled: false };
      }
      console.info(
        "[connection-save] the save handler of %s was not asked for the connection key %s: %s.",
        packageName,
        JSON.stringify(input.connectorKey),
        owner === undefined ? "no installed connector declares it" : `it is declared by ${[owner, ...others].join(" and ")}`,
      );
      return { handled: false };
    },
  };
}

/**
 * A service of the host whose answer depends on the connector that asks holds the
 * function under this key: it gets the package and answers with the members for it.
 */
export const FOR_CALLING_CONNECTOR = Symbol.for("@cinatra-ai/host:for-calling-connector/v1");

/** The registry of outside servers for one connector. The package is the host's word; the connector never sees the function. */
function serversForCaller(impl: unknown, callerPackage: string, givenCall: unknown): unknown {
  const bind = (impl as Record<symbol, unknown> | null)?.[FOR_CALLING_CONNECTOR];
  if (typeof bind !== "function") return impl;
  return { ...(impl as object), ...bind(callerPackage, givenCall), [FOR_CALLING_CONNECTOR]: undefined };
}

/**
 * The providers as the package that resolved them may use them: through the
 * connection gateway a connector changes only connections of a key it owns, and
 * a save handler answers only for the keys that its own package alone declares.
 * The registry of outside servers answers for the connections of its own package.
 * Every other capability passes unchanged.
 *
 * `givenCall`: the person and the organization, from a host road that has no
 * trusted context of its own (the development set-up at a boot).
 */
export function providersForCaller<P extends { packageName?: string; impl: unknown }>(
  capability: string,
  providers: readonly P[],
  callerPackage: string,
  givenCall?: { userId: string | null; organizationId: string | null },
): P[] {
  if (capability === HOST_CONNECTOR_SERVICE_CAPABILITIES.externalMcpRegistry) {
    return providers.map((p) => ({ ...p, impl: serversForCaller(p.impl, callerPackage, givenCall) }));
  }
  if (capability === NANGO_CONNECTION_MATERIALIZER_CAPABILITY) {
    return providers.map((p) => ({ ...p, impl: saveHandlerOfOwnKeys(p.packageName, p.impl) }));
  }
  if (capability === HOST_CONNECTOR_SERVICE_CAPABILITIES.instanceConnectionGate) {
    return providers.map((p) => ({ ...p, impl: callerBoundConnectionGate(p.impl, callerPackage) }));
  }
  if (capability !== NANGO_SYSTEM_CAPABILITY) return [...providers];
  return providers.map((p) => ({ ...p, impl: ownershipGuardedGateway(p.impl, callerPackage) }));
}
/**
 * Remove every provider a package registered, across all capabilities. The host
 * wires this into the extension capability-teardown hook
 * (`src/lib/extensions.ts`), which the purge saga fires after the DB delete
 * commits — so a removed extension leaves no stale provider.
 */
export function invalidateProvidersForPackage(packageName: string): void {
  retireLoadedExtensionIdentitiesForPackage(packageName);
  for (const byPackage of registry.values()) {
    byPackage.delete(packageName);
  }
  // cinatra#5115: the package's adapter is gone, so is its activated declaration.
  clearActivatedLlmProviderDeclarationForPackage(packageName);
}

/** Whether a package has ANY registered capability provider (across all
 *  capabilities). Used by the capability-teardown hook to include a provider-only
 *  package in the control-plane generation bump guard — capability providers are
 *  in the operator snapshot, so their removal IS an observable control-plane change
 *  (the invalidate is a void delete with no count of its own). */
export function hasCapabilityProvidersForPackage(packageName: string): boolean {
  for (const byPackage of registry.values()) {
    if (byPackage.has(packageName)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// cinatra#5075 — extension job workers (`ctx.jobs.registerWorker`), keyed by the
// full namespaced job name `<package name>/<local name>`. Co-located here (as the
// signed-activated marker and the serving record are) so no new route-reachable
// module is added. Held on a `Symbol.for` globalThis slot: the job dispatcher
// (`background-jobs.ts`) reads it structurally, never importing this module.
// A re-activation replaces a package's entries; the capability teardown removes
// them.
// ---------------------------------------------------------------------------

export const EXTENSION_JOB_WORKERS_KEY = Symbol.for("@cinatra-ai/host:extension-job-workers");

export type ExtensionJobWorker = {
  readonly packageName: string;
  readonly handler: (payload: unknown) => Promise<void>;
};

function extensionJobWorkers(): Map<string, ExtensionJobWorker> {
  const holder = globalThis as unknown as Record<symbol, Map<string, ExtensionJobWorker> | undefined>;
  return (holder[EXTENSION_JOB_WORKERS_KEY] ??= new Map<string, ExtensionJobWorker>());
}

export function registerExtensionJobWorker(fullJobName: string, worker: ExtensionJobWorker): void {
  extensionJobWorkers().set(fullJobName, worker);
}

/** Remove every job worker a package registered; returns the removed job names. */
export function invalidateJobWorkersForPackage(packageName: string): string[] {
  const workers = extensionJobWorkers();
  const removed: string[] = [];
  for (const [name, worker] of workers) {
    if (worker.packageName === packageName) {
      workers.delete(name);
      removed.push(name);
    }
  }
  return removed;
}

/**
 * A read-only diagnostic snapshot of the registered providers (capability id +
 * owning packageName only — never the opaque `impl`). For the operator
 * control-plane endpoint; exposes WHAT is live, not the implementations.
 */
export function snapshotCapabilityProviders(): { capability: string; packageName: string }[] {
  const out: { capability: string; packageName: string }[] = [];
  for (const [capability, byPackage] of registry) {
    for (const packageName of byPackage.keys()) {
      out.push({ capability, packageName });
    }
  }
  return out;
}

/** Test/teardown helper — clears all providers AND the co-located
 * signed-activated markers and serving records below, so a "reset this registry
 * module" in a test leaves NO residual state (a stale signed marker outliving a
 * provider reset could otherwise bleed the fail-closed trust signal across
 * tests). Use `__resetSignedTrustedRegistry()` / `__resetServingRecords()` for a
 * targeted reset. */
export function __resetCapabilityRegistry(): void {
  registry.clear();
  signedTrustedRegistry.clear();
  servingRecords.clear();
  loadedIdentities.current.clear();
  loadedIdentities.latest.clear();
  loadedIdentities.bundled.clear();
  loadedIdentities.bundledClosed.clear();
  loadedIdentities.bundledStarted.clear();
}

// ---------------------------------------------------------------------------
// Signed-activated package registry (engineering#534 S1)
// ---------------------------------------------------------------------------
//
// Per-process record of the runtime-installed packages that reached
// `trusted-signed` AND SUCCESSFULLY ACTIVATED (registered/bootstrapped) in this
// process. Co-located HERE — rather than in a standalone module — because its
// lifecycle is lockstep-coupled to the capability providers above (it is cleared
// in the SAME `teardownExtensionCapabilities` chokepoint that invalidates a
// package's providers) and because a standalone module would add a net-new
// route-reachable first-party module to the baselined dev-perf route-graph
// (this registry is already in every relevant graph). Its own namespaced
// `Symbol.for(...)` singleton keeps it independent of the provider Map.
//
// WHY IT EXISTS. The widget-auth owner resolver (`widget-auth-provider.ts`)
// must, for a MARKETPLACE-installed connector, confirm the runtime owner
// currently classifies `trusted-signed` before it may own a credential store —
// a `trusted-bootstrap`/`untrusted` package can never own one (the same bar the
// install pipeline enforces for the auto-approve of a capability-ownership
// grant). The two consuming surfaces (`/api/connect/token`,
// `/api/webhooks/wordpress`) are UNAUTHENTICATED, server-to-server, and carry NO
// actor/org context, so the actor-scoped runtime trust gate cannot serve them.
// The only authoritative `trusted-signed` verdict for a runtime-installed
// package is produced by the `runtime-package-loader` at activation; this
// registry PUBLISHES that verdict for actor-free request-time lookup.
//
// TRUST CONTRACT (codex-converged, engineering#534 S1):
//   - A package is marked ONLY after the loader SUCCESSFULLY activated it
//     (registered/bootstrapped, no failed result) with a `trusted-signed`
//     verdict. The loader's pre-activation `signedTrustedNames` alone is NOT
//     sufficient: a package can classify signed then FAIL at bootstrap, so
//     publishing before final activation success would let a partially-failed
//     provider satisfy this credential-store trust boundary.
//   - The marker is CLEARED in the SAME teardown chokepoint that removes a
//     package's capability providers, so an archived/uninstalled/re-activated
//     package's stale signed marker never outlives its live providers.
//   - Reads FAIL CLOSED: an unmarked package is NOT trusted-signed (false), so a
//     missing/lost marker denies ownership rather than granting it.
//
// IDENTITY BASIS. mark / clear / isPackageSignedActivated key on the raw
// `packageName` string — the SAME host-injected canonical package name the
// provider Map above is keyed by (the loader's activation-result packageName, the
// teardown chokepoint's packageName, and the grant row's package_name all derive
// from that one materialized-manifest identity). Consistency across the three
// call-sites is what makes the fail-closed check exact; a divergent normalization
// at any site would fail closed on read or leave a stale marker on clear.

const SIGNED_TRUSTED_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/host:extension-signed-trusted-registry/v1",
);
type SignedTrustedRegistryHolder = {
  [SIGNED_TRUSTED_REGISTRY_KEY]?: Set<string>;
};
const _signedHolder = globalThis as unknown as SignedTrustedRegistryHolder;
const signedTrustedRegistry: Set<string> =
  _signedHolder[SIGNED_TRUSTED_REGISTRY_KEY] ??
  (_signedHolder[SIGNED_TRUSTED_REGISTRY_KEY] = new Set<string>());

/**
 * Mark a package as having SUCCESSFULLY activated at the `trusted-signed` tier.
 * Called by the runtime-package-loader ONLY for a package whose activation
 * succeeded (registered/bootstrapped, no failure) and whose trust verdict was
 * `trusted-signed` — never from the pre-activation classification alone.
 */
export function markPackageSignedActivated(packageName: string): void {
  if (packageName) signedTrustedRegistry.add(packageName);
}

/**
 * Clear a package's signed-activated marker. Wired into the capability-teardown
 * chokepoint (`teardownExtensionCapabilities`), so it fires on every retire path
 * (archive / uninstall / force-delete / purge) and the defensive pre-reactivate
 * teardown — keeping the marker's lifecycle identical to the capability
 * providers it guards.
 */
export function clearPackageSignedActivated(packageName: string): void {
  signedTrustedRegistry.delete(packageName);
}

/**
 * Whether a package is CURRENTLY a successfully-activated `trusted-signed`
 * runtime package. Fail-closed: an unmarked package returns false. The widget-
 * auth owner resolver's runtime arm requires this before a marketplace-installed
 * connector may own the credential store.
 */
export function isPackageSignedActivated(packageName: string): boolean {
  return signedTrustedRegistry.has(packageName);
}

/** Test/teardown helper — clears every signed-activated marker. */
export function __resetSignedTrustedRegistry(): void {
  signedTrustedRegistry.clear();
}

// ---------------------------------------------------------------------------
// SERVING-PROVENANCE RECORD (cinatra#2762)
// ---------------------------------------------------------------------------
//
// WHICH IMPLEMENTATION OF A PACKAGE IS ACTUALLY IN SERVICE, and at which
// version.
//
// THE DEFECT IT EXISTS FOR. A package can hold a live marketplace install row
// that never registered — the bytes are materialized and the canonical row says
// `active`, but activation was refused (an untrusted registry, a missing signing
// key, a module that threw) and the implementation bundled in the image is what
// serves every request. #2762 is named for that state, and the product could not
// name it: the settings page read the version off the ROW and reported
// "Currently on version 0.1.5 — up to date" while 0.1.0 was serving, with
// Activate greyed "Already active".
//
// The row could not answer the question. `installed_extension.status` is the
// LIFECYCLE fact (has an operator archived it?), not the RUNTIME fact (did it
// register?), and nothing in the process recorded the difference: the provider
// Map above — like the MCP-tool, ctx.ui and object-type registries — is keyed by
// PACKAGE NAME and holds no provenance, so "is something serving this package?"
// was answerable and "WHAT is serving it?" was not. Boot reconciliation knew,
// but only within its own boot pass (`activatedThisBoot`), which no request-time
// surface can read.
//
// So each activation seam records what it put in service, right where it already
// knows the version: the StaticBundleLoader records the image's, the
// RuntimePackageLoader records the install's. The record is the PROVENANCE of
// the registrations that are live NOW.
//
// CO-LOCATED HERE for exactly the reason the signed-activated markers above are:
// its lifecycle is lockstep-coupled to those registrations (it is cleared in the
// SAME `teardownExtensionCapabilities` chokepoint), and a standalone module
// would add a net-new route-reachable first-party module to the baselined
// dev-perf route-graph — whose ceilings may only ever shrink. This registry is
// already in every relevant graph. Its own namespaced `Symbol.for(...)`
// singleton keeps it independent of the provider Map.
//
// IT IS DESCRIPTIVE, NEVER LOAD-BEARING — the one way it differs from the signed
// marker, which IS a trust boundary. Nothing gates, resolves, activates or
// refuses on this record; it exists so a surface can TELL AN OPERATOR what is
// happening. Every consumer must treat an absent record as UNKNOWN and say
// nothing rather than guess, because absence is a legitimate state: a
// metadata-only package registers no server module at all, a record written
// before a restart is gone, and a process that never ran a loader (a unit test,
// a build-time render) has nothing to report. Reporting "not in service" on
// absence would put a false alarm on every healthy skill and agent.
//
// CROSS-COMPILATION SINGLETON, as with every registry in this file: the loaders
// write at boot/activation (instrumentation compilation) and the settings
// surface reads at request time (RSC compilation).

/**
 * WHERE the implementation now serving a package came from.
 *
 * `bundled` — the copy that ships in the image, activated by the
 * StaticBundleLoader (at boot, or by the targeted reactivation seam a rollback
 * and the post-failure compensation use).
 * `install` — a materialized marketplace install, activated by the
 * RuntimePackageLoader (at boot, or by a targeted in-process activation).
 */
export type ServingOrigin = "bundled" | "install";

export type ServingRecord = {
  origin: ServingOrigin;
  /** The version that registered, or null when the seam could not name one. */
  version: string | null;
};

const SERVING_RECORD_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/host:extension-serving-record/v1",
);
type ServingRecordHolder = { [SERVING_RECORD_REGISTRY_KEY]?: Map<string, ServingRecord> };
const _servingHolder = globalThis as unknown as ServingRecordHolder;
const servingRecords: Map<string, ServingRecord> =
  _servingHolder[SERVING_RECORD_REGISTRY_KEY] ??
  (_servingHolder[SERVING_RECORD_REGISTRY_KEY] = new Map<string, ServingRecord>());

/**
 * Record that `origin`'s `version` of `packageName` is now in service.
 *
 * Called ONLY after a registration succeeded — the same bar
 * {@link markPackageSignedActivated} holds to, and for the same reason: a
 * package emits ONE result per phase, so a register-passes/bootstrap-throws
 * activation yields both a success and a failure, and recording on the success
 * alone would claim a half-activated version is serving.
 *
 * Idempotent and LAST-WRITE-WINS, which is the truth: at boot the bundled record
 * activates first and the install's activation then REPLACES it (the loader
 * tears the previous registrations down before it registers), so the last
 * successful writer is whoever owns the package's names right now. A REFUSED
 * install writes nothing, so the bundled record stands — which is precisely what
 * makes the #2762 state nameable.
 *
 * A blank / absent version is stored as `null` rather than `""`, so a consumer
 * cannot compare an empty string against a real version and call them different.
 */
export function recordServingImplementation(input: {
  packageName: string;
  origin: ServingOrigin;
  version?: string | null;
}): void {
  if (!input.packageName) return;
  const version =
    typeof input.version === "string" && input.version.length > 0 ? input.version : null;
  servingRecords.set(input.packageName, { origin: input.origin, version });
}

/**
 * What is serving `packageName` in THIS process, or null when nothing recorded
 * it. Null means UNKNOWN — never "nothing is serving it".
 */
export function readServingRecord(packageName: string): ServingRecord | null {
  return servingRecords.get(packageName) ?? null;
}

/**
 * Drop a package's serving record. Wired into the capability-teardown chokepoint
 * alongside {@link clearPackageSignedActivated}, so the record is cleared in
 * lockstep with the registrations it DESCRIBES and can never outlive them.
 * Returns whether a record was actually removed.
 */
export function clearServingRecordForPackage(packageName: string): boolean {
  return servingRecords.delete(packageName);
}

// THERE IS DELIBERATELY NO SECOND ACCESSOR (cinatra#2762 round-5 convergence).
// A `snapshotServingRecords()` lived here briefly, exported and used by nothing
// but its own test. It cost more than it was worth: the "nothing GATES on this
// record" enforcement is a source scan for the accessor names, so every extra
// exported way to reach the map is another way to read it that the scan has to
// know about — and an export nobody imports is not diagnostics, it is surface.
// {@link readServingRecord} is the whole read side. If a real diagnostic need
// appears, add the accessor AND add its name to that test's scanned set.

/** Test/teardown helper — clears every serving record. */
export function __resetServingRecords(): void {
  servingRecords.clear();
}

// ---------------------------------------------------------------------------
// Loaded extension identities (cinatra#3745)
// ---------------------------------------------------------------------------
//
// The identity of an extension version that the host's runtime loader really
// loaded: the package, its version, the canonical install row and the digest
// of the verified bytes, plus a generation the host assigns. Only the loader
// stamps one, from a trusted install anchor that carries an install id and a
// digest, for a record whose bytes were verified against that anchor. A legacy
// or dev load has no install id or digest, so it has no loaded identity.
//
// The copy of a package that is part of the image (cinatra#6880) has one of its
// own, kept apart from those below, and only while the package has had no
// runtime lifecycle event in this process (`closeBundledExtensionIdentity`).
//
// One identity is current per (package, version). Each stamp mints a new frozen
// object and replaces the current one. The loader stamps PENDING: the stamp
// retires the current identity at once, and its own becomes current only when
// the loader promotes it after the attempt fully activated (registration, and
// for a default version also bootstrap). Every retirement goes through
// `retireLoadedExtensionIdentity`: a failed attempt (registration or bootstrap)
// retires only the identity it stamped itself (never a newer one), a
// successful load without an install id or a digest retires the current one,
// and the capability teardown above retires every identity of the package. The check accepts only the exact
// object the loader minted, never a copy with equal fields. An outward run action checks
// its owner's identity here (`assertOutwardActionLoadedIdentity` in
// `@/lib/extension-host-context`). Co-located with the providers, because the
// same teardown clears both.

export type LoadedExtensionIdentity = Readonly<{
  packageName: string;
  version: string;
  installId: string;
  digest: string;
  generation: number;
}>;

const LOADED_IDENTITIES_KEY = Symbol.for("@cinatra-ai/host:loaded-extension-identities/v1");
type LoadedIdentityRegistry = {
  next: number;
  current: Map<string, LoadedExtensionIdentity>;
  /** The newest stamp per (package, version); only this one may be promoted. */
  latest: Map<string, LoadedExtensionIdentity>;
  minted: WeakSet<LoadedExtensionIdentity>;
  /** The current identity of each package's image copy (cinatra#6880). */
  bundled: Map<string, LoadedExtensionIdentity>;
  /** The packages whose image copy can have no identity any more in this process. */
  bundledClosed: Set<string>;
  /** The packages whose image copy started in this process and is not closed (cinatra#4518). */
  bundledStarted: Set<string>;
};
const loadedIdentityHolder = globalThis as unknown as {
  [LOADED_IDENTITIES_KEY]?: LoadedIdentityRegistry;
};
const loadedIdentities: LoadedIdentityRegistry = (loadedIdentityHolder[LOADED_IDENTITIES_KEY] ??= {
  next: 0,
  current: new Map<string, LoadedExtensionIdentity>(),
  latest: new Map<string, LoadedExtensionIdentity>(),
  minted: new WeakSet<LoadedExtensionIdentity>(),
  bundled: new Map<string, LoadedExtensionIdentity>(),
  bundledClosed: new Set<string>(),
  bundledStarted: new Set<string>(),
});
// A registry from an older module copy on the same global lacks the later fields.
loadedIdentities.latest ??= new Map<string, LoadedExtensionIdentity>();
loadedIdentities.bundled ??= new Map<string, LoadedExtensionIdentity>();
loadedIdentities.bundledClosed ??= new Set<string>();
loadedIdentities.bundledStarted ??= new Set<string>();

function loadedIdentityKey(packageName: string, version: string): string {
  return `${packageName}\u0000${version}`;
}

function loadedIdentityFieldValid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\u0000\r\n]/.test(value);
}

/**
 * Stamp the loaded identity of one verified install. Host loader only; a
 * provider or a tool never calls it. Throws `action_loaded_identity_invalid`
 * when a field is missing or malformed, so no identity exists without an
 * install id and a digest. With `pending`, the stamp retires the current
 * identity and its own is not current until `promoteLoadedExtensionIdentity`.
 */
export function recordLoadedExtensionIdentity(
  input: LoadedIdentityInput,
  opts: { pending?: boolean } = {},
): LoadedExtensionIdentity {
  const identity = mintLoadedExtensionIdentity(input);
  const { packageName, version } = identity;
  const key = loadedIdentityKey(packageName, version);
  if (opts.pending) {
    retireLoadedExtensionIdentity(packageName, version);
  } else {
    loadedIdentities.current.set(key, identity);
  }
  loadedIdentities.latest.set(key, identity);
  return identity;
}

type LoadedIdentityInput = { packageName: unknown; version: unknown; installId: unknown; digest: unknown };

/** A new frozen identity, current nowhere yet. Host loaders only. Throws
 * `action_loaded_identity_invalid` when a field is missing or malformed. */
export function mintLoadedExtensionIdentity(input: LoadedIdentityInput): LoadedExtensionIdentity {
  const { packageName, version, installId, digest } = input;
  if (
    !loadedIdentityFieldValid(packageName) ||
    !loadedIdentityFieldValid(version) ||
    !loadedIdentityFieldValid(installId) ||
    !loadedIdentityFieldValid(digest)
  ) {
    throw new Error("action_loaded_identity_invalid");
  }
  const identity: LoadedExtensionIdentity = Object.freeze({
    packageName,
    version,
    installId,
    digest,
    generation: ++loadedIdentities.next,
  });
  loadedIdentities.minted.add(identity);
  return identity;
}

/**
 * Make the identity of a package's image copy current (cinatra#6880), after the
 * copy fully activated. Does nothing once the package is closed. The check and
 * the write are one synchronous step.
 */
export function promoteBundledExtensionIdentity(identity: LoadedExtensionIdentity): void {
  if (!isLoadedExtensionIdentityMinted(identity) || loadedIdentities.bundledClosed.has(identity.packageName)) return;
  loadedIdentities.bundled.set(identity.packageName, identity);
}

/**
 * A runtime lifecycle event of the package began: an attempt to load an install
 * of it, or a teardown (archive, uninstall, purge, update, reactivation). From
 * here on its image copy has no current identity in this process, whatever the
 * event's outcome, so its outward tools are refused in agent runs. Never undone;
 * a restart starts afresh. It touches no identity of an install.
 */
export function closeBundledExtensionIdentity(packageName: string): void {
  loadedIdentities.bundledClosed.add(packageName);
  loadedIdentities.bundled.delete(packageName);
  loadedIdentities.bundledStarted.delete(packageName);
}

/**
 * The image copy of a package registered and started without a failure in this
 * process (cinatra#4518). Does nothing once the package is closed. Unlike the
 * identity it needs no digest, so it holds in development too. It grants nothing:
 * it says only whose registrations stand under the package.
 */
export function recordBundledCopyStarted(packageName: string): void {
  if (!loadedIdentities.bundledClosed.has(packageName)) loadedIdentities.bundledStarted.add(packageName);
}

/**
 * What a package's image copy registered under `connector-readiness`. Only while
 * that copy is in service: it started in this process, and no load of an install
 * was tried and nothing of the package was taken down. So what stands under the
 * package here is the copy's own.
 */
export function readBundledReadiness(packageName: string): CapabilityProvider | undefined {
  if (!loadedIdentities.bundledStarted.has(packageName)) return undefined;
  return registry.get("connector-readiness")?.get(packageName);
}

/**
 * Make a pending stamp current, after its attempt fully activated. A no-op when
 * a newer stamp exists for the same (package, version) or the stamp was
 * retired meanwhile (a failure, a teardown), so a retired stamp never returns.
 */
export function promoteLoadedExtensionIdentity(identity: LoadedExtensionIdentity): void {
  if (!isLoadedExtensionIdentityMinted(identity)) return;
  const key = loadedIdentityKey(identity.packageName, identity.version);
  if (loadedIdentities.latest.get(key) !== identity) return;
  loadedIdentities.current.set(key, identity);
}

/** The current loaded identity of one (package, version), or undefined. */
export function currentLoadedExtensionIdentity(
  packageName: string,
  version: string | null | undefined,
): LoadedExtensionIdentity | undefined {
  if (!loadedIdentityFieldValid(packageName) || !loadedIdentityFieldValid(version)) return undefined;
  return loadedIdentities.current.get(loadedIdentityKey(packageName, version));
}

/** Whether a value is an object the loader minted (current or not). */
export function isLoadedExtensionIdentityMinted(value: unknown): value is LoadedExtensionIdentity {
  return typeof value === "object" && value !== null && loadedIdentities.minted.has(value as LoadedExtensionIdentity);
}

/**
 * Whether a value is the very object the loader minted and still the current
 * loaded identity of its (package, version), or of its package's image copy.
 * Object identity, never field equality: a copy with equal fields is false, as
 * is a retired or replaced identity. A minted identity is frozen, so its fields
 * are its own.
 */
export function isLoadedExtensionIdentityCurrent(value: unknown): boolean {
  if (!isLoadedExtensionIdentityMinted(value)) return false;
  return loadedIdentities.current.get(loadedIdentityKey(value.packageName, value.version)) === value ||
    loadedIdentities.bundled.get(value.packageName) === value;
}

/**
 * Retire the loaded identity of one (package, version): the current one and a
 * pending stamp, which can then never be promoted. With `expected`, a
 * compare-and-delete: it retires only that very object, so an attempt never
 * retires an identity another attempt stamped. The one retire path: a failed
 * registration, a failed bootstrap and the capability teardown all use it.
 */
export function retireLoadedExtensionIdentity(
  packageName: string,
  version: string | null | undefined,
  expected?: LoadedExtensionIdentity,
): void {
  if (!loadedIdentityFieldValid(version)) return;
  const key = loadedIdentityKey(packageName, version);
  for (const map of [loadedIdentities.current, loadedIdentities.latest]) {
    if (expected === undefined || map.get(key) === expected) map.delete(key);
  }
}

function retireLoadedExtensionIdentitiesForPackage(packageName: string): void {
  closeBundledExtensionIdentity(packageName);
  const versions = new Set<string>();
  for (const map of [loadedIdentities.current, loadedIdentities.latest]) {
    for (const identity of map.values()) {
      if (identity.packageName === packageName) versions.add(identity.version);
    }
  }
  for (const version of versions) retireLoadedExtensionIdentity(packageName, version);
}

// ---------------------------------------------------------------------------
// Registration commits (cinatra#4893).
// ---------------------------------------------------------------------------

/** Whether one load attempt's `register(ctx)` succeeded. It starts as no. */
export type RegistrationCommit = { isCommitted(): boolean };

/**
 * The commits of one activation pass (cinatra#4893). Both loaders use it: `begin`
 * where the ctx of a record is made, `settle` in the driver's per-record settle
 * hook. An attempt that fails, or never settles, stays uncommitted.
 */
export function createRegistrationCommits(): {
  begin(record: object): RegistrationCommit;
  settle(record: object, registered: boolean): void;
} {
  const attempts = new WeakMap<object, { committed: boolean }>();
  return {
    begin(record) {
      const attempt = { committed: false };
      attempts.set(record, attempt);
      return { isCommitted: () => attempt.committed };
    },
    settle(record, registered) {
      const attempt = attempts.get(record);
      if (attempt) attempt.committed = registered;
      attempts.delete(record);
    },
  };
}
