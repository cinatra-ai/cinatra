import "server-only";

// Host-side resolution of `llm-provider-surface` capability providers (the
// lazy/guarded host-access cutover): each LLM connector registers its
// settings/status/catalog surface (readers, writers, gated actions) from its
// own `register(ctx)`; the host's consumers — campaign actions, the
// setup/telemetry/logging pages, the llm-access test route, the setup wizard,
// dev auto-connect — resolve them HERE at call time, never by value-importing a
// connector package.
//
// Degraded mode: surface absent (connector not installed/active) → null /
// omitted from lists; each consumer degrades per feature (a 400/disabled row/
// not-ready state/descriptive error — never a crash).

import type {
  LlmProviderSurface,
  LlmProviderAdapterSurface,
  LlmSkillDeliveryAdapterSurface,
  ModelPriceListProvider,
} from "@cinatra-ai/sdk-extensions";
// llm-providers S4 (cinatra#1715) / S4.x (cinatra#1964): the adapter-surface
// ABI-version literals are author-facing PUBLIC (like `LLM_PROVIDER_ABI_VERSION`
// / `SDK_EXTENSIONS_ABI_VERSION`); the capability-id constants stay host-fenced
// behind ./internal.
import {
  LLM_PROVIDER_ADAPTER_ABI_VERSION,
  LLM_SKILL_DELIVERY_ADAPTER_ABI_VERSION,
} from "@cinatra-ai/sdk-extensions";
import {
  LLM_PROVIDER_SURFACE_CAPABILITY,
  LLM_PROVIDER_ADAPTER_CAPABILITY,
  LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY,
  MODEL_PRICE_LIST_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import { readDeclaredConnectionKeys, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { chosenCapabilityProviderId } from "@/lib/pm-work-store-selection";
import {
  findActivatedLlmProviderDeclarationPackage,
  findSkillDeliveryTransportDeclaration,
  type SkillDeliveryTransportDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";

// Structural guard: a capability impl is `unknown` by contract. Members are
// all-optional by design — consumers optional-chain what they use.
function isLlmProviderSurface(impl: unknown): impl is LlmProviderSurface {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as { providerId?: unknown };
  return typeof candidate.providerId === "string" && candidate.providerId.length > 0;
}

/** All live LLM provider surfaces (order = registration order). */
export function listLlmProviderSurfaces(): LlmProviderSurface[] {
  return resolveCapabilityProviders(LLM_PROVIDER_SURFACE_CAPABILITY)
    .map((p) => p.impl)
    .filter(isLlmProviderSurface);
}

/** The live surface for ONE provider id, or null when absent (degraded). */
export function getLlmProviderSurface(providerId: string): LlmProviderSurface | null {
  return listLlmProviderSurfaces().find((s) => s.providerId === providerId) ?? null;
}

/**
 * The one owner of a provider with the surface it registered, from ONE look at
 * the registry that reads each provider name once. A caller that goes on to use
 * the surface takes it from here: asked again, the answer can be another one.
 * Null on the terms of {@link getLlmProviderSurfacePackageName}.
 */
export function getLlmProviderSurfaceOwner(
  providerId: string,
): { packageName: string; surface: LlmProviderSurface } | null {
  const claiming = resolveCapabilityProviders(LLM_PROVIDER_SURFACE_CAPABILITY).filter(
    (p) =>
      providerId !== "" &&
      typeof p.impl === "object" &&
      p.impl !== null &&
      (p.impl as { providerId?: unknown }).providerId === providerId,
  );
  const registering = new Set(claiming.map((p) => p.packageName));
  const declaring = findActivatedLlmProviderDeclarationPackage(providerId);
  if (registering.size !== 1 || declaring === undefined || !registering.has(declaring)) return null;
  return { packageName: declaring, surface: claiming[0].impl as LlmProviderSurface };
}

/**
 * The EXTENSION PACKAGE that owns one provider (S5, cinatra#2390): the only one
 * that registers its surface, and the only active one that declares it. Null when
 * it is absent or when the two do not name one same package (cinatra#5115). A
 * caller asks once and goes on with the name: asked again, the answer can be
 * another one. This is how host code addresses a provider's
 * connector through the installed-extension dispatch WITHOUT ever naming a
 * concrete package (the core→extension instance-coupling ban): the registering
 * package identity comes off the LIVE capability registration, so it follows
 * renames and third-party providers for free.
 */
export function getLlmProviderSurfacePackageName(providerId: string): string | null {
  return getLlmProviderSurfaceOwner(providerId)?.packageName ?? null;
}

/**
 * The provider id each declared connection key stands for (cinatra#5066): the one
 * that the connector declaring the key in `cinatra.connectionKeys` registered its
 * adapter for. Calls are resolved through that registration too
 * (`getLlmProviderAdapterSurface`), so usage is counted under the same id. A key
 * is not in the answer when no connector that declares it has an adapter
 * registered, or when the ones that have serve different providers.
 */
export async function readLlmProvidersByConnectionKey(): Promise<Map<string, string>> {
  const servedBy = new Map(
    resolveCapabilityProviders(LLM_PROVIDER_ADAPTER_CAPABILITY).map(({ packageName, impl }) => [
      packageName,
      (impl as { providerId?: unknown } | null | undefined)?.providerId,
    ]),
  );
  const providers = new Map<string, string>();
  for (const [key, declarers] of await readDeclaredConnectionKeys()) {
    const served = new Set([...declarers].map((name) => servedBy.get(name)).filter((id) => typeof id === "string" && id !== ""));
    if (served.size === 1) providers.set(key, [...served][0] as string);
  }
  return providers;
}

/** Fail-loud variant for actions that cannot proceed without the provider. */
export function requireLlmProviderSurface(providerId: string): LlmProviderSurface {
  const surface = getLlmProviderSurface(providerId);
  if (!surface) {
    throw new Error(
      `The "${providerId}" LLM provider connector is not installed/active — ` +
        `install/activate it before using this setting.`,
    );
  }
  return surface;
}

function isModelPriceListProvider(impl: unknown): impl is ModelPriceListProvider {
  return (
    typeof impl === "object" &&
    impl !== null &&
    typeof (impl as { readPriceList?: unknown }).readPriceList === "function"
  );
}

/**
 * The provider of the `model-price-list` capability (cinatra#5066), by the
 * host's one rule: the chosen provider, else the only one registered. The rule
 * picks first and the read is checked after, so a provider without the read
 * never makes the host turn to one nobody chose. "not-installed" (nothing
 * registers the capability) and "none-usable" (several and none chosen, or the
 * picked one has no read) have different error messages.
 */
export function chooseModelPriceListProvider(): ModelPriceListProvider | "not-installed" | "none-usable" {
  const choice = chosenCapabilityProviderId(MODEL_PRICE_LIST_CAPABILITY);
  if (choice.kind === "none") return "not-installed";
  if (choice.kind === "ambiguous") return "none-usable";
  const impl = resolveCapabilityProviders(MODEL_PRICE_LIST_CAPABILITY).find(
    (p) => p.packageName === choice.providerId,
  )?.impl;
  return isModelPriceListProvider(impl) ? impl : "none-usable";
}

// ===========================================================================
// LLM provider ADAPTER surface (llm-providers S4 — cinatra#1715, epic #1711).
//
// The runtime DISPATCH-ADAPTER channel — DISTINCT from `llm-provider-surface`
// above (settings/status/catalog). Co-located here (rather than a new module)
// so it adds NO net-new route-reachable module to the locked FIXED_ROUTES graph
// — every import it needs is already reachable from this file, so the
// route-graph-ratchet baseline is unchanged.
//
// Each LLM connector will register its request-translation adapter FACTORY at
// activation under `LLM_PROVIDER_ADAPTER_CAPABILITY`; core's `packages/llm`
// (`resolveProviderAdapter`) resolves the provider adapter from the CONNECTOR
// instead of value-importing an in-core `providers/*` module — the strict
// core/extension border the epic ratifies (core keeps only the vocabulary,
// resolvers, and enforcement). TRANSITIONAL in this first slice: no connector
// registers this surface yet, so `getLlmProviderAdapterSurface` returns null for
// every provider and `resolveProviderAdapter` takes its legacy in-core fallback
// (ZERO behavior change).
//
// TRUST BOUNDARY (squatting mitigation) is enforced UPSTREAM, at the
// `ctx.capabilities` port: `LLM_PROVIDER_ADAPTER_CAPABILITY` is a
// RESERVED_SYSTEM_CAPABILITY (extension-host-context.ts), so a NON-first-party
// extension registering it THROWS (anti-poisoning — the shadow adapter never
// enters the registry) and resolving it gets [] — the LLM data plane is
// first-party only (epic #1711 v1 non-goal: no runtime-installed third-party
// provider adapters). This resolver therefore trusts that every registrant is
// first-party and enforces the two remaining fail-closed rules:
//   1. VERSIONED: a surface must declare the exact `abiVersion` this host knows
//      (`LLM_PROVIDER_ADAPTER_ABI_VERSION`) — an unknown version is refused, not
//      silently downgraded to the legacy factory.
//   2. MALFORMED / COLLISION != ABSENT: if ANY registration that CLAIMS a
//      provider is malformed, or MORE THAN ONE claims the same provider
//      (ambiguous ownership), resolution FAILS CLOSED (throws) — it must never
//      collapse into "absent" and re-activate the legacy in-core fallback (that
//      would mask a real connector bug or let one registration silently mask a
//      broken/duplicate sibling). Only a genuine ABSENCE (no registration claims
//      the provider) falls back.

/** Does this impl CLAIM `providerId` (structurally an object with that exact
 * providerId string)? Decides whether a registration is even ABOUT this provider
 * before it is validated in full. */
function adapterSurfaceClaimsProvider(impl: unknown, providerId: string): boolean {
  return (
    typeof impl === "object" &&
    impl !== null &&
    (impl as { providerId?: unknown }).providerId === providerId
  );
}

/** Full structural + version validity of a claimed adapter surface. A claimed-
 * but-invalid surface is a hard error (never treated as absent). */
function isValidLlmProviderAdapterSurface(impl: unknown): impl is LlmProviderAdapterSurface {
  if (typeof impl !== "object" || impl === null) return false;
  const c = impl as { providerId?: unknown; abiVersion?: unknown; createAdapter?: unknown };
  return (
    typeof c.providerId === "string" &&
    c.providerId.length > 0 &&
    c.abiVersion === LLM_PROVIDER_ADAPTER_ABI_VERSION &&
    typeof c.createAdapter === "function"
  );
}

/**
 * The live adapter surface for one provider id, or `null` when ABSENT (no
 * registration claims it — the caller falls back to the legacy in-core factory).
 *
 * FAIL-CLOSED (never returns a masking result): if ANY registration that claims
 * this provider is malformed (wrong `abiVersion` / non-callable `createAdapter`),
 * or MORE THAN ONE registration claims it (ambiguous ownership), this THROWS
 * rather than returning a surface — a registered-but-broken or duplicate adapter
 * must never silently resolve (and a valid sibling must never mask a malformed
 * one). Trust (first-party-only) is enforced upstream by the
 * RESERVED_SYSTEM_CAPABILITY port fence, so every claimant here is first-party.
 */
export function getLlmProviderAdapterSurface(providerId: string): LlmProviderAdapterSurface | null {
  const claimants = resolveCapabilityProviders(LLM_PROVIDER_ADAPTER_CAPABILITY).filter((p) =>
    adapterSurfaceClaimsProvider(p.impl, providerId),
  );

  if (claimants.length === 0) return null; // genuinely ABSENT -> caller falls back

  // Fail closed on ANY malformed claimant — a valid sibling must NOT mask it
  // (Codex round-2 finding).
  const malformed = claimants.filter((p) => !isValidLlmProviderAdapterSurface(p.impl));
  if (malformed.length > 0) {
    throw new Error(
      `The "${providerId}" llm-provider-adapter surface is registered but malformed ` +
        `(expected abiVersion ${LLM_PROVIDER_ADAPTER_ABI_VERSION} and a callable createAdapter) — ` +
        `refusing to resolve it (fail closed).`,
    );
  }
  // Ambiguous ownership: exactly one connector may own a provider's adapter.
  if (claimants.length > 1) {
    const owners = claimants.map((p) => p.packageName).join(", ");
    throw new Error(
      `Multiple llm-provider-adapter surfaces claim provider "${providerId}" (${owners}) — ` +
        `ambiguous ownership; refusing to resolve (fail closed).`,
    );
  }
  return claimants[0].impl as LlmProviderAdapterSurface;
}

// ===========================================================================
// LLM SKILL-DELIVERY adapter surface (llm-providers S4.x — cinatra#1964).
//
// A SIBLING channel to `llm-provider-adapter` above, resolved by the SAME
// fail-closed rules. Co-located here (rather than a new module) so it adds NO
// net-new route-reachable module to the locked FIXED_ROUTES graph — every
// import it needs is already reachable from this file.
//
// Each LLM connector will register its provider-specific SKILL-DELIVERY adapter
// FACTORY at activation under `LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY`; core's
// `packages/llm` (`selectSkillDeliveryAdapter`) resolves the adapter from the
// CONNECTOR instead of the hardcoded in-core switch. TRANSITIONAL in this first
// slice: no connector registers this surface yet, so
// `getLlmSkillDeliveryAdapterSurface` returns null for every provider and
// `selectSkillDeliveryAdapter` takes its legacy in-core fallback (ZERO behavior
// change).
//
// TRUST + FAIL-CLOSED rules are IDENTICAL to `llm-provider-adapter`:
//   - first-party-only is enforced UPSTREAM at the `ctx.capabilities`
//     RESERVED_SYSTEM_CAPABILITY port (`LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY`
//     in extension-host-context.ts): a non-first-party REGISTER throws and
//     RESOLVE gets []. Every claimant here is therefore first-party.
//   - VERSIONED: a surface must declare the exact
//     `LLM_SKILL_DELIVERY_ADAPTER_ABI_VERSION` — unknown is refused, never
//     silently downgraded to the legacy in-core adapter.
//   - MALFORMED / COLLISION != ABSENT: any malformed claimant, or more than one
//     claimant for the same provider, FAILS CLOSED (throws) — a valid sibling
//     must never mask a malformed one, and only a genuine ABSENCE (no claimant)
//     falls back to the legacy in-core adapter.

/** Does this impl CLAIM `providerId`? Decides whether a registration is even
 * ABOUT this provider before it is validated in full. */
function skillDeliverySurfaceClaimsProvider(impl: unknown, providerId: string): boolean {
  return (
    typeof impl === "object" &&
    impl !== null &&
    (impl as { providerId?: unknown }).providerId === providerId
  );
}

/** Full structural + version validity of a claimed skill-delivery surface. A
 * claimed-but-invalid surface is a hard error (never treated as absent). */
function isValidLlmSkillDeliveryAdapterSurface(
  impl: unknown,
): impl is LlmSkillDeliveryAdapterSurface {
  if (typeof impl !== "object" || impl === null) return false;
  const c = impl as {
    providerId?: unknown;
    abiVersion?: unknown;
    createSkillDeliveryAdapter?: unknown;
  };
  return (
    typeof c.providerId === "string" &&
    c.providerId.length > 0 &&
    c.abiVersion === LLM_SKILL_DELIVERY_ADAPTER_ABI_VERSION &&
    typeof c.createSkillDeliveryAdapter === "function"
  );
}

/**
 * The live skill-delivery adapter surface for one provider id, or `null` when
 * ABSENT (no registration claims it — the caller falls back to the legacy
 * in-core adapter).
 *
 * FAIL-CLOSED (never returns a masking result): if ANY registration that claims
 * this provider is malformed (wrong `abiVersion` / non-callable
 * `createSkillDeliveryAdapter`), or MORE THAN ONE registration claims it
 * (ambiguous ownership), this THROWS rather than returning a surface. Trust
 * (first-party-only) is enforced upstream by the RESERVED_SYSTEM_CAPABILITY
 * port fence, so every claimant here is first-party.
 */
export function getLlmSkillDeliveryAdapterSurface(
  providerId: string,
): LlmSkillDeliveryAdapterSurface | null {
  const claimants = resolveCapabilityProviders(LLM_SKILL_DELIVERY_ADAPTER_CAPABILITY).filter((p) =>
    skillDeliverySurfaceClaimsProvider(p.impl, providerId),
  );

  if (claimants.length === 0) return null; // genuinely ABSENT -> caller falls back

  // Fail closed on ANY malformed claimant — a valid sibling must NOT mask it.
  const malformed = claimants.filter((p) => !isValidLlmSkillDeliveryAdapterSurface(p.impl));
  if (malformed.length > 0) {
    throw new Error(
      `The "${providerId}" llm-skill-delivery-adapter surface is registered but malformed ` +
        `(expected abiVersion ${LLM_SKILL_DELIVERY_ADAPTER_ABI_VERSION} and a callable ` +
        `createSkillDeliveryAdapter) — refusing to resolve it (fail closed).`,
    );
  }
  // Ambiguous ownership: exactly one connector may own a provider's adapter.
  if (claimants.length > 1) {
    const owners = claimants.map((p) => p.packageName).join(", ");
    throw new Error(
      `Multiple llm-skill-delivery-adapter surfaces claim provider "${providerId}" (${owners}) — ` +
        `ambiguous ownership; refusing to resolve (fail closed).`,
    );
  }
  return claimants[0].impl as LlmSkillDeliveryAdapterSurface;
}

/**
 * What the provider's ACTIVE connectors declare as its skill delivery transport
 * (`skillDeliveryTransport` in the `cinatra.llmProvider` block, cinatra#5112),
 * three ways: `declared` (exactly one active package declares the provider and
 * a transport), `none` (no transport declared: core's map decides, as before
 * the key existed), or `refused` (a block carrying the key was refused, or
 * several active packages declare the provider and one declares a transport).
 * A refused declaration is never reported as `none`, so delivery fails closed.
 */
export function declaredSkillDeliveryTransport(providerId: string): SkillDeliveryTransportDeclaration {
  return findSkillDeliveryTransportDeclaration(providerId);
}
