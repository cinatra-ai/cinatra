import "server-only";
import { z } from "zod";
import type {
  Actor,
  ActiveExtensionManifest,
  ExtensionDiscoveryScope,
  ExtensionTypeHandler,
  PackageRef,
  ValidationResult,
} from "@cinatra-ai/extension-types";
import { visibleManifestPackageNames } from "@cinatra-ai/extension-types";
import { artifactPackSurfaceRegistry, objectTypeRegistry } from "@cinatra-ai/objects";
import {
  artifactObjectTypeClaimManifestSchema,
  validateObjectTypeClaimSchemaSources,
  type ArtifactObjectTypeClaimManifest,
} from "@cinatra-ai/objects/claims";
import {
  ARTIFACT_ALLOWED_CINATRA_KEYS as ALLOWED_CINATRA_KEYS,
  parseArtifactUi,
} from "@cinatra-ai/sdk-extensions/artifact-contract";
import { parseDeclaredTables } from "@cinatra-ai/sdk-extensions/manifest";

// The shape of a scoped package name `@<vendor>/<slug>`, for any vendor
// (cinatra#1425). Each segment starts with a lowercase alphanumeric, hyphens
// allowed after; no `.`, no nested `/`, no uppercase. The shape says nothing
// about the kind: that is the manifest's `cinatra.kind` (cinatra#5466).
const SCOPED_PACKAGE_NAME_RE = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

// Validate the SEMANTIC artifact manifest. An artifact extension declares a
// semantic work-product type; representation details live under
// accepts/templates/skills. It is never an agent (no cinatra/oas.json).
// BYTE-MIRROR of the canonical
// `packages/objects/src/semantic-manifest.ts semanticArtifactManifestSchema`
// — an objects↔extensions import cycle forbids sharing, so the two copies
// are kept in lock-step (semantic-manifest.test.ts + artifact-handler tests
// pin both). Any edit here MUST be applied identically there.
const skillCatalogId = z
  .string()
  .min(1)
  .refine(
    (s) => !/\.md$/i.test(s) && !/^\.{0,2}\//.test(s) && !s.startsWith("/"),
    { message: "skill refs must be skills-catalog ids, not filesystem paths" },
  );
const artifactDescriptorSchema = z
  .object({
    accepts: z
      .object({
        file: z.object({ mimeTypes: z.array(z.string().min(1)).min(1) }).strict().optional(),
        connectorRef: z
          .object({ resolvedMimeTypes: z.array(z.string().min(1)).min(1) })
          .strict()
          .optional(),
        dashboard: z.literal(true).optional(),
      })
      .strict()
      .refine((a) => Boolean(a.file || a.connectorRef || a.dashboard), {
        message: "accepts must declare at least one representation form (file/connectorRef/dashboard)",
      }),
    // A context slot names packages, so another text here could never match one (cinatra#7743).
    satisfies: z.array(z.string().regex(SCOPED_PACKAGE_NAME_RE)).optional(),
    templates: z
      .array(
        z
          .object({
            id: z.string().min(1),
            form: z.enum(["file", "connectorRef", "dashboard"]),
            mimeType: z.string().min(1),
            path: z.string().min(1),
            default: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    skills: z
      .object({
        authoring: z.array(skillCatalogId).optional(),
        matchers: z.array(skillCatalogId).optional(),
        validators: z.array(skillCatalogId).optional(),
        enrichers: z.array(skillCatalogId).optional(),
      })
      .strict()
      .optional(),
    agentDependencies: z.array(z.string().min(1)).optional(),
    // BYTE-MIRROR of `packages/objects/src/semantic-manifest.ts`
    // `matcherConfidenceThreshold`. The objects↔extensions import cycle
    // forbids sharing; the parity test pins both copies.
    matcherConfidenceThreshold: z.number().min(0).max(1).optional(),
    // BEGIN artifact-ui-mirror (cinatra#1621, epic #1620) — kept byte-identical
    // across packages/objects/src/semantic-manifest.ts and
    // packages/extensions/src/artifact-handler.ts (the same lock-step
    // convention the objectTypes block uses; the objects↔extensions import
    // cycle forbids sharing the schema itself). The versioned
    // `cinatra.artifact.ui` block is carried here as RAW `unknown` so a
    // malformed `ui` can NEVER fail this strict manifest parse and drop the
    // extension's type registration / `objectTypes` claims (cinatra#1621 — the
    // whole-parse-rejection bug this slice fixes). The `ui` block's
    // `registryItems` facet (cinatra#1623, S5 — extension-contributed shadcn
    // registry items) rides this SAME raw-`unknown` carry + leaf validation, so
    // no mirror-schema change is needed for it. The tolerant validation +
    // sanitized degradation live in the sdk-extensions LEAF (`parseArtifactUi`,
    // imported by both mirror sides): the boot path degrades-with-diagnostic and
    // KEEPS the claims; the publish/conformance gate rejects fail-closed on the
    // same result. Unknown NON-`ui` keys keep today's strict rejection. The
    // mirror test pins this block byte-identical.
    ui: z.unknown().optional(),
    // END artifact-ui-mirror
    // BEGIN objectTypes-claims-mirror (cinatra#1432) — this block is kept
    // byte-identical across packages/objects/src/semantic-manifest.ts and
    // packages/extensions/src/artifact-handler.ts (the established lock-step
    // convention). The ENTRY schema itself is shared from the pure claims
    // leaf (@cinatra-ai/objects/claims — both files import it), so only this
    // block needs the mirror; the mirror test pins it byte-identical.
    objectTypes: z.array(artifactObjectTypeClaimManifestSchema).min(1).optional(),
    // END objectTypes-claims-mirror
  })
  .strict();
// Allowlist the whole `cinatra` block — an artifact extension's manifest may
// ONLY carry these keys. Anything else (any agent-package field:
// manifestVersion, riskLevel, toolAccess, type, sourceVersionId, uiAdapter,
// …) is rejected outright. `dependencies` (cross-kind ExtensionDependency[],
// extension-deps gate) and `roles` (cinatra#151 Stage 5 role bindings,
// validated fail-closed by the agent-bindings generator) are permitted
// CROSS-KIND metadata on any extension manifest. No longer a locally
// duplicated literal: imported above as `ARTIFACT_ALLOWED_CINATRA_KEYS` from
// `@cinatra-ai/sdk-extensions/artifact-contract`, the same canonical export
// `register-artifact-extensions.ts` and `packages/agents/src/mcp/handlers.ts`
// use (cinatra#979).

// ---------------------------------------------------------------------------
// ArtifactExtensionTypeHandler.
//
// Registers `kind:"artifact"` as a first-class extension kind alongside
// `agent`, `skill`, and `connector`. An artifact extension declares ONE
// SEMANTIC work-product type via the semantic manifest (accepts
// representation forms / satisfies / templates / skills / agentDependencies).
// File/dashboard/connector-ref are representation forms, not artifact types.
// The set is extensible purely by adding more `kind:"artifact"` extensions;
// the registry bridge (objects) consumes them generically via the byte-mirrored
// semantic schema.
//
// CRITICAL — this handler is intentionally NOT a structural copy of
// `ConnectorExtensionTypeHandler`. Connectors are workspace-compiled and
// throw on runtime install/update/uninstall. Artifact extensions are
// **metadata-discoverable**: their descriptor is registered into the object
// registry by the descriptor bridge at load/boot. The lifecycle mutators here
// are clean audit-logged no-ops (NOT throws) so:
//   - the typeId resolves (deriveTypeId → "artifact"), letting
//     extensions_purge / extensions_force_delete reach DB + audit + Verdaccio
//     cleanup, exactly like the connector handler;
//   - install/update mean "(re)register descriptor", which is owned by the
//     bridge, not a bundle rebuild — so there is nothing to throw about.
//
// validate(): real validation — confirms the package declares
//   `cinatra.kind === "artifact"` (the manifest is the only source of the
//   kind, cinatra#5466; the ending of the name decides nothing), has a
//   well-formed scoped name `@<vendor>/<slug>` of any vendor (ids keep their
//   vendor scope), and does NOT carry an agent payload
//   (`cinatra.oas` / agent-only manifest fields) — an artifact extension is
//   metadata-only and must never be mountable by WayFlow's agent loader.
// ---------------------------------------------------------------------------

export function createArtifactExtensionHandler(): ExtensionTypeHandler {
  return {
    typeId: "artifact",

    async install(ref: PackageRef): Promise<void> {
      // Descriptor (re)registration is owned by the registry bridge at
      // load/boot. The handler call is recorded for audit parity with the
      // other kinds; no bundle work and nothing to throw.
      console.info(
        `[artifactExtensionHandler] install recorded for "${ref.packageName}" (descriptor registered via the object-registry bridge)`,
      );
    },

    async update(ref: PackageRef): Promise<void> {
      console.info(
        `[artifactExtensionHandler] update recorded for "${ref.packageName}" (descriptor refreshed via the object-registry bridge)`,
      );
    },

    async uninstall(ref: PackageRef): Promise<void> {
      // The handler itself does no descriptor/claim work (it has no scope). The
      // durable claim retirement + governed-row archival for `kind:"artifact"` is
      // fired by the DISPATCHER, scope-resolved from the canonical row, via the
      // fail-closed `fireExtensionArtifactClaimArchival` seam (cinatra#1454) —
      // NOT here. This call is recorded for audit parity with the other kinds.
      console.info(
        `[artifactExtensionHandler] uninstall recorded for "${ref.packageName}" (claim retirement + governed-row archival fired by the dispatcher's fail-closed claim-archival seam)`,
      );
    },

    async archive(ref: PackageRef): Promise<void> {
      // Same as uninstall: the durable, scope-resolved claim retirement + governed-
      // row archival is fired by the dispatcher's fail-closed claim-archival seam
      // (cinatra#1454), not by this metadata-only handler.
      console.info(
        `[artifactExtensionHandler] archive recorded for "${ref.packageName}" (artifact type marked unavailable; existing artifacts stay readable; claims/governed rows archived by the dispatcher's claim-archival seam)`,
      );
    },

    async restore(ref: PackageRef): Promise<void> {
      console.info(
        `[artifactExtensionHandler] restore recorded for "${ref.packageName}" (artifact type marked available)`,
      );
    },

    // Reader facet. The object-type registry is the artifact VISIBILITY +
    // capability authority; the dispatcher's `manifests` are only a coarse
    // lifecycle-live candidate set. Artifact descriptors are registered into
    // the in-memory registry at server boot by the object-registry bridge, so
    // this facet READS that registry directly — it never re-scans the
    // filesystem (cwd-fragile, slow on every call) nor triggers registration.
    // A descriptor's package identity is the namespace of its typeId
    // (`@scope/pkg:slug` -> `@scope/pkg`); we keep only descriptors whose
    // package is BOTH lifecycle-live AND owner-visible per the shared gate, so
    // a row is never surfaced just because its package name is live elsewhere.
    //
    // After the object-type descriptors come the PACK descriptors
    // (cinatra#3319), one per manifest surface the bridge registered for a
    // lifecycle-live, owner-visible package (a pack can have a store surface
    // and a development-tree surface): `{ packageName, artifactPack }`, the
    // surface as the bridge recorded it (version, file accepts, matcher skill
    // ids, and the record it read). A pack whose types the host registers has
    // no object-type descriptor, so this is the only capability the
    // dispatcher reports for it. Package-level, like the `listArchived` rows.
    async listActive({
      scope,
      manifests,
    }: {
      actor: Actor;
      scope: ExtensionDiscoveryScope;
      manifests: ActiveExtensionManifest[];
    }) {
      const live = visibleManifestPackageNames(manifests, scope);
      const typeDescriptors: unknown[] = objectTypeRegistry
        .listArtifacts()
        .filter((def) => live.has(def.type.split(":")[0]));
      const packDescriptors = artifactPackSurfaceRegistry
        .list()
        .filter((surface) => live.has(surface.packageName))
        .map((surface) => ({ packageName: surface.packageName, artifactPack: surface }));
      return [...typeDescriptors, ...packDescriptors];
    },

    // Archived twin of listActive (cinatra#948). The in-memory object-type
    // registry DEREGISTERS a package's descriptors on archive (capability
    // teardown), so no native archived rows exist to read. Fall back to
    // package-level descriptors derived from the scope-visible archived
    // manifests — exactly the visibility listActive applies for this kind (the
    // shared owner-scope gate; the registry adds capability data, not
    // per-actor visibility), so archived rows are never MORE visible than
    // active ones. Display metadata is hydrated by the caller from the
    // registry/marketplace summary, per the canonical-record contract.
    async listArchived({
      scope,
      manifests,
    }: {
      actor: Actor;
      scope: ExtensionDiscoveryScope;
      manifests: ActiveExtensionManifest[];
    }) {
      const archivedVisible = visibleManifestPackageNames(manifests, scope);
      return [...archivedVisible].map((packageName) => ({ packageName }));
    },

    async validate(spec: unknown): Promise<ValidationResult> {
      const errors: string[] = [];
      const s = spec as
        | { name?: unknown; cinatra?: { kind?: unknown; oas?: unknown } }
        | null;
      if (!s || typeof s !== "object") {
        return { valid: false, errors: ["spec is not an object"] };
      }
      if (typeof s.name !== "string") {
        errors.push("package.json is missing `name`");
      } else if (!SCOPED_PACKAGE_NAME_RE.test(s.name)) {
        errors.push(
          `package name "${s.name}" is not a well-formed scoped package name ` +
            `(expected @<vendor>/<slug>)`,
        );
      }
      const cinatra = s.cinatra as
        | { kind?: unknown; oas?: unknown; artifact?: unknown }
        | undefined;
      const kind = cinatra?.kind;
      if (kind !== "artifact") {
        errors.push(
          `package.json must declare \`cinatra.kind: "artifact"\` (got ${JSON.stringify(kind)})`,
        );
      }
      if (cinatra && "oas" in cinatra && cinatra.oas != null) {
        errors.push(
          "artifact extensions are metadata-only and must NOT carry a `cinatra.oas` payload " +
            "(an artifact extension must never be mountable by the WayFlow agent loader)",
        );
      }
      // The `cinatra.artifact` descriptor is mandatory and must match the
      // metadata-only schema.
      if (!cinatra || cinatra.artifact == null) {
        errors.push(
          "package.json must declare a `cinatra.artifact` descriptor " +
            "(accepts[, satisfies][, templates][, skills][, agentDependencies])",
        );
      } else {
        const parsed = artifactDescriptorSchema.safeParse(cinatra.artifact);
        if (!parsed.success) {
          errors.push(
            `cinatra.artifact descriptor is invalid: ${parsed.error.issues
              .map((i) => `${i.path.join(".") || "<root>"} ${i.message}`)
              .join("; ")}`,
          );
        } else if (parsed.data.objectTypes) {
          // Schema-source rule (cinatra#1432 AC-4, fail-closed): every claimed
          // type needs an inline JSON Schema, OR the claimant registers the
          // type itself, OR a declared manifest dependency on the registering
          // extension (`cinatra.dependencies` — the same edges the production
          // acquisition lock set carries, so a dependency-registered claimant
          // brings its registrant along into the lock set by construction).
          const claims = parsed.data.objectTypes as ArtifactObjectTypeClaimManifest[];
          const seen = new Set<string>();
          for (const claim of claims) {
            if (seen.has(claim.type)) {
              errors.push(`duplicate objectTypes claim for '${claim.type}'`);
            }
            seen.add(claim.type);
          }
          const declaredDeps = Array.isArray(
            (cinatra as { dependencies?: unknown }).dependencies,
          )
            ? ((cinatra as { dependencies?: unknown }).dependencies as unknown[])
                .map((d) =>
                  d != null &&
                  typeof d === "object" &&
                  typeof (d as { packageName?: unknown }).packageName === "string"
                    ? ((d as { packageName: string }).packageName)
                    : null,
                )
                .filter((n): n is string => n != null)
            : [];
          errors.push(
            ...validateObjectTypeClaimSchemaSources({
              packageName: typeof s.name === "string" ? s.name : "",
              claims,
              dependencyPackageNames: declaredDeps,
            }),
          );
        }
      }
      // Allowlist the cinatra block — reject ANY non-artifact manifest key
      // (agent-package fields and anything else).
      if (cinatra != null) {
        const extraneous = Object.keys(cinatra).filter(
          (k) => !ALLOWED_CINATRA_KEYS.has(k),
        );
        if (extraneous.length > 0) {
          // The key list is RENDERED FROM the imported Set, never re-typed as a
          // prose literal (cinatra#2469): the hand-copied form here silently
          // went stale every time the canonical Set widened, telling an author
          // their conformant key was disallowed. Same fix applied to the
          // twin message in `packages/agents/src/mcp/handlers.ts`.
          errors.push(
            `artifact extensions may only declare cinatra.{${[...ALLOWED_CINATRA_KEYS].join(",")}}; ` +
              `unexpected key(s): ${extraneous.join(", ")}`,
          );
        }
      }
      // cinatra.declaredTables (cinatra#6254): an artifact extension may own
      // tables exactly as an agent does, and its declaration meets the SAME
      // parser (`parseDeclaredTables`) the install preflight and the publisher
      // apply to an agent's — so a broken declaration is refused here with the
      // very message an agent would get, before it can reach an install.
      if (
        cinatra != null &&
        typeof s.name === "string" &&
        (cinatra as { declaredTables?: unknown }).declaredTables != null
      ) {
        try {
          parseDeclaredTables((cinatra as { declaredTables?: unknown }).declaredTables, s.name);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      // cinatra.artifact.ui (cinatra#1621, epic #1620): FAIL-CLOSED at the
      // publish/conformance gate. The strict descriptor schema carries `ui` as
      // raw `unknown` so a malformed block degrades at BOOT without dropping the
      // extension's type registration / claims; here — the authoring/publish
      // validation path — the SAME invalid block is REJECTED outright. Boot and
      // this gate share the ONE leaf `parseArtifactUi` verdict.
      const artifactDescriptor = cinatra?.artifact;
      if (
        artifactDescriptor != null &&
        typeof artifactDescriptor === "object" &&
        (artifactDescriptor as { ui?: unknown }).ui !== undefined
      ) {
        const uiResult = parseArtifactUi((artifactDescriptor as { ui?: unknown }).ui);
        if (!uiResult.ok) {
          errors.push(
            `cinatra.artifact.ui is rejected at the publish/conformance gate ` +
              `(it degrades to generic rendering at runtime): ${uiResult.diagnostic}`,
          );
        }
      }
      return { valid: errors.length === 0, errors: errors.length ? errors : undefined };
    },
  };
}
