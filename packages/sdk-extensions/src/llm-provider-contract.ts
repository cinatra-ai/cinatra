// Shared LLM-PROVIDER declaration contract — `cinatra.llmProvider` v1
// (cinatra#1712, epic #1711 "LLM provider capabilities become
// extension-contributed", S1 AC1).
//
// This is the CANONICAL v1 LEAF schema for the versioned top-level
// `cinatra.llmProvider` manifest field: the declaration surface by which each
// LLM connector ships its own capability matrix
// (function_tools / media_input / native_mcp) + model catalog, so core stops
// hardcoding the matrix and keeps only the vocabulary, resolvers, and
// enforcement.
//
// EXACT PUBLIC MIRROR OF THE HOST MODEL. The host-side declaration model lives
// in `@cinatra-ai/agents`'s `packages/agents/src/llm-provider-policy.ts`
// (`LlmProviderDeclarationSchema` + `LLM_PROVIDER_ABI_VERSION` + the
// `NATIVE_MCP_STATUSES` / `MCP_APPROVAL_MODES` / `LLM_PROVIDERS` /
// `LLM_CAPABILITIES` vocabulary + the `BUILD_KNOWN_LLM_PROVIDER_DECLARATIONS`
// catalog). This file is that model's PUBLIC, host-neutral projection — the
// same S1/#1621 discipline `artifact-contract.ts` and the S11a
// `dashboard-contribution-contract.ts` use: it lives in
// `@cinatra-ai/sdk-extensions` (a TRUE LEAF — it imports nothing but `zod` and
// NEVER imports `@cinatra-ai/agents`, which would invert the orchestration →
// agents layering) so a connector extension types its `cinatra.llmProvider`
// claim against the SDK alone. It re-declares the SAME shape rather than
// importing the host module; a drift-guard coupling test in `@cinatra-ai/agents`
// (which MAY depend on this leaf) asserts the two stay byte-for-byte equivalent
// (same ABI version, same vocabularies, same accept/reject verdict on a battery
// of inputs). The host-side projections (the build-known catalog, the two
// resolvers, enforcement) stay in the agents policy leaf; THIS file owns only
// the DECLARATION shape the connector authors + the publish/conformance gate
// share.
//
// WHY THE LEAF (the single-authority rule): both the extension-repo publish
// CONFORMANCE gate (`scripts/extensions/conformance-gate.mjs`, its
// `checkLlmProvider` branch) and any authoring/host reader import the ONE shared
// source so no two of them drift. `cinatra.llmProvider` is a TOP-LEVEL manifest
// field carried on `kind:"connector"` LLM connectors; the gate DERIVES
// the ABI version, provider id pattern and enum vocabularies from this source
// text (never a re-listed copy — the #979 conformance-rules addendum
// principle), so the leaf stays the single authority. The gate hand-mirrors the
// object grammar / cross-field rules as plain JS (it runs on bare `node`, no TS
// toolchain); this schema stays the runtime authority.
//
// FIELD-TOLERANT PARSE (the two-mode discipline). Like `parseArtifactUi` /
// `parseChatViews` / `parseDashboardContribution`, the block is carried as RAW
// `unknown` so a malformed `cinatra.llmProvider` can NEVER reject the
// surrounding connector manifest and drop the connector's other claims:
//  - host / runtime: `{ ok: false }` ⇒ the caller DROPS the provider
//    declaration (the provider falls back to core's build-known catalog /
//    fail-closed resolution) and surfaces `diagnostic` — degrade, never reject
//    the whole extension.
//  - publish / conformance gate: the SAME `{ ok: false }` is rejected
//    FAIL-CLOSED (see {@link validateLlmProviderForPublish}).

import { z } from "zod";
import type {
  LlmAttachmentInputSurface,
  LlmAttachmentRule,
  LlmToolAnswerInputValidation,
  LlmToolAnswerPart,
  LlmToolAnswerRule,
  PreparedLlmToolAnswer,
} from "./llm-provider-adapter-contract";

// ===========================================================================
// Versioning + vocabulary. MIRRORS the host policy leaf's exports of the same
// names. Read AS DATA LITERALS by the conformance gate's rule derivation
// (`scripts/extensions/lib/conformance-rules.mjs`) — never a re-listed copy.
// ===========================================================================

/**
 * The `cinatra.llmProvider` block ABI version (distinct from the SDK ABI). v2
 * (cinatra#2093, epic #2086 S6) is the CURRENT shape: v1 plus the two
 * setup-time provider-choice flags {@link LlmProviderDeclaration.defaultCapable}
 * and {@link LlmProviderDeclaration.wizardEligible}. A connector declaring a
 * different value is rejected at the publish/conformance gate. Read AS A
 * LITERAL by the gate's rule derivation (`loadLiveRules` →
 * `extractNumberConst`) — never a re-listed copy (#979 addendum principle).
 * Byte-mirror of `LLM_PROVIDER_ABI_VERSION` in the host `llm-provider-policy.ts`.
 */
export const LLM_PROVIDER_ABI_VERSION = 2 as const;

/**
 * The RETIRING v1 ABI version. Kept as a named literal (not an inline `1`) so
 * the transitional acceptance path below, the retirement ratchet, and the tests
 * that pin it all read the SAME authority — and so deleting the transitional
 * path is a single, greppable edit.
 *
 * The publish/conformance gate NEVER accepts it: a connector RELEASE must be
 * v2. Only the HOST's runtime parse accepts it, and only for a provider on
 * {@link LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST}.
 */
export const LLM_PROVIDER_ABI_VERSION_V1_LEGACY = 1 as const;

// Declaration ids use strict lowercase kebab case, up to 64 characters, like other SDK ids.
export const LLM_PROVIDER_ID_PATTERN = "^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$";

// Core offers and routes calls to these providers.
export const LLM_PROVIDERS = ["openai", "anthropic", "gemini"] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

/**
 * The closed capability vocabulary — the exact KEY set of the `capabilities`
 * object. Byte-mirror of `LLM_CAPABILITIES` in the host policy leaf. Derived as
 * a data array by the conformance gate (the required capability keys).
 */
export const LLM_CAPABILITIES = ["media_input", "function_tools", "native_mcp"] as const;
export type LlmCapability = (typeof LLM_CAPABILITIES)[number];

/**
 * native_mcp status vocabulary. Three values so a connector can ship the
 * translator code ahead of flipping the declaration (the dormant-Gemini
 * ordering the epic requires):
 *   - "native"      → the provider satisfies native_mcp today.
 *   - "unsupported" → the provider cannot satisfy native_mcp (fail-closed;
 *                     function-tool emulation does NOT qualify — the MCP
 *                     Injection Rule).
 *   - "dormant"     → translator present but the declaration is not flipped on;
 *                     effective capability is provably false until a later
 *                     connector release sets "native".
 * Byte-mirror of `NATIVE_MCP_STATUSES` in the host policy leaf.
 */
export const NATIVE_MCP_STATUSES = ["native", "unsupported", "dormant"] as const;
export type NativeMcpStatus = (typeof NATIVE_MCP_STATUSES)[number];

/**
 * Approval vocabulary a connector's native-MCP surface declares it can honour
 * ("unsupported" ⇒ the connector cannot honour an approval_required toolbox;
 * S2 refuses it fail-closed). Byte-mirror of `MCP_APPROVAL_MODES` in the host
 * policy leaf.
 */
export const MCP_APPROVAL_MODES = ["auto_execute", "approval_required", "unsupported"] as const;
export type McpApprovalMode = (typeof MCP_APPROVAL_MODES)[number];

/**
 * The skill delivery transports a connector may declare in the optional
 * `skillDeliveryTransport` key (cinatra#5112). The names are the transport
 * names of `SkillDeliveryMode`; none names a provider. Core reads a declared
 * transport first and uses its own provider map only when none is declared.
 * Byte-mirror of `LLM_SKILL_DELIVERY_TRANSPORTS` in the host policy leaf.
 */
export const LLM_SKILL_DELIVERY_TRANSPORTS = [
  "hosted_shell",
  "system_prompt_inline",
  "provider_container",
] as const;
export type LlmSkillDeliveryTransport = (typeof LLM_SKILL_DELIVERY_TRANSPORTS)[number];

// ===========================================================================
// ABI v2 — the setup-time provider-choice flags (cinatra#2093, epic #2086 S6).
//
// Before S6, "which providers may be the GLOBAL default" was an imperative
// core secret spread across four fenced sites (the connector-config
// eligibility set, its write-refusal, and two implicit-global exclusion lists
// in the LLM registry/orchestrator), each hardcoding `["openai", "gemini"]` so
// Anthropic was architecturally barred from ever being the default. v2 makes
// that a DECLARED property of the provider, so the four sites all DERIVE from
// one authority instead of re-listing a set:
//
//   defaultCapable  — may this provider be the resolved GLOBAL default (the
//                     value stored in `llm_default_provider`)? Fail-closed:
//                     an undeclared/unknown provider is NOT default-capable.
//   wizardEligible  — may the SETUP WIZARD offer this provider as the owner's
//                     first-run choice? A strict SUBSET of defaultCapable
//                     (enforced by a cross-field refine): the wizard's only
//                     job is to commit the stored default, so offering a
//                     provider that can never BE the default is incoherent.
//                     Gemini declares `true/false` — a perfectly valid global
//                     default, but admin-configured after setup rather than
//                     offered in the first-run wizard.
//
// The optional `probeNativeSkills` member that S6 also adds is a RUNTIME
// surface member on `LlmProviderSurface` (host-connector-services-contract),
// NOT a manifest claim: whether a provider's EFFECTIVE, as-configured MCP mode
// accepts `container.skills` is a live property of the stored connection
// (an Anthropic key in `function-tools` mode rejects every `container.skills`
// request while declaring native_mcp "native"), and a manifest can only ever
// state an intent. The declaration says "I can be probed"; the surface does
// the probing.
// ===========================================================================

/**
 * The BUILD-KNOWN v2 flag matrix — the single authority for the two S6 flags,
 * consumed by every layer that cannot import the host policy leaf.
 *
 * WHY IT LIVES IN THE LEAF: `@cinatra-ai/agents` depends on `@cinatra-ai/llm`
 * (not the reverse), so `packages/llm`'s resolvers and `src/lib/database.ts`'s
 * eligibility chokepoint cannot read the host catalog
 * (`BUILD_KNOWN_LLM_PROVIDER_DECLARATIONS`) without inverting the layering.
 * They read THIS table instead, and the host catalog COMPOSES its own
 * declarations from it (never re-listing the values) so the two can never
 * drift. The existing agents↔sdk drift-guard coupling test pins that.
 *
 * The matrix is the one ratified by cinatra#2093: OpenAI `true/true`,
 * Anthropic `true/true` (the un-fencing), Gemini `true/false`.
 */
export const BUILD_KNOWN_LLM_PROVIDER_FLAGS: Readonly<
  Record<LlmProvider, Readonly<{ defaultCapable: boolean; wizardEligible: boolean }>>
> = Object.freeze({
  openai: Object.freeze({ defaultCapable: true, wizardEligible: true }),
  anthropic: Object.freeze({ defaultCapable: true, wizardEligible: true }),
  gemini: Object.freeze({ defaultCapable: true, wizardEligible: false }),
});

/**
 * TRANSITIONAL v1-RETIREMENT RATCHET (cinatra#2093).
 *
 * The ONLY providers whose still-published v1 `cinatra.llmProvider` block the
 * HOST accepts at runtime. Every other provider's v1 block is DROPPED exactly
 * like a malformed one (degrade to the build-known catalog + a diagnostic), and
 * the publish/conformance gate refuses v1 unconditionally, so no NEW v1
 * declaration can ever enter the ecosystem.
 *
 * WHY IT EXISTS: the host pins connector source by SHA
 * (`cinatra-dev-extensions.lock.json` / `cinatra-required-extensions.lock.json`)
 * and those pins only advance AFTER the connector PRs merge — and the
 * production `packageVersion` pins only on the owner's release wave. Between
 * this change landing and that wave, the pinned Gemini connector still carries
 * its v1 block. Refusing it would strand the Gemini model catalog on the stale
 * build-known values for the whole window.
 *
 * RATCHET (enforced by `llm-provider-contract.test.ts`): the allowlist may only
 * ever SHRINK, every member must have an entry in
 * {@link BUILD_KNOWN_LLM_PROVIDER_FLAGS}, and the migration below must assign
 * EXACTLY those flags — so the shim can never invent a capability the real v2
 * declaration does not grant. When the wave lands and the pins carry v2, this
 * const goes to `[]` and the acceptance path below is deleted in one edit.
 */
export const LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST = ["gemini"] as const;

// ===========================================================================
// The declaration schema — the EXACT shape every LLM connector's
// `cinatra.llmProvider` manifest block conforms to. `.strict()` everywhere so
// an unknown key fails closed at parse time. Byte-mirror of the host policy
// leaf's `LlmProvider*Schema` family.
// ===========================================================================

export const LlmProviderNativeMcpSchema = z
  .object({
    status: z.enum(NATIVE_MCP_STATUSES),
    // Transport metadata (S2 persists + enforces it). Optional in S1; when
    // absent the injection layer treats it as `unknown` and refuses
    // unsupported transports fail-closed in S2.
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

const LlmProviderIdSchema = z.string().regex(new RegExp(LLM_PROVIDER_ID_PATTERN));

export const LlmProviderDeclarationSchema = z
  .object({
    abiVersion: z.literal(LLM_PROVIDER_ABI_VERSION),
    provider: LlmProviderIdSchema,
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
  // Cross-field rule: wizard eligibility is a strict SUBSET of default
  // capability. The wizard's ONLY act is committing the stored default, so a
  // wizard-eligible provider that could never BE the default would render a
  // choice the commit step must then refuse — an incoherent declaration, and
  // exactly the kind of drift a `.strict()` ABI exists to reject at the gate
  // rather than discover at setup time.
  .refine((d) => !d.wizardEligible || d.defaultCapable, {
    message: "wizardEligible requires defaultCapable (wizard eligibility is a subset of default capability)",
    path: ["wizardEligible"],
  });

/**
 * The RETIRING v1 declaration shape — v2 minus the two S6 flags. Kept ONLY to
 * drive the transitional host-side acceptance path
 * ({@link LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST}); the publish/conformance gate
 * never consults it. Deleted with the allowlist.
 */
export const LlmProviderDeclarationV1LegacySchema = z
  .object({
    abiVersion: z.literal(LLM_PROVIDER_ABI_VERSION_V1_LEGACY),
    provider: LlmProviderIdSchema,
    capabilities: LlmProviderCapabilitiesSchema,
    models: LlmProviderModelsSchema,
  })
  .strict();

export type LlmProviderNativeMcp = z.infer<typeof LlmProviderNativeMcpSchema>;
export type LlmProviderCapabilities = z.infer<typeof LlmProviderCapabilitiesSchema>;
export type LlmProviderModels = z.infer<typeof LlmProviderModelsSchema>;
export type LlmProviderDeclaration = z.infer<typeof LlmProviderDeclarationSchema>;

// ===========================================================================
// Tolerant parse + fail-closed publish wrapper (the two-mode discipline).
// ===========================================================================

export type LlmProviderParseResult =
  | {
      ok: true;
      declaration: LlmProviderDeclaration;
      /**
       * True when the input was an accepted LEGACY v1 block that this parse
       * MIGRATED to v2 by assigning the provider's
       * {@link BUILD_KNOWN_LLM_PROVIDER_FLAGS} entry. Callers that must not
       * silently normalise (the publish gate) branch on it; the host uses it
       * only for its boot diagnostic. Absent/false on a native v2 block.
       */
      migratedFromV1?: true;
    }
  | { ok: false; diagnostic: string };

/**
 * SANITIZE a zod validation failure into a single-line diagnostic that echoes
 * only the failing PATH + zod issue CODE — never a received value — so a
 * hostile manifest can't smuggle content into host logs / the boot diagnostic
 * (the same discipline as the S1 `parseArtifactUi` / S9-a `parseChatViews`
 * sanitizers).
 */
function sanitizeLlmProviderDiagnostic(error: z.ZodError): string {
  const parts = error.issues.slice(0, 6).map((issue) => {
    const at = issue.path.length ? issue.path.join(".") : "<root>";
    return `${at} (${issue.code})`;
  });
  const suffix = error.issues.length > 6 ? "; …" : "";
  return `cinatra.llmProvider is invalid: ${parts.join("; ")}${suffix}`;
}

/**
 * TOLERANT validator for the `cinatra.llmProvider` block (the S1 `parseArtifactUi`
 * discipline). NEVER throws and NEVER implies the surrounding manifest is
 * invalid:
 *  - host / runtime: on `{ ok: false }` the caller DROPS the provider
 *    declaration (falls back to core's build-known catalog / fail-closed
 *    resolution) and surfaces `diagnostic` — degrade, never reject the whole
 *    extension.
 *  - publish / conformance gate: the SAME `{ ok: false }` is rejected
 *    fail-closed (see {@link validateLlmProviderForPublish}).
 */
export function parseLlmProvider(input: unknown): LlmProviderParseResult {
  const parsed = LlmProviderDeclarationSchema.safeParse(input);
  if (parsed.success) return { ok: true, declaration: parsed.data };
  const migrated = migrateAllowlistedV1Declaration(input);
  if (migrated) return { ok: true, declaration: migrated, migratedFromV1: true };
  return { ok: false, diagnostic: sanitizeLlmProviderDiagnostic(parsed.error) };
}

/**
 * TRANSITIONAL (cinatra#2093): accept a still-pinned LEGACY v1 block from a
 * provider on {@link LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST} and migrate it to v2
 * by assigning that provider's {@link BUILD_KNOWN_LLM_PROVIDER_FLAGS} entry —
 * NEVER by inventing flags from the v1 content, which carries no signal about
 * either. Returns `null` (⇒ the caller's normal fail path runs) for anything
 * else, so a v1 block from a NON-allowlisted provider is dropped exactly like a
 * malformed one and no new v1 declaration can ever be accepted.
 *
 * Deleted together with the allowlist once the release wave lands v2 pins.
 */
function migrateAllowlistedV1Declaration(input: unknown): LlmProviderDeclaration | null {
  const legacy = LlmProviderDeclarationV1LegacySchema.safeParse(input);
  if (!legacy.success) return null;
  const allowlisted = LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST.find(
    (provider) => provider === legacy.data.provider,
  );
  if (!allowlisted) return null;
  const flags = BUILD_KNOWN_LLM_PROVIDER_FLAGS[allowlisted];
  // Defense-in-depth: an allowlist member with no flag entry is a ratchet
  // violation (the unit test pins it) — fail closed rather than guess.
  if (!flags) return null;
  // Re-parse through the v2 schema so the migrated value is subject to EXACTLY
  // the same validation (incl. the wizardEligible⇒defaultCapable refine) as a
  // natively-declared v2 block — the shim gets no privileged path.
  const promoted = LlmProviderDeclarationSchema.safeParse({
    ...legacy.data,
    abiVersion: LLM_PROVIDER_ABI_VERSION,
    defaultCapable: flags.defaultCapable,
    wizardEligible: flags.wizardEligible,
  });
  return promoted.success ? promoted.data : null;
}

/**
 * PUBLISH/authoring verdict wrapper: the authoring/publish path is FAIL-CLOSED
 * on the `cinatra.llmProvider` block (unlike the host path, which DEGRADES an
 * unsupported block to core's fallback). Any diagnostic from
 * {@link parseLlmProvider} becomes a validation error here.
 */
export function validateLlmProviderForPublish(input: unknown): { valid: boolean; errors: string[] } {
  // Deliberately NOT `parseLlmProvider`: the publish path must never accept the
  // transitional v1 migration. A RELEASE is exactly the moment a connector can
  // (and must) carry v2 — accepting v1 here would let the retiring shape
  // re-enter the ecosystem through the one door the ratchet exists to close.
  const parsed = LlmProviderDeclarationSchema.safeParse(input);
  if (parsed.success) return { valid: true, errors: [] };
  return { valid: false, errors: [sanitizeLlmProviderDiagnostic(parsed.error)] };
}

// ===========================================================================
// v2 flag projections (cinatra#2093, epic #2086 S6). PURE + host-neutral: the
// single derivation every un-fenced site calls instead of re-listing a set.
// ===========================================================================

/**
 * May `declaration`'s provider be the resolved GLOBAL default? The derivation
 * that REPLACES the four hardcoded `["openai", "gemini"]` fences.
 */
export function declarationIsDefaultCapable(declaration: LlmProviderDeclaration): boolean {
  return declaration.defaultCapable === true;
}

/**
 * May the setup wizard OFFER `declaration`'s provider as the first-run choice?
 * Re-asserts the subset invariant at read time so a declaration that reached a
 * consumer through some path other than {@link parseLlmProvider} (a hand-built
 * literal, a test fixture) still cannot be wizard-eligible without being
 * default-capable.
 */
export function declarationIsWizardEligible(declaration: LlmProviderDeclaration): boolean {
  return declaration.wizardEligible === true && declaration.defaultCapable === true;
}

/** Providers in `catalog` that may be the resolved global default, in catalog order. */
export function providersWithDefaultCapable(
  catalog: Readonly<Partial<Record<LlmProvider, LlmProviderDeclaration>>>,
): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => {
    const d = catalog[p];
    return d ? declarationIsDefaultCapable(d) : false;
  });
}

/** Providers in `catalog` the setup wizard may offer, in catalog order. */
export function providersWithWizardEligible(
  catalog: Readonly<Partial<Record<LlmProvider, LlmProviderDeclaration>>>,
): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => {
    const d = catalog[p];
    return d ? declarationIsWizardEligible(d) : false;
  });
}

/**
 * The BUILD-KNOWN default-capable set — the flag-table projection every layer
 * below `@cinatra-ai/agents` uses (`packages/llm`'s two implicit-global
 * resolvers, `src/lib/database.ts`'s eligibility chokepoint). Order follows
 * {@link LLM_PROVIDERS}.
 */
export function buildKnownDefaultCapableProviders(): LlmProvider[] {
  return LLM_PROVIDERS.filter((p) => BUILD_KNOWN_LLM_PROVIDER_FLAGS[p].defaultCapable);
}

/** The BUILD-KNOWN wizard-eligible set (the providers `/setup/model` may offer). */
export function buildKnownWizardEligibleProviders(): LlmProvider[] {
  return LLM_PROVIDERS.filter(
    (p) =>
      BUILD_KNOWN_LLM_PROVIDER_FLAGS[p].wizardEligible &&
      BUILD_KNOWN_LLM_PROVIDER_FLAGS[p].defaultCapable,
  );
}

/**
 * Does `declaration` (as-declared, ignoring live activation) satisfy
 * `capability`? Fail-closed on native_mcp: only status "native" qualifies —
 * "dormant" and "unsupported" both return false. Byte-mirror of the host policy
 * leaf's `declarationSatisfiesCapability` — the pure, host-neutral projection an
 * authoring surface can share without importing `@cinatra-ai/agents`.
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
// The check of an LLM provider adapter's `attachmentInput` (cinatra#5113).
// The shape and its documentation are in `./llm-provider-adapter-contract`
// (`LlmAttachmentInputSurface`), which re-exports this check. It lives in this
// module because the host's provider registry already loads it: the host reads
// a statement without loading a further module on its routes.
// ---------------------------------------------------------------------------

/** The answer of {@link validateLlmAttachmentInput}. */
export type LlmAttachmentInputValidation =
  | { readonly ok: true; readonly value: LlmAttachmentInputSurface }
  | { readonly ok: false; readonly problems: readonly string[] };

const ATTACHMENT_MIME_ENTRY = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:[a-z0-9][a-z0-9!#$&^_.+-]*)?$/;

/** A dense copy of a list of strings, or null. A hole in a sparse list is read
 *  as `undefined`, so it fails here instead of being skipped. */
function stringListCopy(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const copy: unknown[] = Array.from(value);
  return copy.every((v) => typeof v === "string") ? (copy as string[]) : null;
}

function checkPrefixes(value: unknown, at: string, problems: string[]): string[] {
  const prefixes = stringListCopy(value);
  if (!prefixes?.length) {
    problems.push(`${at}.modelPrefixes must be a non-empty list of strings`);
    return [];
  }
  for (const p of prefixes) {
    if (p.length === 0 || p !== p.toLowerCase()) {
      problems.push(`${at}.modelPrefixes: ${JSON.stringify(p)} must be non-empty and lowercase`);
    }
  }
  return prefixes;
}

function checkMimeTypes(value: unknown, at: string, problems: string[], nonEmpty = false): string[] {
  const types = stringListCopy(value);
  if (!types || (nonEmpty && !types.length)) {
    problems.push(`${at} must be ${nonEmpty ? "a non-empty" : "a"} list of strings`);
    return [];
  }
  for (const m of types) {
    if (!ATTACHMENT_MIME_ENTRY.test(m)) {
      problems.push(`${at}: ${JSON.stringify(m)} must be a lowercase "type/subtype" or a family "type/"`);
    }
  }
  return types;
}

function checkRules(rules: unknown[], problems: string[]): LlmAttachmentRule[] {
  const copies: LlmAttachmentRule[] = [];
  rules.forEach((rule: unknown, index) => {
    const at = `attachmentInput.rules[${index}]`;
    if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
      problems.push(`${at} must be an object`);
      return;
    }
    const r = rule as Record<string, unknown>;
    const before = problems.length;
    const modelPrefixes = checkPrefixes(r.modelPrefixes, at, problems);
    const mimeTypes = checkMimeTypes(r.mimeTypes, `${at}.mimeTypes`, problems, true);
    const { maxBytes, nativeKind, cacheTtlMs, providerFileIdIsUrl } = r;
    if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      problems.push(`${at}.maxBytes must be a positive whole number`);
    }
    if (typeof nativeKind !== "string" || nativeKind.length === 0) {
      problems.push(`${at}.nativeKind must be a non-empty string`);
    }
    if (typeof cacheTtlMs !== "number" || !Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0) {
      problems.push(`${at}.cacheTtlMs must be a whole number, 0 or more`);
    }
    if (providerFileIdIsUrl !== undefined && typeof providerFileIdIsUrl !== "boolean") {
      problems.push(`${at}.providerFileIdIsUrl must be true or false when set`);
    }
    if (problems.length > before) return;
    copies.push(
      Object.freeze({
        modelPrefixes: Object.freeze(modelPrefixes),
        mimeTypes: Object.freeze(mimeTypes),
        maxBytes: maxBytes as number,
        nativeKind: nativeKind as string,
        cacheTtlMs: cacheTtlMs as number,
        ...(providerFileIdIsUrl === true ? { providerFileIdIsUrl: true } : {}),
      }),
    );
  });
  return copies;
}

/**
 * Check a value against `LlmAttachmentInputSurface` (the optional
 * `attachmentInput` member of `LlmProviderAdapter`). Pure; it never throws: a
 * value it cannot read (a sparse list, a getter that throws) is a problem. The
 * host reads an adapter's `attachmentInput` only through this check: a value
 * that fails it is not used, and no attachment is handed to that provider as a
 * file. The answer on success is a frozen copy, so a later change to the
 * adapter's own object does not change what the host read.
 */
export function validateLlmAttachmentInput(value: unknown): LlmAttachmentInputValidation {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, problems: ["attachmentInput must be an object with a `rules` list"] };
    }
    const rules = (value as { rules?: unknown }).rules;
    if (!Array.isArray(rules)) {
      return { ok: false, problems: ["attachmentInput.rules must be a list"] };
    }
    const problems: string[] = [];
    const copies = checkRules(Array.from(rules as unknown[]), problems);
    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, value: Object.freeze({ rules: Object.freeze(copies) }) };
  } catch (error) {
    return {
      ok: false,
      problems: [
        `attachmentInput could not be read: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

// Tool answers (cinatra#7742). An empty answer list allows message-only models.
export function validateLlmToolAnswerInput(value: unknown): LlmToolAnswerInputValidation {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, problems: ["toolAnswerInput must be an object with a `rules` list"] };
    }
    const rules = (value as { rules?: unknown }).rules;
    if (!Array.isArray(rules)) {
      return { ok: false, problems: ["toolAnswerInput.rules must be a list"] };
    }
    const problems: string[] = [];
    const copies: LlmToolAnswerRule[] = [];
    Array.from(rules).forEach((rule: unknown, index) => {
      const at = `toolAnswerInput.rules[${index}]`;
      if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
        problems.push(`${at} must be an object`);
        return;
      }
      const r = rule as Record<string, unknown>;
      const message = r.messageMimeTypes;
      const maxBytes = r.maxBytes;
      if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        problems.push(`${at}.maxBytes must be a positive whole number`);
      }
      copies.push(Object.freeze({
        modelPrefixes: Object.freeze(checkPrefixes(r.modelPrefixes, at, problems)),
        answerMimeTypes: Object.freeze(checkMimeTypes(r.answerMimeTypes, `${at}.answerMimeTypes`, problems)),
        ...(message === undefined ? {} : {
          messageMimeTypes: Object.freeze(checkMimeTypes(message, `${at}.messageMimeTypes`, problems)),
        }),
        maxBytes: maxBytes as number,
      }));
    });
    if (problems.length) return { ok: false, problems };
    return { ok: true, value: Object.freeze({ rules: Object.freeze(copies) }) };
  } catch {
    return { ok: false, problems: ["toolAnswerInput could not be read"] };
  }
}

/**
 * In characters of the text as it is sent, for a plain answer its JSON. 40,000
 * characters of content fit when the fields around them and their escaping add
 * at most 20,000; content of mostly quotation marks or line ends is cut earlier.
 */
export const LLM_TOOL_ANSWER_TEXT_LIMIT = 60_000;

function cutTextPart(text: string, total: number, shown: number): string {
  let end = LLM_TOOL_ANSWER_TEXT_LIMIT - shown;
  // A pair can also straddle two text parts. Never leave a high surrogate at the cut.
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end) + `\nThe tool answer was cut. Showing ${shown + end} of ${total} characters.`;
}

export function cutLlmToolAnswerText(text: string): string {
  return text.length <= LLM_TOOL_ANSWER_TEXT_LIMIT ? text : cutTextPart(text, text.length, 0);
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The language's own tag of a byte array: "Uint8Array" for one of any realm and for a Buffer, undefined for a look-alike or a Proxy. */
const typedArrayTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  Symbol.toStringTag,
)!.get!;

function isByteArray(value: unknown): value is Uint8Array {
  return typedArrayTag.call(value) === "Uint8Array";
}

/**
 * The only place that reads what a tool returned. It copies the answer in the
 * order in which `JSON.stringify` reads it, a list by its length and indexes and
 * an object by its keys, and reads each property once. All later steps use the
 * copy. It accepts null, strings, booleans, finite numbers, lists, plain objects
 * and byte arrays, and throws for everything that JSON would refuse, leave out
 * without a word or turn into something else, a `toJSON` function too. Two
 * changes are meant: -0 is sent as 0, and a field that is `undefined` is left
 * out, like a missing one. `above` are the objects around `value`: one of them
 * again is a cycle.
 */
function copyAnswer(value: unknown, above: Set<object> = new Set()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || above.has(value)) throw new TypeError("JSON cannot express this value");
  // Memory of their own, also for shared memory. It throws for detached bytes.
  if (isByteArray(value)) return new Uint8Array(value);
  // A `toJSON` of the object's own is one of the fields below.
  if (!Object.hasOwn(value, "toJSON") && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    throw new TypeError("An object that writes its own JSON");
  }
  above.add(value);
  const copy = Array.isArray(value) ? copyList(value, above) : copyPlainObject(value, above);
  above.delete(value);
  return copy;
}

function copyList(list: readonly unknown[], above: Set<object>): unknown[] {
  const length = list.length;
  // A list has one more own key, its length. JSON leaves out any other.
  if (Reflect.ownKeys(list).length !== length + 1) throw new TypeError("A list with holes or extra fields");
  const copy: unknown[] = [];
  for (let index = 0; index < length; index++) copy.push(copyAnswer(list[index], above));
  return copy;
}

function copyPlainObject(value: object, above: Set<object>): Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  // The second test is for a plain object of any realm.
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) throw new TypeError("Not a plain object");
  const keys = Object.keys(value);
  // JSON leaves out a hidden field and a field with a symbol as its key.
  if (keys.length !== Reflect.ownKeys(value).length) throw new TypeError("A field that JSON leaves out");
  const fields: [string, unknown][] = [];
  for (const key of keys) {
    const field = (value as Record<string, unknown>)[key];
    if (field !== undefined) fields.push([key, copyAnswer(field, above)]);
  }
  return Object.fromEntries(fields);
}

/** The JSON of a copied plain answer. Bytes belong into a file part only. */
function plainAnswerJson(copy: unknown): string {
  return JSON.stringify(copy, (_key, value: unknown) => {
    if (isByteArray(value)) throw new TypeError("Bytes outside a file part");
    return value;
  });
}

/** Checks one part of a copied answer; a wrong part throws. */
function checkPart(copy: unknown): LlmToolAnswerPart {
  const part = copy as LlmToolAnswerPart | null;
  if (part?.type === "text") {
    if (typeof part.text === "string") return { type: "text", text: part.text };
  } else if (part?.type === "image" || part?.type === "file") {
    const { type, mimeType, name, bytes } = part;
    if (
      typeof mimeType === "string" && ATTACHMENT_MIME_ENTRY.test(asciiLower(mimeType)) &&
      !mimeType.endsWith("/") && typeof name === "string" && isByteArray(bytes)
    ) {
      return { type, mimeType, name, bytes };
    }
  }
  throw new TypeError("Invalid tool answer part");
}

// The tool supplies the names, the media types and the number of files, so the
// notes about them have limits of their own.
const NOTE_LABEL_LIMIT = 200;
const NOTE_LIMIT = 100;

function noteLabel(text: string): string {
  if (text.length <= NOTE_LABEL_LIMIT) return text;
  return `${text.slice(0, NOTE_LABEL_LIMIT).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * Takes what a function tool returned: a plain answer or an `LlmToolAnswer`.
 * What `copyAnswer` does not accept gives the one sentence below, a Date too: a
 * tool returns a date as text. The tool cannot change the result later.
 *
 * Only the text parts spend the shared limit. Notes about files survive a cut.
 */
export function prepareLlmToolAnswer(value: unknown, input: unknown, modelId: string): PreparedLlmToolAnswer {
  const textOnly = (text: string): PreparedLlmToolAnswer => ({ answer: [{ type: "text", text }], message: [] });
  let parts: LlmToolAnswerPart[];
  try {
    const copy = copyAnswer(value);
    const marked = copy as { cinatraToolAnswer?: unknown; parts?: unknown } | null;
    // Only the exact mark opts in; any other value of the field is the tool's own data.
    if (marked?.cinatraToolAnswer !== 1) return textOnly(cutLlmToolAnswerText(plainAnswerJson(copy)));
    if (!Array.isArray(marked.parts) || !marked.parts.length) throw new TypeError("Invalid tool answer parts");
    parts = marked.parts.map(checkPart);
  } catch {
    return textOnly("The tool's answer could not be read.");
  }

  const checked = validateLlmToolAnswerInput(input);
  const model = asciiLower(modelId);
  const rule = checked.ok
    ? checked.value.rules.find((r) => r.modelPrefixes.some((p) => model.startsWith(p)))
    : undefined;
  const total = parts.reduce((n, part) => n + (part.type === "text" ? part.text.length : 0), 0);
  const answer: LlmToolAnswerPart[] = [];
  const message: LlmToolAnswerPart[] = [];
  let shown = 0;
  let cut = false;
  let notes = 0;
  const note = (text: string) => {
    if (++notes <= NOTE_LIMIT) answer.push({ type: "text", text });
  };
  for (const part of parts) {
    if (part.type === "text") {
      if (cut) continue;
      const remaining = LLM_TOOL_ANSWER_TEXT_LIMIT - shown;
      if (total > LLM_TOOL_ANSWER_TEXT_LIMIT && part.text.length >= remaining) {
        answer.push({ type: "text", text: cutTextPart(part.text, total, shown) });
        cut = true;
      } else {
        answer.push(part);
        shown += part.text.length;
      }
      continue;
    }
    const name = noteLabel(part.name);
    const mime = asciiLower(part.mimeType);
    const accepts = (entry: string) => entry.endsWith("/") ? mime.startsWith(entry) : mime === entry;
    const inAnswer = rule?.answerMimeTypes.some(accepts) ?? false;
    if (!rule || (!inAnswer && !rule.messageMimeTypes?.some(accepts))) {
      note(`This model cannot open ${name} (${noteLabel(part.mimeType)}).`);
    } else if (part.bytes.byteLength > rule.maxBytes) {
      const sizes = `${part.bytes.byteLength} bytes; at most ${rule.maxBytes}`;
      note(`${name} is too large for this model (${sizes}).`);
    } else if (inAnswer) {
      answer.push(part);
    } else {
      message.push(part);
      note(`${name} follows in the next message.`);
    }
  }
  if (notes > NOTE_LIMIT) {
    answer.push({ type: "text", text: `Notes about ${notes - NOTE_LIMIT} more files are left out.` });
  }
  return { answer, message };
}
