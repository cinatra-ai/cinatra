import "server-only";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Validator } from "@cfworker/json-schema";
import { ARTIFACT_ALLOWED_CINATRA_KEYS as ALLOWED_CINATRA_KEYS } from "@cinatra-ai/sdk-extensions/artifact-contract";
import {
  objectTypeRegistry,
  matcherManifestRegistry,
  artifactPackSurfaceRegistry,
  DEFAULT_MATCHER_CONFIDENCE_THRESHOLD,
  type ArtifactPackRecord,
  type ArtifactPackSurfaceEntry,
} from "../registry";
import type { ObjectTypeDefinition, SemanticArtifactManifest } from "../types";
import {
  validateObjectTypeClaimSchemaSources,
  claimedTypeRegisteringPackage,
  parseClaimPublishedFields,
  CLAIM_PUBLISHED_FIELDS_KEYWORD,
  parseClaimRecordAddress,
  recordAddressPathKeys,
  valueAtRecordAddressPath,
} from "../claims";
import { isTombstonedObjectTypeId } from "../namespace";
import { parseSemanticArtifactManifest } from "../semantic-manifest";
import {
  semanticRendererRegistry,
  SEMANTIC_RENDERER_SLOTS,
} from "../artifact-renderer-registry";
import {
  GenericObjectListRow,
  GenericObjectCard,
  GenericObjectDetail,
} from "./generic-renderers";

// ---------------------------------------------------------------------------
// Object-registry descriptor bridge.
//
// Scans `extensions/<vendor>/<package>/package.json` for a manifest declaring
// `cinatra.kind: "artifact"`, reads the metadata-
// only `cinatra.artifact` descriptor, and registers `ObjectTypeDefinition`(s)
// carrying `isArtifact`. The library / serving / MCP layers then consume
// `objectTypeRegistry.listArtifacts()` GENERICALLY — a NEW artifact type
// appears purely by adding a `kind:"artifact"` extension dir, with ZERO core
// per-type branches. That pluggability guarantee is proven by the fixture test
// in `__tests__/artifact-bridge.test.ts`.
//
// EXPLICIT-DECLARED-TYPES ONLY (ratified manifest rule, entry 95, epic
// cinatra#1785): a pack DECLARES the object types it owns in its manifest
// `objectTypes`, and the bridge registers EXACTLY those (each as its own
// first-class artifact type, surfaced in `listArtifacts()` under its exact
// objectTypeId, enforcing its inline schema). There is NO umbrella and NO
// auto-derivation: the retired `${pkg.name}:artifact` catch-all is GONE and the
// `mode` discriminator DIES — resolution reads declared types only. A manifest
// that declares NO `objectTypes` mints NO type (the deprecation/no-op path);
// umbrella minting NEVER happens. Package-wide matcher/authoring surface
// (`skills`, `matcherConfidenceThreshold`, `templates`) is KEPT in the manifest
// — it classifies content INTO the declared types — but is NOT inherited onto
// the per-type registered descriptor.
//
// Server-only + sync fs (mirrors the boot-time registration model). NOT
// exported from the package barrel — the barrel is SSR/React-free; this is
// reached via the `@cinatra-ai/objects/register-artifact-extensions`
// subpath by server callers only (register-all-object-types, dev-watcher).
// ---------------------------------------------------------------------------

// The bridge ingests the semantic artifact manifest. Canonical schema/parser
// lives in ../semantic-manifest; artifact-handler.ts keeps a byte-mirrored copy
// (objects↔extensions cycle forbids sharing — same lock-step constraint).
// The cinatra-key allowlist itself is NO LONGER duplicated here: both this
// file and artifact-handler.ts import `ARTIFACT_ALLOWED_CINATRA_KEYS` from
// `@cinatra-ai/sdk-extensions/artifact-contract` (a leaf package outside the
// objects↔extensions cycle, cinatra#979) instead of each keeping their own
// literal.

// Per-claim JSON-Schema → Zod validator (cinatra#1429, epic #1424). Compile each
// declared `objectTypes` type's INLINE JSON Schema into a real validator and
// register it under the declared type id, so the objects_save / objects_update
// activation gate's `resolve(type).schema.safeParse` actually enforces the
// declared shape. A z.custom wrapper delegates to a `@cfworker/json-schema`
// validator (a fast, standards JSON-Schema validator already vendored in the
// monorepo). A malformed inline schema compiles to null → the type is left
// unregistered, so the pre-activation gate (assertClaimActivatable) fail-closes
// and the type cannot activate — never a silently-permissive validator.
function compileClaimValidator(jsonSchema: Record<string, unknown>): z.ZodType<unknown> | null {
  let validator: Validator;
  try {
    validator = new Validator(jsonSchema as ConstructorParameters<typeof Validator>[0]);
  } catch {
    return null;
  }
  return z.custom<unknown>((data) => {
    try {
      return validator.validate(data).valid;
    } catch {
      return false;
    }
  });
}

// A claim's RECORD IDENTITY, declared inside the claim's own inline JSON Schema
// under the keyword `x-cinatra-identity` (a JSON Schema validator ignores an
// unknown keyword, so the schema validates exactly as before). The declaration
// is well-formed only as a non-empty list of distinct fields. A field is a dotted
// path under the bound of a record address path (cinatra#3092): one key for a field
// of the record, more for a field inside an object ("destination.id"). Each key
// stands in the `properties` of the schema it is read from. Anything else answers null.
const CLAIM_IDENTITY_KEYWORD = "x-cinatra-identity";

function claimIdentityFields(jsonSchema: Record<string, unknown>): readonly string[] | null {
  const declared = jsonSchema[CLAIM_IDENTITY_KEYWORD];
  if (!Array.isArray(declared) || declared.length === 0) return null;
  const fields: string[] = [];
  for (const field of declared) {
    if (typeof field !== "string" || fields.includes(field) || !declaresField(jsonSchema, field)) return null;
    fields.push(field);
  }
  return fields;
}

function declaresField(jsonSchema: unknown, field: string): boolean {
  const keys = recordAddressPathKeys(field);
  if (keys === null) return false;
  let schema = jsonSchema;
  for (const key of keys) {
    schema = valueAtRecordAddressPath(schema, `properties.${key}`);
  }
  return schema !== undefined;
}

// Marks an identity key made here from a manifest, so that a rescan can tell it from
// one the pack registered in code. A registered symbol: parallel copies of this module
// share one registry.
const FROM_MANIFEST = Symbol.for("@cinatra-ai/objects:identity-from-manifest");

// The identity key of a record of a claim-governed type: the declared fields'
// values, in the declared order, as stored — null unless every one of them is a
// string whose trim is not empty. One field gives its value; several give the
// JSON text of their list, so two different records never share a key.
function claimIdentityKey(fields: readonly string[]): (data: unknown) => string | null {
  const key = (data: unknown): string | null => {
    const values: string[] = [];
    for (const field of fields) {
      const value = valueAtRecordAddressPath(data, field);
      if (typeof value !== "string" || value.trim() === "") return null;
      values.push(value);
    }
    return values.length === 1 ? values[0] : JSON.stringify(values);
  };
  return Object.defineProperty(key, FROM_MANIFEST, { value: true });
}

// The identity the pack gave a type of its own in code, taken before the rescan removes
// the pack's registrations. An identity read from a manifest is not carried over: it is
// read again, and a declaration that is gone takes its identity with it.
function identitiesRegisteredInCode(
  packageName: string,
  claims: NonNullable<SemanticArtifactManifest["objectTypes"]>,
): Map<string, Pick<ObjectTypeDefinition<unknown>, "identityKey" | "identityKeyIsExact">> {
  const found = new Map<string, Pick<ObjectTypeDefinition<unknown>, "identityKey" | "identityKeyIsExact">>();
  for (const { type } of claims) {
    const current = objectTypeRegistry.definerOf(type) === packageName ? objectTypeRegistry.resolve(type) : null;
    const key = current?.identityKey;
    if (!current || !key || Object.hasOwn(key, FROM_MANIFEST)) continue;
    found.set(type, { identityKey: key, ...(current.identityKeyIsExact ? { identityKeyIsExact: true as const } : {}) });
  }
  return found;
}

function registerOneArtifactDir(dir: string, record: ArtifactPackRecord | null): boolean {
  const pkgPath = path.join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;
  let pkg: { name?: unknown; version?: unknown; cinatra?: { kind?: unknown; artifact?: unknown } };
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    return false;
  }
  if (pkg?.cinatra?.kind !== "artifact" || typeof pkg.name !== "string") {
    return false;
  }
  // Keep the same cinatra allowlist as the handler: reject any manifest
  // carrying non-artifact (agent-package) keys.
  const extraneous = Object.keys(pkg.cinatra ?? {}).filter(
    (k) => !ALLOWED_CINATRA_KEYS.has(k),
  );
  if (extraneous.length > 0) {
    console.warn(
      `[artifacts:bridge] ${pkg.name} declares disallowed cinatra key(s) [${extraneous.join(", ")}] — skipped`,
    );
    return false;
  }
  const parsed = parseSemanticArtifactManifest(pkg.cinatra?.artifact);
  if (!parsed.ok) {
    console.warn(
      `[artifacts:bridge] ${pkg.name} has an invalid semantic artifact manifest — skipped: ${parsed.errors.join("; ")}`,
    );
    return false;
  }
  // A malformed `cinatra.artifact.ui` block DEGRADES (generic rendering) but
  // NEVER blocks registration — the type + its `objectTypes` claims still land
  // (cinatra#1621). Surface the sanitized diagnostic; keep going.
  if (parsed.diagnostics && parsed.diagnostics.length > 0) {
    console.warn(
      `[artifacts:bridge] ${pkg.name} declares an unsupported cinatra.artifact.ui — rendering generically (type + claims still registered): ${parsed.diagnostics.join("; ")}`,
    );
  }
  const descriptor: SemanticArtifactManifest = parsed.manifest;
  // Schema-source rule for objectTypes claims (cinatra#1432 AC-4): same
  // fail-closed check the handler's validate() runs — a claim with no inline
  // JSON Schema, no self-registered type, and no declared dependency on the
  // registering extension never registers (warn + skip, the bridge's skip
  // convention).
  if (descriptor.objectTypes && descriptor.objectTypes.length > 0) {
    const rawDeps = (pkg.cinatra as { dependencies?: unknown } | undefined)?.dependencies;
    const declaredDeps = Array.isArray(rawDeps)
      ? rawDeps
          .map((d) =>
            d != null &&
            typeof d === "object" &&
            typeof (d as { packageName?: unknown }).packageName === "string"
              ? (d as { packageName: string }).packageName
              : null,
          )
          .filter((n): n is string => n != null)
      : [];
    const sourceErrors = validateObjectTypeClaimSchemaSources({
      packageName: pkg.name,
      claims: descriptor.objectTypes,
      dependencyPackageNames: declaredDeps,
    });
    if (sourceErrors.length > 0) {
      console.warn(
        `[artifacts:bridge] ${pkg.name} has objectTypes claims without a schema source — skipped: ${sourceErrors.join("; ")}`,
      );
      return false;
    }
  }
  // Everything above is parse/validation. The registration below reads the
  // manifest's explicitly declared `objectTypes` only (entry 95, epic #1785).
  return registerParsedArtifactManifest(descriptor, pkg.name, {
    version: typeof pkg.version === "string" ? pkg.version : null,
    record,
  });
}

/**
 * Register a parsed (already schema-validated) artifact manifest into the object
 * registry, reading its EXPLICITLY DECLARED `objectTypes` only. Exported as the
 * registration seam so the behavior is unit-testable directly. Returns true iff
 * at least one artifact type registered.
 *
 * Umbrella/derived-type minting is RETIRED (ratified manifest rule, entry 95,
 * epic cinatra#1785): the `${pkg.name}:artifact` catch-all is never
 * minted and the `mode` discriminator is gone. Every pack declares the types it
 * owns; a manifest with no declared types mints nothing (the no-op/deprecation
 * path), never an umbrella.
 */
export function registerParsedArtifactManifest(
  descriptor: SemanticArtifactManifest,
  packageName: string,
  /** The manifest's version and the record it was read from (cinatra#3319).
   *  Given, the pack's surface is (re)registered in the artifact pack surface
   *  channel; omitted (a direct caller with no manifest file), that channel is
   *  not touched. */
  origin?: { version: string | null; record: ArtifactPackRecord | null },
): boolean {
  // PERMANENT namespace tombstone (cinatra#1789, epic #1785): a package under a
  // retired dynamic namespace (`@dynamic/types` / `@cinatra-ai/dynamic`) can NEVER
  // register — reject the whole package before any type lands or any prior
  // registration is reconciled away. Its self-owned declared types share the
  // package namespace, so probing the (never-minted) `${packageName}:artifact` id
  // classifies the whole reserved scope as tombstoned. This is the
  // registration-path half of the tombstone (the manifest schema already rejects
  // tombstoned `objectTypes[].type` on the fs path); it also covers direct callers
  // of this exported seam that bypass schema parse.
  if (isTombstonedObjectTypeId(`${packageName}:artifact`)) {
    console.warn(
      `[artifacts:bridge] ${packageName} is under a permanently-retired dynamic namespace — nothing registered (cinatra#1789)`,
    );
    return false;
  }
  // RECONCILE before re-registering: drop this package's prior bridge
  // registrations (object types + semantic renderers) so a manifest change on the
  // dev-watcher / rescan re-register path never leaves stale state. The registry
  // is replace-by-id, which only overwrites the ids the NEW manifest re-emits; ids
  // it no longer emits must be actively removed. Host built-in types register
  // without provenance and are therefore never touched.
  const identitiesInCode = identitiesRegisteredInCode(packageName, descriptor.objectTypes ?? []);
  objectTypeRegistry.removeByPackage(packageName);
  semanticRendererRegistry.removeByPackage(packageName);
  // MEANING-SURFACE channel (cinatra#1891 A3): register this pack's pack-wide
  // matcher surface iff it declares one — ORTHOGONAL to object-type
  // registration, and BEFORE the no-objectTypes early-return below, so it
  // reaches BOTH the 12 no-objectTypes matcher packs (marketing-strategy,
  // brand-voice, …) AND a declared-type pack (email-artifacts). The umbrella
  // that used to carry `skills.matchers` on a listable descriptor is retired
  // (entry 95) and `declaredTypeArtifactDescriptor` strips the matcher surface
  // off every per-type descriptor, so this channel is the ONLY runtime home for
  // the meaning surface — the matcher runtime's candidate source and the
  // presentation host's threshold + matcher liveness read exactly this record.
  // Reconcile-on-rescan: a manifest that DROPPED its matchers clears the entry
  // (parity with the object-type `removeByPackage` above), so a stale meaning
  // surface never lingers. The tombstone guard already returned above, so a
  // retired dynamic namespace never registers a matcher manifest either.
  const matcherSkillIds = descriptor.skills?.matchers ?? [];
  const fileMimeTypes = descriptor.accepts?.file?.mimeTypes ?? [];
  if (matcherSkillIds.length > 0 && fileMimeTypes.length > 0) {
    matcherManifestRegistry.register({
      packageName,
      matcherSkillIds: [...matcherSkillIds],
      matcherConfidenceThreshold:
        typeof descriptor.matcherConfidenceThreshold === "number"
          ? descriptor.matcherConfidenceThreshold
          : DEFAULT_MATCHER_CONFIDENCE_THRESHOLD,
      fileMimeTypes: [...fileMimeTypes],
    });
  } else {
    matcherManifestRegistry.removeByPackage(packageName);
  }
  // ARTIFACT PACK SURFACE channel (cinatra#3319): every pack this pass registers
  // gets its manifest surface recorded, matchers or none and types or none, on
  // the same pass and from the same manifest as the matcher channel above. The
  // matcher channel keeps the last registration of a pack; this channel keeps
  // one surface per pack and kind of record (see the registry), so a store
  // install and a bundled install each bind to their own record's surface. The
  // runtime-discovery dispatcher's artifact facet is what reads it.
  if (origin) {
    const sensitiveTypeIds = (descriptor.objectTypes ?? [])
      .filter((claim) => claim.dispositions?.sensitivity === "sensitive")
      .map((claim) => claim.type);
    artifactPackSurfaceRegistry.register({
      packageName,
      version: origin.version,
      fileMimeTypes: [...fileMimeTypes],
      matcherSkillIds: [...matcherSkillIds],
      ...(sensitiveTypeIds.length > 0 ? { sensitiveTypeIds } : {}),
      record: origin.record,
    });
  }
  // A manifest with no explicitly declared types mints NO type. Umbrella
  // derivation is RETIRED (entry 95, epic #1785) — resolution reads declared
  // types only, so a type-less manifest is a no-op here (a pure-representation
  // renderer binds via the org-scoped representation provider at install/
  // activation, not through this object-type bridge). A legacy pack that still
  // relied on the derived `${pkg.name}:artifact` catch-all lands here too and
  // hits this deprecation path — it never mints an umbrella.
  if ((descriptor.objectTypes?.length ?? 0) === 0) {
    console.warn(
      `[artifacts:bridge] ${packageName} declares no objectTypes — umbrella/derived-type minting is retired (entry 95, cinatra#1785); no object type registered`,
    );
    return false;
  }
  return registerDeclaredArtifactTypes(descriptor, packageName, identitiesInCode);
}

/**
 * Register each EXPLICITLY DECLARED `objectTypes` type this pack OWNS as its own
 * first-class artifact type — surfaced in `listArtifacts()` under its exact
 * objectTypeId, enforcing its inline schema (permissive fallback when a self-owned
 * type ships none), rendered generically (or via its declared semantic
 * renderers), and reaped by provenance on teardown. No umbrella is ever minted.
 * This is the registry substrate a context-slot / agent-`produces` `objectTypeId`
 * discriminator resolves against. Returns true iff at least one type registered.
 */
function registerDeclaredArtifactTypes(
  descriptor: SemanticArtifactManifest,
  packageName: string,
  identitiesInCode: ReturnType<typeof identitiesRegisteredInCode>,
): boolean {
  // Caller (registerParsedArtifactManifest) guarantees `objectTypes` is non-empty
  // and has already reconciled this package's prior registrations.
  const claims = descriptor.objectTypes ?? [];
  const perTypeDescriptor = declaredTypeArtifactDescriptor(descriptor);
  const registeredTypeIds: string[] = [];
  // CROSS-NAMESPACE RENDERER TARGETS (cinatra#1896 / epic #1883 §D8): the
  // well-formed, foreign-namespace type ids this pack CLAIMS but does not OWN.
  // The owning package registers the TYPE (never this bridge, below); but when
  // this pack ships semantic renderers, it may render a foreign type it depends
  // on — a meaning-type dashboard pack renders the base
  // dashboard twin rows (whose meaning is the pack's,
  // via its eligible assertion) even though the base pack owns that type. Its
  // renderer is keyed by (foreignType, THIS pack, slot) and resolves ONLY when
  // this pack is the row's per-org presentation-identity winner (never the
  // owner's — competing claimants keep disjoint descriptors), so a foreign type's
  // own renderer is never shadowed. Collected here; registered below.
  const crossNamespaceRendererTypeIds: string[] = [];
  for (const claim of claims) {
    // OWNERSHIP is by NAMESPACE, never by inline schema. Epic #1448 / #1424: "exactly
    // one package remains the runtime type registrar per type; the claimant schema is
    // activation evidence, not a second registrar." A pack registers ONLY the types
    // it OWNS (a self-namespaced id, `@scope/pkg:local` where `@scope/pkg` is this
    // package). A cross-namespace claim — WITH or WITHOUT an inline schema — is
    // never registered as a TYPE here; its owning package is the sole registrar
    // (the one exception, a type nobody registers, is the claim-governed type
    // below, which yields to any registrar).
    // (The registry is replace-by-id, so shadowing another package's registrant and
    // then reaping it via this pack's removeByPackage would delete the real owner's
    // type — and, with the registry conflict guard, would throw at boot.) But a
    // well-formed foreign claim IS recorded as a cross-namespace renderer target
    // (cinatra#1896) so this pack's semantic renderers register for it below; a
    // malformed / non-namespaced id (owner === null) is skipped entirely.
    //
    // CLAIM-GOVERNED TYPE: a well-formed foreign claim whose inline schema
    // declares the record identity (`x-cinatra-identity`) is OFFERED to the
    // registry as a type governed by this claim. The registry takes it only
    // while nobody has registered the type; a type the host or its own package
    // registered keeps its own definition, and a later registration by either
    // replaces the claim-governed one. It validates records, it is no artifact
    // this pack presents (no `isArtifact`), and it is not counted as an owned
    // type. The reconcile above removes it with this pack's other registrations,
    // so a rescan offers it again. A claim without the declaration is unchanged.
    const owner = claimedTypeRegisteringPackage(claim.type);
    if (owner !== packageName) {
      if (owner !== null) crossNamespaceRendererTypeIds.push(claim.type);
      if (owner !== null && claim.schema && Object.hasOwn(claim.schema, CLAIM_IDENTITY_KEYWORD)) {
        const fields = claimIdentityFields(claim.schema);
        const governedSchema = fields ? compileClaimValidator(claim.schema) : null;
        if (!fields || !governedSchema) {
          console.warn(
            `[artifacts:bridge] ${packageName} type '${claim.type}' ` +
              (fields
                ? "has an uncompilable inline JSON Schema"
                : `declares a malformed ${CLAIM_IDENTITY_KEYWORD} (it must list distinct fields that the schema's properties declare)`) +
              " — not registered as a claim-governed type",
          );
        } else {
          objectTypeRegistry.registerGovernedByClaim(
            {
              type: claim.type,
              category: "report",
              schema: governedSchema,
              lifecycle: { sources: ["agent", "import"], mutableBy: ["agent"] },
              renderers: {
                listRow: GenericObjectListRow,
                card: GenericObjectCard,
                detail: GenericObjectDetail,
              },
              dispositions: claim.dispositions ?? { projection: "artifact-safe" },
              identityKey: claimIdentityKey(fields),
              identityKeyIsExact: true,
            },
            packageName,
          );
        }
      }
      continue;
    }
    // Enforce the type's inline JSON Schema when present; fall back to a permissive
    // record schema when a self-owned type ships none. An uncompilable inline
    // schema fail-closes the single type.
    const schema = claim.schema
      ? compileClaimValidator(claim.schema)
      : z.record(z.string(), z.unknown());
    if (!schema) {
      console.warn(
        `[artifacts:bridge] ${packageName} type '${claim.type}' has an uncompilable inline JSON Schema — not registered (the type cannot activate)`,
      );
      continue;
    }
    // The published fields the type declares (cinatra#6401), read only here, on
    // a type this pack OWNS: a foreign claim never declares fields of another
    // pack's type. A declaration that crosses the bound registers the type with
    // NO published fields, so a read returns none (fail-closed for what a reader
    // gets); the conformance check refuses it before it ships.
    const published = parseClaimPublishedFields(claim.schema);
    if (!published.ok) {
      console.warn(
        `[artifacts:bridge] ${packageName} type '${claim.type}' declares a malformed ${CLAIM_PUBLISHED_FIELDS_KEYWORD} — ` +
          `registered without published fields: ${published.errors.join("; ")}`,
      );
    }
    const publishedFields = published.ok ? published.fields : [];
    // The record address the type names in its JSON content (cinatra#3092), under
    // the same two rules: only on an owned type, and none when it is malformed.
    const recordAddress = parseClaimRecordAddress(claim.schema);
    if (!recordAddress.ok) {
      console.warn(
        `[artifacts:bridge] ${packageName} type '${claim.type}' registered without a record address: ${recordAddress.error}`,
      );
    }
    const recordAddressPath = recordAddress.ok ? recordAddress.path : null;
    // The record identity the schema declares, read as for a claim-governed type. Without
    // one, the identity the pack registered in code stays.
    const declaresIdentity = claim.schema !== undefined && Object.hasOwn(claim.schema, CLAIM_IDENTITY_KEYWORD);
    const identityFields = declaresIdentity ? claimIdentityFields(claim.schema!) : null;
    if (declaresIdentity && !identityFields) {
      console.warn(
        `[artifacts:bridge] ${packageName} type '${claim.type}' declares a malformed ${CLAIM_IDENTITY_KEYWORD} ` +
          "(it must list distinct fields that the schema's properties declare) — registered without that identity",
      );
    }
    const identity = identityFields
      ? { identityKey: claimIdentityKey(identityFields), identityKeyIsExact: true as const }
      : identitiesInCode.get(claim.type);
    objectTypeRegistry.register(
      {
        type: claim.type,
        category: "report",
        schema,
        ...(publishedFields.length > 0 ? { publishedFields } : {}),
        ...(recordAddressPath !== null ? { recordAddressPath } : {}),
        ...identity,
        lifecycle: {
          sources: ["agent", "user", "import"],
          mutableBy: ["agent", "user"],
        },
        renderers: {
          listRow: GenericObjectListRow,
          card: GenericObjectCard,
          detail: GenericObjectDetail,
        },
        // Each declared type IS an artifact (surfaced generically in
        // listArtifacts) under a per-type descriptor that carries the
        // representation forms but DROPS the package-wide matcher/authoring surface
        // — a declared type inherits none of it (epic #1448 / entry 95).
        isArtifact: perTypeDescriptor,
        // The type-driven disposition seam (epic #1785): relocate this claim's
        // declared disposition onto the registration so the in-process registry
        // — not a live DB claim row — is the single disposition authority the
        // projector / rebuild / recall / effective-type-catalog resolve against.
        // A claim that omits dispositions still registers a GOVERNED type at the
        // artifact-safe default (an explicit payload so `def.dispositions != null`
        // marks it disposition-governed, distinct from a plain data object).
        dispositions: claim.dispositions ?? { projection: "artifact-safe" },
      },
      // Provenance = the owning package, so removeByPackage reaps every declared
      // type on archive/uninstall.
      packageName,
    );
    registeredTypeIds.push(claim.type);
  }
  // Register this pack's semantic renderers for BOTH the types it owns AND the
  // cross-namespace types it claims (cinatra#1896). `registerSemanticRenderersForTypes`
  // is a no-op when the manifest declares no `ui.renderers`, so a pack shipping no
  // renderers registers none. A pack that ONLY cross-claims (owns zero types) still
  // registers its cross-namespace renderers here but reports `false` (it registered
  // no OWNED type — the bridge's return contract is unchanged).
  registerSemanticRenderersForTypes(
    descriptor,
    [...registeredTypeIds, ...crossNamespaceRendererTypeIds],
    packageName,
  );
  return registeredTypeIds.length > 0;
}

/**
 * The per-type artifact descriptor for a declared type: representation forms
 * (`accepts`) + `satisfies` + `ui`, with the package-wide matcher/authoring
 * surface (`skills`, `matcherConfidenceThreshold`, `templates`,
 * `agentDependencies`) and nested `objectTypes` DROPPED — the epic #1448 / entry
 * 95 "inherit no package-wide matcher/authoring behavior" rule (matchers/
 * thresholds/templates are KEPT in the manifest to classify content INTO the
 * declared types, never inherited onto a type's descriptor). (Per-type
 * representation refinement — a form-per-type — is #1451's follow-on; until then
 * the pack-level `accepts` is the representation surface every type shares.)
 */
function declaredTypeArtifactDescriptor(
  descriptor: SemanticArtifactManifest,
): SemanticArtifactManifest {
  const perType: SemanticArtifactManifest = { accepts: descriptor.accepts };
  if (descriptor.satisfies) perType.satisfies = descriptor.satisfies;
  if (descriptor.ui) perType.ui = descriptor.ui;
  return perType;
}

// Register the extension's semantic renderers (per declared SEMANTIC slot —
// `detail`, and since S7/M2 `listRow`; `preview` is representation-only) for the
// given object type ids — each slot keyed to its own generated build entry (an
// extension ships at most ONE renderer per slot). Idempotent replace-by-(type,
// slot). The caller supplies the exact type-id set: every declared type this
// pack owns PLUS the cross-namespace types it claims (cinatra#1896) — there is no
// umbrella. Each descriptor is keyed by (objectTypeId, THIS packageName, slot),
// so a renderer for a foreign type resolves only when this pack is the row's
// presentation-identity winner and never shadows the owner's own renderer.
function registerSemanticRenderersForTypes(
  descriptor: SemanticArtifactManifest,
  typeIds: Iterable<string>,
  packageName: string,
): void {
  const renderers = descriptor.ui?.renderers;
  if (!renderers) return;
  const declaredSlots = SEMANTIC_RENDERER_SLOTS.filter((slot) => renderers[slot]);
  if (declaredSlots.length === 0) return;
  for (const objectTypeId of typeIds) {
    for (const slot of declaredSlots) {
      // The registry derives the generated-map key from the package + slot — a
      // claimant can only ever resolve to its OWN module for that slot.
      semanticRendererRegistry.register({ objectTypeId, packageName, slot });
    }
  }
}

/**
 * Register exactly ONE artifact-extension package dir (its `package.json` is
 * directly at `dir`). Used by the production package-store rescan
 * (`extension-artifact-bridge-rescan.ts`), where each materialized store record
 * IS the package dir (`<dataRoot>/<kind>/<slug>/<digest>/`, cinatra#791), so the
 * `<root>/<vendor>/<package>` scan layout of `registerArtifactExtensions` does not
 * apply. Reuses the SAME manifest validation + provenance threading as the
 * bundled scan — never imports or executes the package's code (reads
 * `package.json` only). Returns true iff a valid `kind:"artifact"` package was
 * registered.
 */
export function registerArtifactExtensionDir(
  dir: string,
  /** The store record `dir` is (cinatra#3319): the rescan passes the record's
   *  digest. Omitted, the pack's surface names no record. */
  record?: ArtifactPackRecord,
): boolean {
  return registerOneArtifactDir(dir, record ?? null);
}

/**
 * One store rescan pass over the artifact pack surface channel (cinatra#3319).
 * Call it before the pass registers any store record, and call the function it
 * returns when the pass has ended: every store surface of a pack in the pass's
 * scope (`onlyPackage`, or every pack) that the pass did not write is removed,
 * so after the pass the channel keeps a store surface only for a pack that the
 * pass registered from a store record. A surface counts as written when the
 * bridge recorded it in the pass, also for a pack that declares no type of its
 * own (its registration returns false, but its surface is recorded). The
 * development-tree surfaces and the surfaces with no record are not touched.
 */
export function startArtifactPackStoreSurfacePass(onlyPackage?: string): () => void {
  const before = new Map<string, ArtifactPackSurfaceEntry>();
  for (const entry of artifactPackSurfaceRegistry.list()) {
    if (entry.record?.source === "store") before.set(entry.packageName, entry);
  }
  return () => {
    for (const entry of artifactPackSurfaceRegistry.list()) {
      if (entry.record?.source !== "store") continue;
      if (onlyPackage && entry.packageName !== onlyPackage) continue;
      // The same entry object as before the pass: the pass did not write it.
      if (before.get(entry.packageName) === entry) {
        artifactPackSurfaceRegistry.remove(entry.packageName, "store");
      }
    }
  };
}

// A package directory is one that holds a `package.json`; whether it is an
// artifact extension is decided by its manifest's declared `cinatra.kind`
// (`registerOneArtifactDir`), never by the ending of its name (cinatra#5466).
// A directory without a `package.json` is a vendor directory and is scanned
// one level down.
function isPackageDir(dir: string): boolean {
  return existsSync(path.join(dir, "package.json"));
}

function scanDirForArtifacts(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const packDir = path.join(dir, dirent.name);
    if (!isPackageDir(packDir)) continue;
    if (registerOneArtifactDir(packDir, { source: "bundled", dir: packDir })) n += 1;
  }
  return n;
}

/**
 * Register every `kind:"artifact"` extension under `root`. Robust to caller
 * depth: scans BOTH the package dirs at `<root>/*` AND those at
 * `<root>/<vendor>/*`, so it is correct whether the caller passes the
 * `extensions/` root (dev-watcher / instrumentation) or the
 * `extensions/cinatra-ai` vendor dir (registerAllObjectTypes). Each package's
 * kind is read from its manifest. Idempotent — the registry is replace-by-id.
 * Returns the count registered.
 */
export function registerArtifactExtensions(root: string): number {
  if (!existsSync(root)) return 0;
  let registered = scanDirForArtifacts(root);
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const child = path.join(root, dirent.name);
    if (isPackageDir(child)) continue;
    registered += scanDirForArtifacts(child);
  }
  return registered;
}
