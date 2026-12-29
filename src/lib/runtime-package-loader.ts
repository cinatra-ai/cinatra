import "server-only";

// The PROD half of "dual loaders, single activation": the host wrapper around
// the pure `runRuntimePackageActivation` core (the runtime installer).
//
// Mirrors `static-bundle-loader.ts` (the dev half) but sources records from the
// on-disk runtime store (the configured extension data root, cinatra#791:
// `<root>/<kind>/<slug>/<digest>/`) instead of a generated
// import map, and injects the REAL dependencies the pure core needs:
//   - `fs`           : node:fs/promises over the store;
//   - `importModule` : a realpath-bound dynamic `file://` import of the
//                      verified serverEntry (rejects link-escape);
//   - `makeContext`  : the grant-aware `createExtensionHostContext`;
//   - `verifyIntegrity`: re-verify the materialized package on EVERY boot
//                      against a TRUSTED anchor (not the in-store sidecar).
//
// TRUST ROOT (vendor-agnostic): a package is activated in-process
// ONLY when a TRUSTED install record (the installer flow's DB record — OUTSIDE the
// writable store) resolves for it AND the vendor-agnostic classifier passes
// (integrity verified + persisted decision + a signature verified against a
// host-trusted key, whichever registry served the package (cinatra#5565), OR an
// unsigned package the classifier admits by its origin). Scope is
// NEVER a trust factor. Without a trusted record the loader FAILS CLOSED — the
// in-store sidecar is informational, never the root of trust. the runtime loader
// ships the seam with a deny-all default; the installer flow injects the DB-backed
// resolver. There is no sandbox: admitted code runs in the application process.

import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, realpath } from "node:fs/promises";
import {
  runRuntimePackageActivation,
  recordDeclaresHostMigrations,
  classifyServerEntryArtifact,
  resolveDeclaredServerEntry,
  type PackageStoreRecord,
  type ActivationResult,
  type HostPortName,
} from "@cinatra-ai/sdk-extensions";
import { discoverStoreRecordsV2, realStoreFs, type PackageStoreRecordV2 } from "@/lib/extension-store-io";
import { isExtensionStoreKind } from "@/lib/extension-package-store-core";
import {
  createExtensionHostContext,
  createNonDefaultVersionHostContext,
  storeCopyRefusal,
} from "@/lib/extension-host-context";
import { registerSecretSettings } from "@/lib/connector-config-secret-fields";
import { consumesDeclarationOfStoreRecord } from "@/lib/extension-declared-consumes";
// TYPE-ONLY (erased): the version-keyed sink handle threaded from makeContext to
// the per-record settle hook. The VALUE import is dynamic (see the wiring below)
// so the serving registry stays off the locked routes' static graphs.
import type { VersionKeyedRegistrationSink } from "@/lib/extension-version-keyed-serving";
import type { GeneratedWebhookHandlerEntry } from "@/lib/generated/webhooks.server";
import {
  verifyMaterializedPackageIntegrity,
  type InstallTrustAnchor,
} from "@/lib/extension-package-store";
import { isContainedRealpath } from "@/lib/fs-safety";
import { classifyExtensionTrust, untrustedActivationMode } from "@/lib/extension-trust";
import { resolveSignatureVerdict } from "@/lib/extension-signature";
import {
  trustedActivationHosts,
  allowMarketplaceBootstrapTrust,
} from "@/lib/extension-trust-config";
import {
  markPackageSignedActivated,
  // cinatra#2762: which implementation is in service. Descriptive only —
  // co-located in that registry so it costs no new route-graph module.
  recordServingImplementation,
  // cinatra#3745: the loaded identity of a verified install.
  closeBundledExtensionIdentity,
  promoteLoadedExtensionIdentity,
  recordLoadedExtensionIdentity,
  // cinatra#4893: when a load attempt counts as registered.
  createRegistrationCommits,
  retireLoadedExtensionIdentity,
  type LoadedExtensionIdentity,
} from "@/lib/extension-capabilities-registry";

/**
 * Resolve the TRUSTED install anchor for a package from a source OUTSIDE the
 * writable store (the installer flow = the DB install record). Returning null = no
 * trusted record → the package is refused (fail closed).
 */
export type InstallAnchorResolver = (packageName: string) => Promise<InstallTrustAnchor | null>;

const denyAllResolver: InstallAnchorResolver = async () => null;

export type RuntimeLoaderHostDeps = {
  /** the installer flow injects the DB-backed resolver; default denies all (fail closed). */
  resolveInstallAnchor?: InstallAnchorResolver;
  /** Hands the caller what takes back each secret declaration of this pass. */
  onSecretDeclaration?: (withdraw: () => void) => void;
  /**
   * MULTI-VERSION resolver (cinatra#1040 S4): returns EVERY live version anchor
   * for a package (the default + non-default siblings). When present it takes
   * precedence over `resolveInstallAnchor` — boot + default re-election wire it so
   * side-by-side versions activate together, keyed by (packageName, version), with
   * the DEFAULT version owning global names. When absent the loader falls back to
   * the singular `resolveInstallAnchor` (each package resolves to at most its one
   * default anchor) — the exact pre-S4 single-version behavior, preserved for the
   * exact-org hot-activate/pre-verify callers.
   */
  resolveInstallAnchors?: (packageName: string) => Promise<InstallTrustAnchor[]>;
  /**
   * Restrict the scan to a SINGLE package (targeted activation, e.g. immediately
   * after a hot-install). When undefined, the full store is scanned (boot
   * behavior, unchanged). When set, only the discovered record whose
   * `packageName` matches is considered — every downstream trust/integrity/
   * signature/migration/activation gate is reused unchanged.
   */
  onlyPackage?: string;
  /**
   * DEPENDENCY-ORDERED ACTIVATION (#180 item 8): the persisted dependency
   * edges per package name. When provided (or resolved by the default reader
   * below), activatable records are TOPO-SORTED dependencies-first before
   * activation — a dependency's `register(ctx)` runs before its dependents'.
   * Deterministic lexicographic tie-break; a cycle falls back to
   * lexicographic order with a loud warning. Optional: unit harnesses may
   * omit it AND the default read is best-effort (an unreachable canonical
   * store degrades to discovery order with a warning — boot must not gain a
   * new hard DB dependency from ordering alone).
   */
  readDependencyEdgesByPackage?: () => Promise<
    Map<string, import("@cinatra-ai/extensions/canonical-types").ExtensionDependency[]>
  >;
};

/** Default edge reader for dependency-ordered activation: the LIVE canonical
 *  rows' persisted edges (platform row preferred — boot activates
 *  platform-scoped installs; an org row only fills a gap). Best-effort. */
async function readLiveDependencyEdgesByPackage(): Promise<
  Map<string, import("@cinatra-ai/extensions/canonical-types").ExtensionDependency[]>
> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const rows = await listInstalledExtensions({});
  const byName = new Map<string, import("@cinatra-ai/extensions/canonical-types").ExtensionDependency[]>();
  for (const row of rows) {
    if (row.status !== "active" && row.status !== "locked") continue;
    const existing = byName.get(row.packageName);
    if (existing === undefined || (row.organizationId ?? null) === null) {
      byName.set(row.packageName, row.dependencies);
    }
  }
  return byName;
}

/**
 * Discover + activate trusted runtime-installed packages from the store through
 * the SAME shared activation driver the dev loader uses. Returns one result per
 * activation attempt; never throws (a missing `/data` volume / empty store / no
 * trusted records is a clean no-op).
 */
/**
 * Recompute + publish the PRE-RESOLVED EDGE MAPS from ALL live canonical rows
 * (cinatra#1392 S8 — the SYNC capability substitution's data). Best-effort by
 * design: a failed read keeps the PREVIOUS maps (a stale pin can only select a
 * still-retained version or fail closed at the version-keyed lookup — never a
 * silent default serve), and boot must not gain a hard DB dependency from the
 * maps alone (same posture as the dependency-order edge read).
 */
async function refreshPreResolvedEdgeMaps(): Promise<void> {
  try {
    const [{ listInstalledExtensions }, edges] = await Promise.all([
      import("@cinatra-ai/extensions/canonical-store"),
      import("@/lib/extension-pre-resolved-edges"),
    ]);
    const rows = await listInstalledExtensions({});
    edges.publishPreResolvedEdgeMaps(edges.computePreResolvedEdgeMaps(rows));
  } catch (err) {
    console.warn(
      `[runtime-package-loader] pre-resolved edge-map refresh failed (keeping previous maps): ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * THE sanctioned runtime-store import seam (the variable-URL `import()` ratchet
 * allowlists this file, and the ratchet's allowlist is not grown for a second
 * import site).
 *
 * It imports ONE file out of a materialized package dir, REALPATH-BOUND to that
 * dir: a link inside the tree that resolves outside it is refused before
 * anything is imported. The serverEntry activation below goes through it, and so
 * does any other host road that has to run a file out of a package's own tree at
 * its pinned lock — so the containment discipline lives in ONE place instead of
 * being restated (and drifting) at a second site.
 */
export async function importFileFromPackageDirRealpathBound(
  absPath: string,
  packageDir: string,
): Promise<unknown> {
  const [realAbs, realStore] = await Promise.all([realpath(absPath), realpath(packageDir)]);
  if (!isContainedRealpath(realAbs, realStore)) {
    throw new Error(
      `[runtime-package-loader] ${absPath} resolves outside its package dir — refusing import`,
    );
  }
  return import(/* webpackIgnore: true */ /* @vite-ignore */ pathToFileURL(realAbs).href);
}

// ---------------------------------------------------------------------------
// The inbound webhooks of a connector installed at RUN TIME reach the webhook
// route (cinatra#5459).
//
// The manifest generator reads `cinatra.webhooks` of each connector present at
// build into the generated map (src/lib/generated/webhooks.server.ts). A
// connector installed while the app runs never enters it, so `resolveWebhook`
// (webhook-registry.server.ts) answered nothing for it. This section reads the
// same field from the INSTALL with the generator's own rule
// (scripts/extensions/lib/connector-webhook-declarations.mjs) and keeps the hooks
// in a process-wide registry that `resolveWebhook` reads beside the generated map.
//
// It sits in this module, not in a module of its own: the loader is its only
// caller, and the chat route reaches the loader, so a separate module would grow
// that route's graph by one (the pattern of recordServingImplementation above).
// What only this section needs (the manifest rule and the generator's rule) is
// loaded on call.
//
// WHO CALLS IT. Only `loadRuntimePackageExtensions` below, for the DEFAULT store
// record it activated and that is serving: after the anchor, kind and digest
// binding, the integrity re-verify, the signature and the trust classifier, at
// install time and at boot alike. No other road writes here. The capability
// teardown (extension-capability-teardown.ts) removes a package's hooks where it
// fires: before an in-process re-activate or update, and on the platform-wide
// retire paths. An org admin's org-scoped archive or uninstall does not fire it
// (cinatra#1277). The next activation records the hooks again from the install.
//
// NO CROSS-PACKAGE CLAIM. A hook's scope is `<vendor>/<slug>/<hook>` from the
// package's OWN name (npm scope and package name), so no other package can hold
// it; where the generated map holds a scope (the same package present at build),
// its entry answers first. Roles and stream slugs are global names that need an
// ownership rule across run-time installs; they are not read here.
//
// A handler is a BUILT module of the package (`.mjs`, `.cjs`, `.js`), named by the
// declared subpath or the package's `exports` entry for it (the serverEntry
// contract), and it must stay inside the package's own tree. It is imported only
// when the route calls it, through the realpath-bound import seam above.
//
// Core names no extension here: every name comes from the installed manifest.
//
// THE REGISTRY the webhook route reads. CROSS-COMPILATION SINGLETON: the install
// activates in one bundler compilation and the route reads in another, so it is
// anchored on a namespaced, versioned `Symbol.for` key (the pattern of
// extension-ui-registry.ts). webhook-registry.server.ts reads the key directly
// rather than import this module, so the locked routes' module graphs do not grow
// by it; the teardown calls the clear this module publishes on its own key (the
// pattern of the version-keyed serving teardown): before this module loads,
// nothing was recorded, so there is nothing to clear.
// ---------------------------------------------------------------------------
const RUNTIME_WEBHOOKS_REGISTRY_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-webhooks/v1");
const RUNTIME_WEBHOOKS_TEARDOWN_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-webhooks-teardown/v1");
type GlobalSlots = { [k: symbol]: unknown };

/** "<vendor>/<slug>/<hook>" -> the webhook entry of a run-time install. */
export function runtimeInstalledWebhooks(): Map<string, GeneratedWebhookHandlerEntry> {
  const g = globalThis as unknown as GlobalSlots;
  return ((g[RUNTIME_WEBHOOKS_REGISTRY_KEY] as Map<string, GeneratedWebhookHandlerEntry> | undefined) ??=
    new Map()) as Map<string, GeneratedWebhookHandlerEntry>;
}

/** Remove every hook a package's install declared; returns the scopes removed. */
export function clearRuntimeInstalledWebhooksForPackage(packageName: string): string[] {
  const hooks = runtimeInstalledWebhooks();
  const removed: string[] = [];
  for (const [scope, entry] of [...hooks]) {
    if (entry.packageName === packageName) {
      hooks.delete(scope);
      removed.push(scope);
    }
  }
  return removed;
}
(globalThis as unknown as GlobalSlots)[RUNTIME_WEBHOOKS_TEARDOWN_KEY] = clearRuntimeInstalledWebhooksForPackage;

const RUNTIME_WEBHOOKS_TAG = "[runtime-installed-webhooks]";

/**
 * The absolute path of a declared handler inside the package, or null when it is
 * not a built module of the package's own tree.
 */
function webhookHandlerModulePath(
  storeDir: string,
  exportsMap: unknown,
  handler: string,
  declaredToolModulePathIssue: (rel: string) => unknown,
): string | null {
  const resolved = resolveDeclaredServerEntry(exportsMap, handler);
  if (resolved.kind !== "resolved") return null;
  if (classifyServerEntryArtifact(resolved.rel) !== "importable") return null;
  // The declared-module rule of a package's own files (the one `cinatra.tools`
  // modules meet), then the resolved path must stay under the package root.
  if (declaredToolModulePathIssue(resolved.rel) !== null) return null;
  const root = path.resolve(storeDir);
  const abs = path.resolve(root, resolved.rel.trim().slice(2));
  return abs.startsWith(root + path.sep) ? abs : null;
}

/** The loader of a handler module: the realpath-bound import seam above, at call time. */
function loadWebhookHandlerFromInstall(absPath: string, storeDir: string): () => Promise<unknown> {
  return async () => importFileFromPackageDirRealpathBound(absPath, storeDir);
}

export type RecordedRuntimeWebhooks = {
  webhooks: string[];
  /** The rule's sentence for each hook that was not taken. */
  refused: string[];
};

/**
 * Read the hooks the installed connector at `storeDir` declares and make them
 * reach the webhook route, replacing what this package declared before. Called
 * only by the loader for a record it activated (see the section header). Never
 * throws for a declaration: a refused hook is named in `refused` and logged.
 */
export async function recordRuntimeInstalledWebhooks(input: {
  packageName: string;
  kind: string | null;
  storeDir: string;
}): Promise<RecordedRuntimeWebhooks> {
  const { packageName, kind, storeDir } = input;
  const out: RecordedRuntimeWebhooks = { webhooks: [], refused: [] };
  // Read first: a failing read keeps the old hooks. The new ones are set only
  // after the rules are loaded on call, so a short lookup gap remains.
  const parsed = JSON.parse(await readFile(path.join(storeDir, "package.json"), "utf8")) as unknown;
  clearRuntimeInstalledWebhooksForPackage(packageName);
  if (kind !== "connector") return out;
  const manifest = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as {
    name?: unknown;
    exports?: unknown;
    cinatra?: { webhooks?: unknown } | null;
  };
  if (manifest.name !== packageName) {
    out.refused.push(`${packageName}: the package.json at the install names ${JSON.stringify(manifest.name)}`);
  } else if (manifest.cinatra && manifest.cinatra.webhooks !== undefined) {
    const [{ declaredToolModulePathIssue }, { deriveWebhookLabel, validateWebhooksDeclaration, webhookSegmentsOfPackageName }] =
      await Promise.all([
        import("@cinatra-ai/sdk-extensions/manifest"),
        import("../../scripts/extensions/lib/connector-webhook-declarations.mjs"),
      ]);
    const errors = validateWebhooksDeclaration(packageName, manifest.cinatra.webhooks) as string[];
    const segments = webhookSegmentsOfPackageName(packageName) as { vendor: string; slug: string } | null;
    if (errors.length > 0) {
      out.refused.push(...errors);
    } else if (!segments) {
      out.refused.push(
        `${packageName} declares cinatra.webhooks but its package name does not derive a kebab-case @<vendor>/<slug> pair`,
      );
    } else {
      const hooks = runtimeInstalledWebhooks();
      for (const h of (manifest.cinatra.webhooks as { hooks: Array<Record<string, unknown>> }).hooks) {
        const hook = h.id as string;
        const scope = `${segments.vendor}/${segments.slug}/${hook}`;
        const abs = webhookHandlerModulePath(storeDir, manifest.exports, h.handler as string, declaredToolModulePathIssue);
        if (abs === null) {
          out.refused.push(
            `${packageName} cinatra.webhooks hook "${hook}" handler "${String(h.handler)}" is not a built module ` +
              `(.mjs, .cjs or .js) inside the package`,
          );
          continue;
        }
        const label = typeof h.label === "string" && h.label.trim() ? h.label.trim() : (deriveWebhookLabel(hook) as string);
        hooks.set(scope, {
          resolution: "guardedOptional",
          load: loadWebhookHandlerFromInstall(abs, storeDir),
          packageName,
          factory: h.factory as string,
          vendor: segments.vendor,
          slug: segments.slug,
          hook,
          label,
          ...(Number.isInteger(h.rejectStatus) ? { rejectStatus: h.rejectStatus as number } : {}),
          ...(Number.isInteger(h.schemaVersion) ? { schemaVersion: h.schemaVersion as number } : {}),
        });
        out.webhooks.push(scope);
      }
    }
  }
  for (const problem of out.refused) console.warn(`${RUNTIME_WEBHOOKS_TAG} not taken: ${problem}`);
  return out;
}

export async function loadRuntimePackageExtensions(
  storeRoot?: string,
  hostDeps: RuntimeLoaderHostDeps = {},
): Promise<ActivationResult[]> {
  // cinatra#6880: a targeted attempt closes the image copy's identity before anything else.
  if (hostDeps.onlyPackage) closeBundledExtensionIdentity(hostDeps.onlyPackage);
  // The extension DATA ROOT (cinatra#791): env > DB metadata > /data/extensions.
  const dataRoot =
    storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();
  const resolveInstallAnchor = hostDeps.resolveInstallAnchor ?? denyAllResolver;
  const discovered = await discoverStoreRecordsV2(dataRoot, realStoreFs);
  if (discovered.length === 0) {
    // Even a no-op pass refreshes the pre-resolved edge maps (codex S8
    // round-0 #2 — an early return must not strand stale pins after installs
    // were purged out from under a previously-populated map).
    await refreshPreResolvedEdgeMaps();
    return [];
  }

  // Targeted activation: when a single package is requested, narrow the scan to
  // just that record. Empty (the requested package isn't materialized in the
  // store) is a clean no-op, exactly like an empty store.
  const candidates = hostDeps.onlyPackage
    ? discovered.filter((r) => r.packageName === hostDeps.onlyPackage)
    : discovered;
  if (candidates.length === 0) {
    await refreshPreResolvedEdgeMaps();
    return [];
  }

  // PER-PACKAGE ANCHOR NARROWING (cinatra#792). Multi-digest discovery is
  // NORMAL once retention lands (#796): the store may legitimately hold the
  // active digest plus retained prior digests for one package. So instead of
  // refusing ambiguity wholesale, the loader resolves the trusted anchor ONCE
  // per package name and narrows the discovered records to EXACTLY the
  // anchor-bound digest:
  //   - no anchor                        → refuse every record of the name;
  //   - anchor kind (the canonical row's) contradicts a record's PATH kind
  //     (`<root>/<kind>/...`)            → that record is refused (fail closed);
  //   - anchor digest BOUND              → select the single record whose
  //     declaredDigest matches; none on disk → refuse (a flat/undeclared-digest
  //     record can never satisfy a bound anchor — same fail-closed as before);
  //   - anchor digest UNBOUND (legacy)   → exactly one discovered digest may
  //     proceed (the integrity/contentHash re-verify remains the backstop);
  //     >1 digest with an unbound anchor → refuse (ambiguous, fail closed).
  // The selected single record then runs the UNCHANGED integrity/signature/
  // trust gates below.
  const byName = new Map<string, PackageStoreRecordV2[]>();
  for (const rec of candidates) {
    const bucket = byName.get(rec.packageName);
    if (bucket) bucket.push(rec);
    else byName.set(rec.packageName, [rec]);
  }

  // MULTI-VERSION anchor resolution (cinatra#1040 S4): the plural resolver
  // returns EVERY live version anchor for a package (default + non-default
  // siblings); the singular resolver (legacy/exact-org pre-verify callers) is
  // adapted to at most its one default anchor. Each anchor runs the UNCHANGED
  // per-record kind/digest/integrity/signature/trust gates below, keyed by
  // (packageName, version) — its own `anchor.digest` selects its own store record.
  const resolveAnchors: (packageName: string) => Promise<InstallTrustAnchor[]> =
    hostDeps.resolveInstallAnchors ??
    (async (packageName: string) => {
      const one = await resolveInstallAnchor(packageName);
      return one ? [one] : [];
    });

  // Trust filter BEFORE activation: a trusted DB anchor must resolve,
  // integrity must verify against THAT anchor (not the sidecar), and the
  // classifier must pass. Anything else is refused.
  const trusted: PackageStoreRecord[] = [];
  const narrowed: PackageStoreRecordV2[] = [];
  // Keyed by (packageName, version) so verifyIntegrity re-selects the exact
  // side-by-side anchor for the record it is re-verifying (name is no longer
  // unique across versions).
  const anchorByIdentity = new Map<string, InstallTrustAnchor>();
  const identityKey = (packageName: string, version: string | null | undefined): string =>
    `${packageName}\u0000${version ?? ""}`;
  // Track which trusted records reached the `trusted-signed` tier — only those are
  // eligible for boot-time host DDL (the capability split): a
  // `trusted-bootstrap` package may import in-process, but its declared migrations
  // must NOT run (running host DDL is a privileged capability gated on a verified
  // signature). cinatra#1040 S4: this is keyed per (name, version) IDENTITY, NOT
  // per name — otherwise a SIGNED non-default sibling would authorize the UNSIGNED
  // DEFAULT version's privileged migrations (a signature-scope escalation). The
  // package-level signed-activated MARKER (widget-auth owner resolver) is a
  // separate name-keyed set gated on the DEFAULT version's own signed tier.
  const signedIdentities = new Set<string>();
  const signedDefaultNames = new Set<string>();
  const activationHosts = trustedActivationHosts();
  const bootstrapTrust = allowMarketplaceBootstrapTrust();
  const refused: string[] = [];
  const declarationFailures: ActivationResult[] = [];
  const declarations: { packageName: string; withdraw: () => void }[] = [];
  for (const [packageName, recs] of byName) {
    // A pinned extension runs from the image only (cinatra#6790): its store copy
    // is refused here, before any import, so the image copy stays as it registered.
    const pinned = storeCopyRefusal(packageName, recs.find((r) => r.serverEntry)?.serverEntry);
    if (pinned) {
      refused.push(pinned);
      continue;
    }
    const anchors = await resolveAnchors(packageName);
    if (anchors.length === 0) {
      refused.push(`${packageName}: no trusted install record`);
      continue;
    }
    // cinatra#6880: a live install of the package is about to be loaded, so its
    // image copy has no identity from here on, whatever this attempt comes to. A
    // store dir left on disk without a live install (above) is no such attempt.
    closeBundledExtensionIdentity(packageName);
    for (const anchor of anchors) {
      const label = `${packageName}@${anchor.version ?? "(unversioned)"}`;
      // cinatra#792 — ANCHOR KIND BINDING. The V2 store is kind-segregated, so
      // the canonical row's kind must agree with the record's path-derived kind;
      // a contradiction (or an anchor kind outside the store enum) is refused.
      const kindBound = recs.filter((r) => {
        if (anchor.kind == null) return true; // unbound (legacy resolvers/tests)
        if (!isExtensionStoreKind(anchor.kind) || anchor.kind !== r.kind) {
          refused.push(
            `${label}: install-anchor kind binding failed (canonical row kind ` +
              `${JSON.stringify(anchor.kind)} != store path kind "${r.kind}") — refusing`,
          );
          return false;
        }
        return true;
      });
      if (kindBound.length === 0) continue;
      // cinatra#158 — ANCHOR DIGEST BINDING. With the append-only journal, a NEW
      // canonical source could (after a crash mid durable-restore) coexist with the
      // OLD `finalized` journal op. NEW bytes would verify against NEW source, so the
      // integrity/contentHash re-verify alone is NOT sufficient to refuse them. The
      // anchor digest (journal-gated `source.activeDigest` selection, cinatra#792)
      // names the install the DB pins; a real-pipeline install is ALWAYS
      // digest-pinned on disk (`<kind>/<slug>/<digest>/` → rec.declaredDigest). So a
      // BOUND anchor selects exactly the matching record and FAILS CLOSED when none
      // exists (a flat-layout record that claims a digest-bound anchor is suspect —
      // never trust it). An UNBOUND anchor digest (legacy/test rows) proceeds only
      // when the on-disk digest is unambiguous. With SIDE-BY-SIDE versions this
      // per-version digest binding is what pairs each version anchor to ITS OWN
      // store record.
      let rec: PackageStoreRecordV2;
      if (anchor.digest) {
        const match = kindBound.find((r) => r.declaredDigest === anchor.digest);
        if (!match) {
          refused.push(
            `${label}: install-anchor digest binding failed (anchor ${anchor.digest} != on-disk ` +
              `${kindBound.map((r) => r.declaredDigest ?? "(flat/none)").join(", ")}) — refusing`,
          );
          continue;
        }
        rec = match;
      } else {
        if (kindBound.length > 1) {
          refused.push(
            `${label}: ${kindBound.length} store digests on disk but the install anchor is ` +
              `digest-unbound — refusing (ambiguous)`,
          );
          continue;
        }
        rec = kindBound[0];
      }
      narrowed.push(rec);
      const integrityOk = await verifyMaterializedPackageIntegrity(rec, {
        trustedIntegrity: anchor.integrity,
        trustedContentHash: anchor.contentHash,
      });
      // The additive signature factor. resolveSignatureVerdict returns
      // true (verified against a trusted key), false (present-but-invalid, OR
      // required-but-missing → REFUSE), or undefined (no signing configured →
      // no-op, today's behavior). The signed payload binds packageName+version+
      // the recorded tarball integrity.
      const signatureVerified = resolveSignatureVerdict({
        packageName: rec.packageName,
        version: anchor.version ?? "",
        integrity: anchor.integrity,
        signature: anchor.signature,
        // cinatra#181: a closure package (recorded closureHash) re-verifies ONLY
        // against a v2 signature binding that hash — never a v1/absent one.
        closureHash: anchor.closureHash ?? null,
      });
      const verdict = classifyExtensionTrust({
        packageName: rec.packageName,
        registryUrl: anchor.registryUrl,
        integrityVerified: integrityOk,
        persistedTrustDecision: anchor.trustDecision,
        signatureVerified,
        // The ORIGIN factor for a package the operator supplied: the anchor
        // carries the road's own activation standing, exactly as the install
        // pipeline passes it at install time, so boot and install cannot reach
        // two different verdicts about the same row.
        ...(anchor.operatorSuppliedOrigin ? { operatorSuppliedOrigin: true } : {}),
        trustedActivationHosts: activationHosts,
        allowMarketplaceBootstrapTrust: bootstrapTrust,
      });
      if (verdict.trusted) {
        // Check before migrations, module evaluation and both versions' register calls.
        if (rec.secretSettingsFields !== undefined) {
          try {
            const withdraw = await registerSecretSettings(rec);
            declarations.push({ packageName: rec.packageName, withdraw });
            hostDeps.onSecretDeclaration?.(withdraw);
          } catch (error) {
            refused.push(`${label}: ${String(error)}`);
            declarationFailures.push({ packageName, status: "failed", error });
            continue;
          }
        }
        // Grant ONLY the admin-approved port subset — NOT the raw manifest's
        // requestedHostPorts. cinatra#1040 S4: the host-port grant is per
        // (package, org) and SHARED across a package's side-by-side versions, so
        // each version's activation receives approved_union ∩ that version's OWN
        // manifest-declared ports (rec.requestedHostPorts is still the manifest set
        // here, before the rewrite) — no version gains a port it never declared,
        // and no cross-version port leakage. The DEFAULT version owns global names;
        // a non-default sibling activates against a side-effect-free host context
        // (elected downstream at makeContext via `record.isDefault`).
        const ownDeclared = new Set<HostPortName>((rec.requestedHostPorts ?? []) as HostPortName[]);
        const intersectedPorts = ((anchor.approvedPorts ?? []) as HostPortName[]).filter((p) =>
          ownDeclared.has(p),
        );
        trusted.push({
          ...rec,
          version: anchor.version ?? undefined,
          isDefault: anchor.isDefault !== false,
          requestedHostPorts: intersectedPorts as typeof rec.requestedHostPorts,
        });
        anchorByIdentity.set(identityKey(rec.packageName, anchor.version), anchor);
        if (verdict.tier === "trusted-signed") {
          // Per-identity: THIS version's own signed tier authorizes ITS OWN
          // migrations (never a sibling's).
          signedIdentities.add(identityKey(rec.packageName, anchor.version));
          // Package-level marker gated on the DEFAULT version's signed tier.
          if (anchor.isDefault !== false) signedDefaultNames.add(rec.packageName);
        }
      } else {
        refused.push(`${label}: ${verdict.reason}`);
      }
    }
  }

  if (refused.length > 0) {
    const mode = untrustedActivationMode();
    console.warn(
      `[runtime-package-loader] refusing ${refused.length} package(s) for in-process import ` +
        `(untrusted-activation-mode=${mode}; subprocess isolation is a untrusted isolation prototype, not yet wired): ` +
        refused.join("; "),
    );
  }
  if (trusted.length === 0) {
    // Refresh even when the whole pass was refused by the trust gates (codex
    // S8 round-1 #2 — a rejected pass must not strand stale pins).
    await refreshPreResolvedEdgeMaps();
    return declarationFailures;
  }

  // Apply each TRUSTED-SIGNED package's declared migrations (the node-pg-migrate
  // modules under `cinatra.migrationsDir`, #118) BEFORE activation, under the SAME
  // trust verdict used for in-process import. Capability split: running host DDL
  // is a PRIVILEGED capability gated on a verified signature — so only
  // `trusted-signed` records run migrations here. A `trusted-bootstrap` record
  // that DECLARES migrations is refused for import (its host-owned tables would
  // never be created, so importing it is unsafe); a bootstrap record that declares
  // none imports normally. A signed package whose migration fails — including one
  // that still declares the RETIRED legacy `cinatra.migrations` JSON-DSL field,
  // which the host rejects fail-closed — is also refused. Idempotent via the
  // shared ledger; a no-op for the common case (no extension declares migrations).
  // FAIL-CLOSED on ambiguous identity BEFORE any DDL: the activation driver
  // (runRuntimePackageActivation) refuses every record of a packageName that
  // appears more than once in the store — but it runs AFTER this migration
  // pass. Running migrations for an ambiguous name could execute DDL from a
  // record that activation then refuses, so the same refusal applies here.
  // cinatra#792: computed over the anchor-NARROWED set (at most one record per
  // package name survives narrowing, so this is a defensive fence that should
  // never fire) — computing it over the raw discovered candidates would refuse
  // the legitimate multi-digest-retention case the narrowing just resolved.
  // cinatra#1040 S4: side-by-side versions mean ONE package name legitimately has
  // several narrowed records — so ambiguity is keyed by (name, version) now.
  // Anchor-narrowing binds each version anchor to its own unique digest, so a
  // duplicated (name, version) here is a genuine identity collision that must
  // fail closed (defensive — it should never fire).
  const candidateCountByIdentity = new Map<string, number>();
  for (const rec of narrowed) {
    const k = identityKey(rec.packageName, rec.version);
    candidateCountByIdentity.set(k, (candidateCountByIdentity.get(k) ?? 0) + 1);
  }
  const ambiguousIdentities = new Set(
    [...candidateCountByIdentity].filter(([, n]) => n > 1).map(([k]) => k),
  );
  if (ambiguousIdentities.size > 0) {
    console.warn(
      `[runtime-package-loader] refusing ${ambiguousIdentities.size} ambiguous (name, version) identity(ies) ` +
        `before the migration pass (multiple store records; fail-closed): ${[...ambiguousIdentities].join(", ")}`,
    );
  }
  // CROSS-VERSION migration UNION (cinatra#1040 S5): migrations are a PER-PACKAGE
  // append-only namespace, not per-version — so EVERY signed live version of a
  // package contributes its declared `cinatra.migrationsDir` to the one shared
  // ledger, applied as an ordered union (semver asc, filename tiebreak) with a
  // package-wide preflight BEFORE any DDL and a whole-package refusal on the first
  // failure (`applyMigrationUnionForTrustedRecords`). This lifts S4's default-only
  // restriction: a non-default sibling that ships migrations beyond the default no
  // longer silently activates against a schema missing its tables. The per-IDENTITY
  // signed gate is preserved — only per-(name, version) `trusted-signed`,
  // non-ambiguous records are eligible; an unsigned sibling that DECLARES migrations
  // is still a WHOLE-PACKAGE refusal (its DDL would be unverified privileged code and
  // its absence leaves the shared schema incomplete for every version).
  const signedTrusted = trusted.filter(
    (rec) =>
      signedIdentities.has(identityKey(rec.packageName, rec.version)) &&
      !ambiguousIdentities.has(identityKey(rec.packageName, rec.version)),
  );
  const bootstrapWithDeclaredMigrations = trusted.filter(
    (rec) => !signedIdentities.has(identityKey(rec.packageName, rec.version)) && recordDeclaresHostMigrations(rec),
  );
  if (bootstrapWithDeclaredMigrations.length > 0) {
    console.warn(
      `[runtime-package-loader] refusing ${bootstrapWithDeclaredMigrations.length} bootstrap-trusted ` +
        `package(s) that declare host migrations (DDL requires a verified signature): ` +
        bootstrapWithDeclaredMigrations.map((r) => r.packageName).join(", "),
    );
  }
  const { applyMigrationUnionForTrustedRecords } = await import("@/lib/extension-migration-host");
  const migration = await applyMigrationUnionForTrustedRecords(signedTrusted);
  if (migration.refused.length > 0) {
    console.warn(
      `[runtime-package-loader] refusing ${migration.refused.length} package(s) whose migrations failed: ` +
        migration.refused.map((r) => `${r.packageName}: ${r.error}`).join("; "),
    );
  }
  // A migration failure / unrunnable-declared-migration is a PACKAGE-level refusal
  // (name-keyed): the shared schema namespace is broken, so NO version of that
  // package may activate.
  const migrationRefused = new Set<string>([
    ...migration.refused.map((r) => r.packageName),
    ...bootstrapWithDeclaredMigrations.map((r) => r.packageName),
  ]);
  const activatable = trusted.filter(
    (rec) =>
      !migrationRefused.has(rec.packageName) &&
      !ambiguousIdentities.has(identityKey(rec.packageName, rec.version)),
  );
  if (activatable.length === 0) {
    for (const { withdraw } of declarations) withdraw();
    // Same rationale as the trusted-empty return above (codex S8 round-1 #2).
    await refreshPreResolvedEdgeMaps();
    return declarationFailures;
  }

  // DEPENDENCY-ORDERED ACTIVATION (#180 item 8): topo-sort the activatable
  // records DEPENDENCIES-FIRST over the persisted canonical edges, so a
  // dependency's `register(ctx)` (capability/provider registrations) commits
  // before any dependent's. Best-effort: an unreadable edge map degrades to
  // the previous discovery order with a loud warning — ordering must never
  // turn a bootable store into a non-bootable one.
  let orderedActivatable = activatable;
  if (activatable.length > 1) {
    try {
      const edgesByPackage = await (hostDeps.readDependencyEdgesByPackage ??
        readLiveDependencyEdgesByPackage)();
      const { orderPackagesByDependencyFirst } = await import(
        "@cinatra-ai/extensions/dependency-closure"
      );
      const order = orderPackagesByDependencyFirst(
        activatable.map((r) => r.packageName),
        edgesByPackage,
      );
      const rank = new Map(order.map((name, i) => [name, i]));
      orderedActivatable = [...activatable].sort(
        (a, b) => (rank.get(a.packageName) ?? 0) - (rank.get(b.packageName) ?? 0),
      );
    } catch (err) {
      console.warn(
        `[runtime-package-loader] dependency-ordered activation degraded to discovery order ` +
          `(edge read failed): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // VERSION-KEYED RETENTION WIRING (cinatra#1392 S8 — the production injection
  // the #1410 registry + S4 non-default host ctx were built for). The serving
  // registry is imported DYNAMICALLY on this async path (the loader is
  // reachable from locked dev-perf routes; the registry stays off their static
  // graphs — its consume sides read it via mcp-server / the globalThis seams).
  // Per NON-DEFAULT versioned record: `begin` a sink at makeContext, retain its
  // register-channel registrations through the S4 side-effect-free ctx, and
  // COMMIT (servable) / ABORT (discard) in the driver's per-record settle hook.
  const { beginVersionKeyedRegistration } = await import("@/lib/extension-version-keyed-serving");
  // Keyed by RECORD OBJECT IDENTITY: the shared driver passes the SAME record
  // object to makeContext and to onRegisterSettled (typed LoaderRecord there —
  // a structural supertype of the store record, hence the `object` key type).
  const pendingSinks = new Map<object, VersionKeyedRegistrationSink>();
  // cinatra#3745: the loaded identity each attempt stamped, by the same record
  // object identity, so a failure retires only its own stamp. A stamp is
  // PENDING (never current) until its record fully activated: a non-default
  // record at its successful register settle, a default record only after its
  // bootstrap passed too (`bootstrapOrder`, resolved after the pass). An
  // outward tool of a half-activated extension therefore never has a current
  // identity, and the boundary refuses its call.
  const stampedIdentities = new Map<object, LoadedExtensionIdentity>();
  const registrationCommits = createRegistrationCommits();
  // Every default record whose register settled successfully, in settle order,
  // with its stamp (null: an unpinned load). The SDK driver bootstraps exactly
  // these records, one each, in this order, after the register pass, and
  // reports each bootstrap result by package name only; the order is what
  // binds a result to its record (several default records of one package are
  // permitted, see `servingVersionByPackage`).
  const bootstrapOrder: Array<{
    record: { packageName: string; version?: string | null };
    stamped: LoadedExtensionIdentity | null;
  }> = [];
  // The one retire path of a failed attempt, for a register failure AND a
  // bootstrap failure: compare-and-delete of this attempt's own stamp.
  const retireAttemptIdentity = (
    record: { packageName: string; version?: string | null },
    stamped: LoadedExtensionIdentity,
  ) => retireLoadedExtensionIdentity(record.packageName, record.version, stamped);

  // cinatra#2762 (round-5 convergence): the version of the DEFAULT record whose
  // register pass ACTUALLY SETTLED SUCCESSFULLY, captured at the settle hook
  // from that record itself.
  //
  // It used to be a side lookup — a name-keyed map built by walking
  // `orderedActivatable` before the pass, last-write-wins. With more than one
  // default record for a package (the permitted ownership scopes can produce
  // that), the version it reported was whichever default came LAST in discovery
  // order, not the one whose registration succeeded — so the settings surface
  // could name a version that never registered, which is the exact class of
  // mis-report #2762 exists to end. Reading it off the settled record keeps the
  // record IDENTITY: the version reported is the version that registered.
  //
  // Still last-write-wins ACROSS successful registrations, which is the truth:
  // the last one to register owns the package's unversioned global names.
  const servingVersionByPackage = new Map<string, string | null>();
  // cinatra#5459: the DEFAULT record that registered, per package, so its own
  // manifest's inbound webhooks reach the webhook route once the record is serving
  // (the same outcome gate as the serving record below).
  const servingRecordByPackage = new Map<string, object>();

  // PUBLISH the pre-resolved edge maps BEFORE activation (codex S8 round-0
  // #2): a dependent's `register(ctx)` may resolve capabilities during THIS
  // pass and must already see its pins (the post-activation refresh below
  // re-publishes for anything the pass changed).
  await refreshPreResolvedEdgeMaps();

  const activationResults = await runRuntimePackageActivation(dataRoot, {
    fs: realStoreFs,
    records: orderedActivatable,
    importModule: async (abs, rec) => {
      // realpath-bound: the resolved server entry must stay INSIDE the verified
      // package dir even after following filesystem links (defense beyond the
      // string-based serverEntry guard + the post-extract symlink rejection).
      let realAbs: string;
      let realStore: string;
      try {
        [realAbs, realStore] = await Promise.all([realpath(abs), realpath(rec.storeDir)]);
      } catch (error) {
        // A missing resolved entry surfaces as a realpath ENOENT. Rethrow it in
        // the actionable built-artifacts-only shape (cinatra#161) instead of
        // leaking a bare ENOENT into an opaque `failed` activation — this is
        // the legacy-store defense for dirs written by OLDER installers (the
        // materializer's install-time gate refuses new ones).
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          const rel = rec.serverEntryRel ?? rec.serverEntry;
          throw new Error(
            `[runtime-package-loader] serverEntry "${rec.serverEntry}" for ${rec.packageName} — ` +
              `resolved entry "${rel}" does not exist in the materialized package. ` +
              `The runtime store activates BUILT artifacts only: publish a built ESM entry ` +
              `(e.g. cinatra.serverEntry "./register.mjs") and reinstall the package from the marketplace.`,
          );
        }
        throw error;
      }
      if (!isContainedRealpath(realAbs, realStore)) {
        throw new Error(
          `[runtime-package-loader] serverEntry for ${rec.packageName} resolves outside its package dir — refusing import`,
        );
      }
      // THROUGH THE SANCTIONED SEAM (it re-checks containment on the realpaths —
      // the check above stays, so the serverEntry-shaped refusal message is the
      // one a mis-linked entry still gets).
      return importFileFromPackageDirRealpathBound(realAbs, realStore);
    },
    // `record.envOverrides` is the RAW `cinatra.envOverrides` pass-through
    // (cinatra#982); `resolution` is deliberately omitted for a materialized
    // package-store record (a marketplace install is never the host-locked
    // `"required"` systemExtensions set — see `PackageStoreRecord` in
    // `@cinatra-ai/sdk-extensions`), so only NAMESPACED env keys validate here.
    // DEFAULT-OWNS-GLOBAL-NAMES ELECTION (cinatra#1040 S4): the DEFAULT version
    // gets the normal grant-aware host context (it registers the package's
    // unversioned global names — MCP tools, capability providers, object types,
    // UI surfaces). A NON-DEFAULT side-by-side version (`record.isDefault ===
    // false`) gets the register-only, SIDE-EFFECT-FREE context so it activates
    // without claiming global names or mutating package-keyed shared state
    // (settings/secrets/objects/nango) — but SINCE cinatra#1392 S8 its
    // register-channel registrations are RETAINED into a version-keyed sink
    // (committed servable on register success, discarded on failure) so a
    // resolved dependent can be SERVED that version edge-bound. A VERSIONLESS
    // non-default record gets no sink (nothing to key retention by; the S4
    // inert-probe behavior is preserved — and the loader's identity fence
    // refuses un-versioned side-by-side siblings upstream anyway). The record
    // identity (version | default) rides into both ctx factories for the
    // edge-bound consume seams (callPrimitive identity + capability
    // substitution).
    makeContext: (packageName, grantedPorts, record) => {
      // The EXACT canonical install-row id for THIS (name, version) identity —
      // resolved from the trusted anchor (cinatra#1392 S8, codex round-0 #1:
      // the edge-bound consume seams must bind this row's edges, never a
      // same-shape sibling's). Absent on legacy anchors → identity-less
      // consult semantics (composite alias / package-level derivation).
      const anchor = anchorByIdentity.get(identityKey(packageName, record.version));
      const installId = anchor?.installId ?? null;
      // cinatra#3745: the loaded identity of this verified install (the driver
      // verified the bytes against this anchor before the import). Only an
      // anchor with an install id and a digest stamps one; any other load keeps
      // none, so an outward run action of it is refused. The stamp is kept
      // per attempt, so the settle below retires only this attempt's stamp.
      if (anchor?.installId && anchor.digest && record.version) {
        try {
          stampedIdentities.set(
            record,
            recordLoadedExtensionIdentity(
              {
                packageName,
                version: record.version,
                installId: anchor.installId,
                digest: anchor.digest,
              },
              { pending: true },
            ),
          );
        } catch {
          // A malformed field stamps nothing: this attempt loads unpinned.
        }
      }
      // cinatra#3745: the stamp rides into the ctx, so each MCP tool this attempt
      // registers carries it beside its handler (never looked up again later).
      const loadedIdentity = stampedIdentities.get(record) ?? null;
      // cinatra#4894: this record's own manifest `cinatra.consumes` (read at
      // discovery), so `ctx.mcp.callPrimitive` refuses what this version does
      // not declare. A record without the reading hands over `null`: refused.
      const consumesDeclaration = consumesDeclarationOfStoreRecord(record);
      // cinatra#5115: this record's own manifest `cinatra.llmProvider` block
      // (read at discovery; `null` = the manifest declares none), so the host
      // records the declaration of the connector this version activates.
      const llmProviderDeclaration =
        (record as { llmProviderDeclaration?: unknown }).llmProviderDeclaration ?? null;
      // cinatra#4893: for every version, the default one included.
      const registration = registrationCommits.begin(record);
      if (record.isDefault === false) {
        let sink: VersionKeyedRegistrationSink | undefined;
        if (record.version) {
          sink = beginVersionKeyedRegistration(packageName, record.version);
          pendingSinks.set(record, sink);
        }
        return createNonDefaultVersionHostContext(
          packageName,
          grantedPorts,
          { envOverrides: record.envOverrides },
          sink,
          {
            installId,
            version: record.version ?? null,
            isDefault: false,
            loadedIdentity,
            consumesDeclaration,
            llmProviderDeclaration,
            registration,
          },
        );
      }
      return createExtensionHostContext(
        packageName,
        grantedPorts,
        { envOverrides: record.envOverrides },
        {
          installId,
          version: record.version ?? null,
          isDefault: true,
          loadedIdentity,
          consumesDeclaration,
          llmProviderDeclaration,
          registration,
        },
      );
    },
    // Per-record settle (cinatra#1392 Gap 1 / S8): commit a fully-successful
    // non-default register's retention; abort (discard) anything else. A record
    // with no pending sink is a no-op (default versions; versionless records).
    onRegisterSettled: (record, registered) => {
      registrationCommits.settle(record, registered);
      // Serving provenance, from THIS record (cinatra#2762). Defaults only: the
      // default version is what owns the package's unversioned global names, so
      // it is what a request reaches. This captures the register half of the
      // default record's own outcome; the write below adds the bootstrap half
      // (`bootstrapFailedNames`) — a register-passes/bootstrap-throws activation
      // must not claim a half-activated version is serving.
      if (registered && record.isDefault !== false) {
        servingVersionByPackage.set(record.packageName, record.version ?? null);
        servingRecordByPackage.set(record.packageName, record);
      }
      // cinatra#3745: a failed attempt retires only the identity it stamped
      // (compare-and-delete), never a newer one of a concurrent attempt. A
      // successful load without a stamp now owns the version unpinned, so any
      // older identity is retired and no owner is attributed to that install.
      // A registered default record still has its bootstrap ahead: its stamp
      // waits for that result; a non-default record has no bootstrap.
      const stamped = stampedIdentities.get(record);
      stampedIdentities.delete(record);
      if (!registered) {
        if (stamped) retireAttemptIdentity(record, stamped);
      } else {
        if (!stamped) retireLoadedExtensionIdentity(record.packageName, record.version);
        if (record.isDefault !== false) bootstrapOrder.push({ record, stamped: stamped ?? null });
        else if (stamped) promoteLoadedExtensionIdentity(stamped);
      }
      const sink = pendingSinks.get(record);
      if (!sink) return;
      pendingSinks.delete(record);
      if (registered) sink.commit();
      else sink.abort();
    },
    verifyIntegrity: (rec) => {
      const anchor = anchorByIdentity.get(identityKey(rec.packageName, rec.version));
      // FAIL CLOSED on a miss (cinatra#1040 S4): every record reaching activation
      // carries a resolved per-(name, version) anchor, so a missing lookup means an
      // identity-keying bug — NEVER fall back to verifying against the self-attested
      // in-store sidecar (that would re-verify NEW-source residue against itself).
      if (!anchor) return Promise.resolve(false);
      return verifyMaterializedPackageIntegrity(rec, {
        trustedIntegrity: anchor.integrity,
        trustedContentHash: anchor.contentHash,
      });
    },
  }).finally(() => {
    // ABORT any sink the driver never settled (a defensive throw mid-pass):
    // onRegisterSettled removes every settled sink from pendingSinks, so the
    // leftovers are exactly the never-settled attempts — their retained-but-
    // uncommitted entries must not linger (codex S8 round-0 #5). Settled
    // attempts are untouched (abort is ownership-guarded anyway).
    for (const sink of pendingSinks.values()) sink.abort();
    pendingSinks.clear();
    // cinatra#3745: a stamp the driver never settled stays pending; retire it.
    for (const [record, stamped] of stampedIdentities) {
      retireAttemptIdentity(record as { packageName: string; version?: string | null }, stamped);
    }
    stampedIdentities.clear();
  });

  // engineering#534 S1 — publish the SUCCESSFULLY-ACTIVATED `trusted-signed`
  // set for actor-free, request-time lookup by the widget-auth owner resolver.
  // Gate on the FINAL per-package activation success, NOT the pre-activation
  // `signedTrustedNames` classification alone: a package emits ONE result per
  // phase (register, then bootstrap), so a register-passes/bootstrap-throws
  // activation yields BOTH a `registered` AND a `failed` result. Success ==
  // registered|bootstrapped AND no failure (the exact rule of
  // `summarizeActivation`, replicated inline to avoid a static edge onto that
  // heavy module, which dynamically imports THIS loader). Only a package that
  // truly registered may satisfy a credential-store ownership boundary.
  // `signedTrustedNames` is the trust tier. The marker is PACKAGE-level (the
  // widget-auth owner resolver keys on the name): a package is signed-activated
  // when a signed version of it registered — with side-by-side versions
  // (cinatra#1040 S4) the DEFAULT version is the one that registers global names,
  // and ambiguous identities were already fenced out of `activatable` so they
  // never reach `registered` here. The capability teardown chokepoint clears
  // these markers.
  const failedNames = new Set(
    activationResults.filter((r) => r.status === "failed").map((r) => r.packageName),
  );
  // A package that did not activate takes its secret declaration back.
  for (const { packageName, withdraw } of declarations) {
    const registered = activationResults.some((r) => r.status === "registered" && r.packageName === packageName);
    const refusedBefore = !activatable.some((r) => r.packageName === packageName);
    if (!registered && (refusedBefore || failedNames.has(packageName))) withdraw();
  }
  // cinatra#2762 round-6: the DEFAULT record's OWN bootstrap outcome, which is
  // the one part of that record's outcome the settle hook cannot see. The
  // bootstrap pass runs for DEFAULT records only (a non-default sibling
  // registers and stops), so a `bootstrap-threw` failure is BY CONSTRUCTION the
  // default's own — no other record can put a name in this set.
  const bootstrapFailedNames = new Set(
    activationResults
      .filter((r) => r.status === "failed" && r.reason === "bootstrap-threw")
      .map((r) => r.packageName),
  );
  // cinatra#3745: resolve each registered default's pending identity by ITS OWN
  // bootstrap outcome, never by the package name (two default records of one
  // package can differ). The driver returns the bootstrap results last, one per
  // record of `bootstrapOrder`, in that order; each position must name that
  // record's package and be a bootstrap result, or no stamp of this pass is
  // promoted (fail closed). A bootstrap failure retires the stamp through the
  // same retire path as a register failure; only a fully activated default
  // becomes current.
  const bootstrapResults = activationResults.slice(activationResults.length - bootstrapOrder.length);
  const bootstrapAligned =
    activationResults.length >= bootstrapOrder.length &&
    bootstrapResults.every(
      (r, i) =>
        r.packageName === bootstrapOrder[i]!.record.packageName &&
        (r.status === "bootstrapped" ||
          (r.status === "skipped" && r.reason === "no-bootstrap") ||
          (r.status === "failed" && r.reason === "bootstrap-threw")),
    );
  bootstrapOrder.forEach(({ record, stamped }, i) => {
    if (!stamped) return;
    const outcome = bootstrapResults[i];
    if (bootstrapAligned && outcome && outcome.status !== "failed") promoteLoadedExtensionIdentity(stamped);
    else retireAttemptIdentity(record, stamped);
  });
  bootstrapOrder.length = 0;
  // cinatra#2762: the version of each INSTALL that actually registered, so a
  // request-time surface can tell "the installed version is serving" from "the
  // row is live but the image's copy is what serves". The version comes from
  // `servingVersionByPackage`, captured at the per-record settle hook from the
  // DEFAULT record whose registration succeeded — never from a name-keyed
  // pre-pass lookup, which could attribute another default record's version to
  // this one.
  //
  // Gated on THAT DEFAULT RECORD'S OWN OUTCOME, never on the package-wide
  // `failedNames` (round-6 blocker). The package-wide set is the union of every
  // record's outcome, so a failing NON-DEFAULT sibling suppressed the write for
  // a default that had registered perfectly well — and because the boot path
  // runs no capability teardown, the bundled record from the static pass then
  // stood, and the settings surface accused a healthy install of being
  // "Installed but not in service", greying Activate and Update. The default
  // record is what owns the package's unversioned global names, so it alone
  // decides whether the install is serving; a sibling that never claimed those
  // names cannot make the install's own version untrue. Both halves of that
  // record's outcome are still required, so the half-activated case the
  // package-wide rule was protecting is unchanged:
  //   - REGISTER: `servingVersionByPackage` is set at the per-record settle hook
  //     ONLY for a default record whose own register succeeded, so a default
  //     that failed to register leaves no entry and nothing is written;
  //   - BOOTSTRAP: `bootstrapFailedNames` suppresses a register-passes /
  //     bootstrap-throws default, which must not claim to be serving.
  const servingNames = new Set<string>();
  for (const result of activationResults) {
    if (
      (result.status === "registered" || result.status === "bootstrapped") &&
      !failedNames.has(result.packageName) &&
      signedDefaultNames.has(result.packageName)
    ) {
      markPackageSignedActivated(result.packageName);
    }
    if (
      (result.status === "registered" || result.status === "bootstrapped") &&
      !bootstrapFailedNames.has(result.packageName) &&
      servingVersionByPackage.has(result.packageName)
    ) {
      recordServingImplementation({
        packageName: result.packageName,
        origin: "install",
        version: servingVersionByPackage.get(result.packageName) ?? null,
      });
      servingNames.add(result.packageName);
    }
  }

  // cinatra#5459: the inbound webhooks the serving record's own manifest declares
  // reach the webhook route, read from the install (the store dir this pass
  // verified and activated). The generated map answers the same for a connector
  // present at build.
  if (servingNames.size > 0) {
    for (const packageName of servingNames) {
      // The settled record is the discovered store record (its store dir and the
      // path-derived kind ride on it).
      const record = servingRecordByPackage.get(packageName) as { storeDir?: unknown; kind?: unknown } | undefined;
      if (!record || typeof record.storeDir !== "string") continue;
      try {
        await recordRuntimeInstalledWebhooks({
          packageName,
          kind: typeof record.kind === "string" ? record.kind : null,
          storeDir: record.storeDir,
        });
      } catch (err) {
        console.warn(
          `[runtime-package-loader] the webhooks of ${packageName} were not read (non-fatal): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // POST-activation refresh of the pre-resolved edge maps (cinatra#1392 S8):
  // the pre-activation publish above fed this pass's registers; this refresh
  // picks up anything the pass itself changed. Boot, targeted hot-activation
  // and default re-election all flow through here, so the SYNC substitution
  // tracks planner re-resolutions at the same cadence activation does.
  await refreshPreResolvedEdgeMaps();

  return [...activationResults, ...declarationFailures];
}
