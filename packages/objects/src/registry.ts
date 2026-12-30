import type { ObjectCategory, ObjectTypeDefinition, TypeProjectionDisposition } from "./types";
import { OBJECT_TYPE_NAMESPACE_RE, isTombstonedObjectTypeId } from "./namespace";

/** The valid projection dispositions — the runtime guard the type-driven
 *  resolver fails-closed against (an unknown/invalid declared value gates DOWN
 *  to `artifact-safe`, never UP to `raw`). Kept in step with
 *  `TypeProjectionDisposition` in ./types. */
const VALID_PROJECTION_DISPOSITIONS: ReadonlySet<TypeProjectionDisposition> = new Set([
  "raw",
  "artifact-safe",
  "none",
]);

// ---------------------------------------------------------------------------
// Object type registry
// ---------------------------------------------------------------------------

/**
 * Structured install-time conflict raised when a SECOND definer tries to define
 * an object type another definer already registered (the ratified one-defining-
 * extension-per-type model, epic #1785). A duplicate definition is a real
 * misconfiguration — two extensions (or an extension and a host built-in)
 * defining the same type id — and MUST surface, never silently clobber the
 * first definition (empirically: a hybrid artifact pack's cross-namespace
 * `objectTypes` claim silently replaced the host `@cinatra-ai/email:body`
 * content/identityKey definition with a generic report/no-identityKey one, and
 * dropped the `@cinatra-ai/email:sent-email` idempotencyKey identity). A
 * re-registration by the SAME definer (reboot / re-install / dev-watcher rescan)
 * is NOT a conflict — it stays an idempotent replace.
 *
 * `existingDefiner` / `attemptedDefiner` are the owning package names, or `null`
 * for a host / built-in (provenance-less) registration.
 */
export class ObjectTypeDefinitionConflictError extends Error {
  readonly code = "OBJECT_TYPE_DEFINITION_CONFLICT" as const;
  constructor(
    readonly typeId: string,
    readonly existingDefiner: string | null,
    readonly attemptedDefiner: string | null,
  ) {
    super(
      `Object type '${typeId}' is already defined by ${existingDefiner ?? "the host (built-in)"}; ` +
        `${attemptedDefiner ?? "the host (built-in)"} cannot redefine it. ` +
        `One defining extension per type (epic #1785) — a duplicate definition is an install-time conflict, not a silent replace.`,
    );
    this.name = "ObjectTypeDefinitionConflictError";
  }
}

/**
 * Runtime registry of object type definitions. Mirrors the contract of
 * `fieldRendererRegistry`:
 *
 * - One defining registrar per type (epic #1785): a re-registration by the SAME
 *   definer (same `packageName`, or both host/built-in) is an idempotent replace;
 *   a registration by a DIFFERENT definer of an already-registered type is a
 *   structured install-time CONFLICT (`ObjectTypeDefinitionConflictError`), never
 *   a silent clobber.
 * - Dev-mode `console.warn` when a non-namespaced ID is registered.
 * - Permanent-tombstone backstop (cinatra#1789): a retired dynamic-namespace
 *   id (`@dynamic/types:` / `@cinatra-ai/dynamic:`) is NEVER registered (skip +
 *   warn) — the universal guard under EVERY registration path, including the
 *   SDK `ctx.objects.registerType` provider (src/lib/register-objects-provider).
 * - Zero React / DB / server-only imports (safe to include in the SSR
 *   module graph — see CLAUDE.md Turbopack constraint).
 *
 * SCOPE DIRECTION (cinatra#1425, epic #1424): type-OWNERSHIP authority is
 * moving to the DB claim registry (`artifact_type_claims`), arbitrated by
 * the pure claims leaf and resolved per org + actor by the host
 * effective-type-catalog resolver (src/lib/objects/effective-type-catalog
 * .ts). #1425 ships that authority surface; existing consumers (e.g.
 * `listArtifacts()` readers) still read THIS registry and are cut over by
 * the epic's later sub-issues — until then this registry remains
 * operationally load-bearing, destined to become a render/schema cache
 * (process-global, replace-by-id, unscoped — what a cache may be and an
 * ownership authority must not).
 */
/**
 * A frozen copy of `value` with its plain objects and arrays copied all the way down.
 * Functions and instances of classes (a schema library's schema) are taken as they are.
 * The first object keeps its prototype, so that its own methods can be bound to the copy.
 */
function frozenCopy<T>(value: T, seen = new Map<object, unknown>(), top = true): T {
  if (typeof value !== "object" || value === null) return value;
  const proto = Object.getPrototypeOf(value) as object | null;
  if (!top && !Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
  const known = seen.get(value);
  if (known) return known as T;
  const copy = (Array.isArray(value) ? [] : Object.create(proto)) as Record<PropertyKey, unknown>;
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    copy[key as string] = frozenCopy((value as Record<PropertyKey, unknown>)[key as string], seen, false);
  }
  return Object.freeze(copy) as T;
}

/** What a save uses of a registered type, as it stood at one moment. */
export type HeldObjectType = Readonly<{
  definition: Readonly<Pick<ObjectTypeDefinition<unknown>, "type" | "schema" | "identityKey" | "identityKeyIsExact">>;
  definer: string | null;
  registration: number;
}>;

class ObjectTypeRegistryImpl {
  private entries: Map<string, ObjectTypeDefinition<unknown>> = new Map();
  // The number of each type's standing registration: raised by every registration.
  private registrations: Map<string, number> = new Map();
  private lastRegistration = 0;
  // Parallel provenance index: type id -> the package that registered it. Only
  // populated when a caller passes `packageName`; built-in/host registrations
  // (no package) are absent here, so removeByPackage never touches them.
  private packageByType: Map<string, string> = new Map();
  // The type ids registered through `registerGovernedByClaim`: a type no
  // definer registered, governed by a claimant's claim until a definer does.
  private governedByClaim: Set<string> = new Set();
  // The host type ids registered through `registerRetired`: a type whose
  // definer moved elsewhere, kept only so its stored rows resolve and fail
  // closed (cinatra#4366).
  private retired: Set<string> = new Set();

  /**
   * Register (or idempotently replace) an object type. `packageName` records
   * which extension package owns the type so the runtime teardown hook can
   * deregister exactly that package's types on archive/uninstall via
   * `removeByPackage`. It is OPTIONAL — built-in / host registrations omit it
   * and are therefore never removed by `removeByPackage`.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  register<T = any>(def: ObjectTypeDefinition<T>, packageName?: string): void {
    // PERMANENT namespace tombstone (cinatra#1789, epic #1785): a retired
    // dynamic namespace (`@dynamic/types:` / `@cinatra-ai/dynamic:`) can NEVER
    // (re)enter the registry — the universal backstop under every registration
    // path (the artifact bridge, the SDK `ctx.objects.registerType` provider in
    // src/lib/register-objects-provider.ts, any direct caller). SKIP (never
    // throw — a stray registration must not crash boot) + warn; a HARDER stance
    // than the non-namespaced dev-warn below, which still registers.
    if (isTombstonedObjectTypeId(def.type)) {
      console.warn(
        `Object type ID '${def.type}' is under a permanently-retired dynamic namespace (cinatra#1789) — NOT registered.`,
      );
      return;
    }
    if (
      process.env.NODE_ENV !== "production" &&
      !OBJECT_TYPE_NAMESPACE_RE.test(def.type)
    ) {
      console.warn(
        `Object type ID '${def.type}' is not namespaced. Use '@scope/package:local-id' format.`,
      );
    }
    // A CLAIM-GOVERNED entry (registerGovernedByClaim) is no definition: the
    // host's own registration or the type's own definer replaces it with no
    // conflict, and the type stops being governed by the claim.
    if (this.governedByClaim.has(def.type)) {
      this.governedByClaim.delete(def.type);
      this.entries.delete(def.type);
      this.packageByType.delete(def.type);
    }
    // CONFLICT-ON-DUPLICATE (epic #1785): if this type is already defined, only
    // the ORIGINAL definer may re-register it. `packageByType.get` returns the
    // owning package or `undefined` (a host / built-in registration). A caller
    // with a different definer — a package clobbering a host built-in, a package
    // clobbering another package, or a host taking over a package's type — raises
    // a structured install-time conflict instead of silently replacing the prior
    // definition. Same-definer re-registration (reboot / re-install / dev-watcher
    // rescan, the bridge's reconcile-then-re-register) stays an idempotent
    // replace. Normalize both sides to `null` so host↔host compares equal.
    if (this.entries.has(def.type)) {
      const existingDefiner = this.packageByType.get(def.type) ?? null;
      const attemptedDefiner = packageName ?? null;
      if (existingDefiner !== attemptedDefiner) {
        throw new ObjectTypeDefinitionConflictError(
          def.type,
          existingDefiner,
          attemptedDefiner,
        );
      }
    }
    // Idempotent replace-by-id (same definer). Cast to unknown for internal
    // storage — callers retrieve via resolve() which returns
    // ObjectTypeDefinition<unknown>.
    this.entries.set(def.type, def as ObjectTypeDefinition<unknown>);
    this.registrations.set(def.type, ++this.lastRegistration);
    // An ordinary registration is a live definition: it is never retired.
    this.retired.delete(def.type);
    if (packageName) {
      this.packageByType.set(def.type, packageName);
    } else {
      // A host re-register of a host-owned type keeps it provenance-less (the
      // conflict guard above already rejected a host takeover of a PACKAGE type).
      this.packageByType.delete(def.type);
    }
  }

  /**
   * Register a RETIRED host type (cinatra#4366): an id the host no longer
   * defines because its definer moved it (for example a pack that renamed its
   * type into its own namespace), kept registered ONLY so stored rows of it
   * still resolve and FAIL CLOSED on writes instead of falling to the
   * ungoverned path. The definition must declare projection `none` (its rows
   * are never projected) or `artifact-safe` (its rows stay in the artifact
   * library, read-only, as they were before the move); anything else throws (a
   * host programming error, never a runtime input). It is registered host-owned
   * (no package), so a package cannot take the id over and `removeByPackage`
   * never reaps it. `isRetired` marks it for the write paths, which refuse it,
   * and for the discovery surfaces, which leave it out. A later ordinary
   * `register` of the id by the host replaces it and clears the marker.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerRetired<T = any>(def: ObjectTypeDefinition<T>): void {
    const projection = def.dispositions?.projection;
    if (projection !== "none" && projection !== "artifact-safe") {
      throw new Error(
        `Retired object type '${def.type}' must declare projection "none" or "artifact-safe"; a retired type is never projected raw.`,
      );
    }
    this.register(def);
    if (this.entries.get(def.type) === (def as ObjectTypeDefinition<unknown>)) {
      this.retired.add(def.type);
    }
  }

  /** Whether `typeId` is a retired host type (see `registerRetired`). */
  isRetired(typeId: string): boolean {
    return this.retired.has(typeId);
  }

  /**
   * Register a type that NO definer has registered, governed by a claim of it:
   * a claimant that does not own the type's namespace offers its own definition
   * (the claim's schema and the record identity it declares). The claimant is
   * recorded as the provenance, so `removeByPackage` reaps the type with the
   * claimant. A type that is already registered — by the host, by its own
   * definer or by another claimant — keeps its own definition: nothing changes,
   * nothing throws, and the answer is false. A later `register` of the type by
   * the host or by a package replaces a claim-governed entry with no conflict
   * (a definer always wins over a claim). A retired dynamic-namespace id is
   * skipped as in `register`. Returns true iff the type was registered.
   */
  registerGovernedByClaim(def: ObjectTypeDefinition<unknown>, claimantPackage: string): boolean {
    if (isTombstonedObjectTypeId(def.type)) {
      console.warn(
        `Object type ID '${def.type}' is under a permanently-retired dynamic namespace (cinatra#1789) — NOT registered.`,
      );
      return false;
    }
    if (this.entries.has(def.type)) return false;
    this.entries.set(def.type, def);
    this.registrations.set(def.type, ++this.lastRegistration);
    this.packageByType.set(def.type, claimantPackage);
    this.governedByClaim.add(def.type);
    return true;
  }

  /** The package that registered `typeId`, or `null` for a host / built-in
   *  (provenance-less) registration or an unregistered type. The type-driven
   *  disposition seam (epic #1785) uses this to name the faceted projection's
   *  registering (single-definer) extension from the registry instead of a DB
   *  claim winner. */
  getRegisteringPackage(typeId: string): string | null {
    return this.packageByType.get(typeId) ?? null;
  }

  /** The type ids a package registered (empty when the package registered none
   *  or registered without provenance). */
  getTypesForPackage(packageName: string): readonly string[] {
    const out: string[] = [];
    for (const [type, pkg] of this.packageByType) {
      if (pkg === packageName) out.push(type);
    }
    return out;
  }

  /**
   * Deregister every object type a package registered (archive/uninstall
   * teardown). Returns the removed type ids. Without this, an archived /
   * uninstalled extension's object types stayed resolvable + listable in the
   * running process until restart. Safe no-op for a package that registered
   * nothing (or registered without provenance).
   */
  removeByPackage(packageName: string): string[] {
    const removed: string[] = [];
    for (const [type, pkg] of this.packageByType) {
      if (pkg === packageName) {
        this.entries.delete(type);
        this.registrations.delete(type);
        this.packageByType.delete(type);
        this.governedByClaim.delete(type);
        removed.push(type);
      }
    }
    return removed;
  }

  resolve(typeId: string): ObjectTypeDefinition<unknown> | null {
    return this.entries.get(typeId) ?? null;
  }

  /** The number of the type's standing registration, or null when it has none. */
  registrationOf(typeId: string): number | null {
    return this.registrations.get(typeId) ?? null;
  }

  /**
   * A frozen copy of what a save uses of the type, or null when it is not registered.
   * Its functions are bound to a frozen copy of the registered object, so that a later
   * change of the object, or of what they read on it, does not reach them.
   */
  hold(typeId: string): HeldObjectType | null {
    const def = this.entries.get(typeId);
    const registration = this.registrationOf(typeId);
    if (!def || registration === null) return null;
    const copy = frozenCopy(def);
    const { schema } = copy;
    return Object.freeze({
      definition: Object.freeze({
        type: def.type,
        schema: schema && (Object.freeze({ safeParse: schema.safeParse.bind(schema) }) as typeof schema),
        identityKey: copy.identityKey?.bind(copy),
        identityKeyIsExact: copy.identityKeyIsExact,
      }),
      definer: this.definerOf(typeId),
      registration,
    });
  }

  /**
   * The package that DEFINES `typeId` — the provenance the Artifacts console's
   * Type definitions tab reads for its "Defined by" column (cinatra#1786, epic
   * #1785: exactly one defining extension per type). Returns the owning package
   * name, or `null` for a host / built-in (provenance-less) registration and
   * for a type id that is not registered at all. This is the READ side of the
   * same `packageByType` provenance `getTypesForPackage` / `removeByPackage`
   * write against — a pure, allocation-free lookup with no mutation surface.
   */
  definerOf(typeId: string): string | null {
    return this.packageByType.get(typeId) ?? null;
  }

  listByCategory(category: ObjectCategory): readonly ObjectTypeDefinition<unknown>[] {
    const out: ObjectTypeDefinition<unknown>[] = [];
    for (const def of this.entries.values()) {
      if (def.category === category) out.push(def);
    }
    return out;
  }

  list(): readonly ObjectTypeDefinition<unknown>[] {
    return Array.from(this.entries.values());
  }

  /**
   * Every registered object type that carries an `isArtifact` descriptor.
   * The Artifacts library / serving / MCP layers call this and read the
   * descriptor GENERICALLY: a new artifact type shipped as a `kind:"artifact"`
   * extension appears here with zero per-type branches in any consuming layer.
   * This is the pluggability guarantee, covered by the fixture-extension test.
   */
  listArtifacts(): readonly ObjectTypeDefinition<unknown>[] {
    const out: ObjectTypeDefinition<unknown>[] = [];
    for (const def of this.entries.values()) {
      if (def.isArtifact) out.push(def);
    }
    return out;
  }

  /** @internal Only call this from test `beforeEach` blocks — not in production code. */
  _clearForTests(): void {
    this.entries.clear();
    this.registrations.clear();
    this.packageByType.clear();
    this.governedByClaim.clear();
    this.retired.clear();
  }
}

// CROSS-COMPILATION SINGLETON: Next.js 16 builds separate bundler compilations
// (instrumentation / route / RSC), each with its own module cache. An extension
// registers its object types at boot/activation (instrumentation compilation);
// the object-resolution + listing layers read them at request time (route / RSC
// compilation) — so the registry MUST be a true per-process singleton, anchored
// on a namespaced+versioned `Symbol.for(...)` key (same pattern as the
// extension MCP / email / social connector registries). Without this anchor a
// hot-installed extension's type would register into one compilation's module
// instance and be invisible to the others.
const OBJECT_TYPE_REGISTRY_KEY = Symbol.for("@cinatra-ai/objects:object-type-registry/v1");
type ObjectTypeRegistryHolder = { [k: symbol]: ObjectTypeRegistryImpl | undefined };
const _objectTypeRegistryHolder = globalThis as unknown as ObjectTypeRegistryHolder;
export const objectTypeRegistry: ObjectTypeRegistryImpl =
  _objectTypeRegistryHolder[OBJECT_TYPE_REGISTRY_KEY] ??
  (_objectTypeRegistryHolder[OBJECT_TYPE_REGISTRY_KEY] = new ObjectTypeRegistryImpl());

// ---------------------------------------------------------------------------
// Matcher-manifest registry (the MEANING-SURFACE channel, cinatra#1891 A3)
//
// A SECOND process-global registry, DISTINCT from the object-type registry,
// that holds the pack-wide MEANING SURFACE — which packs classify uploaded
// content, with what matcher skills, at what confidence threshold, over what
// file MIME forms — keyed by the extension package name. It mints NO object
// type and touches NO `objects.type`.
//
// WHY it exists: post-#1785 the umbrella (`${pkg}:artifact`) that once carried
// `skills.matchers` + `matcherConfidenceThreshold` on a listable descriptor is
// RETIRED, and `declaredTypeArtifactDescriptor` deliberately strips the matcher
// surface off every per-type descriptor (entry 95). So the matcher runtime's
// old candidate source (`objectTypeRegistry.listArtifacts()` filtered by
// `isArtifact.skills.matchers`) is ALWAYS EMPTY for the 13 matcher-declaring
// packs (12 declare no objectTypes; the one that does declares only
// cross-namespace types). This channel restores the meaning surface the
// umbrella retirement removed WITHOUT re-minting a type: the bridge populates
// it on the SAME registration pass (orthogonal to object-type registration),
// the matcher runtime discovers candidates from it, and the presentation host
// resolves thresholds + matcher liveness from it — so the asserted `extension`
// and the surfacing policy read the SAME record and can never disagree.
//
// The channel IS the provenance record: only a pack that DECLARED matchers is
// in it, keyed by its own package name (the matcher assertion target string).
// ---------------------------------------------------------------------------

/** The confidence floor a matcher pack falls back to when its manifest declares
 *  no `matcherConfidenceThreshold`. The bridge RESOLVES this default into every
 *  channel entry, so consumers (matcher runtime, presentation host) read a
 *  ready threshold and never re-apply the default. */
export const DEFAULT_MATCHER_CONFIDENCE_THRESHOLD = 0.7;

/** One pack's meaning surface, keyed by package name. All fields are resolved
 *  at registration time: `matcherConfidenceThreshold` is never undefined (the
 *  manifest value or {@link DEFAULT_MATCHER_CONFIDENCE_THRESHOLD}). */
export interface MatcherManifestEntry {
  /** The extension package name — the matcher assertion target string, and the
   *  provenance key. */
  packageName: string;
  /** The pack's declared matcher skill catalog ids (`manifest.skills.matchers`),
   *  guaranteed non-empty (the bridge only registers a pack that declares ≥1). */
  matcherSkillIds: readonly string[];
  /** The RESOLVED confidence floor in [0,1] (manifest value or the default). */
  matcherConfidenceThreshold: number;
  /** The file-form MIME types this pack classifies over
   *  (`manifest.accepts.file.mimeTypes`), guaranteed non-empty. */
  fileMimeTypes: readonly string[];
}

/**
 * Process-global registry of pack-wide matcher manifests — the meaning-surface
 * channel. Replace-by-packageName (a rescan re-emits the current surface), with
 * a `removeByPackage` reconcile wired into every object-type teardown seam at
 * parity (a leaked matcher entry would keep a draft auto-surfacing after
 * uninstall). Zero React / DB / server-only imports (SSR-safe, same constraint
 * as the object-type registry).
 */
class MatcherManifestRegistryImpl {
  private entries: Map<string, MatcherManifestEntry> = new Map();

  /** Register (or idempotently replace) a pack's meaning surface. Keyed by
   *  `entry.packageName`. */
  register(entry: MatcherManifestEntry): void {
    this.entries.set(entry.packageName, entry);
  }

  /** Remove a pack's meaning surface (archive / uninstall / rescan reconcile).
   *  Returns true iff an entry was removed. Safe no-op for an unregistered
   *  package. */
  removeByPackage(packageName: string): boolean {
    return this.entries.delete(packageName);
  }

  /** The pack's meaning surface, or null when it declared none / was removed. */
  get(packageName: string): MatcherManifestEntry | null {
    return this.entries.get(packageName) ?? null;
  }

  /** Every registered meaning surface — the matcher runtime's candidate source. */
  list(): readonly MatcherManifestEntry[] {
    return Array.from(this.entries.values());
  }

  /** @internal Only call this from test `beforeEach` blocks — not in production code. */
  _clearForTests(): void {
    this.entries.clear();
  }
}

// CROSS-COMPILATION SINGLETON — same per-process anchor pattern + rationale as
// `objectTypeRegistry` above (instrumentation registers; route / RSC read).
const MATCHER_MANIFEST_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/objects:matcher-manifest-registry/v1",
);
type MatcherManifestRegistryHolder = {
  [k: symbol]: MatcherManifestRegistryImpl | undefined;
};
const _matcherManifestRegistryHolder =
  globalThis as unknown as MatcherManifestRegistryHolder;
export const matcherManifestRegistry: MatcherManifestRegistryImpl =
  _matcherManifestRegistryHolder[MATCHER_MANIFEST_REGISTRY_KEY] ??
  (_matcherManifestRegistryHolder[MATCHER_MANIFEST_REGISTRY_KEY] =
    new MatcherManifestRegistryImpl());

// ---------------------------------------------------------------------------
// The ARTIFACT PACK SURFACE channel (cinatra#3319).
//
// A pack whose types the host registers (a claim-backed pack) leaves no trace
// in the object-type registry, and, without matchers, none in the matcher
// channel: its pack-level manifest fields lived only on disk. This channel is
// their runtime home. The bridge writes one entry per pack and kind of record
// it registers, on the SAME registration pass as the matcher channel, from the
// manifest it validated: the manifest's version, its file accepts, its matcher
// skill ids, and the record the bridge read it from (a store record at its
// digest, or the image's development tree) and the types it marks sensitive. A pack can have a store surface
// and a development-tree surface at once: the registry warm runs the bundled
// scan again after the store rescan, and the store rescan runs again on an
// install, so neither kind of record replaces the other; a reader binds each
// install to its own kind. The context slots read the sensitive types
// (`src/lib/artifacts/context-resolver.ts`). The runtime-discovery dispatcher's
// artifact reader facet reads the rest (`packages/extensions/src/artifact-handler.ts`), and
// it keeps only lifecycle-live, scope-visible packages: an entry is reported
// only while a live install of its package is visible to the reader. Each
// store rescan pass removes the store surface of every package in its scope
// whose store surface the pass did not write (`startArtifactPackStoreSurfacePass`):
// a package it skips or refuses, or no longer finds on disk. No teardown reaps
// a store surface between passes, and none reaps a development-tree
// surface; the next registration of the pack from the development tree
// replaces it, and until then its version must still match the install a
// reader binds it to.
// ---------------------------------------------------------------------------

/** The record the bridge read a pack's manifest from: a store record at its
 *  digest (`<root>/<kind>/<slug>/<digest>`), or the image's development tree.
 *  The bundled scan also records the pack's folder in that tree (`dir`), so a
 *  reader can bind a development checkout's install row to the folder it
 *  names (cinatra#3319); a caller that names no folder leaves it out. */
export type ArtifactPackRecord =
  | { source: "store"; digest: string }
  | { source: "bundled"; dir?: string };

/** One registered artifact pack's manifest surface, keyed by package name and
 *  the kind of its record (`record.source`, or none). */
export interface ArtifactPackSurfaceEntry {
  packageName: string;
  /** The manifest's own `version`, or null when it is not a string. */
  version: string | null;
  /** `manifest.accepts.file.mimeTypes` (empty when the pack accepts no file). */
  fileMimeTypes: readonly string[];
  /** `manifest.skills.matchers` (empty when the pack declares none). */
  matcherSkillIds: readonly string[];
  /** The types of `manifest.objectTypes` the pack marks `sensitivity: sensitive`,
   *  its own and those of others. The mark stands here also when no claim of the
   *  pack was taken, because another pack claims the type (cinatra#7743). Absent when it marks
   *  none. */
  sensitiveTypeIds?: readonly string[];
  /** Where the bridge read the manifest, or null when its caller named no
   *  record (such an entry never binds to an install). */
  record: ArtifactPackRecord | null;
}

/** The kind of record a surface was read from, or null for none. */
export type ArtifactPackRecordSource = ArtifactPackRecord["source"] | null;

/**
 * Process-global registry of registered artifact packs' manifest surfaces,
 * keyed by package name and kind of record: a registration replaces the
 * surface of its pack and kind of record, and `remove` drops one. Zero
 * React / DB / server-only imports (SSR-safe, as the registries above).
 */
class ArtifactPackSurfaceRegistryImpl {
  private entries: Map<string, ArtifactPackSurfaceEntry> = new Map();

  private static key(packageName: string, source: ArtifactPackRecordSource): string {
    return `${packageName}\u0000${source ?? "none"}`;
  }

  /** Register (or replace) a pack's surface from one kind of record. */
  register(entry: ArtifactPackSurfaceEntry): void {
    this.entries.set(
      ArtifactPackSurfaceRegistryImpl.key(entry.packageName, entry.record?.source ?? null),
      entry,
    );
  }

  /** The pack's surface from one kind of record, or null when none is registered. */
  get(packageName: string, source: ArtifactPackRecordSource): ArtifactPackSurfaceEntry | null {
    return this.entries.get(ArtifactPackSurfaceRegistryImpl.key(packageName, source)) ?? null;
  }

  /** Remove the pack's surface from one kind of record, if one is registered. */
  remove(packageName: string, source: ArtifactPackRecordSource): void {
    this.entries.delete(ArtifactPackSurfaceRegistryImpl.key(packageName, source));
  }

  /** Every registered surface of one pack. */
  listForPackage(packageName: string): readonly ArtifactPackSurfaceEntry[] {
    return this.list().filter((entry) => entry.packageName === packageName);
  }

  /** Every registered surface. */
  list(): readonly ArtifactPackSurfaceEntry[] {
    return Array.from(this.entries.values());
  }

  /** @internal Only call this from test `beforeEach` blocks — not in production code. */
  _clearForTests(): void {
    this.entries.clear();
  }
}

const ARTIFACT_PACK_SURFACE_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/objects:artifact-pack-surface-registry/v1",
);
type ArtifactPackSurfaceRegistryHolder = {
  [k: symbol]: ArtifactPackSurfaceRegistryImpl | undefined;
};
const _artifactPackSurfaceRegistryHolder =
  globalThis as unknown as ArtifactPackSurfaceRegistryHolder;
export const artifactPackSurfaceRegistry: ArtifactPackSurfaceRegistryImpl =
  _artifactPackSurfaceRegistryHolder[ARTIFACT_PACK_SURFACE_REGISTRY_KEY] ??
  (_artifactPackSurfaceRegistryHolder[ARTIFACT_PACK_SURFACE_REGISTRY_KEY] =
    new ArtifactPackSurfaceRegistryImpl());

// ---------------------------------------------------------------------------
// Type-driven projection-disposition seam (epic #1785)
//
// THE single shared resolver for "how does a row of this type project", read
// from the in-process registry (the installed types) instead of the per-org DB
// claim registry (`artifact_type_claims`) it replaces. The retirement cuts the
// four disposition consumers — graphiti-projector, graphiti-rebuild, the MCP
// artifact-scoped recall detection, and the effective-type-catalog — over to
// THIS resolver so they never disagree and never depend on a live claim row.
//
// The dead projection-arbitration wrapper in ./claims
// (`resolveClaimProjectionDisposition`) is deleted in wave A5 now that these
// four disposition consumers read THIS resolver; the fail-closed mapping below
// is the SAME "invalid → artifact-safe DOWN, never raw UP" semantics it encoded,
// plus the new "uninstalled definer → none" backstop (a claim row survived an
// uninstall and kept resolving; a registry lookup does not — an uninstalled
// type's rows must fail closed to unprojected). `resolveClaimWinner` +
// `claimWinnerProjectionDisposition` are RETAINED: A3's host-type claim binding
// (resolve-bound-artifact-type), the access-provenance catalog, and the
// draftable mutability lock still consume them.
// ---------------------------------------------------------------------------

/**
 * THE type-driven projection disposition for `typeId`. Contract (epic #1785):
 *  - the defining extension is NOT installed (`resolve` == null) → `"none"` —
 *    fail closed, NEVER `raw`: an uninstalled type's rows are never projected.
 *  - installed and the type DECLARES a valid disposition → that projection.
 *  - installed but the declared projection is absent OR invalid → `"artifact-safe"`
 *    (the default; an invalid value gates DOWN to metadata-only, never UP to raw).
 *
 * This function answers the DISPOSITION only. Whether a row is disposition-
 * GOVERNED at all (vs a plain data object that keeps the generic projection
 * path) is the separate `isDispositionGovernedType` predicate the projector and
 * recall gate on first — an installed data type with no declared disposition is
 * `artifact-safe` HERE but ungoverned THERE.
 */
export function resolveTypeProjectionDisposition(typeId: string): TypeProjectionDisposition {
  const def = objectTypeRegistry.resolve(typeId);
  if (def == null) return "none";
  const declared = def.dispositions?.projection;
  if (declared != null && VALID_PROJECTION_DISPOSITIONS.has(declared)) return declared;
  return "artifact-safe";
}

/**
 * Whether `typeId` is DISPOSITION-GOVERNED: installed AND its registration
 * declares a disposition. A governed type routes through the type-driven
 * disposition (skip / raw / faceted); an installed data object that declares no
 * disposition is UNGOVERNED and keeps the generic projection / non-artifact
 * path (mirrors today's "no winning claim → keep the existing path"). An
 * uninstalled definer is ungoverned here — its fail-closed `none` is enforced by
 * the recall/write surfaces, not by re-routing every unregistered row through
 * the projector's skip.
 */
export function isDispositionGovernedType(typeId: string): boolean {
  return objectTypeRegistry.resolve(typeId)?.dispositions != null;
}
