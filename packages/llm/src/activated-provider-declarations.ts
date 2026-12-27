import {
  LLM_PROVIDERS,
  type LlmProvider,
  type LlmProviderDeclaration,
  type LlmSkillDeliveryTransport,
} from "@cinatra-ai/sdk-extensions/llm-provider-contract";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

// The ACTIVATED declarations (cinatra#5115) — the `cinatra.llmProvider` block of
// each LLM provider connector that is live in this process.
//
// The host records a connector's declaration when that connector registers its
// LLM provider adapter (src/lib/extension-host-context.ts `registerProvider`),
// and clears it when the connector's capability providers are torn down
// (`invalidateProvidersForPackage`, src/lib/extension-capabilities-registry.ts).
// The source is the declaration of the connector that is ACTIVATED, so a
// connector installed at run time (no rebuild) counts the same as a bundled one.
//
// One store per process (`Symbol.for`, like the capability registry it follows),
// keyed by package name. The lookup is FAIL CLOSED, as the adapter registry is:
// it returns a declaration only when EXACTLY ONE recorded package declares the
// provider.
// ---------------------------------------------------------------------------

const ACTIVATED_LLM_PROVIDER_DECLARATIONS_KEY = Symbol.for(
  "@cinatra-ai/host:activated-llm-provider-declarations/v1",
);

function activatedLlmProviderDeclarations(): Map<string, LlmProviderDeclaration> {
  const g = globalThis as unknown as Record<symbol, Map<string, LlmProviderDeclaration> | undefined>;
  let store = g[ACTIVATED_LLM_PROVIDER_DECLARATIONS_KEY];
  if (!store) {
    store = new Map();
    g[ACTIVATED_LLM_PROVIDER_DECLARATIONS_KEY] = store;
  }
  return store;
}

/** Record the parsed `cinatra.llmProvider` declaration of an activated package
 *  (replaces an earlier record of the same package). The stored copy is frozen. */
export function recordActivatedLlmProviderDeclaration(
  packageName: string,
  declaration: LlmProviderDeclaration,
): void {
  activatedLlmProviderDeclarations().set(packageName, deepFreeze(structuredClone(declaration)));
  refusedSkillDeliveryTransports().delete(packageName);
}

/** Forget what a package recorded: its declaration, or its refused transport (a no-op when none). */
export function clearActivatedLlmProviderDeclarationForPackage(packageName: string): void {
  activatedLlmProviderDeclarations().delete(packageName);
  refusedSkillDeliveryTransports().delete(packageName);
}

// ---------------------------------------------------------------------------
// Refused skill delivery transports (cinatra#5112). A package whose block
// CARRIES the `skillDeliveryTransport` key but was not recorded (the block did
// not parse, named another provider than its adapter serves, or could not be
// read) is recorded here, keyed by package name, with the provider its adapter
// serves. The transport reader answers "refused" for that provider, so skill
// delivery fails closed instead of falling back to core's provider map. A block
// WITHOUT the key that is refused records nothing here: that case keeps its
// behaviour from before the key existed. Cleared with the package's declaration.
// ---------------------------------------------------------------------------

const REFUSED_SKILL_DELIVERY_TRANSPORTS_KEY = Symbol.for(
  "@cinatra-ai/host:refused-skill-delivery-transports",
);

function refusedSkillDeliveryTransports(): Map<string, string> {
  const g = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
  let store = g[REFUSED_SKILL_DELIVERY_TRANSPORTS_KEY];
  if (!store) {
    store = new Map();
    g[REFUSED_SKILL_DELIVERY_TRANSPORTS_KEY] = store;
  }
  return store;
}

/** Record that `packageName`, serving `provider`, declared a skill delivery transport in a refused block. */
export function recordRefusedSkillDeliveryTransport(packageName: string, provider: string): void {
  refusedSkillDeliveryTransports().set(packageName, provider);
}

/** What the active packages say about a provider's skill delivery transport (cinatra#5112). */
export type SkillDeliveryTransportDeclaration =
  | { readonly kind: "declared"; readonly transport: LlmSkillDeliveryTransport }
  | { readonly kind: "none" }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * The provider's skill delivery transport, three ways:
 *  - "refused" when an active package serving the provider declared a transport
 *    in a block the host refused, or when several active packages declare the
 *    provider and one of them declares a transport (no single owner);
 *  - "declared" when exactly one active package declares the provider and it
 *    declares a transport;
 *  - "none" otherwise: no transport is declared, and core's map decides.
 */
export function findSkillDeliveryTransportDeclaration(provider: string): SkillDeliveryTransportDeclaration {
  for (const [packageName, refusedProvider] of refusedSkillDeliveryTransports()) {
    if (refusedProvider !== provider) continue;
    return {
      kind: "refused",
      reason: `the cinatra.llmProvider block of "${packageName}" declares a skill delivery transport and was refused`,
    };
  }
  const declaring = [...activatedLlmProviderDeclarations().values()].filter((d) => d.provider === provider);
  if (declaring.length > 1 && declaring.some((d) => d.skillDeliveryTransport !== undefined)) {
    return {
      kind: "refused",
      reason: `several active packages declare provider "${provider}" and one of them declares a skill delivery transport`,
    };
  }
  const transport = declaring.length === 1 ? declaring[0].skillDeliveryTransport : undefined;
  return transport === undefined ? { kind: "none" } : { kind: "declared", transport };
}

/**
 * The activated declaration for `provider`: the declaration when EXACTLY ONE
 * recorded package declares that provider, `undefined` when none or several do.
 */
export function findActivatedLlmProviderDeclaration(provider: string): LlmProviderDeclaration | undefined {
  let found: LlmProviderDeclaration | undefined;
  let count = 0;
  for (const declaration of activatedLlmProviderDeclarations().values()) {
    if (declaration.provider !== provider) continue;
    count += 1;
    found = declaration;
  }
  return count === 1 ? found : undefined;
}

/** Providers whose declaration permits them to be the resolved GLOBAL default. */
export function defaultCapableProviders(): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => findActivatedLlmProviderDeclaration(p)?.defaultCapable === true);
}
