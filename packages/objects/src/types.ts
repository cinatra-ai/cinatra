import type { ZodType } from "zod";
import type { ArtifactUiManifest } from "@cinatra-ai/sdk-extensions/artifact-contract";
import type { PublishedFieldDeclaration } from "./claims";

// ---------------------------------------------------------------------------
// Object categories
// ---------------------------------------------------------------------------

/**
 * Domain category of an object type. Replaces the implicit Asset/Entity split
 * with an explicit taxonomy.
 */
export type ObjectCategory = "profile" | "content" | "project" | "idea" | "report";

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export type RelationCardinality = "one" | "many";

/**
 * Declarative relation definition. Relations use a schema-only contract;
 * runtime resolver-based relations are intentionally not part of this type.
 */
export type RelationDefinition = {
  name: string;
  targetType: string;
  cardinality: RelationCardinality;
  fkField: string;
};

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export type ObjectLifecycle = {
  sources: ("agent" | "user" | "import")[];
  mutableBy: ("agent" | "user")[];
};

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

/**
 * Opaque renderer slot type for the base (React-free) entry.
 * The generic parameter is intentionally absent — at this layer the slot is
 * untyped (`unknown`) so the package has zero React / JSX dependency.
 *
 * Consumers in the Next.js app should use `ObjectRendererSlots<T>` from
 * `@cinatra/object-types/renderer-types`, which narrows each slot to
 * `React.ComponentType<ObjectRendererSlotProps<T>>` for full prop inference.
 */
export type RendererComponent = unknown;

/**
 * React-free renderer bag used by `ObjectTypeDefinition`.
 * Slots are opaque (`unknown`) at this layer — no React dependency.
 *
 * For React-typed slots with full `ComponentType` inference, import
 * `ObjectRendererSlots<T>` from `@cinatra/object-types/renderer-types`.
 */
export type ObjectRenderers = {
  listRow: RendererComponent;
  card: RendererComponent;
  detail: RendererComponent;
  inline?: RendererComponent;
};

// ---------------------------------------------------------------------------
// Object type definition
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Artifact descriptor
// ---------------------------------------------------------------------------

/**
 * Capability flags an artifact type exposes to the library / serving / MCP
 * layers. Consumed GENERICALLY — no layer may branch on a specific
 * `artifactType` string. A new artifact type appears in the library purely
 * by registering an `ObjectTypeDefinition` carrying this descriptor
 * delivered via a `kind:"artifact"` extension.
 */
export type ArtifactCapabilities = {
  editable?: boolean;
  downloadable?: boolean;
  publishable?: boolean;
};

/**
 * Metadata-only artifact descriptor. Serializable (no functions) so it can
 * travel from a `kind:"artifact"` extension's package.json `cinatra.artifact`
 * block through the object-registry bridge with zero React/server imports.
 *
 * - `artifactType`: the type id declared by the artifact extension
 *   (built-ins: `"file" | "dashboard" | "connector-ref"`; extensible).
 * - `viewerHint`: default render hint (for `file` it is MIME-driven at
 *   render time; the descriptor carries the fallback).
 * - `freshness`: internal capability attribute only (NOT a UI taxonomy) —
 *   `"snapshot"` (default) or `"live"` (refreshed by a recurring agent).
 * - `resolver`: optional opaque id of a connector resolver (used by the
 *   `connector-ref` type); resolved by the connector, never a function here.
 */
/**
 * Semantic artifact-extension manifest. Replaces the substrate descriptor
 * shape (`artifactType` / `viewerHint` / `freshness` / `resolver`):
 * `file`, `dashboard`, and `connector-ref` are representation forms, not
 * artifact types. A `kind:"artifact"` extension declares only a semantic
 * work-product type.
 *
 * - `accepts` — the representation FORMS this artifact's resources may take.
 * - `satisfies` — interface-style relations (`@vendor/x` satisfies
 *   `@cinatra-ai/marketing-icp-artifact`) so slots match across vendors.
 * - `templates` — per-form starter content (drives "New from template").
 * - `skills` — auditor-pattern bundle by purpose. Values are skills-CATALOG
 *   ids (NOT filesystem paths — CLAUDE.md upsertSkill doctrine; the parser
 *   rejects path-shaped refs).
 * - `agentDependencies` — agents this extension's skills may invoke (feeds
 *   the cross-kind dependency graph).
 */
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
 * `./claims` (`artifactObjectTypeClaimManifestSchema`) — this file stays
 * type-only, so the shape is restated structurally; the schema is the
 * validator of record.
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
     * of `ArtifactMutability` in `./claims`; the claims test pins them equal. */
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
   * Per-extension matcher confidence floor (0..1). The matcher runtime
   * asserts this artifact type only when the classifier's returned
   * confidence ≥ this value. The runtime defaults to 0.7 when absent.
   */
  matcherConfidenceThreshold?: number;
  /**
   * Claims over TYPED object rows (cinatra#1432, epic #1424): installing
   * this extension reserves→activates these claims in the durable claim
   * registry; uninstalling retires them. Optional — a purely semantic
   * artifact extension (representation forms only) declares none.
   */
  objectTypes?: ArtifactObjectTypeClaim[];
  /**
   * The versioned `cinatra.artifact.ui` block (cinatra#1621, epic #1620):
   * extension-shipped renderers for the v1 `detail`/`preview` slots. Optional;
   * parsed FIELD-TOLERANTLY (an invalid `ui` degrades-with-diagnostic and
   * never drops this manifest's type registration / `objectTypes` claims). The
   * `ArtifactUiManifest` shape is SHARED from the sdk-extensions leaf so this
   * host-side copy and the SDK's `SemanticArtifactManifest` stay identical.
   */
  ui?: ArtifactUiManifest;
};

/**
 * Counterpart on the AGENT-extension side: deterministic agents declare the
 * semantic artifact types they produce. This type is schema-only;
 * strict cross-kind validation happens outside this definition.
 *
 * `extension` names the REQUIRED artifact-kind dependency that provides the
 * produced type; `objectTypeId` is the OPTIONAL exact `@scope/pkg:local-id`
 * discriminator (cinatra#1788, completing the #1452 direction for `produces`)
 * that pins production to ONE claimed type of a multi-type artifact pack. The
 * typed-production contract (publish gate + install preflight) resolves every
 * entry to a required artifact-kind closure member whose manifest declares the
 * referenced `objectTypes` claim — fail-closed, before any write. It is the
 * ONLY path for typed agent output; runtime dynamic-type minting is retired.
 */
export type SemanticArtifactRef = { extension: string; objectTypeId?: string };

/**
 * @deprecated Substrate descriptor name retained as an alias to the semantic
 * manifest so external type-only importers do not break; carries NO substrate
 * fields.
 */
export type ArtifactDescriptor = SemanticArtifactManifest;

// ---------------------------------------------------------------------------

/**
 * The projection disposition vocabulary (epic #1785 type-driven seam) —
 * structural twin of the claim dispositions `projection` union in `./claims`
 * (`claimDispositionsSchema`); the claims test pins them equal. `raw` projects
 * the row's raw data, `artifact-safe` the metadata-only faceted shape, `none`
 * is a terminal skip (never projected).
 */
export type TypeProjectionDisposition = "raw" | "artifact-safe" | "none";

/**
 * The disposition payload a type DECLARES at registration (epic #1785). Structural
 * twin of `ArtifactObjectTypeClaim["dispositions"]` (and the claim registry's
 * strict union in `./claims`) — this file stays type-only, so the shape is
 * restated structurally; `claimDispositionsSchema` is the validator of record.
 * The type-driven disposition resolver (`resolveTypeProjectionDisposition` in
 * `./registry`) reads only `projection`; the remaining fields are carried so the
 * registry is the single authority the retirement (epic #1785) cuts the
 * projector / rebuild / recall / effective-type-catalog over to, replacing the
 * DB-claim arbitration.
 */
export type TypeDispositions = {
  projection: TypeProjectionDisposition;
  pinnable?: boolean;
  snapshotPolicy?: "content" | "metadata" | "none";
  redactionPolicyVersion?: string;
  sensitivity?: "normal" | "sensitive";
  mutability?: "draftable" | "record" | "external";
};

export type ObjectTypeDefinition<T = unknown> = {
  type: string;
  category: ObjectCategory;
  schema: ZodType<T>;
  lifecycle: ObjectLifecycle;
  renderers: ObjectRenderers;
  relations?: RelationDefinition[];
  /**
   * When set, this object type IS an artifact and surfaces in the Artifacts
   * library / serving / MCP generically via this descriptor. Absent ⇒ data
   * object, not an artifact. Per-object-TYPE flag — never per-instance.
   */
  isArtifact?: ArtifactDescriptor;
  /**
   * The projection disposition this type DECLARES (epic #1785 type-driven seam).
   * Populated at registration from the extension's manifest `objectTypes`
   * self-claim (via the artifact bridge) or declared directly on a host
   * registration. Absent ⇒ the type is NOT disposition-governed (a plain data
   * object) and keeps the generic projection path — the registry-backed
   * resolver (`resolveTypeProjectionDisposition`) distinguishes this from an
   * installed-but-undeclared governed type. This field makes the in-process
   * registry the single disposition authority the retirement cuts the
   * projector / rebuild / recall / effective-type-catalog over to, replacing the
   * per-org DB-claim arbitration.
   */
  dispositions?: TypeDispositions;
  /**
   * The published fields this type DECLARES (cinatra#6401): the fields of its
   * rows a read returns as the record of where a row was published, read at
   * registration from the `x-cinatra-published` keyword of the inline schema of
   * the claim over a type the pack owns (`parseClaimPublishedFields` in
   * `./claims`). Absent or empty: a read returns none.
   */
  publishedFields?: readonly PublishedFieldDeclaration[];
  /**
   * The path of the ONE field of this type's JSON content that holds the address
   * of the item's own record (cinatra#3092), read at registration from the
   * `x-cinatra-record-address` keyword of the claim over a type the pack owns
   * (`parseClaimRecordAddress` in `./claims`). Absent: the type names none.
   */
  recordAddressPath?: string;
  /**
   * Optional function returning a stable identity key for dedup lookup before
   * Graphiti writes. Return `null` when the data has no natural identifier
   * (e.g. a free-form note without email/url/slug).
   *
   * Examples:
   * - account: `(d) => d.websiteHost ?? d.website`
   * - contact: `(d) => d.email ?? d.linkedinUrl`
   * - blog-post: `(d) => slugify(d.title)`
   */
  identityKey?: (data: T) => string | null;
  /**
   * The identity key is compared exactly as it is: two keys that differ only by
   * their case or by outer spaces are two records. Set for the identity that a
   * claim declares, whose values may be ids of an outside system. Absent: the key
   * is compared trimmed and in lower case.
   */
  identityKeyIsExact?: true;
  /**
   * Per-type CRUD policy consumed by the agent-output dispatcher
   * (`./automap/dispatcher.ts`). Declares what to do when the dispatcher
   * observes an output: on-match (update / merge / skip), on-no-match
   * (create / hitl), and the HITL-escalation threshold for classifier
   * confidence. Without a policy the dispatcher always escalates to HITL —
   * types never auto-write by silent default.
   */
  crudPolicy?: import("./automap/policy").AutomapCrudPolicy;
};
