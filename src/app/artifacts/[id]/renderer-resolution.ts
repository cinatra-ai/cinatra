import "server-only";

import type { EffectiveIdentity } from "@cinatra-ai/objects/effective-identity";
import type { ArtifactUiSlot } from "@cinatra-ai/sdk-extensions/artifact-contract";
import {
  semanticRendererRegistry,
  representationProviderRegistry,
} from "@cinatra-ai/objects/artifact-renderer-registry";

import { GENERATED_ARTIFACT_RENDERERS } from "@/lib/generated/artifact-renderers";
import { PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS } from "@/lib/artifacts/artifact-read";
import { runtimeAssetRegistry } from "@/lib/artifacts/runtime-renderer-registry";
import { artifactKindLabelPackageId } from "@/lib/artifacts/artifact-kind-label";
import {
  reconcileSystemRepresentationProviders,
  isSystemArtifactRendererPackage,
} from "@/lib/artifacts/system-artifact-renderer-registrar";
import {
  buildDigestPinnedUrl,
  type SerializedRuntimeRendererDescriptor,
} from "@/lib/artifacts/runtime-renderer-descriptor";

import { ensureActivatedRepresentationProviders } from "@/lib/artifacts/system-artifact-renderer-registrar";

import { pickHandler } from "./pick-handler";
import { pickArtifactRenderer } from "./renderer-dispatch";
import type {
  ArtifactRenderDispatch,
  ArtifactRenderDispatchInput,
  SemanticRendererResolution,
  RepresentationRendererResolution,
} from "./renderer-dispatch";
import { resolveRuntimeRendererForRoute } from "./runtime-renderer-route";

// ---------------------------------------------------------------------------
// The TWO-PATH predicate (epic #1620 M1 Slice A — cinatra#1630, plan §2.4):
//   loadable = inBuildMap OR inRuntimeAssetRegistry
// The build map is the SSR fast path (system/first-party bases). The runtime
// asset registry binds a marketplace-installed renderer's exact admitted tuple
// (main-realm dynamic `import()`). A claimant present in EITHER is `loadable`,
// so the pure dispatch leaf routes it to `semantic`/`representation` (not
// `requires-rebuild`); the CONSUMING route then distinguishes the SSR fast path
// (`isBuildMapKey`) from the dynamic client seam (a runtime descriptor).
// `renderer-dispatch.ts` (`pickArtifactRenderer`) + both arbitration registries
// stay BYTE-UNCHANGED — the field remains `built`, its MEANING widened.
// ---------------------------------------------------------------------------

/** The build-time SSR fast path: the resolved key is in the generated map. */
function isBuildMapKey(generatedKey: string): boolean {
  return generatedKey in GENERATED_ARTIFACT_RENDERERS;
}

/** The widened predicate: loadable via the build map OR the runtime registry. */
function isLoadableKey(generatedKey: string): boolean {
  return isBuildMapKey(generatedKey) || runtimeAssetRegistry.inRuntimeAssetRegistry(generatedKey);
}

// ---------------------------------------------------------------------------
// Host resolver seam for the artifact renderer dispatch spine (cinatra#1629,
// epic #1620 S2). Binds the two arbitration registries + the generated build
// map + the host representation allowlist into the pure dispatch inputs the
// route consumes. Server-only (reads the generated build map); the pure
// precedence composition lives in `./renderer-dispatch`.
//
// REPRESENTATION-viewer slot (Slice B, cinatra#1630 §5.1): the DETAIL PAGE
// resolves a row's representation at slot `detail` — the four system bases
// (image/pdf/audio/video-artifact) each ship a `detail` renderer that is the
// faithful migration of the host handler, and audio/video ship ONLY a `detail`
// renderer (no `preview` build entry), so `detail` is the single slot that
// resolves every base to a built module. The neutral `preview` capability
// (`resolveArtifactPreviewDispatch`, AC-6) stays at slot `preview` for in-core
// reuse sites (image/pdf ship a `preview` renderer too). The SEMANTIC detail
// view resolves at slot `detail`.
// ---------------------------------------------------------------------------

// First-party defaults are the always-effective host handlers a provider must
// beat. Seeded once (idempotent replace-by-key on the singleton registry) from
// the host preview allowlist so the registry genuinely MODELS the host floor;
// the concrete HandlerKind is derived from `pickHandler` (the drift-proof source
// of truth), so the seed can never diverge from what the page actually renders.
let firstPartyDefaultsSeeded = false;
function ensureFirstPartyRepresentationDefaults(): void {
  if (firstPartyDefaultsSeeded) return;
  // Seed at BOTH slots the host resolves at: `detail` (the detail page — Slice B)
  // and `preview` (the neutral in-core reuse capability). The host handler a
  // provider must beat is the same at either slot, so the always-effective
  // first-party floor is registered at both.
  for (const mime of PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS) {
    const handler = pickHandler(mime);
    if (handler === "fallback") continue;
    for (const slot of ["detail", "preview"] as const) {
      representationProviderRegistry.registerFirstPartyDefault({
        pattern: mime,
        slot,
        ref: handler,
      });
    }
  }
  firstPartyDefaultsSeeded = true;
}

/** Resolve the SEMANTIC detail renderer for a row via the per-org effective
 * identity winner (the semantic registry) + the generated build map. */
export function resolveSemanticDispatch(
  baseType: string,
  identity: EffectiveIdentity,
): SemanticRendererResolution | null {
  const desc = semanticRendererRegistry.resolve(baseType, identity);
  if (!desc) return null;
  return {
    packageName: desc.packageName,
    generatedKey: desc.generatedKey,
    // `built` MEANING widened to `loadable` (§2.4): build map OR runtime registry.
    built: isLoadableKey(desc.generatedKey),
  };
}

/**
 * Resolve the SEMANTIC `listRow` renderer for a row (S7/M2, cinatra#1631 —
 * the artifacts-library glyph capability) via the per-org effective-identity
 * winner + the generated build map. Same arbitration as the detail slot —
 * the winner-bound semantic registry at slot `listRow` — so a losing
 * claimant's row capability never leaks. Null when the winner ships no
 * `listRow` renderer (the caller renders the host's generic claimed glyph).
 *
 * Keying: type-precise first (a claimant may ship a type-specific `listRow`
 * for a TYPED row it claims), then the WINNER'S OWN umbrella type
 * (`<pkg>:artifact`). The umbrella fallback is what makes the glyph a
 * like-for-like replacement of the deleted host-side family map: every
 * /artifacts library row is the GENERIC `@cinatra-ai/artifact:object` type
 * (artifact-service filters on the constant), so without it a claimed generic
 * row could never reach its winner's registered row capability — the old map
 * keyed on the WINNER alone for exactly these rows. Winner-binding holds in
 * both steps: only keys derived from the row's effective-identity winner are
 * consulted (a losing claimant's registration lives under a different
 * (type, package, slot) key and stays unreachable), and the registry derives
 * `generatedKey` from `(packageName, slot)` — an extension ships at most one
 * `listRow` module, so the fallback can never select a foreign module.
 */
export function resolveSemanticListRowDispatch(
  baseType: string,
  identity: EffectiveIdentity,
): SemanticRendererResolution | null {
  const desc =
    semanticRendererRegistry.resolve(baseType, identity, "listRow") ??
    (identity.kind === "extension"
      ? semanticRendererRegistry.resolve(`${identity.extension}:artifact`, identity, "listRow")
      : null);
  if (!desc) return null;
  return {
    packageName: desc.packageName,
    generatedKey: desc.generatedKey,
    // `built` MEANING widened to `loadable` (§2.4): build map OR runtime registry.
    built: isLoadableKey(desc.generatedKey),
  };
}

/** Resolve the REPRESENTATION viewer for a row via the org-scoped
 * representation-provider registry (an installed extension provider)
 * (the detail page resolves at `detail`; the neutral reuse seam at `preview`).
 *
 * Before resolving, the system bases are reconciled into the org (Slice B boot
 * registrar, generation-safe + self-healing) so the four MIME families resolve
 * to their build-bundled renderer for EVERY org — the legacy first-party host
 * handler is beaten by the now-bound system extension provider. */
export function resolveRepresentationDispatch(
  orgId: string,
  mime: string,
  slot: ArtifactUiSlot = "detail",
): RepresentationRendererResolution | null {
  ensureFirstPartyRepresentationDefaults();
  reconcileSystemRepresentationProviders(orgId);
  const res = representationProviderRegistry.resolve(orgId, mime, slot);
  if (res?.tier === "extension") {
    return {
      tier: "extension",
      packageName: res.packageName,
      generatedKey: res.generatedKey,
      pattern: res.pattern,
      // The slot resolved at (Slice B: `detail` on the detail page) — carried so a
      // never-built degrade diagnoses the actual slot, not a hardcoded `preview`.
      slot,
      // `built` MEANING widened to `loadable` (§2.4): build map OR runtime registry.
      built: isLoadableKey(res.generatedKey),
    };
  }
  // NO HOST VIEWER UNDER THE PROVIDER TIER any more. The core text, markdown and
  // metadata-card arms retired, so a representation no installed package covers
  // resolves to NOTHING here and the pure leaf lands the row on the terminal
  // floor — a host diagnostic, never core artifact content.
  //
  // The first-party seed above is NOT the display floor and stays: it is the
  // host's safe-TRANSPORT floor, the thing `isInlineTransportEligible` reads to
  // decide which media types the capped preview byte route may serve inline.
  // The markdown base's own display fetches that route, so dropping the seed
  // would take the bytes away from the very display that replaced the handler.
  return null;
}

/**
 * Resolve the full dispatch inputs for a row: the effective identity plus the
 * semantic + representation resolutions. The route feeds this to
 * `pickArtifactRenderer` (the pure precedence leaf).
 */
export function resolveArtifactDispatchInputs(args: {
  orgId: string;
  baseType: string;
  identity: EffectiveIdentity;
  mime: string;
}): ArtifactRenderDispatchInput {
  return {
    identity: args.identity,
    semantic: resolveSemanticDispatch(args.baseType, args.identity),
    // The detail page resolves the representation at slot `detail` (Slice B) so
    // every system base — including the detail-only audio/video bases — resolves
    // to its built renderer.
    representation: resolveRepresentationDispatch(args.orgId, args.mime, "detail"),
  };
}

/**
 * The neutral PREVIEW seam (cinatra#1630 AC-3): resolve the `preview`-slot
 * representation capability for a core reuse site (the dashboard binary-prompt
 * baseline; formerly the dead SavedMedia variant), with a core fallback. Returns
 * the resolution or null (⇒ the caller renders its core fallback).
 *
 * USED AS AN ELIGIBILITY SIGNAL, not a mount point: the in-core reuse surface
 * (`ArtifactInlinePreview`) renders HOST-OWNED passive pixels (an `<img>` against
 * the auth-gated, capped preview byte route) GATED by this capability — it does
 * NOT import or mount the extension's renderer module. "Core never imports
 * extension pixels": the dependency arrow stays extension→core (the image
 * extension REGISTERS the `preview` provider that makes a MIME eligible; core
 * merely reads it). When no provider is effective (e.g. the image base is
 * archived), this returns null and the reuse site fails closed to its fallback.
 */
export function resolveArtifactPreviewDispatch(args: {
  orgId: string;
  mime: string;
}): RepresentationRendererResolution | null {
  return resolveRepresentationDispatch(args.orgId, args.mime, "preview");
}

// The forms that can RUN SCRIPT, which the host never serves inline, whoever
// declares them (cinatra#4847). The safe-transport profile knows one such class:
// HTML, which `PREVIEW_INLINE_MIME_ALLOWLIST` (artifact-read.ts) keeps out because
// it "would execute scripts even under the preview sandbox", in its two
// registered spellings (`text/html` and XHTML). SVG is not in the class: the
// profile serves `image/svg+xml` inline under the sandbox CSP and `nosniff`, as
// the image base's form. A form here stays downloadable through the `/content`
// route, which always answers `attachment`.
const SCRIPT_CAPABLE_FORMS: ReadonlySet<string> = new Set(["text/html", "application/xhtml+xml"]);

/** True iff `mime` (parameters, case and surrounding space ignored) is a form
 * that can run script, so the preview route never serves it inline. */
export function isScriptCapableForm(mime: string): boolean {
  const essence = (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
  return SCRIPT_CAPABLE_FORMS.has(essence);
}

/**
 * The preview BYTE route's inline-serve eligibility (cinatra#1630 AC-2) — resolves
 * through the effective representation-provider CAPABILITY, never a concrete MIME
 * allowlist. A representation is inline-serveable iff:
 *   - an effective `preview`-slot provider covers its MIME (the neutral inline
 *     capability — image/pdf system bases ship it; the markdown/text first-party
 *     floor is seeded here; an admitted marketplace preview provider adds its own
 *     type WITHOUT a host edit), OR
 *   - an effective `detail`-slot provider covers it AND that provider is a
 *     host-release SYSTEM base. Detail-only system bases (audio/video) legitimately
 *     range-serve their bytes, so they must be admitted; but a THIRD-PARTY
 *     detail-only renderer must NOT silently gain byte-serving authority just by
 *     shipping a detail view (Codex convergence) — only `preview` providers or the
 *     host's own system bases open the byte route.
 *
 * FAILS CLOSED: an archived/retired provider drops its binding, so a now-stale
 * preview URL yields false ⇒ the route 415s. Convergence across workers rides the
 * existing (process-local, best-effort) registry lifecycle — a stale worker still
 * enforces auth/tenant/pin/caps/CSP, and the bytes stay independently downloadable
 * via the `/content` route; nothing is a NEW disclosure. The host applies its
 * safe-transport POLICY (byte-class caps, sandbox CSP, disposition, range) to
 * whatever the capability admits, without naming concrete MIMEs.
 *
 * ONE RULE ABOVE EVERY CAPABILITY (cinatra#4847): a form that can run script
 * (`isScriptCapableForm`) is never eligible, whichever package declares a
 * provider for it. This is the byte route's only gate, so the rule holds for a
 * system base, a build-bundled pack and a run-time admission alike, and the
 * sandbox CSP is no longer the only guard. The form stays downloadable.
 */
export function isInlineTransportEligible(orgId: string, mime: string): boolean {
  if (isScriptCapableForm(mime)) return false;
  ensureFirstPartyRepresentationDefaults();
  reconcileSystemRepresentationProviders(orgId);
  // `preview`-slot capability (extension provider OR the first-party markdown/text
  // floor) opens the byte route for any admitted type.
  if (representationProviderRegistry.resolve(orgId, mime, "preview") !== null) return true;
  // `detail`-slot: ONLY a host-release system base (audio/video ship detail-only)
  // opens the byte route — a third-party detail renderer does not.
  const detail = representationProviderRegistry.resolve(orgId, mime, "detail");
  return detail?.tier === "extension" && isSystemArtifactRendererPackage(detail.packageName);
}

/**
 * Distinguish the two loadable paths for a resolved `generatedKey` (§2.4). The
 * pure dispatch leaf only knows "loadable" (`built`); the consuming route uses
 * this to pick the SSR build-map fast path vs the dynamic client seam:
 *  - `build-map`  → the existing server-only `ExtensionRendererSlot` (SSR).
 *  - `runtime`    → the main-realm dynamic client loader + serialized descriptor.
 *  - `none`       → neither (the caller floors as requires-rebuild).
 */
export function classifyLoadablePath(generatedKey: string): "build-map" | "runtime" | "none" {
  if (isBuildMapKey(generatedKey)) return "build-map";
  if (runtimeAssetRegistry.inRuntimeAssetRegistry(generatedKey)) return "runtime";
  return "none";
}

/**
 * Resolve + SERIALIZE the admitted runtime descriptor for a dynamic-path
 * `generatedKey` (a server process-global is not
 * browser-visible, so the client receives `{ digestPinnedUrl, tuple }` as
 * props, never by reading a server registry). Returns null when the key is not
 * a runtime binding (the caller uses the build-map path or floors). Any
 * pre-import floor `reason` is computed by the ROUTE (which has the live
 * signature/peer/ABI/lifecycle state) and threaded onto the descriptor there —
 * this leaf serializes the immutable URL + the exact tuple only.
 */
export function resolveRuntimeRendererDescriptor(
  generatedKey: string,
): SerializedRuntimeRendererDescriptor | null {
  const tuple = runtimeAssetRegistry.resolveActive(generatedKey);
  if (!tuple) return null;
  return { digestPinnedUrl: buildDigestPinnedUrl(tuple), tuple };
}

/** @internal test-only reset of the per-module seed guard. */
export function _resetFirstPartySeedForTests(): void {
  firstPartyDefaultsSeeded = false;
}

// ---------------------------------------------------------------------------
// THE CANONICAL REPRESENTATION MIME, resolved ONCE and upstream of dispatch.
//
// A representation can arrive under a legacy synonym of the media type it
// really is. `text/x-markdown` is the one the fleet meets: it is the pre-IANA
// spelling of `text/markdown`, and a row carrying it names the same document a
// row carrying the registered spelling names. Left alone it resolves against no
// display at all, because a pack declares the registered spelling and the
// registries match a representation pattern literally.
//
// The alias is resolved HERE, in one place, before the resolver reads the
// registries — never by asking a pack to declare a spelling that is not its own.
// That is the border drawn for it: the canonicalisation is the host's, the
// declaration is the pack's.
// ---------------------------------------------------------------------------

/**
 * Legacy spelling → the registered media type it names.
 *
 * The table is WRITTEN row by row rather than declared as a literal lookup
 * table, and that is the boundary, not a formatting taste: a literal table of
 * concrete media types inside the artifact rendering surface is a core→identity
 * KEYING arm (the G1 boundary gate, `scripts/audit/artifact-ui-boundary-gate.mjs`),
 * and core keying a decision on a concrete presentation identity is exactly what
 * the gate holds shut. Recording a synonym is not deciding anything by it: the
 * only read below is a `.get(mime)` on an OPAQUE argument, so the dispatch
 * downstream still never sees a media type core named.
 */
const REPRESENTATION_MIME_ALIASES: ReadonlyMap<string, string> = (() => {
  const aliases = new Map<string, string>();
  aliases.set("text/x-markdown", "text/markdown");
  return aliases;
})();

/** The alias pairs, for a test or an audit that must enumerate them. */
export const REPRESENTATION_MIME_ALIAS_PAIRS: ReadonlyArray<readonly [string, string]> =
  Object.freeze([...REPRESENTATION_MIME_ALIASES.entries()].map(([from, to]) => [from, to] as const));

/**
 * The media type a representation should be resolved under. Total and
 * idempotent: a type that is already canonical (and any type this host knows no
 * alias for) comes back unchanged, so the function can sit on every road
 * without a caller having to know whether it applies.
 *
 * Parameters are compared case-insensitively and with surrounding whitespace
 * dropped, because those are the two ways the same spelling reaches the host
 * differently; anything else is returned exactly as it was given.
 */
export function canonicalRepresentationMime(mime: string): string {
  if (!mime) return mime;
  return REPRESENTATION_MIME_ALIASES.get(mime.trim().toLowerCase()) ?? mime;
}

// ---------------------------------------------------------------------------
// THE SHARED DISPLAY RESOLUTION — the one the artifact page and the lifecycle
// review both read. Its other half is the one MOUNT
// (`./artifact-display-mount`); the two are split along a module-graph line and
// not a conceptual one — the review binder RESOLVES on a road that four locked
// routes reach, and it must not drag the mount's React tree in behind it, while
// the surfaces that draw import both.
// ---------------------------------------------------------------------------

/**
 * THE ONE RESOLVER AND THE ONE FAILURE POLICY the artifact page and the
 * lifecycle review both read. Its other half is the one MOUNT
 * (`./artifact-display-mount`); the two are split along a module-graph line and
 * not a conceptual one — the review binder RESOLVES on a road that four locked
 * routes reach, and it must not drag the mount's React tree in behind it, while
 * the surfaces that draw import both.
 *
 * Before this module the two roads were two near-identical switches over the
 * same three loadable paths: the page resolved its dispatch, mounted it through
 * its own server component and floored in its own words, while the review
 * binder resolved the same dispatch, classified the same key and floored in
 * different words — and the review carried an extra rung the page did not, so
 * the same artifact could be drawn one way on its page and another way under
 * review. Both roads now call `resolveArtifactDisplayMount` and mount its answer
 * through `ArtifactDisplayMountPoint`, so a divergence has nowhere left to live.
 *
 * WHAT EACH ROAD STILL DECIDES FOR ITSELF is the REVISION and the words of its
 * own floor: the page resolves at the artifact's latest revision, the review at
 * the revision its gate pinned, and each surface draws its own diagnostic. The
 * resolution, the mount and the failure CLASSIFICATION are here.
 */

/** Every artifact display this host mounts is the `detail` slot. */
export const ARTIFACT_DISPLAY_SLOT = "detail" as const satisfies ArtifactUiSlot;

/** Why the mount is a floor rather than a display. `requires-rebuild` is a
 * claimant this build does not carry; `no-display` is the terminal state where
 * nothing installed claims the row at all. */
export type ArtifactDisplayFloorReason = "requires-rebuild" | "no-display";

/**
 * WHAT A SURFACE HANDS THE MOUNT POINT. Deliberately the loosest shape both
 * roads already speak: each carries its own floor vocabulary (the page has two
 * classifications, the review card five, four of which are decided before a
 * display is ever resolved), so the mount point takes the reason as a string it
 * hands straight back rather than forcing one surface into the other's words.
 */
export type ArtifactDisplayMountDescriptor =
  | { kind: "build-map"; slot: ArtifactUiSlot; packageName: string; generatedKey: string }
  | {
      kind: "runtime";
      slot: ArtifactUiSlot;
      packageName: string;
      descriptor: SerializedRuntimeRendererDescriptor;
    }
  | { kind: "floor"; slot: ArtifactUiSlot; packageName: string | null; reason: string };

/** The host-resolved mount for one artifact reading. `dispatch` carries the
 * precedence rung that produced it, so a surface can report WHICH rung answered
 * without re-running the resolution. */
export type ArtifactDisplayMount = {
  dispatch: ArtifactRenderDispatch["kind"];
} & (
  | { kind: "build-map"; slot: "detail"; packageName: string; generatedKey: string; propsApiVersion?: number }
  | {
      kind: "runtime";
      slot: "detail";
      packageName: string;
      descriptor: SerializedRuntimeRendererDescriptor;
      propsApiVersion?: number;
    }
  | { kind: "floor"; slot: "detail"; packageName: string | null; reason: ArtifactDisplayFloorReason }
);

export interface ArtifactDisplayResolutionInput {
  orgId: string;
  /** The row's object type. */
  baseType: string;
  /** The identity the surface presents the row under. */
  identity: EffectiveIdentity;
  /** The representation's media type, in whatever spelling it was recorded. */
  mime: string;
  /** The host props-contract version the caller would build a snapshot at. */
  propsApiVersion: number;
}

/**
 * RESOLVE the display for one artifact reading: the precedence ladder, then the
 * loadable-path classification, then the failure policy. Total — it always
 * answers a mount, and the terminal answer is a floor, never nothing.
 *
 * The media type is CANONICALISED here, once, before any registry is read, so a
 * legacy spelling resolves the display its registered spelling resolves rather
 * than falling through to the floor.
 */
export async function resolveArtifactDisplayMount(
  input: ArtifactDisplayResolutionInput,
): Promise<ArtifactDisplayMount> {
  // ACTIVATION-COUPLED BINDING: the org-scoped providers of build-bundled
  // non-system renderer packs are bound/retired from the canonical install rows
  // before the synchronous resolve below. Both roads did this separately; it
  // belongs to the resolution, so it lives with it.
  await ensureActivatedRepresentationProviders(input.orgId);

  const dispatch = pickArtifactRenderer(
    resolveArtifactDispatchInputs({
      orgId: input.orgId,
      baseType: input.baseType,
      identity: input.identity,
      mime: canonicalRepresentationMime(input.mime),
    }),
  );

  switch (dispatch.kind) {
    case "semantic":
    case "representation":
      return classifyArtifactDisplayMount({
        dispatch: dispatch.kind,
        packageName: dispatch.packageName,
        generatedKey: dispatch.generatedKey,
        propsApiVersion: input.propsApiVersion,
      });
    case "requires-rebuild":
      return {
        kind: "floor",
        slot: ARTIFACT_DISPLAY_SLOT,
        dispatch: dispatch.kind,
        packageName: dispatch.packageName,
        reason: "requires-rebuild",
      };
    case "fallback": {
      // THE TERMINAL FLOOR NAMES THE PACKAGE ITS TYPE NAMES.
      //
      // `specs/app-artifact-review.html` §V words the floor's diagnostic as
      // three segments — "a sanitized, telemetry-safe one-line diagnostic
      // (package · slot · reason, never a raw error or manifest value)" — and
      // the composer downstream drops the first only when the VALUE it is
      // handed is null. This arm answered null unconditionally, so the sentence
      // lost its package on BOTH surfaces that read this resolver.
      //
      // The package is not a guess here: the row's own type id arrives as
      // `baseType`, and the host already owns the ONE normalization that reduces
      // any id form — a package id, an object-type id, a versioned id — to the
      // package a declaration is keyed by. An id that yields nothing keeps the
      // null, which is the honest answer rather than an empty segment.
      const packageName = artifactKindLabelPackageId(input.baseType) || null;
      return {
        kind: "floor",
        slot: ARTIFACT_DISPLAY_SLOT,
        dispatch: dispatch.kind,
        packageName,
        reason: "no-display",
      };
    }
  }
}

/** Classify a resolved (package, key) pair into the mount that carries it: the
 * build-map SSR fast path, the main-realm dynamic seam, or the floor when the
 * binding vanished between the resolve and here. Exported because it is the
 * MOUNT half of the primitive on its own: the seam that turns a resolved key
 * into the thing that draws it. */
export async function classifyArtifactDisplayMount({
  dispatch,
  packageName,
  generatedKey,
  propsApiVersion,
}: {
  dispatch: ArtifactRenderDispatch["kind"];
  packageName: string;
  generatedKey: string;
  propsApiVersion: number;
}): Promise<ArtifactDisplayMount> {
  const path = classifyLoadablePath(generatedKey);
  if (path === "build-map") {
    const declaredVersion = GENERATED_ARTIFACT_RENDERERS[generatedKey]?.propsApiVersion;
    if (!Number.isInteger(declaredVersion) || declaredVersion < 1 || declaredVersion > propsApiVersion) {
      return { kind: "floor", slot: ARTIFACT_DISPLAY_SLOT, dispatch, packageName, reason: "requires-rebuild" };
    }
    return { kind: "build-map", slot: ARTIFACT_DISPLAY_SLOT, dispatch, packageName, generatedKey, propsApiVersion: declaredVersion };
  }
  if (path === "runtime") {
    const descriptor = await resolveRuntimeRendererForRoute(generatedKey, propsApiVersion);
    if (!descriptor) {
      return {
        kind: "floor",
        slot: ARTIFACT_DISPLAY_SLOT,
        dispatch,
        packageName,
        reason: "requires-rebuild",
      };
    }
    // A descriptor carrying a pre-import reason is passed through: the client
    // loader draws its floor from the reason without importing. And a descriptor
    // that WILL mount carries the version the display itself declared, so the
    // caller builds the snapshot at that version rather than at the host's newest.
    return descriptor.reason === undefined
      ? {
          kind: "runtime",
          slot: ARTIFACT_DISPLAY_SLOT,
          dispatch,
          packageName,
          descriptor,
          propsApiVersion: descriptor.tuple.propsApiVersion,
        }
      : { kind: "runtime", slot: ARTIFACT_DISPLAY_SLOT, dispatch, packageName, descriptor };
  }
  return {
    kind: "floor",
    slot: ARTIFACT_DISPLAY_SLOT,
    dispatch,
    packageName,
    reason: "requires-rebuild",
  };
}

/**
 * WHICH HOST DISPLAY DRAWS A RESOLVED MOUNT (cinatra#3033), as a closed value
 * that names no package: `markdown` when the host's markdown display draws it,
 * `image` when the host's image display draws it, `other` for everything else
 * (a pack's own renderer, a display loaded at runtime, a floor).
 *
 * It selects nothing by itself. The mount is the one `resolveArtifactDisplayMount`
 * answered for the target, so the module named here is the module the preview
 * mounts. That module is the host's display for the media type only when the
 * representation rung of the SAME dispatch resolves this media type to that very
 * module, and that module is a host-release system base. A pack's own semantic
 * renderer, or a pack's own representation provider, is another module and so
 * another display, whatever the media type says. A system base that draws its
 * own type through the semantic rung is still the same module, so it is still
 * that display.
 *
 * Which of the host's displays it is comes from two classifications the host
 * already owns for its safe-transport floor: the markdown floor of `pickHandler`,
 * and the transport class (the top-level media type) by which the neutral inline
 * preview picks a passive image element.
 */
export type ArtifactDisplayFamily = "markdown" | "image" | "other";

export function artifactDisplayFamily(
  orgId: string,
  mount: { kind: string; generatedKey?: string },
  mime: string,
): ArtifactDisplayFamily {
  if (mount.kind !== "build-map" || typeof mount.generatedKey !== "string") return "other";
  const canonical = canonicalRepresentationMime(mime);
  const representation = resolveRepresentationDispatch(orgId, canonical, ARTIFACT_DISPLAY_SLOT);
  if (
    !representation ||
    !representation.built ||
    representation.generatedKey !== mount.generatedKey ||
    !isSystemArtifactRendererPackage(representation.packageName)
  ) {
    return "other";
  }
  if (pickHandler(canonical) === "markdown") return "markdown";
  const slash = canonical.indexOf("/");
  const transportClass = slash > 0 ? canonical.slice(0, slash) : canonical;
  return transportClass === "image" ? "image" : "other";
}
