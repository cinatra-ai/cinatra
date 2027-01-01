import "server-only";

/**
 * Single source of truth for LLM provider / model / capability rules referenced
 * by the OAS validator, OAS compiler, and the `/api/llm-bridge` route.
 *
 * Imported by:
 *   - packages/agents/src/validate-agent-json.ts  — rejects mismatches in
 *     `metadata.cinatra.llm`.
 *   - packages/agents/src/oas-compiler.ts          — wires the same Zod schema
 *     into the canonical Flow metadata.cinatra block.
 *   - src/app/api/llm-bridge/route.ts              — selects the provider/model
 *     when fulfilling a bridge call.
 *
 * Do NOT import from `@cinatra-ai/llm` here — the orchestration
 * package depends on `@cinatra-ai/agents`, so the reverse direction would create
 * a circular dependency (cf. agents → orchestration is forbidden per the
 * package layering rule).
 */
import { z } from "zod";

// ===========================================================================
// llm-providers S1 (#1712, epic #1711) — the versioned LLM-provider
// *declaration* model.
//
// The capability matrix and model catalogs are *declared* data: each LLM
// connector ships its own `cinatra.llmProvider` manifest block conforming to
// `LlmProviderDeclarationSchema`. Core keeps only the vocabulary, the
// declaration schema, the store of the ACTIVATED declarations (recorded by the
// host when a connector activates, cinatra#5115) with the readers that answer
// from it, a fail-closed LIVE resolver, and enforcement. Core keeps no
// hand-written copy of the declarations.
//
// This declaration model lives HERE in `llm-provider-policy.ts` — already the
// pure, dependency-light, server-only policy leaf (it MUST NOT import
// `@cinatra-ai/llm` or any connector package: that would invert the
// orchestration → agents layering). Keeping it in this one module (rather than a
// second file) keeps it out of the `/sign-in` route's reachable first-party
// graph budget.
// ===========================================================================

// ---------------------------------------------------------------------------
// Provider ids and the capabilities core supports.
// Every existing `import { LLM_PROVIDERS, LlmProvider, ... } from
// "./llm-provider-policy"` (and the `@cinatra-ai/agents/llm-provider-policy`
// public subpath) is unchanged. Anything outside these enums is rejected at
// validate-time by the OAS LLM-provider validator with a stable finding code.
// ---------------------------------------------------------------------------
// Declaration ids use strict lowercase kebab case, up to 64 characters, like other SDK ids.
export const LLM_PROVIDER_ID_PATTERN = "^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$";

// Core offers and routes calls to these providers.
export const LLM_PROVIDERS = ["openai", "anthropic", "gemini"] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export const LLM_CAPABILITIES = ["media_input", "function_tools", "native_mcp"] as const;
export type LlmCapability = (typeof LLM_CAPABILITIES)[number];

// ---------------------------------------------------------------------------
// ABI version of the `cinatra.llmProvider` manifest block. A connector
// declaring a different major is rejected at the publish/conformance gate
// (that branch is DERIVED from this schema in a later slice). Bump only on a
// breaking change to the declaration shape.
// ---------------------------------------------------------------------------
export const LLM_PROVIDER_ABI_VERSION = 2 as const;

// ---------------------------------------------------------------------------
// ABI v2 — the setup-time provider-choice flags (cinatra#2093, epic #2086 S6).
//
// `defaultCapable` / `wizardEligible` turn "which providers may be the global
// default" from an imperative core secret (four hardcoded `["openai","gemini"]`
// fences that barred Anthropic architecturally) into DECLARED data every fence
// derives from. `wizardEligible` is a strict subset of `defaultCapable` — the
// wizard's only act is committing the stored default.
//
// RE-DECLARED, not imported, from the sdk leaf — the leaf is a TRUE leaf; this
// host model re-states the shape and `llm-provider-leaf-mirror.test.ts` proves
// the two schemas never drift.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// native_mcp status vocabulary. A three-value status so a connector can ship
// the translator code ahead of flipping the declaration (the dormant-Gemini
// ordering the epic requires):
//   - "native"      → the provider satisfies native_mcp today.
//   - "unsupported" → the provider cannot satisfy native_mcp (fail-closed;
//                     function-tool emulation does NOT qualify — the MCP
//                     Injection Rule).
//   - "dormant"     → translator present but the declaration has not been
//                     flipped on; effective capability is provably false until
//                     a later connector release sets "native". Treated exactly
//                     like "unsupported" by every resolver in this slice.
// ---------------------------------------------------------------------------
export const NATIVE_MCP_STATUSES = ["native", "unsupported", "dormant"] as const;
export type NativeMcpStatus = (typeof NATIVE_MCP_STATUSES)[number];

// Approval vocabulary a connector's native-MCP surface declares it can honour.
// Consumed by S2's contract hardening; carried here so the declaration shape is
// stable from S1. "unsupported" ⇒ the connector cannot honour an
// approval_required toolbox (S2 refuses it fail-closed).
export const MCP_APPROVAL_MODES = ["auto_execute", "approval_required", "unsupported"] as const;
export type McpApprovalMode = (typeof MCP_APPROVAL_MODES)[number];

// The skill delivery transports a connector may declare in the optional
// `skillDeliveryTransport` key (cinatra#5112). Mirror of the sdk leaf's list.
export const LLM_SKILL_DELIVERY_TRANSPORTS = [
  "hosted_shell",
  "system_prompt_inline",
  "provider_container",
] as const;
export type LlmSkillDeliveryTransport = (typeof LLM_SKILL_DELIVERY_TRANSPORTS)[number];

// ---------------------------------------------------------------------------
// The declaration schema — the shape every LLM connector's
// `cinatra.llmProvider` manifest block conforms to. `.strict()` so an unknown
// key fails closed at parse time.
// ---------------------------------------------------------------------------
export const LlmProviderNativeMcpSchema = z
  .object({
    status: z.enum(NATIVE_MCP_STATUSES),
    // Transport metadata (S2 persists+enforces it). Optional in S1; when
    // absent the injection layer treats it as `unknown` and refuses unsupported
    // transports fail-closed in S2.
    transports: z.array(z.string().min(1)).nonempty().optional(),
    approval: z.enum(MCP_APPROVAL_MODES).optional(),
  })
  .strict();

export const LlmProviderCapabilitiesSchema = z
  .object({
    function_tools: z.boolean(),
    media_input: z.boolean(),
    native_mcp: LlmProviderNativeMcpSchema,
  })
  .strict();

export const LlmProviderModelsSchema = z
  .object({
    default: z.string().min(1),
    allowed: z.array(z.string().min(1)).nonempty(),
  })
  .strict()
  // The default MUST be a member of the allowlist — otherwise the connector's
  // own fallback would route a model it does not declare as routable.
  .refine((m) => m.allowed.includes(m.default), {
    message: "models.default must be a member of models.allowed",
    path: ["default"],
  });

export const LlmProviderDeclarationSchema = z
  .object({
    abiVersion: z.literal(LLM_PROVIDER_ABI_VERSION),
    provider: z.string().regex(new RegExp(LLM_PROVIDER_ID_PATTERN)),
    capabilities: LlmProviderCapabilitiesSchema,
    models: LlmProviderModelsSchema,
    // --- ABI v2 (cinatra#2093, epic #2086 S6) ------------------------------
    /** May this provider be the resolved GLOBAL default (`llm_default_provider`)? */
    defaultCapable: z.boolean(),
    /** May the SETUP WIZARD offer it as the owner's first-run choice? */
    wizardEligible: z.boolean(),
    /** Optional: the transport the connector's skills reach the model through (cinatra#5112). */
    skillDeliveryTransport: z.enum(LLM_SKILL_DELIVERY_TRANSPORTS).optional(),
  })
  .strict()
  // Wizard eligibility is a strict SUBSET of default capability (mirror of the
  // leaf's refine): the wizard's only act is committing the stored default, so
  // offering a provider that could never BE the default is incoherent.
  .refine((d) => !d.wizardEligible || d.defaultCapable, {
    message: "wizardEligible requires defaultCapable (wizard eligibility is a subset of default capability)",
    path: ["wizardEligible"],
  });

export type LlmProviderNativeMcp = z.infer<typeof LlmProviderNativeMcpSchema>;
export type LlmProviderCapabilities = z.infer<typeof LlmProviderCapabilitiesSchema>;
export type LlmProviderModels = z.infer<typeof LlmProviderModelsSchema>;
export type LlmProviderDeclaration = z.infer<typeof LlmProviderDeclarationSchema>;

// ---------------------------------------------------------------------------
// Deep freeze. The activated declarations (below) are stored deep-frozen: the
// declared capability truth — including nested `capabilities.native_mcp.status`
// and the `models.allowed` arrays — must not be mutable by a typed consumer
// after it is recorded (e.g. flip `native_mcp` on).
//
// cinatra#5115: core no longer keeps a hand-written copy of the provider
// declarations. Every reader below answers from the declarations the host
// recorded when each LLM provider connector ACTIVATED.
// ---------------------------------------------------------------------------
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}


/**
 * Does `declaration` (as-declared, ignoring live activation) satisfy
 * `capability`? Fail-closed on native_mcp: only status "native" qualifies —
 * "dormant" and "unsupported" both return false.
 */
export function declarationSatisfiesCapability(
  declaration: LlmProviderDeclaration,
  capability: LlmCapability,
): boolean {
  const caps = declaration.capabilities;
  switch (capability) {
    case "media_input":
      return caps.media_input === true;
    case "function_tools":
      return caps.function_tools === true;
    case "native_mcp":
      return caps.native_mcp.status === "native";
    default:
      // Defense-in-depth: any future enum member is unsatisfied until declared.
      return false;
  }
}

// ---------------------------------------------------------------------------
// v2 flag projections (cinatra#2093, epic #2086 S6) — the host-side mirror of
// the leaf's `providersWithDefaultCapable` / `providersWithWizardEligible`.
//
// These answer the two setup-time questions off the ACTIVATED declarations
// (cinatra#5115) rather than off a re-listed provider-id set; a provider whose
// connector is not active is in neither list:
//   defaultCapableProviders() — who may be stored in `llm_default_provider`
//   wizardEligibleProviders() — who `/setup/model` may offer as the first-run pick
//
// The RUNTIME un-fencing chokepoints (`src/lib/database.ts`'s eligibility
// predicate and `packages/llm`'s two implicit-global resolvers) deliberately
// read the SDK LEAF's projection instead of these — `@cinatra-ai/agents`
// depends on `@cinatra-ai/llm`, so those layers cannot import this module. The
// SDK leaf keeps its own flag copy (`BUILD_KNOWN_LLM_PROVIDER_FLAGS`).
// ---------------------------------------------------------------------------

/** Providers whose declaration permits them to be the resolved GLOBAL default. */
export function defaultCapableProviders(): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => findActivatedLlmProviderDeclaration(p)?.defaultCapable === true);
}

/**
 * Providers the setup wizard may OFFER. Re-asserts the subset invariant at read
 * time so a hand-built declaration that bypassed schema validation still cannot
 * be wizard-eligible without being default-capable.
 */
export function wizardEligibleProviders(): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => {
    const declaration = findActivatedLlmProviderDeclaration(p);
    return declaration?.wizardEligible === true && declaration.defaultCapable === true;
  });
}

// ---------------------------------------------------------------------------
// Projection 2 — the fail-closed LIVE resolver.
//
// The activated declaration answers "what does this provider's active
// connector declare?"; the live resolver answers "what can this provider ACTUALLY do in
// THIS running host right now?" = declaration ∩ activated
// `llm-provider-surface` ∩ adapter runtime-gate readiness. Any absent factor
// ⇒ false. It is a PURE function of its inputs; the host supplies the two live
// factors (surface activation + adapter readiness) — S1a exposes the seam and
// later slices inject the real host lookups into dispatch/preflight.
// ---------------------------------------------------------------------------
export interface EffectiveCapabilityFactors {
  /** The provider's activated declaration, if any. */
  declaration: LlmProviderDeclaration | undefined;
  /** Is the provider's `llm-provider-surface` activated in this host? */
  surfaceActivated: boolean;
  /** Is the provider adapter's runtime gate ready (SDK present, keys, etc.)? */
  adapterReady: boolean;
}

/**
 * Effective (live) answer to "can this provider satisfy `capability` RIGHT
 * NOW?". Fail-closed: a missing declaration, an inactive surface, or an
 * unready adapter each independently forces `false`.
 */
export function resolveEffectiveProviderCapability(
  factors: EffectiveCapabilityFactors,
  capability: LlmCapability,
): boolean {
  if (!factors.declaration) return false;
  if (!factors.surfaceActivated) return false;
  if (!factors.adapterReady) return false;
  return declarationSatisfiesCapability(factors.declaration, capability);
}

// ---------------------------------------------------------------------------
// Capability matrix — DERIVED from the ACTIVATED declarations (cinatra#5115):
// the `cinatra.llmProvider` block of each LLM provider connector that is live
// in this process. A provider with an activated declaration answers what it
// declares; a provider with none (its connector is not active, or several
// active packages declare it) satisfies nothing and is in no capability's
// provider list. The host records a declaration when the connector registers
// its LLM provider adapter, so a declaration exists exactly when, and in the
// process where, that provider's adapter is available.
// ---------------------------------------------------------------------------

export function canProviderSatisfyCapability(
  provider: string,
  capability: LlmCapability,
): boolean {
  const declaration = findActivatedLlmProviderDeclaration(provider);
  // No activated declaration (connector not active, or an unknown provider) →
  // fail closed.
  if (!declaration) return false;
  return declarationSatisfiesCapability(declaration, capability);
}

/**
 * All providers that can satisfy `capability`, in `LLM_PROVIDERS` order.
 * The inverse view of `canProviderSatisfyCapability`, used by the run-time
 * preflight and the bridge's actionable error to enumerate the connectors a
 * user could install/configure to unblock a capability.
 */
export function providersForCapability(capability: LlmCapability): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => canProviderSatisfyCapability(p, capability));
}

// ---------------------------------------------------------------------------
// Build a human-readable, actionable sentence naming the capability and the
// PROVIDER(s) that can satisfy it. Deliberately names the generic provider id
// (a member of the LLM_PROVIDERS capability vocabulary), NOT a specific
// connector package — core must not hardcode an extension-instance name
// (true-IoC: capabilities come from the manifest/registry, enforced by the
// core→extension instance-coupling gate; pinning a connector package here
// would both fail that gate and re-introduce the topology coupling this issue
// is removing). Shared by the bridge 503 message and any future run-time
// preflight so the wording cannot drift between surfaces.
//
// Two phrasings, matching the two ways a capability goes unsatisfied:
//   - `incompatibleProvider` set (the preferred provider IS available but
//     cannot satisfy the capability) → name the mismatch and the alternatives.
//   - otherwise (no installed+configured provider satisfies the capability)
//     → tell the user to install/configure a connector for one of the
//       satisfying providers.
//
// The providers named are the ones whose ACTIVE connector declares the
// capability (cinatra#5115): core can no longer name a provider whose connector
// is not installed. When no active connector declares the capability, the
// sentence says so and names no provider.
//
// Example (an active connector declares media_input for "gemini"):
//   describeCapabilityRequirement("media_input")
//   → 'This agent requires the "media_input" LLM capability, but no installed
//      and configured LLM provider supports it. Install and configure an LLM
//      connector for one of these providers: gemini.'
// ---------------------------------------------------------------------------

export function describeCapabilityRequirement(
  capability: LlmCapability,
  opts?: { incompatibleProvider?: LlmProvider },
): string {
  const providers = providersForCapability(capability);
  const options = providers.join(", ");
  if (opts?.incompatibleProvider) {
    const head =
      `This agent requires the "${capability}" LLM capability, but the active ` +
      `provider "${opts.incompatibleProvider}" cannot satisfy it. `;
    if (providers.length === 0) {
      return (
        head +
        `No active LLM connector declares this capability. Install and configure ` +
        `an LLM connector that supports it.`
      );
    }
    return head + `Install and configure an LLM connector for one of these providers instead: ${options}.`;
  }
  const head =
    `This agent requires the "${capability}" LLM capability, but no installed ` +
    `and configured LLM provider supports it. `;
  if (providers.length === 0) {
    return (
      head +
      `No active LLM connector declares this capability. Install and configure ` +
      `an LLM connector that supports it.`
    );
  }
  return head + `Install and configure an LLM connector for one of these providers: ${options}.`;
}

// ---------------------------------------------------------------------------
// Per-provider model allowlist (cinatra#5115) — read at USE time from the
// provider's ACTIVATED declaration (`models.allowed`); the connector's manifest
// is the single place a model id is added or removed.
//
// `allowedModelIdsFor(provider)` returns `undefined` when the provider has no
// activated declaration (its connector is not active). Callers decide what that
// means: agent JSON validation SKIPS its model check (OAS-LLM-002), as it
// accepted an agent preferring a provider whose connector is absent and left the
// refusal to dispatch.
//
// `ALLOWED_MODEL_IDS[provider]` is the same lookup as a record (each property is
// a getter evaluated at access time), `[]` when no declaration is activated. The
// bridge dispatch reads it for a provider whose adapter is available, so that
// provider's declaration is activated.
// ---------------------------------------------------------------------------

export function allowedModelIdsFor(provider: string): readonly string[] | undefined {
  return findActivatedLlmProviderDeclaration(provider)?.models.allowed;
}

const NO_MODEL_IDS: readonly string[] = Object.freeze([]);

export const ALLOWED_MODEL_IDS: Readonly<Record<LlmProvider, readonly string[]>> = Object.freeze({
  get openai() {
    return allowedModelIdsFor("openai") ?? NO_MODEL_IDS;
  },
  get anthropic() {
    return allowedModelIdsFor("anthropic") ?? NO_MODEL_IDS;
  },
  get gemini() {
    return allowedModelIdsFor("gemini") ?? NO_MODEL_IDS;
  },
});

// ---------------------------------------------------------------------------
// The default model a provider's connector declares (cinatra#5115), read at USE
// time from its ACTIVATED declaration (`models.default`). Core keeps no default
// model id of its own: a connection with no saved `defaultModel` stores none,
// the connector applies its own default when it serves a call, and a surface
// that must show or pass a model before that (the default-model picker, the
// agent-creation dispatch) reads this. `undefined` when the provider has no
// activated declaration (its connector is not active).
// ---------------------------------------------------------------------------

export function defaultModelIdFor(provider: string): string | undefined {
  return findActivatedLlmProviderDeclaration(provider)?.models.default;
}

// ---------------------------------------------------------------------------
// Zod schema for the optional `metadata.cinatra.llm` block, used by the canonical
// Flow `metadataSchema`. The validator (validate-agent-json.ts) reads the same form
// with `modelSettingsFindings` of the extension check package, and
// scripts/extensions/__tests__/agent-flow-parts-in-the-app.test.mjs compares the two.
//
// The schema itself only enforces shape (unknown provider / unknown
// capability / `.strict()` unknown-key rejection). Cross-field rules
// (preferredModel ∈ the preferred provider's activated `models.allowed`,
// media_input only on a provider whose activated declaration declares it) are
// enforced by the validator post-parse from the activated declarations.
// ---------------------------------------------------------------------------

export const OasCinatraLlmSchema = z
  .object({
    preferredProvider: z.enum(LLM_PROVIDERS).optional(),
    preferredModel: z.string().min(1).optional(),
    capabilityRequired: z.enum(LLM_CAPABILITIES).optional(),
  })
  .strict()
  .optional();

export type OasCinatraLlm = z.infer<typeof OasCinatraLlmSchema>;

// ---------------------------------------------------------------------------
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
// provider. The capability readers above read it.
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
  return soleActivatedDeclaration(provider)?.[1];
}

/** The package whose declaration `findActivatedLlmProviderDeclaration` answers with. */
export function findActivatedLlmProviderDeclarationPackage(provider: string): string | undefined {
  return soleActivatedDeclaration(provider)?.[0];
}

function soleActivatedDeclaration(provider: string): [string, LlmProviderDeclaration] | undefined {
  const declaring = [...activatedLlmProviderDeclarations()].filter(([, d]) => d.provider === provider);
  return declaring.length === 1 ? declaring[0] : undefined;
}
