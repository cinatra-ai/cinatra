// Shared SEMANTIC-ARTIFACT manifest contract.
//
// Lives in the SDK so an `kind:"artifact"` extension depends ONLY on
// `@cinatra-ai/sdk-extensions` to type its `cinatra.artifact` manifest and never
// imports the internal host package `@cinatra-ai/objects`. The concrete artifact
// registry + matcher runtime stay host-side in `@cinatra-ai/objects`; this module
// is the schema-only, host-neutral manifest contract the 14 artifact extensions
// declare against.
//
// Consumed by all *-artifact extensions. Structurally identical to
// the `@cinatra-ai/objects` source of truth (objects keeps its own copy for the
// host runtime; they are the same shape so cross-assignability holds).

import { z } from "zod";
import { SDK_EXTENSIONS_ABI_VERSION, isSdkAbiRangeSatisfied } from "./register";

export type ArtifactRepresentationForms = {
  file?: { mimeTypes: string[] };
  connectorRef?: { resolvedMimeTypes: string[] };
  dashboard?: true;
};

export type ArtifactTemplateVariant = {
  id: string;
  form: "file" | "connectorRef" | "dashboard";
  mimeType: string;
  path: string;
  default?: boolean;
};

export type ArtifactSkillBundle = {
  authoring?: string[];
  matchers?: string[];
  validators?: string[];
  enrichers?: string[];
};

/**
 * A manifest `objectTypes` claim entry (cinatra#1432): the claimant declares
 * a claim over one TYPED object type. Structural twin of the zod schema in
 * `@cinatra-ai/objects`'s `./claims` (`artifactObjectTypeClaimManifestSchema`)
 * — this SDK copy stays type-only and structurally IDENTICAL to the
 * `@cinatra-ai/objects` source of truth (`ArtifactObjectTypeClaim` in
 * `packages/objects/src/types.ts`); the objects-contract parity guard pins them
 * equal. Exported from the SDK public surface so a `kind:"artifact"` pack can
 * type its claim array without importing the internal host package.
 */
export type ArtifactObjectTypeClaim = {
  /** The claimed object type id (`@scope/package:local-id`). */
  type: string;
  /** Claim kind — arbitration is kind-over-scope (dedicated beats default). */
  claim: "dedicated" | "default";
  /** The kind of core record the rows of this type stand for, for example
   * `dashboard`. The access rule of that record holds for the row. Only on a
   * type this package owns, and only a kind the application knows. */
  coreRecord?: string;
  /** Per-claim disposition payload (the claim registry's strict union). */
  dispositions?: {
    projection: "raw" | "artifact-safe" | "none";
    pinnable?: boolean;
    snapshotPolicy?: "content" | "metadata" | "none";
    redactionPolicyVersion?: string;
    sensitivity?: "normal" | "sensitive";
    /** Mutability class (cinatra#1449) — how the claimed rows may change
     * (`draftable` | `record` | `external`); a claim may only NARROW the
     * registering type's `lifecycle.mutableBy`, never widen it. Structural twin
     * of `ArtifactMutability` in objects' `./claims`; the claims test pins them
     * equal. */
    mutability?: "draftable" | "record" | "external";
  };
  /** Inline JSON Schema for the claimed type's rows (schema-source rule:
   * required unless self-registered or dependency-registered). */
  schema?: Record<string, unknown>;
};

export type SemanticArtifactManifest = {
  accepts: ArtifactRepresentationForms;
  satisfies?: string[];
  templates?: ArtifactTemplateVariant[];
  skills?: ArtifactSkillBundle;
  agentDependencies?: string[];
  /**
   * Per-extension matcher confidence floor (0..1). The matcher runtime asserts
   * this artifact type only when the classifier's returned confidence ≥ this
   * value. The runtime defaults to 0.7 when absent.
   */
  matcherConfidenceThreshold?: number;
  /**
   * Claims over TYPED object rows (cinatra#1432, epic #1424): installing this
   * extension reserves→activates these claims in the durable claim registry;
   * uninstalling retires them. Optional — a purely semantic artifact extension
   * (representation forms only) declares none. Structurally IDENTICAL to the
   * `@cinatra-ai/objects` `SemanticArtifactManifest.objectTypes` field; the
   * objects-contract parity guard pins the two copies equal.
   */
  objectTypes?: ArtifactObjectTypeClaim[];
  /**
   * The versioned `cinatra.artifact.ui` block (cinatra#1621, epic #1620): an
   * artifact extension declares an extension-shipped renderer per v1 slot
   * (`detail`/`preview`). Optional — a purely declarative artifact extension
   * (representation forms + skills only) ships none and renders generically.
   * PARSED FIELD-TOLERANTLY: an unsupported/invalid `ui` never rejects the
   * whole manifest (never drops type registration or `objectTypes` claims) —
   * it degrades-with-diagnostic at boot and is rejected fail-closed at the
   * publish/conformance gate. See {@link parseArtifactUi}.
   */
  ui?: ArtifactUiManifest;
};

/**
 * Counterpart on the AGENT-extension side: deterministic agents declare the
 * semantic artifact types they produce. Schema-only.
 *
 * `extension` names the REQUIRED artifact-kind dependency that provides the
 * produced type; `objectTypeId` is the OPTIONAL exact `@scope/pkg:local-id`
 * discriminator (cinatra#1788) that pins production to ONE claimed type of a
 * multi-type artifact pack. Mirrors the `@cinatra-ai/objects`
 * `SemanticArtifactRef`; the objects-contract parity guard pins them equal.
 */
export type SemanticArtifactRef = { extension: string; objectTypeId?: string };

/**
 * The complete allowlist of top-level `cinatra.*` package.json keys a
 * `kind:"artifact"` extension may declare (cinatra#979 checker-rules
 * addendum: "mirror ARTIFACT_ALLOWED_CINATRA_KEYS by importing the live
 * constants, never a re-listed copy").
 *
 * This is now the SINGLE canonical copy. It used to be hand-duplicated
 * ("kept in lock-step") across `packages/objects/src/integration/
 * register-artifact-extensions.ts`, `packages/extensions/src/
 * artifact-handler.ts`, and `packages/agents/src/mcp/handlers.ts` — three
 * independent literals with no shared source, exactly the prose-vs-code drift
 * risk the #979 addendum calls out. All three now import this export instead
 * of re-declaring it. Safe to share from here: `sdk-extensions` is a leaf
 * package (no workspace dependencies of its own), so importing it does not
 * create the objects↔extensions cycle those two packages otherwise avoid by
 * duplicating code between themselves.
 *
 * `dependencies` (cross-kind `ExtensionDependency[]`, extension-deps gate) and
 * `roles` (cinatra#151 Stage 5 role bindings, validated fail-closed by the
 * agent-bindings generator) are permitted CROSS-KIND metadata on any
 * extension manifest, not agent-package drift — hence their presence here
 * alongside the artifact-only `artifact` key.
 *
 * `displayName` is likewise cross-kind PRESENTATION metadata: a human-readable
 * label the host already recognises as a name source for a type
 * (`generic-renderers` name-key list) and that connectors declare too. The
 * shipped artifact fleet (every `@cinatra-ai/*-artifact`) declares it, and the
 * companion repos' own kind-gate (`extension-kind-gate.mjs`
 * ARTIFACT_ALLOWED_CINATRA_KEYS) already permits it — so the host allowlist is
 * reconciled to that shipped contract here. Without it the artifact bridge
 * (`registerArtifactExtensions`) rejects the whole manifest as extraneous and
 * skips registration, dropping the extension's `artifact` descriptor AND its
 * `objectTypes` claims at boot.
 *
 * `vendor` (cinatra#12 `ConnectorVendorIdentity`, `{ key, name }`) is admitted
 * for the SAME cross-kind PRESENTATION reason as `displayName`. It began as a
 * connector-only key, but the installed-card byline (`{Kind} by {Vendor}`,
 * cinatra#948 §VI / #1570) reads it kind-agnostically: the byline resolver
 * (`resolveInstalledVendorName` → `vendorFor`) takes the manifest's declared
 * vendor NAME for ANY kind and never infers one from the npm scope, so a
 * first-party artifact (e.g. `@cinatra-ai/default-artifact`) needs a declared
 * `vendor` to render "… by Cinatra" instead of dropping the clause. The host
 * loader carries it through UNVALIDATED (shape/ownership/uniqueness are the
 * marketplace publish gate's job, per `ConnectorVendorIdentity` in
 * `./manifest`); admitting it here is purely so the artifact bridge does not
 * reject the whole manifest as extraneous. Narrowly additive — unknown keys
 * stay rejected.
 *
 * `views` (cinatra#1626, epic #1620 S9/M4) is the TOP-LEVEL chat renderable-view
 * declaration block (`{ abiVersion, entries: [{ viewType, entry, propsApiVersion }] }`
 * — schema + tolerant parser in the sibling leaf `./chat-views-contract`). The
 * artifact kind is the INITIAL carrier for the migrating chat views (the
 * chart/dataviz embed) per the epic's "artifact extensions own their UI" thesis
 * — so an artifact manifest may DECLARE it. Admitting it here is purely so the
 * artifact bridge does not reject the whole manifest as extraneous; the block's
 * CONTENT is validated fail-closed at the publish/conformance gate
 * (`checkChatViews`) and read into the generated literal-import map at build —
 * exactly the cross-kind top-level pattern `cinatra.streams`/`cinatra.webhooks`
 * use (the host loader carries it through UNVALIDATED; host RENDERING dispatch
 * rides the S9 host slice). Narrowly additive — unknown keys stay rejected.
 *
 * `fieldRenderers` (cinatra#151 Stage 5 binding shape; admitted for the artifact
 * kind under ruling 133-1 + epic #1620 "artifact extensions own their
 * UI" / #1625 field-renderer spine) is the TOP-LEVEL HITL field-renderer binding
 * array (`[{ id, kind, priority, midRunHitl?, params?, a2uiTranslator?,
 * component? }]`). It began as an AGENT-package key, but the 133-1 ruling
 * relocates the email HITL field-renderer REGISTRATIONS (gmail-sender,
 * follow-up-cadence) INTO `@cinatra-ai/email-artifacts` — an artifact pack —
 * with the persisted binding ids UNCHANGED (e.g.
 * `@cinatra-ai/email-outreach-agent:gmail-sender`). The build map is the
 * LOAD-BEARING resolution path and is already KIND-AGNOSTIC: the generator
 * (`scripts/extensions/generate-extension-manifest.mjs`) collects
 * `cinatra.fieldRenderers` from EVERY present record regardless of kind and
 * resolves each `component.entry` relative to the DECLARING package's dir
 * (`declaredBy`), so declaring the binding on the artifact pack populates
 * `GENERATED_FIELD_RENDERER_BINDINGS` + `GENERATED_FIELD_RENDERER_COMPONENTS`
 * keyed by the unchanged id (exactly like the `blog-wordpress-publish-agent`
 * `wordpress-draft-confirm` component precedent, only declared by an artifact
 * pack). The one host-contract gap the ruling predates was THIS allowlist:
 * without admitting the key the artifact bridge (`registerArtifactExtensions`)
 * rejects the whole manifest as extraneous and drops the pack's `artifact`
 * descriptor AND its `objectTypes` claims at boot. Admitting it here is purely
 * so the bridge carries it through UNVALIDATED (same discipline as `views` /
 * `vendor` / `displayName`); the block's CONTENT is validated FAIL-CLOSED by the
 * shared agent-binding validator (`scripts/extensions/agent-binding-kinds.mjs`)
 * at GENERATION (the build map) and by the companion repo's publish/conformance
 * gate. NOTE: the in-host installed-package collector
 * (`packages/agents/src/field-renderer-bindings.server.ts`) scans the AGENT
 * runtime mount only, so it does NOT re-validate an artifact pack's declaration
 * at runtime — which is why the build map (generation-time, fail-closed) is the
 * load-bearing path for this build-time devExtension. Narrowly additive —
 * unknown keys stay rejected.
 */
// `dashboardContribution` (cinatra#1628 `DashboardContributionManifest`, re-homed
// to the artifact kind by cinatra#1896 / epic #1883): the TOP-LEVEL versioned
// dashboard-contribution claim. It began as an AGENT-package key (the successor
// carrier that re-homed extension-shipped dashboards off the removed
// `kind:"workflow"` install path); #1896 RETIRES the agent carrier and makes the
// artifact kind the SOLE carrier, so a meaning pack that ships a ready-made
// dashboard (a required dep on the generic `@cinatra-ai/dashboard-artifact` base +
// its own type claim) declares the claim on its `kind:"artifact"` manifest.
// Admitting it here is purely so the artifact bridge (`registerArtifactExtensions`)
// does not reject the whole manifest as extraneous (dropping the pack's `artifact`
// descriptor + `objectTypes` claims at boot); the block's CONTENT is carried
// UNVALIDATED as data (same discipline as `views`/`vendor`/`displayName`) and
// validated fail-closed + field-tolerantly at consumption via the sdk leaf's
// `parseDashboardContribution` (`./dashboard-contribution-contract`). Narrowly
// additive — unknown keys stay rejected.
//
// `logo` (cinatra#2469, follow-up to #1482/#2467): the package-relative `.svg`
// path an extension points at its OWN brand glyph (`cinatra.logo` on
// `CinatraManifest`). Admitted here under the maintainer decision recorded on
// cinatra#2469 (2026-08-06): "Every extension kind must be able to self-define
// cinatra.logo". It is the LAST of the cross-kind PRESENTATION keys to be
// reconciled — `displayName` and `vendor` above are already admitted for exactly
// this reason, and `logo` is the third field of the same self-describing card
// identity (`{logo, displayName, vendor}` on `NormalizedExtensionRecord`).
//
// This allowlist was the ONLY thing standing in the way: every other stage of
// the logo path is ALREADY kind-agnostic and needs no change —
//   - the generator's fail-closed arm (`validateDeclaredLogo` in
//     `scripts/extensions/generate-extension-manifest.mjs`) runs over EVERY
//     record regardless of kind, so an unresolvable/unsanitizable declared logo
//     is a BUILD error with a named reason for an artifact exactly as for a
//     connector, and an ABSENT logo stays clean;
//   - the generator emits `logo: sanitizeLogoDataUri(...)` on every record;
//   - the host card chain (`resolveCardIconChain` /
//     `MarketplaceCardIcon` → `ExtensionCardIconImage`) reads
//     `manifestLogoUrl` kind-agnostically and renders tier 1 as a 24×24
//     `size-6 object-contain` glyph (only the `client-icon` brand-map tier is
//     connector-gated, deliberately).
// Without admitting the key here, an artifact that declared a logo would be
// rejected WHOLESALE by the three host consumers below (bridge / handler /
// mcp handlers) — dropping its `artifact` descriptor AND its `objectTypes`
// claims at boot — and flagged `manifest.artifact-extraneous-keys` by the
// conformance gate, which derives this very Set from this file's live source.
// Admitted as DATA only (same discipline as `views`/`vendor`/`displayName`):
// the VALUE's safety (in-package containment, symlink escape, `.svg`-only,
// SVG-sanitizer verdict) is owned fail-closed by `resolveDeclaredLogo` at
// generation. Narrowly additive — unknown keys stay rejected.
//
// `declaredTables` (cinatra#6254, the owner's ruling "3410 B": the artifact
// extension owns the table of its items): the tables this extension OWNS, in the
// one shape every kind declares them (`CinatraManifest.declaredTables`, parsed
// by `parseDeclaredTables` in `./manifest`). The host road that creates them is
// already kind-agnostic — the install pipeline's migration step and the boot
// pass read the declaration from the materialized manifest, whatever its kind —
// so this allowlist was what kept an artifact extension from declaring one.
// Unlike the presentation keys above, the VALUE is checked where the key is
// admitted: the artifact handler and the artifact authoring tools run the SAME
// `parseDeclaredTables` an agent's declaration meets, so a broken declaration
// is refused with the same message for either kind.
//
// `secretSettingsFields` (cinatra#7395): which fields of a settings row the host
// encrypts when it stores them. A package of any kind can declare them; the
// package check and the manifest generator judge the VALUE.
export const ARTIFACT_ALLOWED_CINATRA_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "apiVersion",
  "artifact",
  "dependencies",
  "roles",
  "displayName",
  "vendor",
  "logo",
  "views",
  "fieldRenderers",
  "dashboardContribution",
  "declaredTables",
  "secretSettingsFields",
]);

// ===========================================================================
// The DECLARED artifact-kind label (border correction, cinatra#2926 / #3023).
//
// WHICH FIELD: `cinatra.displayName` — the field admitted above and already
// declared by the shipped artifact fleet. No new manifest key is minted: this
// module only STATES the shape rule for reading that existing declaration as
// the name of the pack's KIND, so a second, parallel field can never appear
// beside the one that already carries the meaning.
//
// ADVISORY, exactly like `vendor`: a pack owns its own spelling, so the SDK and
// the host carry a declared label THROUGH unchanged — surrounding whitespace is
// trimmed at generation and at read, and nothing else is rewritten — and never
// overrule it. This function NAMES a gap for the companion repo's publish gate
// (which is where a label is enforced) and for the border audit — it is not an
// install-time refusal, and calling it never changes what a surface renders.
// ===========================================================================

/** A kind label is a short name, not a sentence. */
export const ARTIFACT_KIND_LABEL_MAX_LENGTH = 32;

/** The named ways a declared kind label falls short of the shape rule. */
export type ArtifactKindLabelIssue =
  | "not-a-string"
  | "empty"
  | "too-long"
  | "multi-line"
  | "trailing-packaging-word";

/**
 * The trailing words that name the PACKAGING, not the kind. A pack called
 * `@scope/zip-artifact` holds archives; its kind is "Archive", never "Zip
 * Artifact" — the label answers "what is this thing", and "artifact" is the
 * container word every one of them shares.
 */
const ARTIFACT_PACKAGING_WORDS: ReadonlySet<string> = new Set(["artifact", "artifacts"]);

/**
 * Name every way a declared artifact-kind label departs from the shape rule.
 * Pure; an empty array means the declaration reads as a kind.
 */
export function artifactKindLabelIssues(label: unknown): ArtifactKindLabelIssue[] {
  if (typeof label !== "string") return ["not-a-string"];
  const trimmed = label.trim();
  if (trimmed.length === 0) return ["empty"];
  // The two issues above are TERMINAL — there is no declaration left to read,
  // so they are returned alone. Every issue below that applies is named, because
  // this function promises the whole list: a repository closing one gap should
  // not discover a second one on its next run.
  const issues: ArtifactKindLabelIssue[] = [];
  if (/[\r\n]/.test(label)) issues.push("multi-line");
  if (trimmed.length > ARTIFACT_KIND_LABEL_MAX_LENGTH) issues.push("too-long");
  const words = trimmed.split(/\s+/);
  const last = words[words.length - 1] ?? "";
  // A BARE "Artifact" / "Artifacts" is named too. A label made of nothing but
  // the container word every artifact shares says nothing about the kind, so
  // the rule holds whether that word stands alone or ends a phrase.
  if (ARTIFACT_PACKAGING_WORDS.has(last.toLowerCase())) issues.push("trailing-packaging-word");
  return issues;
}

/** Does this declaration read as a kind label? */
export function isDeclaredArtifactKindLabel(label: unknown): boolean {
  return artifactKindLabelIssues(label).length === 0;
}

// ===========================================================================
// cinatra.artifact.ui — the versioned artifact-renderer manifest block
// (cinatra#1621, epic #1620 "artifact extensions own their UI", S1).
//
// This is the CANONICAL v1 schema for the `ui` sub-block. It lives in the
// sdk-extensions LEAF so BOTH byte-mirrored strict manifest schemas
// (`packages/objects/src/semantic-manifest.ts` +
// `packages/extensions/src/artifact-handler.ts`) can import it without sharing
// anything else across the objects↔extensions import cycle (the same
// leaf-import discipline `ARTIFACT_ALLOWED_CINATRA_KEYS` above already uses).
//
// The mirror sides carry `ui` as raw `unknown` in their strict object schema
// (so a malformed `ui` can never fail the whole parse and drop the extension's
// type registration / `objectTypes` claims) and delegate the ACTUAL validation
// to {@link parseArtifactUi} here. Boot degrades-with-diagnostic and keeps the
// claims; the publish/conformance gate rejects fail-closed on the same result.
// ===========================================================================

/**
 * The `ui` block ABI version (distinct from the SDK ABI). v1 is the only
 * shape this schema accepts; a future v2 is an additive, versioned migration.
 * Read AS A LITERAL by the conformance gate's rule derivation
 * (`scripts/extensions/lib/conformance-rules.mjs` — never a re-listed copy).
 */
export const ARTIFACT_UI_ABI_VERSION = 1;

/**
 * The CLOSED v1 renderer-slot enum. `detail` is the artifact detail view;
 * `preview` is the neutral inline-preview capability consumed by in-core reuse
 * sites; `listRow` (activated by S7/M2, cinatra#1631) is the compact row
 * capability the artifacts-library glyph cell resolves for a claimed row. An
 * extension declares any NON-EMPTY subset (e.g. `detail` only) — the map is a
 * partial over this enum. Read as a literal by the conformance gate.
 */
export const ARTIFACT_UI_SLOTS = ["detail", "preview", "listRow"] as const;

/**
 * Slots RESERVED for later waves — REJECTED in v1 by the closed-enum schema
 * below. Listed (not merged into the active enum) so the reservation is
 * explicit and the gate can name it. (`listRow` graduated to the active enum
 * in S7/M2, cinatra#1631.) The HITL field-renderer system and the chat
 * renderable-view system are SEPARATE channels with their own declaration
 * surfaces, NOT slots of this enum.
 */
export const ARTIFACT_UI_RESERVED_SLOTS = ["card", "inline"] as const;

export type ArtifactUiSlot = (typeof ARTIFACT_UI_SLOTS)[number];

/**
 * A single slot renderer. v1 requests NO host ports — a renderer consumes only
 * the host-supplied authorized snapshot, so the schema is `.strict()` and any
 * extra key (a `ports`/`requestedHostPorts` request, or any other field) is
 * REJECTED (a read-only renderer port is out of scope pending an ABI-major
 * process).
 */
export type ArtifactUiRenderer = {
  /**
   * Package-relative, path-contained subpath to the renderer module
   * (`"./src/renderers/detail.tsx"`). Must resolve via the package's
   * `exports`/`files` (validated at the publish/conformance gate, which has
   * the package.json in hand); here we pin the path SHAPE only.
   */
  entry: string;
  /** The props-contract version this renderer expects (integer ≥ 1). */
  propsApiVersion: number;
  /** Optional MIME patterns this slot renders (e.g. `["application/pdf"]`). */
  representations?: string[];
};

// ---------------------------------------------------------------------------
// cinatra.artifact.ui.registryItems — extension-contributed shadcn design
// registry items (cinatra#1623, epic #1620 S5). PRESENTATIONAL-ONLY: an item is
// consumer-executed source COPIED by `shadcn add` into the consuming tree (never
// host-executed), so it may import ONLY public npm packages + other registry
// items — no app/host imports, no auth context, no data fetching (#1607
// doctrine). This is the extension author's DECLARATION surface; the marketplace
// publish pipeline (owned by the publishing infrastructure) then validates the
// dependency graph, runs a per-item clean-consumer install+typecheck, scans
// content/provenance, and emits digest-pinned immutable blobs to the append-only
// registry host. The vendor IDENTITY grammar (`@<registryNamespace>/<slug>-<
// component>`), the tombstone contract, the serving-URL grammar, and the
// publish-time DAG validation live in the sibling leaf `./registry-contract`.
// ---------------------------------------------------------------------------

/**
 * The closed shadcn registry-item TYPE enum an extension may contribute:
 * `registry:ui` (a presentational component) or `registry:lib` (a plain library
 * module). Read AS A LITERAL by the conformance gate's rule derivation
 * (`scripts/extensions/lib/conformance-rules.mjs`) — never a re-listed copy.
 */
export const ARTIFACT_UI_REGISTRY_ITEM_TYPES = ["registry:ui", "registry:lib"] as const;

export type ArtifactUiRegistryItemType = (typeof ARTIFACT_UI_REGISTRY_ITEM_TYPES)[number];

/**
 * The roads by which extension code makes the application create an artifact
 * (cinatra#3821): the host capabilities whose services store an artifact (the
 * sent-mail and received-reply records of the mail routing) and the tools that
 * author or materialize one. An agent extension's flow may reach them; a
 * connector must not — a connector gives an agent its connection and its
 * tools, and the agent creates the artifact.
 *
 * Pure data. Read AS A LITERAL by the conformance gate's rule derivation
 * (`scripts/extensions/lib/conformance-rules.mjs`) — never a re-listed copy.
 */
export const ARTIFACT_CREATING_ROADS = [
  "@cinatra-ai/host:email-routing",
  "artifact_materialize",
  "artifact_authoring_emit",
] as const;

/**
 * The host ports whose calls write artifact content (cinatra#4529): the
 * `objects` port registers object types and writes object rows, and an object
 * row is the content of an artifact. An agent extension's flow may request
 * them; a connector must not — a connector gives an agent its connection and
 * its tools, and the agent files the content. The host grants a port only when
 * the manifest's `requestedHostPorts` names it, so a connector that does not
 * request one of these ports cannot call it.
 *
 * Pure data, each entry a name of `HOST_PORT_NAMES`. Read AS A LITERAL by the
 * conformance gate's rule derivation (`scripts/extensions/lib/conformance-rules.mjs`)
 * — never a re-listed copy.
 */
export const ARTIFACT_WRITING_HOST_PORTS = ["objects"] as const;

/**
 * The shadcn item-name grammar for the `<component>` token: strict lowercase
 * kebab (a leading alnum segment, hyphen-joined alnum segments). This is the
 * SAME strict-lowercase slug grammar the registry-identity `registryNamespace`
 * and `<slug>` tokens use (see `REGISTRY_NAMESPACE_RE` in `./registry-contract`),
 * so a composed `@<ns>/<slug>-<component>` identifier is a single strict slug.
 */
export const REGISTRY_COMPONENT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** True iff `name` is a valid `<component>` token (strict lowercase kebab). */
export function isValidRegistryComponentName(name: unknown): boolean {
  return typeof name === "string" && REGISTRY_COMPONENT_NAME_RE.test(name);
}

/**
 * A single extension-declared registry item. The `name` is the `<component>`
 * token; the full published identity `@<registryNamespace>/<slug>-<name>` is
 * composed by the publish pipeline (the namespace is assigned at vendor
 * onboarding, not declared in the manifest — see `./registry-contract`).
 */
export type ArtifactUiRegistryItem = {
  /** The `<component>` token — the shadcn item name (strict lowercase kebab). */
  name: string;
  /**
   * Package-relative, path-contained subpath to the item's source
   * (`"./src/registry/stat-tile.tsx"`). Resolved against the package's
   * `exports`/`files` at the publish/conformance gate; here we pin the SHAPE
   * only (same containment guard as a renderer `entry`).
   */
  entry: string;
  /** The shadcn registry item type. */
  type: ArtifactUiRegistryItemType;
  /** Human-readable, presentational description (non-empty). */
  description: string;
};

export type ArtifactUiManifest = {
  abiVersion: typeof ARTIFACT_UI_ABI_VERSION;
  /**
   * GENERATED from the canonical SDK ABI — never hand-written. The renderer is
   * built against a specific SDK ABI; this pins the compatible host range. See
   * {@link generateArtifactUiSdkAbiRange}.
   */
  sdkAbiRange: string;
  /**
   * NON-EMPTY partial map over the closed v1 slot enum, when present. OPTIONAL
   * since cinatra#1623 (S5): a `ui` block may instead (or additionally) declare
   * only `registryItems` — the renderer/registry coupling is optional. At least
   * one of `renderers`/`registryItems` MUST be non-empty (enforced by the
   * schema refinement below).
   */
  renderers?: Partial<Record<ArtifactUiSlot, ArtifactUiRenderer>>;
  /**
   * NON-EMPTY list of extension-contributed shadcn registry items, when present
   * (cinatra#1623, S5). Presentational-only (#1607 doctrine). Item `name`s are
   * unique within the manifest.
   */
  registryItems?: ArtifactUiRegistryItem[];
};

/**
 * True iff `entry` is a package-relative, path-contained subpath: `"./…"`, no
 * `".."`/empty segment, no absolute path, no protocol/URL, no backslash. The
 * full `exports`/`files` resolution is the publish/conformance gate's job
 * (it has the package on disk); this is the host-neutral shape guard.
 */
export function isContainedEntryPath(entry: string): boolean {
  if (typeof entry !== "string" || entry.length === 0) return false;
  if (!entry.startsWith("./")) return false;
  if (entry.includes("\\")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(entry)) return false; // protocol / URL
  const segments = entry.slice(2).split("/");
  return !segments.some((s) => s === "" || s === "." || s === "..");
}

/**
 * Compute the GENERATED `sdkAbiRange` for a renderer built against a canonical
 * SDK ABI version: a caret range admitting the version and every later MINOR
 * until the next ABI MAJOR (the SDK's additive-minor / breaking-major policy —
 * see `register.ts`). e.g. `"2.4.0"` → `"^2.4.0"`. The conformance gate mirrors
 * this rule (regex-only, over `SDK_EXTENSIONS_ABI_VERSION`'s live source text)
 * to assert a manifest's declared range equals the generated one.
 */
export function generateArtifactUiSdkAbiRange(
  canonicalAbi: string = SDK_EXTENSIONS_ABI_VERSION,
): string {
  const m = canonicalAbi.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    throw new Error(`unparseable canonical SDK ABI version: ${JSON.stringify(canonicalAbi)}`);
  }
  return `^${m[1]}.${m[2]}.${m[3]}`;
}

/** The generated `sdkAbiRange` for the CURRENT canonical SDK ABI. */
export const ARTIFACT_UI_SDK_ABI_RANGE = generateArtifactUiSdkAbiRange();

const artifactUiRendererSchema = z
  .object({
    entry: z
      .string()
      .min(1)
      .refine(isContainedEntryPath, {
        message:
          'renderer `entry` must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL)',
      }),
    propsApiVersion: z.number().int().min(1),
    representations: z.array(z.string().min(1)).min(1).optional(),
  })
  // `.strict()` = v1 renderers request NO host ports: any extra key (a `ports`
  // request or any other field) is rejected.
  .strict();

const artifactUiRenderersSchema = z
  .object(
    Object.fromEntries(
      ARTIFACT_UI_SLOTS.map((slot) => [slot, artifactUiRendererSchema.optional()]),
    ) as Record<ArtifactUiSlot, z.ZodOptional<typeof artifactUiRendererSchema>>,
  )
  // `.strict()` = closed slot enum: a RESERVED slot (card/inline) or any
  // unknown slot is rejected in v1.
  .strict()
  .refine((r) => Object.keys(r).length > 0, {
    message:
      "`renderers` must declare at least one slot (a non-empty partial map over the v1 slot enum: detail, preview, listRow)",
  });

const artifactUiRegistryItemSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .refine(isValidRegistryComponentName, {
        message:
          "registry item `name` (the `<component>` token) must be strict lowercase kebab ([a-z0-9], hyphen-joined, e.g. `stat-tile`)",
      }),
    entry: z
      .string()
      .min(1)
      .refine(isContainedEntryPath, {
        message:
          'registry item `entry` must be a package-relative, path-contained subpath ("./…", no "..", no absolute path or URL)',
      }),
    type: z.enum(ARTIFACT_UI_REGISTRY_ITEM_TYPES),
    description: z.string().min(1),
  })
  // `.strict()` = presentational-only DECLARATION surface: name/entry/type/
  // description only. npm + registry-item dependencies are extracted from the
  // item's SOURCE by the publish pipeline (`shadcn build`), not declared here.
  .strict();

const artifactUiRegistryItemsSchema = z
  .array(artifactUiRegistryItemSchema)
  .min(1)
  .superRefine((items, ctx) => {
    // Item `name`s (the `<component>` tokens) are unique within a manifest —
    // two items composing the same `@<ns>/<slug>-<component>` identity is a
    // collision the publish pipeline could never disambiguate.
    const seen = new Set<string>();
    for (const [i, item] of items.entries()) {
      if (seen.has(item.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "name"],
          message: `duplicate registry item name "${item.name}" within the manifest`,
        });
      }
      seen.add(item.name);
    }
  });

const artifactUiSchema = z
  .object({
    abiVersion: z.literal(ARTIFACT_UI_ABI_VERSION),
    sdkAbiRange: z.string().min(1),
    // OPTIONAL since cinatra#1623: a `ui` block may declare renderers,
    // registryItems, or both — but at least one non-empty (refinement below).
    renderers: artifactUiRenderersSchema.optional(),
    registryItems: artifactUiRegistryItemsSchema.optional(),
  })
  .strict()
  .refine(
    (ui) =>
      (ui.renderers !== undefined && Object.keys(ui.renderers).length > 0) ||
      (ui.registryItems !== undefined && ui.registryItems.length > 0),
    {
      message:
        "cinatra.artifact.ui must declare at least one of `renderers` (a non-empty v1 slot map) or `registryItems` (a non-empty list)",
    },
  );

export type ArtifactUiParseResult =
  | { ok: true; ui: ArtifactUiManifest }
  | { ok: false; diagnostic: string };

/**
 * SANITIZE a zod validation failure into a single-line diagnostic that echoes
 * only the failing PATH + zod issue CODE — never a received value — so a
 * hostile manifest can't smuggle content into host logs / the boot diagnostic.
 */
function sanitizeUiDiagnostic(error: z.ZodError): string {
  const parts = error.issues.slice(0, 6).map((issue) => {
    const at = issue.path.length ? issue.path.join(".") : "<root>";
    return `${at} (${issue.code})`;
  });
  const suffix = error.issues.length > 6 ? "; …" : "";
  return `cinatra.artifact.ui is invalid: ${parts.join("; ")}${suffix}`;
}

/**
 * TOLERANT validator for the `cinatra.artifact.ui` block, shared by both
 * byte-mirrored strict manifest schemas. NEVER throws and NEVER implies the
 * surrounding manifest is invalid: the caller keeps the extension's type
 * registration + claims regardless.
 *  - boot / runtime: on `{ ok: false }` the caller DROPS `ui` (generic
 *    rendering) and surfaces `diagnostic` — degrade, never reject.
 *  - publish / conformance gate: the SAME `{ ok: false }` is rejected
 *    fail-closed.
 *
 * sdkAbiRange SEMANTICS — this HOST-SIDE verdict checks SATISFACTION, not the
 * exact generated pin: the host does not know which SDK the extension was built
 * against except via the declared range, and a renderer built against an EARLIER
 * host-compatible SDK (e.g. `^2.3.0` on host `2.4.0`) must still render — an
 * exact-match here would break forward compatibility. The GENERATED-only
 * contract ("`sdkAbiRange` is generated, never hand-written" — it must equal
 * `^<the SDK it was built against>`) is enforced ONE layer up, at the
 * extension-repo publish CONFORMANCE GATE (`conformance-gate.mjs`, which runs
 * against the pinned SDK checkout that IS the build target). So a well-formed
 * but non-canonical range is accepted here yet rejected at publish — the
 * intended layering, not a divergence.
 */
export function parseArtifactUi(input: unknown): ArtifactUiParseResult {
  const parsed = artifactUiSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, diagnostic: sanitizeUiDiagnostic(parsed.error) };
  }
  if (!isSdkAbiRangeSatisfied(SDK_EXTENSIONS_ABI_VERSION, parsed.data.sdkAbiRange)) {
    return {
      ok: false,
      diagnostic:
        `cinatra.artifact.ui declares sdkAbiRange the host SDK ABI ` +
        `${SDK_EXTENSIONS_ABI_VERSION} does not satisfy (renderer built for an incompatible SDK)`,
    };
  }
  return { ok: true, ui: parsed.data as ArtifactUiManifest };
}
