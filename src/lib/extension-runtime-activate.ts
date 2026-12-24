import "server-only";

// Host-side hot-activate / hot-update orchestration (the production caller
// that closes the runtime-installer loop).
//
// The dispatcher (`@cinatra-ai/extensions` registry.install) fires the injected
// `ExtensionActivateHook` after a verdaccio-source NEW install commits. The host
// wires that hook to `runHostExtensionInstallAndActivate` below, which:
//   1. resolves the canonical install row (the verdaccio source + version);
//   2. runs the REAL-integrity install pipeline (`installExtensionFromRegistry`)
//      so the placeholder `dispatcher-install` provenance is REPLACED by the
//      real sha512 SRI + content hash, the package is materialized into the
//      on-disk store, the host-port grant is recorded/auto-approved, the
//      extension migrations run, and the install-op journal is FINALIZED — the
//      transition that makes the trusted anchor resolve the row;
//   3. targeted-activates the package in-process via `loadRuntimePackageExtensions`
//      ({ onlyPackage }) through the SAME shared activation driver the boot
//      loader uses — so the running process picks it up WITHOUT a restart.
//
// HOT-UPDATE (new digest): when a previously-materialized digest already exists
// for the package, the activator fires the (async) capability teardown for the
// old package AND calls `destroyExtensionModule` on the previously-ACTIVE
// digest's module BEFORE re-activating the new digest. RETENTION (cinatra#796):
// superseded digest dirs are NO LONGER hard-deleted here — they are RETAINED on
// disk as prior digests (the loader narrows multi-digest discovery to the
// anchor-bound digest, cinatra#792) so the epic's `current + 2` rollback window
// exists; the explicit maintenance reaper (`extension-store-reaper.ts`)
// enforces the retention cap. A same-digest re-activate is idempotent (the
// in-memory registries replace by id/package).
//
// FAIL-CLOSED PRESERVED: this never bypasses the anchor/loader trust gates. The
// pipeline finalizes the journal LATE, and the loader still refuses any package
// whose trusted anchor does not resolve (non-finalized, placeholder integrity,
// unapproved grant, integrity mismatch). Activation runs ONLY after finalize.
//
// BEST-EFFORT: every step is wrapped so a registry-unreachable / activation
// failure NEVER rolls back the already-committed install (the boot loader is the
// durable path; this is the no-restart convenience on top).

import {
  classifyServerEntryArtifact,
  destroyExtensionModule,
  normalizeServerModule,
  resolveServerEntryPath,
  type ActivationResult,
  type ExtensionModule,
  type PackageStoreRecord,
} from "@cinatra-ai/sdk-extensions";
import type { ExtensionActivateAnchor, ExtensionActivateResult } from "@cinatra-ai/extensions";
import type { InstallPipelineDeps } from "@/lib/extension-install-pipeline";
import type { InstallTrustAnchor } from "@/lib/extension-package-store";
import type { ExtensionCodeOrigin } from "@/lib/extension-trust";
import { bumpActivationGeneration } from "@/lib/extension-activation-generation";

/**
 * Targeted in-process activation for a SINGLE package, after its trusted anchor
 * is resolvable (real provenance recorded + journal finalized + grant approved).
 *
 * Drives the package through the SAME `loadRuntimePackageExtensions` path the
 * boot loader uses, scoped to `onlyPackage`.
 *
 * HOT-UPDATE SAFETY (the order matters): when a superseded digest exists (the
 * UPDATE case), the new digest is PROVEN importable + integrity-verified FIRST —
 * BEFORE the old digest is torn down. A loader returns structured results (it
 * does NOT throw on a bad module), so the previous order (teardown old →
 * activate new) would, for a bad new module, leave the old torn down with
 * nothing to fall back to. Now:
 *   1. (update only) verify the NEW digest imports + integrity-checks; if it does
 *      NOT, RETURN early leaving the old digest fully intact (in-memory + on-disk);
 *   2. teardown the OLD in-memory registrations (superseded dirs are RETAINED on
 *      disk as prior digests, cinatra#796 — the anchor-narrowed loader ignores
 *      them and the maintenance reaper enforces `current + 2`);
 *   3. activate the NEW digest via the shared loader.
 *
 * Returns the loader's `ActivationResult[]` for the package (empty when the
 * anchor refuses it — fail-closed; or a single `skipped`/`failed` result when the
 * new digest fails the pre-verify on an update — old left intact).
 *
 * ROW-BOUND MODE (`opts.expectRowId`, cinatra#2762 round-5 convergence): the
 * resolver this pass uses is WRAPPED so that EVERY anchor it hands out must
 * prove it binds that row. See {@link bindAnchorResolverToRow} — the binding
 * lives on the resolution activation actually consumes, so there is no separate
 * pre-read for the row to change out from under.
 */
export async function activateInstalledPackageInProcess(
  packageName: string,
  orgId: string | null,
  opts: { currentStoreDir?: string; storeRoot?: string; expectRowId?: string | null } = {},
): Promise<ActivationResult[]> {
  const storeRoot =
    opts.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();

  const { makeDefaultInstallAnchorResolver } = await import("@/lib/extension-install-anchor");
  // THE ONE resolver this activation uses — for the pre-verify, for the
  // destroy-ports read, and for the loader's own trust pass. Under a row
  // binding it is wrapped, so the identity check rides on each of those
  // resolutions rather than on a separate guard read beside them.
  const resolveInstallAnchor = opts.expectRowId
    ? bindAnchorResolverToRow(await makeDefaultInstallAnchorResolver(orgId), opts.expectRowId)
    : await makeDefaultInstallAnchorResolver(orgId);

  // Detect a hot-UPDATE: any materialized store dir for this package that is NOT
  // the just-installed current digest. (Empty for a clean NEW install / a SAME-
  // digest re-activate.)
  const superseded = await discoverSupersededStoreDirs(packageName, storeRoot, opts.currentStoreDir);
  const isUpdate = superseded.length > 0;

  // (1) UPDATE pre-verify: prove the NEW digest imports + integrity-verifies
  // against its trusted anchor BEFORE we tear the old one down. If it does not,
  // leave the OLD digest fully intact and return a failure result — a bad new
  // module never strands the package with neither digest live.
  if (isUpdate) {
    const verify = await verifyNewDigestActivatable(packageName, orgId, storeRoot, opts.currentStoreDir, resolveInstallAnchor);
    if (!verify.ok) {
      console.warn(
        `[extension-runtime-activate] hot-update for "${packageName}" ABORTED before teardown — ` +
          `the new digest is not activatable (${verify.reason}); the previous digest is left intact.`,
      );
      return [{ packageName, status: "failed", reason: "register-threw" }];
    }
  }

  // Resolve the package's APPROVED host-port grant once so the OLD module's
  // `destroy(ctx)` runs against a ctx that has the SAME granted ports it
  // registered with. Host-port grants are package+org scoped (NOT
  // digest scoped), so the current anchor's approvedPorts apply to the old digest
  // too. A destroy hook that releases a resource via an approved port (e.g.
  // settings/secrets/jobs) would otherwise hit a NOT-GRANTED fail-loud ctx and its
  // release would silently fail. Best-effort: a refusing anchor → empty ports
  // (the destroy still runs; only ungranted ports fail loud, as in real activation).
  let destroyPorts: readonly import("@cinatra-ai/sdk-extensions").HostPortName[] = [];
  try {
    const anchor = await resolveInstallAnchor(packageName);
    destroyPorts = (anchor?.approvedPorts ?? []) as readonly import("@cinatra-ai/sdk-extensions").HostPortName[];
  } catch (err) {
    // BEST-EFFORT ONLY WHEN NOTHING WAS PROMISED. Under a row binding the
    // caller asked us to prove which row we are activating, so an anchor we
    // cannot read — or one that refuses the binding — is a FAILURE of that
    // promise, never a shrug that lets the pass continue unbound
    // (cinatra#2762 round-5 convergence).
    if (opts.expectRowId) throw err;
    destroyPorts = [];
  }

  // (2) Teardown: drop in-memory state from a previous activation of this
  // package (idempotent capability teardown) so a re-activate replaces rather
  // than stacks. RETENTION (cinatra#796): superseded dirs are RETAINED on disk
  // (the anchor-narrowed loader ignores them; the maintenance reaper enforces
  // `current + 2`), and no prior MODULE is destroyed here — this function is
  // the pipeline's FRESH-install / same-digest re-activate path (real
  // superseding updates route through `hotUpdateWithDurableRollback`, which
  // destroys exactly the previously-active digest's module), so any dirs found
  // here are non-live retained priors whose code must not be re-imported.
  await teardownSupersededDigests(packageName, storeRoot, opts.currentStoreDir, superseded, destroyPorts, {
    destroyModules: false,
  });

  // (3) Activate the NEW digest through the SAME shared loader the boot path uses.
  const { loadRuntimePackageExtensions } = await import("@/lib/runtime-package-loader");
  const results = await loadRuntimePackageExtensions(storeRoot, {
    onlyPackage: packageName,
    resolveInstallAnchor,
  });

  // Self-MCP invalidation via the CONTROL-PLANE GENERATION (#310): the host's
  // self-primitive handler map is memoised per process and was built BEFORE this
  // package registered its primitives. Bump the generation AFTER the activation
  // pass so the generation-keyed cache rebuilds on the next
  // `ctx.mcp.callPrimitive` and picks up the newly-registered primitives. The bump
  // is the first-class invalidation key (replacing the prior ad-hoc
  // `__resetHostSelfPrimitiveHandlers()`); it is synchronous + also records the
  // transition for operator observability. `activate` covers both a fresh install
  // and a re-activate / restore (targeted activation is not always a fresh install).
  bumpActivationGeneration("activate", packageName);

  return results;
}

/**
 * cinatra#6790: the origin the trusted anchor proves for the tree it names, or
 * null. The caller checks that this tree is the one that was imported. Never
 * throws: what cannot be judged proves nothing.
 */
async function provenCodeOrigin(
  packageName: string,
  anchor: InstallTrustAnchor | null,
): Promise<ExtensionCodeOrigin | null> {
  if (!anchor) return null;
  try {
    const { classifyInstallAnchor } = await import("@/lib/runtime-package-loader");
    return classifyInstallAnchor(packageName, anchor, true).origin ?? null;
  } catch {
    return null;
  }
}

/**
 * Import a stored module for a teardown, with the origin its context states, or
 * null (cinatra#6790). Its bytes are verified against the anchor BEFORE the
 * import; when they do not verify, nothing is imported and the destroy hook does
 * not run: importing executes the package's code, and Node would keep that module
 * for a later activation of the same folder. A superseded version is one the
 * anchor in force does not name, so it always ends here.
 */
async function importVerifiedForTeardown(
  rec: PackageStoreRecord,
  anchor: InstallTrustAnchor | null,
): Promise<{ mod: ExtensionModule; codeOrigin: ExtensionCodeOrigin | null } | null> {
  const { verifyMaterializedPackageIntegrity, loadedTreeIs } = await import("@/lib/extension-package-store");
  const verified =
    anchor !== null &&
    (await verifyMaterializedPackageIntegrity(rec, {
      trustedIntegrity: anchor.integrity,
      trustedContentHash: anchor.contentHash,
    }));
  if (!verified) {
    console.info(
      '[extension-runtime-activate] "%s": the stored version at %s does not verify against the install record in force; it is not imported and its destroy hook does not run',
      rec.packageName,
      rec.storeDir,
    );
    return null;
  }
  const mod = await importStoreModule(rec);
  if (!mod) return null;
  const codeOrigin = (await loadedTreeIs(rec.storeDir, anchor.contentHash))
    ? await provenCodeOrigin(rec.packageName, anchor)
    : null;
  return { mod, codeOrigin };
}

/**
 * Pre-verify the NEW digest (the just-installed `currentStoreDir`) is safe to
 * activate BEFORE tearing the old digest down: its trusted anchor must resolve,
 * its materialized integrity must verify against THAT anchor, and its server
 * module must import (realpath-bound) + expose a `register` entry. Best-effort +
 * never throws — any failure → `{ ok:false, reason }` (old left intact).
 */
async function verifyNewDigestActivatable(
  packageName: string,
  orgId: string | null,
  storeRoot: string,
  currentStoreDir: string | undefined,
  resolveInstallAnchor: (pkg: string) => Promise<import("@/lib/extension-package-store").InstallTrustAnchor | null>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const anchor = await resolveInstallAnchor(packageName);
  if (!anchor) return { ok: false, reason: "no-trusted-anchor" };
  // The new digest must also be TRUSTED (grant approved) — a finalized-but-
  // unapproved row resolves an anchor with trustDecision:false; activating it
  // would tear the old digest down for a package that cannot register with its
  // requested ports. Refuse before teardown.
  if (!anchor.trustDecision) return { ok: false, reason: "anchor-not-trusted" };
  return verifyDigestImportsAndRegisters(packageName, storeRoot, currentStoreDir, {
    integrity: anchor.integrity,
    contentHash: anchor.contentHash,
    approvedPorts: anchor.approvedPorts ?? [],
    codeOrigin: await provenCodeOrigin(packageName, anchor),
  });
}

/**
 * The shared "prove a materialized digest activates" check, parameterized by the
 * trusted integrity/contentHash + approved ports DIRECTLY (not via the persisted
 * anchor). Exported so the install PIPELINE can prove a NEW update digest
 * registers BEFORE it records provenance / finalizes the journal:
 * the persisted-anchor variant (`verifyNewDigestActivatable`) cannot run
 * pre-finalize because the anchor refuses a non-finalized row, so the pre-finalize
 * caller supplies the in-flight integrity/contentHash + just-approved ports here.
 *
 * Discovers the target store record (the `currentStoreDir` record, or the sole
 * record for the package), integrity-verifies it against the supplied trusted
 * values, imports it (realpath-bound) + confirms a server entry, then PROVES
 * `register(ctx)` SUCCEEDS against an inert PROBE host ctx (no live registry
 * mutation; ungranted ports still fail loud). Never throws — any failure →
 * `{ ok:false, reason }`.
 */
export async function verifyDigestImportsAndRegisters(
  packageName: string,
  storeRoot: string,
  currentStoreDir: string | undefined,
  trusted: {
    integrity: string;
    contentHash: string;
    approvedPorts: readonly string[];
    /** cinatra#6790: the origin proven for these bytes; absent = none (not first-party). */
    codeOrigin?: ExtensionCodeOrigin | null;
  },
  opts: {
    /**
     * cinatra#793: when true, a NEW digest whose manifest declares NO
     * `cinatra.serverEntry` (a metadata-only payload — agent/skill/artifact)
     * PASSES after the integrity re-verify WITHOUT the import/register probe:
     * there is nothing to import, and probing would always refuse
     * `no-server-entry`, wrongly failing every metadata-only update. A
     * declared-but-invalid exports target still refuses (fail-closed parity
     * with the loader). Default false — the strict connector semantics.
     */
    metadataOnlyOk?: boolean;
  } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const { resolveServerEntry } = await import("@cinatra-ai/sdk-extensions");
    const { discoverStoreRecordsV2 } = await import("@/lib/extension-store-io");
    const all = await discoverStoreRecordsV2(storeRoot, await makeRealFs());
    // Target the new digest precisely: the currentStoreDir record (or, if not
    // supplied, the sole record for the package).
    const candidates = all.filter((r) => r.packageName === packageName);
    const rec = currentStoreDir
      ? candidates.find((r) => r.storeDir === currentStoreDir)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!rec) return { ok: false, reason: "new-digest-record-not-found" };

    const { verifyMaterializedPackageIntegrity } = await import("@/lib/extension-package-store");
    const integrityOk = await verifyMaterializedPackageIntegrity(rec, {
      trustedIntegrity: trusted.integrity,
      trustedContentHash: trusted.contentHash,
    });
    if (!integrityOk) return { ok: false, reason: "integrity-mismatch" };

    // Metadata-only skip (cinatra#793): no declared serverEntry → nothing to
    // import/register; the integrity re-verify above is the whole gate.
    if (opts.metadataOnlyOk && !rec.invalidExportsTargetDeclared && resolveServerEntryPath(rec) === null) {
      return { ok: true };
    }

    // Import the module (realpath-bound) and confirm it exposes a server entry.
    // Importing only runs the module's top-level code (NOT `register(ctx)`).
    const mod = await importStoreModule(rec);
    if (!mod) return { ok: false, reason: "import-failed" };
    const server = resolveServerEntry(mod);
    if (!server) return { ok: false, reason: "no-server-entry" };

    // PROVE `register(ctx)` SUCCEEDS before tearing the old digest down — the
    // core invariant. A server-entry check alone does NOT prove activation: a
    // module can import + expose `register` yet throw inside it (a missing config,
    // a bad object-type descriptor, an ungranted host-port access). Run it against
    // a PROBE host ctx (inert register-channel sinks → NO live registry mutation;
    // every other port is the REAL grant-gated impl, so an ungranted access fails
    // loud exactly as in real activation). If `register` throws, ABORT the update
    // (the old digest is still fully intact — never torn down). Granted ports come
    // from the new digest's approved grant.
    try {
      const { createExtensionProbeHostContext } = await import("@/lib/extension-host-context");
      // cinatra#6790: the origin is the caller's proof about the verified tree; it
      // stands only when that tree is what this process has loaded.
      const { loadedTreeIs } = await import("@/lib/extension-package-store");
      const isProvenTree = await loadedTreeIs(rec.storeDir, trusted.contentHash);
      // Thread the new digest's manifest-declared env-override input through
      // (cinatra#982) — the probe must see the SAME settings/secrets behavior
      // the real activation would, so a register() that reads an env-backed
      // config value doesn't falsely fail this pre-verify (codex round-0
      // finding: omitting this here diverges from the real activation path in
      // runtime-package-loader.ts, which does pass it).
      const { ctx } = createExtensionProbeHostContext(
        packageName,
        trusted.approvedPorts as import("@cinatra-ai/sdk-extensions").HostPortName[],
        { envOverrides: rec.envOverrides },
        { codeOrigin: isProvenTree ? (trusted.codeOrigin ?? null) : null },
      );
      await server.register(ctx);
    } catch (err) {
      return {
        ok: false,
        reason: `register-threw:${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `verify-threw:${err instanceof Error ? err.message : String(err)}` };
  }
}

// ---------------------------------------------------------------------------
// ATOMIC HOT-UPDATE WITH DURABLE-ROLLBACK-FIRST
//
// The pre-finalize probe can NEVER perfectly predict the live `register(ctx)`
// (it runs in a different process region — no jobs/notifications context, no
// peer capabilities, a fresh module-eval cache), so it is NOT the safety
// boundary. The boundary is this: an UPDATE guarantees the OLD version survives
// ANY bad new digest by being POST-COMMIT-ROLLBACKABLE.
//
// `hotUpdateWithDurableRollback` runs AFTER the pipeline has committed the NEW
// install (provenance + finalized journal + grant) and is the production caller
// for a superseding UPDATE. Order:
//   (a) QUARANTINE the OLD digest store dir (move it OUT of the discovery walk —
//       robust even for a digest-UNBOUND legacy anchor, where multi-digest
//       discovery is refused as ambiguous — while staying RECOVERABLE on disk);
//   (b) ACTIVATE the NEW digest in-process via the shared loader;
//   (c) NEW activates → RETIRE the quarantined OLD dir back into the store as a
//       RETAINED prior digest (cinatra#796 — the `current + 2` rollback window;
//       the maintenance reaper enforces the cap) → { activated:true };
//   (d) NEW FAILS → DURABLE ROLLBACK in order:
//         (i)   restore the OLD durable anchor (pipeline callback: re-record the
//               OLD provenance/source + re-finalize the OLD journal op + re-approve
//               the OLD host-port grant);
//         (ii)  tear down any PARTIAL new in-process registrations (capability
//               teardown for the package + destroy the new module if it loaded);
//         (iii) restore the OLD store dir from quarantine;
//         (iv)  best-effort re-activate the OLD digest in-process (now resolving the
//               restored OLD anchor);
//         (v)   return { activated:false, rolledBack:true, reason } — even if (iv)
//               fails, the DURABLE state points to OLD (recoverable at next boot),
//               never lost, never reported as success.
// ---------------------------------------------------------------------------

/**
 * The outcome of the OLD-durable-anchor restore (provenance + journal + grant).
 * `complete:true` ⇒ EVERY durable restore step that was applicable succeeded — the
 * OLD install is fully re-pinned (clean rollback). `complete:false` ⇒ at least one
 * step FAILED — the durable state is only PARTIALLY restored, so the caller MUST
 * NOT claim a clean rollback (it surfaces a manual-recovery signal instead). The
 * closure never throws; it records each step's success and returns this verdict.
 */
export type DurableRestoreOutcome = {
  complete: boolean;
  /** Names the failed restore step(s) when `complete` is false (truthful signal). */
  reason?: string;
};

export type HotUpdateRollbackDeps = {
  /**
   * Restore the OLD durable anchor (the pipeline owns these writers): re-record
   * the OLD provenance/source, re-`begin`+`finalize` the OLD install-op journal,
   * and re-approve the OLD host-port grant. Best-effort + must not throw (the
   * caller logs and proceeds). After this runs, a fresh `resolveInstallAnchor`
   * resolves the OLD install. Returns a `DurableRestoreOutcome` so the caller can
   * tell a CLEAN rollback (every step OK) from a PARTIAL one (≥1 step failed).
   */
  restoreDurableAnchor: () => Promise<DurableRestoreOutcome>;
  /**
   * Delete the failed NEW store dir. The pipeline owns the rule: the dir is kept
   * when another installation may use it (cinatra#6094).
   */
  discardNewStoreDir: () => Promise<void>;
};

export type HotUpdateActivateResult = {
  activated: boolean;
  /** True when the NEW digest failed live activation and OLD was durably restored. */
  rolledBack?: boolean;
  /**
   * When `rolledBack` is true: whether EVERY durable restore step succeeded. A
   * CLEAN rollback (the calm "previous version retained" path) requires `true`. A
   * `false` here means the durable state is only PARTIALLY restored — the caller
   * surfaces a LOUD manual-recovery signal, NOT a calm success. Undefined when not
   * a rollback.
   */
  rollbackComplete?: boolean;
  reason?: string;
};

/**
 * Atomic hot-UPDATE activation with durable-rollback-first. The
 * caller (pipeline) has ALREADY committed the new install durably; this picks it
 * up in-process and — if the live activation fails for ANY reason the probe
 * could not predict — durably rolls the anchor back to the OLD version.
 *
 * Returns `{ activated:true }` on success; `{ activated:false, rolledBack:true,
 * reason }` when the new digest could not activate and OLD was restored.
 */
export async function hotUpdateWithDurableRollback(
  packageName: string,
  orgId: string | null,
  newStoreDir: string,
  rollbackDeps: HotUpdateRollbackDeps,
  opts: {
    storeRoot?: string;
    /**
     * The previously-ACTIVE digest (cinatra#796: the pipeline passes
     * `priorSource.activeDigest ?? priorOp.digest`). When set, the OLD-module
     * destroy targets ONLY this digest's record — with retention the store
     * legitimately holds older retained priors whose modules were already
     * destroyed by earlier updates and must not be re-imported/re-destroyed.
     * Absent/null → legacy destroy-all fallback.
     */
    priorDigest?: string | null;
  } = {},
): Promise<HotUpdateActivateResult> {
  const storeRoot =
    opts.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();

  const { makeDefaultInstallAnchorResolver } = await import("@/lib/extension-install-anchor");

  // The superseded OLD digest dir(s) — everything for this package that is NOT the
  // just-installed new digest. (Empty ⇒ no UPDATE; the caller routes those elsewhere.)
  const superseded = await discoverSupersededStoreDirs(packageName, storeRoot, newStoreDir);
  if (superseded.length === 0) {
    // Not actually an update on disk — fall back to a plain activation of the new
    // digest (no quarantine/rollback path).
    const resolver = await makeDefaultInstallAnchorResolver(orgId);
    const results = await loadOnlyPackage(storeRoot, packageName, resolver);
    const verdict = summarizeActivation(results, packageName);
    // Control-plane generation (#310): this fallback is a plain in-process
    // activation that mutated the live registries, so bump just like the main
    // `activateInstalledPackageInProcess` path so the generation-keyed self-MCP
    // cache rebuilds and the newly-registered primitives become visible on the next
    // call. Guarded on the SUCCESS verdict — a non-activated verdict (anchor-refused,
    // failed-only, or a register-then-bootstrap-throw that summarizeActivation()
    // treats as not-activated) does NOT leave a clean live surface, so a bump there
    // would be spurious / would point the cache at a half-state.
    if (verdict.activated) {
      bumpActivationGeneration("activate", packageName);
    }
    return verdict;
  }

  // Resolve the package's APPROVED ports once so the OLD module's destroy(ctx) and
  // the partial-NEW teardown run against a ctx with the same granted ports the
  // package registered with. The anchor at this point resolves the NEW
  // (committed) install; its grant is package+org scoped (not digest scoped), so it
  // applies to the old digest too.
  const newResolver = await makeDefaultInstallAnchorResolver(orgId);
  let grantedPorts: readonly import("@cinatra-ai/sdk-extensions").HostPortName[] = [];
  let newAnchor: InstallTrustAnchor | null = null;
  try {
    const anchor = await newResolver(packageName);
    newAnchor = anchor;
    grantedPorts = (anchor?.approvedPorts ?? []) as readonly import("@cinatra-ai/sdk-extensions").HostPortName[];
  } catch {
    grantedPorts = [];
  }

  // (a) QUARANTINE the OLD digest dir(s) — move them OUT of the discovery walk
  // (robust even for a digest-UNBOUND legacy anchor, where multi-digest
  // discovery would be refused as ambiguous) while keeping them recoverable.
  // We capture the (originalDir → quarantineDir) map for restore/retire. ALSO
  // tear down the OLD in-memory registrations + destroy the previously-ACTIVE
  // digest's module FIRST so the in-memory registries hold a single package's
  // registrations after the new digest activates (retained older priors were
  // already destroyed by earlier updates — targeted via `priorDigest`).
  await teardownSupersededDigests(
    packageName,
    storeRoot,
    newStoreDir,
    superseded,
    grantedPorts,
    { quarantine: true, priorDigest: opts.priorDigest, anchor: newAnchor },
  );
  const quarantined = await readQuarantineManifest(storeRoot, packageName);

  // (b) ACTIVATE the NEW digest in-process through the shared loader.
  let results: ActivationResult[];
  try {
    results = await loadOnlyPackage(storeRoot, packageName, newResolver);
  } catch (err) {
    results = [{ packageName, status: "failed", reason: "register-threw", error: err }];
  }
  // SUCCESS DETERMINATION: the new digest counts as activated ONLY when its
  // activation has at least one `registered`/`bootstrapped` result AND NO `failed`
  // result for the package — i.e. BOTH register AND bootstrap passed. A loader
  // returns one result per phase: a package can `register` (one result) yet still
  // `failed` during bootstrap (a second result, e.g. `failed:bootstrap-threw`). If
  // ANY result for the package is `failed`, the new digest is NOT a clean success →
  // do NOT GC the quarantined OLD digest, do NOT report `activated:true` → proceed
  // to the durable rollback path so the previous version is restored.
  const pkgResults = results.filter((r) => r.packageName === packageName);
  const hasRegistered = pkgResults.some(
    (r) => r.status === "registered" || r.status === "bootstrapped",
  );
  const hasFailed = pkgResults.some((r) => r.status === "failed");
  const activated = hasRegistered && !hasFailed;

  if (activated) {
    // (c) SUCCESS — the NEW digest already mutated the live registries above, so
    // bump the control-plane generation NOW (before the retire await) to close
    // the staleness window: a concurrent self-MCP call during the disk move must
    // observe the new generation and rebuild against the NEW digest's primitives
    // (replaces the prior ad-hoc reset). RETENTION-AWARE RETIRE (cinatra#796):
    // the quarantined OLD dir(s) are moved BACK into the store as retained
    // prior digests — NOT hard-deleted — so the epic's `current + 2` rollback
    // window exists; the maintenance reaper enforces the retention cap. The
    // anchor-narrowed loader (cinatra#792) ignores retained non-anchor digests.
    bumpActivationGeneration("hot-update", packageName);
    await retireQuarantinedToStore(quarantined);
    return { activated: true };
  }

  // (d) FAILURE — DURABLE ROLLBACK to OLD. Prefer the `failed` result for the
  // reason (a register-then-bootstrap-throw produces both a `registered` and a
  // `failed` result; the `failed` one carries the actionable reason), falling back
  // to the first result, then `anchor-refused` when the loader returned none.
  const refusal = pkgResults.find((r) => r.status === "failed") ?? pkgResults[0];
  const failReason = refusal ? `${refusal.status}${refusal.reason ? `:${refusal.reason}` : ""}` : "anchor-refused";

  // (d-i) restore the OLD durable anchor (pipeline owns the writers). Capture the
  // completeness verdict: a PARTIAL restore (≥1 step failed) must NOT be reported
  // as a clean rollback — the caller surfaces a manual-recovery signal instead.
  let restoreComplete = true;
  let restoreFailReason: string | undefined;
  try {
    const outcome = await rollbackDeps.restoreDurableAnchor();
    restoreComplete = outcome.complete;
    restoreFailReason = outcome.reason;
  } catch (err) {
    // The closure is best-effort and should not throw; if it does, the durable
    // restore is at best partial — NOT a clean rollback.
    restoreComplete = false;
    restoreFailReason = `restore-threw:${err instanceof Error ? err.message : String(err)}`;
    console.error(
      `[extension-runtime-activate] durable anchor restore FAILED during hot-update rollback for "${packageName}" (disk restore + re-activate still proceed, but the rollback is NOT clean):`,
      err instanceof Error ? err.message : err,
    );
  }

  // (d-ii) tear down any PARTIAL new in-process registrations (capability teardown
  // for the package + destroy the new module if it loaded). The new digest may have
  // registered SOME capabilities before failing; clear them so the re-activated OLD
  // digest is the sole live registration.
  await teardownPartialNewRegistration(packageName, storeRoot, newStoreDir, grantedPorts, newAnchor);

  // (d-iii) restore the OLD store dir(s) from quarantine AND discard the failed NEW
  // digest dir this attempt placed: beside the OLD one it would confuse the run
  // environment and take a place in the reaper's retention window. A NEW dir that
  // another installation may use is KEPT (cinatra#6094). The loader still does not
  // load it here: the durable anchor points to OLD again, and the loader picks only
  // the anchor's digest (a legacy anchor without a digest is refused while two
  // dirs exist, as at every boot).
  try {
    await rollbackDeps.discardNewStoreDir();
  } catch (err) {
    console.warn(
      `[extension-runtime-activate] could not GC failed NEW store dir "${newStoreDir}" during rollback (non-fatal):`,
      err instanceof Error ? err.message : err,
    );
  }
  // Fold the on-disk store restore into the rollback completeness verdict: if the
  // OLD digest's store dir could not be restored from quarantine, the rollback is
  // NOT clean (the old version may be undiscoverable on disk) → the caller surfaces
  // the loud manual-recovery signal, not the calm "previous version retained" path.
  const storeRestore = await restoreQuarantined(quarantined);
  if (!storeRestore.ok) {
    restoreComplete = false;
    restoreFailReason = `${restoreFailReason ? `${restoreFailReason}; ` : ""}store-restore-failed:${storeRestore.failed.join(",")}`;
  }

  // (d-iv) best-effort re-activate the OLD digest (now resolving the restored OLD
  // anchor). A fresh resolver reads the durable state restoreDurableAnchor() just
  // re-pinned to OLD.
  try {
    const oldResolver = await makeDefaultInstallAnchorResolver(orgId);
    // Defensive: a stale partial-new registration could still be in memory; fire the
    // (idempotent) capability teardown once more so the OLD re-activation replaces it.
    await loadOnlyPackage(storeRoot, packageName, oldResolver, { teardownFirst: true });
  } catch (err) {
    // (d-v) even an OLD re-activation failure does NOT change the verdict: the
    // DURABLE state points to OLD (recoverable at next boot), never reported as success.
    console.error(
      `[extension-runtime-activate] OLD re-activation FAILED during hot-update rollback for "${packageName}" — the durable state is restored to OLD (recoverable on next boot):`,
      err instanceof Error ? err.message : err,
    );
  }
  // Bump the control-plane generation so the generation-keyed self-MCP cache
  // rebuilds against the RESTORED OLD digest's primitives (the live registry set
  // changed twice — partial-new teardown then old re-activation). Replaces the
  // prior ad-hoc reset.
  bumpActivationGeneration("rollback", packageName);
  // Report the rollback's durable completeness truthfully: a clean rollback ONLY
  // when EVERY durable restore step succeeded. A partial restore appends the
  // failed-step reason so the caller can surface the manual-recovery signal.
  return {
    activated: false,
    rolledBack: true,
    rollbackComplete: restoreComplete,
    reason: restoreComplete ? failReason : `${failReason} (durable rollback INCOMPLETE: ${restoreFailReason ?? "unknown"})`,
  };
}

/** Activate a single package through the shared loader, optionally firing the
 *  (idempotent) capability teardown first (used by the OLD re-activation path). */
async function loadOnlyPackage(
  storeRoot: string,
  packageName: string,
  resolveInstallAnchor: (pkg: string) => Promise<import("@/lib/extension-package-store").InstallTrustAnchor | null>,
  opts: { teardownFirst?: boolean } = {},
): Promise<ActivationResult[]> {
  if (opts.teardownFirst) {
    try {
      const { fireExtensionCapabilityTeardown } = await import("@cinatra-ai/extensions");
      await fireExtensionCapabilityTeardown(packageName);
    } catch {
      /* best-effort */
    }
  }
  const { loadRuntimePackageExtensions } = await import("@/lib/runtime-package-loader");
  return loadRuntimePackageExtensions(storeRoot, { onlyPackage: packageName, resolveInstallAnchor });
}

// Canonical activation-result → {activated, reason} verdict, shared by the
// no-supersede early-out, the hot-update path, AND the pipeline's fresh-install
// activateInProcess (so the success rule can never drift between paths again).
export function summarizeActivation(results: ActivationResult[], packageName: string): HotUpdateActivateResult {
  const pkgResults = results.filter((r) => r.packageName === packageName);
  const hasRegistered = pkgResults.some((r) => r.status === "registered" || r.status === "bootstrapped");
  // A package emits ONE result per phase (register, then bootstrap), so a
  // register-passes/bootstrap-throws activation yields BOTH a "registered" AND a
  // "failed" result — success requires a registration AND no failure (else a
  // bootstrap failure would falsely report activated:true).
  const hasFailed = pkgResults.some((r) => r.status === "failed");
  if (hasRegistered && !hasFailed) return { activated: true };
  // Prefer the actionable failed result for the surfaced reason, not the earlier "registered".
  const refusal = pkgResults.find((r) => r.status === "failed") ?? pkgResults[0];
  return {
    activated: false,
    reason: refusal ? `${refusal.status}${refusal.reason ? `:${refusal.reason}` : ""}` : "anchor-refused",
  };
}

/**
 * ACTIVATION-ONLY re-activation of a row that is ALREADY installed — the
 * operator's "Retry activation" (cinatra#2762 item 2).
 *
 * WHY IT IS NOT `runHostExtensionInstallAndActivate`. That function is the
 * dispatcher's INSTALL hook: it re-resolves a canonical row from the package
 * name, then drives `installExtensionFromRegistry` — the full real-integrity
 * pipeline. Retry used it, which made "retry activation" mean three things it
 * must not mean:
 *   - it NEEDED THE REGISTRY. An operator whose marketplace host is unreachable
 *     could not retry an install whose bytes were already materialized and whose
 *     journal was already finalized — the exact situation retry exists for;
 *   - it re-resolved the row instead of using the one the lifecycle resolver had
 *     just addressed, so retry could act on a different row than the operator
 *     saw and than the standing check had passed;
 *   - it re-ran a pipeline whose steps are only meaningful for an install.
 *
 * This is the seam boot reconciliation already uses to recover the same class of
 * row: the shared loader, anchor-narrowed, scoped to one package. The bytes are
 * already there; only the registration is missing.
 *
 * IT IS NOT SAFE ON ITS OWN, and does not pretend to be. The loader path fires
 * an idempotent capability teardown before it activates (a re-activate must
 * replace, not stack), so a retry whose activation then fails can leave NOTHING
 * serving the package — which is the #2762 state itself. The caller MUST restore
 * the bundled implementation on `activated:false`; `retryExtensionActivationFormAction`
 * does, and is pinned on it.
 *
 * Never throws — a refusal is a verdict, not an exception.
 */
export async function activateInstalledRowInProcess(input: {
  packageName: string;
  /** The RESOLVED row's org, never the actor's. */
  orgId: string | null;
  /**
   * The RESOLVED row's id (cinatra#2762 round 5 hardening).
   *
   * Activation binds its trust anchor from `(packageName, orgId)`, and for an
   * org-NULL row that means platform-global selection
   * (`pickSingleLiveRowAcrossOrgs`) — a SECOND resolution, from a coarser key
   * than the one the lifecycle resolver used. The two agree on every row set
   * seen so far, but "retry activation" carrying only the org threw the row
   * identity away, so a divergence would activate a row other than the one the
   * operator addressed and the standing gate passed.
   *
   * When supplied, the resolution activation ITSELF uses is bound to this row:
   * every anchor that pass consumes must report this `installId` or the
   * activation refuses. See {@link bindAnchorResolverToRow} for the two edge
   * cases and why each is a refusal. Absent ⇒ the pre-existing unchecked
   * behaviour, for callers that never resolved a row.
   */
  expectRowId?: string | null;
}): Promise<HotUpdateActivateResult> {
  try {
    // ONE resolution, checked where it is consumed — cinatra#2762 round-5
    // convergence. This used to be a separate best-effort pre-read
    // (`findAnchorRowDrift`) followed by an INDEPENDENT re-resolution inside
    // the activation: two reads, so the row could change between them, and the
    // pre-read returned "no drift" on the two cases it could not decide (an
    // identity-less anchor, a throwing read) — so a bound retry could reach
    // activation having proved nothing. The binding now rides on the
    // activation's own resolver instead.
    const results = await activateInstalledPackageInProcess(input.packageName, input.orgId, {
      expectRowId: input.expectRowId ?? null,
    });
    return summarizeActivation(results, input.packageName);
  } catch (err) {
    return { activated: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Wrap an install-anchor resolver so every anchor it returns must PROVE it binds
 * `expectRowId` (cinatra#2762 round-5 convergence).
 *
 * Activation re-derives its trust anchor from `(packageName, orgId)`, and for an
 * org-NULL row that is platform-global selection
 * (`pickSingleLiveRowAcrossOrgs`) — a coarser key than the one the lifecycle
 * resolver used to pick the row and pass the standing gate. Binding the ROW
 * identity to the resolver is what makes "retry THIS row" mean it: the check
 * runs on the resolution the pass consumes, so nothing can change in between.
 *
 * The two edge cases, decided deliberately:
 *
 *   - THE ANCHOR CANNOT PROVE IDENTITY (no `installId`) ⇒ REFUSE. The previous
 *     guard let this through as "cannot contradict anything". But the caller
 *     asked for a binding, and an unprovable binding is a refusal, not a pass —
 *     otherwise `expectRowId` degrades to a hint exactly when it would matter.
 *     Every anchor the shipped resolver produces carries `installId` (it is set
 *     from the resolved row's `id`), so this refuses nothing the product
 *     produces today; it refuses a resolver that stopped reporting identity.
 *   - THE ANCHOR READ THROWS ⇒ propagate, i.e. the activation FAILS. The
 *     previous guard swallowed it as "no drift" and activated unbound. A read
 *     we could not complete is an identity we did not prove.
 *
 * A NULL anchor (the resolver's own fail-closed refusal: no live row, ambiguous
 * multi-org, unfinalized journal) is passed through UNCHANGED — the loader
 * refuses it on its own and reports the specific reason, which is strictly more
 * useful than overwriting it with a binding message.
 */
function bindAnchorResolverToRow(
  resolve: (pkg: string) => Promise<import("@/lib/extension-package-store").InstallTrustAnchor | null>,
  expectRowId: string,
): (pkg: string) => Promise<import("@/lib/extension-package-store").InstallTrustAnchor | null> {
  return async (packageName: string) => {
    const anchor = await resolve(packageName);
    if (!anchor) return null;
    const boundRowId = anchor.installId ?? null;
    if (boundRowId === null) {
      throw new Error(
        `row-drift: the activation anchor for "${packageName}" reports no install row, so it ` +
          `cannot prove it binds the addressed row — refusing rather than activating unbound`,
      );
    }
    if (boundRowId !== expectRowId) {
      throw new Error(
        `row-drift: the addressed install row is no longer the one activation would bind ` +
          `(the activation anchor for "${packageName}" resolves a different row)`,
      );
    }
    return anchor;
  };
}

/** Tear down the PARTIAL new registration after a failed new activation: fire the
 *  in-memory capability teardown for the package + destroy the new module if it
 *  loaded (so a half-registered new digest releases what it acquired). */
async function teardownPartialNewRegistration(
  packageName: string,
  storeRoot: string,
  newStoreDir: string,
  grantedPorts: readonly import("@cinatra-ai/sdk-extensions").HostPortName[],
  anchor: InstallTrustAnchor | null,
): Promise<void> {
  try {
    const { fireExtensionCapabilityTeardown } = await import("@cinatra-ai/extensions");
    await fireExtensionCapabilityTeardown(packageName);
  } catch (err) {
    console.warn(
      `[extension-runtime-activate] partial-new capability teardown threw for "${packageName}" (non-fatal):`,
      err instanceof Error ? err.message : err,
    );
  }
  // Destroy the new module if it loaded — best-effort.
  try {
    const { discoverStoreRecordsV2 } = await import("@/lib/extension-store-io");
    const all = await discoverStoreRecordsV2(storeRoot, await makeRealFs());
    const rec = all.find((r) => r.packageName === packageName && r.storeDir === newStoreDir);
    if (rec) {
      const loaded = await importVerifiedForTeardown(rec, anchor);
      if (loaded) {
        const { mod, codeOrigin } = loaded;
        const { createExtensionHostContext } = await import("@/lib/extension-host-context");
        // cinatra#982: thread the manifest-declared env-override input through
        // so a destroy() hook reading settings/secrets sees the same
        // env-first-else-DB precedence real activation would.
        // cinatra#4894: the store record's own `cinatra.consumes` reading.
        const { consumesDeclarationOfStoreRecord } = await import("@/lib/extension-declared-consumes");
        const ctx = createExtensionHostContext(
          rec.packageName,
          grantedPorts,
          { envOverrides: rec.envOverrides },
          {
            consumesDeclaration: consumesDeclarationOfStoreRecord(rec),
            codeOrigin,
          },
        );
        await destroyExtensionModule(mod, ctx);
      }
    }
  } catch (err) {
    console.warn(
      `[extension-runtime-activate] could not destroy partial-new "${packageName}" module (non-fatal):`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ---------------------------------------------------------------------------
// Quarantine: a recoverable, discovery-invisible relocation of an OLD digest.
//
// The store layout is `<root>/<pkg@ver>/<digest>/package.json`. Discovery walks
// only depth 1 (`<root>/<entry>/package.json`) and depth 2
// (`<root>/<entry>/<sub>/package.json`). We move the OLD digest dir to
// `<root>/<kind>/<slug>/.cinatra-quarantine/<digest>/`, whose package.json sits at
// depth 3 — INVISIBLE to discovery (so the duplicate-name gate is satisfied) yet
// recoverable by an in-place rename back. A `.json` manifest at
// `<root>/<kind>/<slug>/.cinatra-quarantine/manifest.json` records the moves so a
// fresh process can find + restore (or GC) them. Same-filesystem rename = atomic.
// ---------------------------------------------------------------------------

const QUARANTINE_DIRNAME = ".cinatra-quarantine";

type QuarantineEntry = { originalDir: string; quarantineDir: string };

/** Move an OLD digest store dir into the package's quarantine subtree. Returns the
 *  quarantine dir, or null on failure (best-effort — a failed quarantine leaves the
 *  old dir in place; the new-digest activation will then fail the duplicate-name
 *  gate and rollback restores OLD, the SAFE direction). */
async function quarantineStoreDir(storeDir: string): Promise<string | null> {
  try {
    const path = await import("node:path");
    const { mkdir, rename, rm } = await import("node:fs/promises");
    const pkgVerDir = path.dirname(storeDir); // <root>/<pkg@ver>
    const digestSeg = path.basename(storeDir); // <digest>
    const qRoot = path.join(pkgVerDir, QUARANTINE_DIRNAME);
    await mkdir(qRoot, { recursive: true });
    const qDir = path.join(qRoot, digestSeg);
    await rm(qDir, { recursive: true, force: true }).catch(() => undefined);
    await rename(storeDir, qDir);
    // also relocate the sibling verified tarball, if present.
    await rename(`${storeDir}.tgz`, `${qDir}.tgz`).catch(() => undefined);
    return qDir;
  } catch (err) {
    console.warn(
      `[extension-runtime-activate] could not quarantine store dir "${storeDir}" (non-fatal):`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/** Discover the quarantined OLD digest dirs for a package (the moves a prior
 *  `quarantineStoreDir` made — found by walking each `<pkg@ver>/.cinatra-quarantine`
 *  subtree). Recoverable across a process restart. */
async function readQuarantineManifest(
  storeRoot: string,
  packageName: string,
): Promise<QuarantineEntry[]> {
  try {
    const path = await import("node:path");
    const { readdir, stat, readFile } = await import("node:fs/promises");
    const out: QuarantineEntry[] = [];

    // V2 layout (cinatra#791): slug dirs live at `<root>/<kind>/<slug>/` where
    // a scoped slug is TWO path segments (`@scope/name`). Enumerate every slug
    // dir the same way discovery does, then check its quarantine subtree.
    const isDir = async (p: string) => {
      try {
        return (await stat(p)).isDirectory();
      } catch {
        return false;
      }
    };
    const slugDirs: string[] = [];
    let kindDirs: string[];
    try {
      kindDirs = await readdir(storeRoot);
    } catch {
      return [];
    }
    for (const kind of kindDirs) {
      if (kind.startsWith(".")) continue;
      const kindDir = path.join(storeRoot, kind);
      if (!(await isDir(kindDir))) continue;
      let level1: string[];
      try {
        level1 = await readdir(kindDir);
      } catch {
        continue;
      }
      for (const e1 of level1) {
        if (e1.startsWith(".")) continue;
        const p1 = path.join(kindDir, e1);
        if (!(await isDir(p1))) continue;
        if (e1.startsWith("@")) {
          let level2: string[];
          try {
            level2 = await readdir(p1);
          } catch {
            continue;
          }
          for (const e2 of level2) {
            if (e2.startsWith(".")) continue;
            const p2 = path.join(p1, e2);
            if (await isDir(p2)) slugDirs.push(p2);
          }
        } else {
          slugDirs.push(p1);
        }
      }
    }

    for (const slugDir of slugDirs) {
      const qRoot = path.join(slugDir, QUARANTINE_DIRNAME);
      let digestDirs: string[];
      try {
        digestDirs = await readdir(qRoot);
      } catch {
        continue;
      }
      for (const digest of digestDirs) {
        const qDir = path.join(qRoot, digest);
        try {
          if (!(await stat(qDir)).isDirectory()) continue;
          const manifest = path.join(qDir, "package.json");
          const raw = await readFile(manifest, "utf8").catch(() => null);
          if (!raw) continue;
          const pkg = JSON.parse(raw) as { name?: string };
          if (pkg.name !== packageName) continue;
          // The original dir is the sibling of `.cinatra-quarantine`, same digest seg.
          const originalDir = path.join(slugDir, digest);
          out.push({ originalDir, quarantineDir: qDir });
        } catch {
          /* skip an unreadable quarantine entry */
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Restore quarantined OLD digest dir(s) back to their original location (rollback
 *  step d-iii). Best-effort per entry. */
export async function restoreQuarantined(entries: QuarantineEntry[]): Promise<{ ok: boolean; failed: string[] }> {
  const { rename, rm } = await import("node:fs/promises");
  const failed: string[] = [];
  for (const e of entries) {
    try {
      await rm(e.originalDir, { recursive: true, force: true }).catch(() => undefined);
      await rename(e.quarantineDir, e.originalDir);
      await rename(`${e.quarantineDir}.tgz`, `${e.originalDir}.tgz`).catch(() => undefined);
    } catch (err) {
      failed.push(e.originalDir);
      console.error(
        `[extension-runtime-activate] could not restore quarantined dir "${e.quarantineDir}" → "${e.originalDir}" (non-fatal for the digest bytes: the dir stays quarantined, invisible to discovery; the DB anchor owns selection and the boot rematerialize sweep can rebuild a missing SELECTED digest):`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  // Clean up the now-empty quarantine roots (best-effort).
  await cleanupEmptyQuarantineRoots(entries);
  // Report whether EVERY old store dir was restored on disk — folded into the
  // rollback completeness verdict so a disk-restore failure surfaces the loud
  // manual-recovery signal (the old version may be undiscoverable on disk).
  return { ok: failed.length === 0, failed };
}

/**
 * RETENTION-AWARE RETIRE (cinatra#796, step c): after a SUCCESSFUL new
 * activation, move the quarantined OLD digest dir(s) BACK into the store as
 * retained prior digests instead of hard-deleting them — the epic's
 * `current + 2` rollback window. The anchor-narrowed loader (cinatra#792)
 * ignores non-anchor digests; the explicit maintenance reaper
 * (`extension-store-reaper.ts`) enforces the retention cap. Best-effort: a
 * failed move leaves the dir quarantined (invisible, recoverable) — never a
 * hot-update failure.
 */
async function retireQuarantinedToStore(entries: QuarantineEntry[]): Promise<void> {
  const res = await restoreQuarantined(entries);
  if (!res.ok) {
    console.warn(
      `[extension-runtime-activate] could not retire ${res.failed.length} quarantined prior digest dir(s) back into the store (non-fatal — they stay quarantined, invisible to discovery): ${res.failed.join(", ")}`,
    );
  }
}

async function cleanupEmptyQuarantineRoots(entries: QuarantineEntry[]): Promise<void> {
  const path = await import("node:path");
  const { rmdir } = await import("node:fs/promises");
  const roots = new Set(entries.map((e) => path.dirname(e.quarantineDir)));
  for (const root of roots) {
    await rmdir(root).catch(() => undefined); // only removes if empty
  }
}

// cinatra#793: the kinds whose store payload is METADATA-ONLY (no hot-loadable
// `register(ctx)` server module) are `METADATA_ONLY_STORE_KINDS`. Their pipeline
// runs with inert in-process activation deps (see the override below); the
// dispatcher gates them on `finalized` only and the NATIVE handler projects
// their run surface.
//
// The SET lives with the store kinds it partitions
// (`extension-package-store-core`) because boot reconciliation must read the
// SAME one: it decides whether a package that did not activate in-process is
// stranded, and for these kinds not activating is the healthy outcome. It is
// pulled the way this file pulls everything from that module — a LAZY import at
// the use site, next to `isExtensionStoreKind`'s — so the module graph here is
// unchanged.

/**
 * THE ARTIFACT KIND'S POST-INSTALL PROJECTION — shared by BOTH install roads
 * (cinatra#3204).
 *
 * An artifact package is metadata-only, so the pipeline's in-process activation
 * half is inert by construction and a finalized install registers NOTHING in
 * this process on its own. Everything that makes the install observable — the
 * store rescan that registers the object type, the runtime renderer admission,
 * the activation-coupled representation binding and the objectTypes claim
 * activation — lives here.
 *
 * It used to live inline on the REGISTRY road only, so an artifact installed
 * through the SUPPLIED road finalized correctly and then rendered no object of
 * its type, and its own settings address answered 404 (the installed list reads
 * the object-type registry this rescan writes). Both roads call the SAME
 * projection now, so neither can drift from the other.
 *
 * Every step is best-effort and non-throwing: a projection failure never
 * un-finalizes a committed install (the boot rescan is the durable path).
 */
async function projectFinalizedArtifactInstall(input: {
  packageName: string;
  row: {
    id: string;
    kind: string;
    status: string;
    version?: string | null;
    organizationId: string | null;
  };
  result: {
    installed?: boolean;
    rolledBack?: boolean;
    storeDir: string;
    version: string;
  };
}): Promise<void> {
  const { packageName, row, result } = input;
  if (!(result.installed === true && row.kind === "artifact")) return;
  // ARTIFACT-BRIDGE RESCAN (cinatra#661): an artifact package is metadata-only
  // (no serverEntry), so the in-process activation half returns
  // `no-server-entry` and never registers the object type. After a finalized
  // artifact install, rescan the store scoped to THIS package so its type
  // registers in-process WITHOUT a restart (the runtime parallel to the
  // server-entry activator). Best-effort: a rescan failure never un-finalizes a
  // committed install (the boot rescan is the durable path). Reads
  // `package.json` only — never imports/executes package code.
  let bridgeRegistered = false;
  try {
    const { rescanArtifactBridgeFromStore } = await import(
      "@/lib/extension-artifact-bridge-rescan"
    );
    const rescan = await rescanArtifactBridgeFromStore({ onlyPackage: packageName });
    bridgeRegistered = rescan.registered.includes(packageName);
  } catch (err) {
    console.warn(
      `[extension-runtime-activate] artifact-bridge rescan threw for "${packageName}" (non-fatal):`,
      err instanceof Error ? err.message : err,
    );
  }

  // RUNTIME RENDERER ADMISSION (epic #1620 M1 Slice B, cinatra#1630): a
  // metadata-only artifact package may ALSO ship a dynamically-loaded client
  // renderer bundle. Drive each published client-bundle manifest through the
  // full atomic admission chain (integrity + exact-tuple digest + Ed25519
  // signature re-verification, fail-closed) so an installed runtime renderer
  // becomes `loadable` WITHOUT a host rebuild. Runs only after the bridge
  // registered THIS active package; best-effort — never un-finalizes the
  // committed install.
  if (bridgeRegistered && result.rolledBack !== true && typeof result.storeDir === "string") {
    try {
      const { admitRuntimeArtifactRenderersForStoreDir } = await import(
        "@/lib/artifacts/admit-runtime-artifact-renderers"
      );
      const admitted = await admitRuntimeArtifactRenderersForStoreDir({
        packageName,
        storeDir: result.storeDir,
      });
      const ok = admitted.filter((a) => a.ok);
      if (admitted.length) {
        console.info(
          `[extension-runtime-activate] runtime renderer admission for "${packageName}": ` +
            `${ok.length}/${admitted.length} slot(s) admitted` +
            (ok.length < admitted.length
              ? ` — refused: ${admitted.filter((a) => !a.ok).map((a) => `${a.slot}(${a.reason})`).join(", ")}`
              : ""),
        );
      }
    } catch (err) {
      console.warn(
        `[extension-runtime-activate] runtime renderer admission threw for "${packageName}" (non-fatal):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // ACTIVATION-COUPLED REPRESENTATION BINDING (cinatra#2044 S6 L-A3): a
  // build-bundled NON-SYSTEM (`resolution: "guardedOptional"`) artifact
  // renderer is deliberately NOT projected by the system registrar — that
  // filter is the ratified cinatra#1630 isolation guardrail (no auto-bind for
  // every org, no teardown exemption). Its org-scoped representation providers
  // therefore bind HERE: at the install/activation transaction, for THIS
  // install's org only, under a generation that a later reinstall/restore
  // strictly supersedes. Uninstall retires them through the SAME
  // `invalidateArtifactRenderersForPackage` chokepoint the semantic renderers
  // use (the system-package early-return does not apply to a guardedOptional
  // pack), and every resolve surface re-reconciles from the canonical rows —
  // so this is the FAST path, not the only one. Best-effort + non-throwing:
  // it never un-finalizes a committed install.
  if (bridgeRegistered && result.rolledBack !== true) {
    try {
      const { bindActivatedRepresentationProvidersForInstall } = await import(
        "@/lib/artifacts/system-artifact-renderer-registrar"
      );
      const boundCount = bindActivatedRepresentationProvidersForInstall({
        packageName,
        row: {
          id: row.id,
          kind: row.kind,
          status: row.status,
          version: result.version ?? row.version ?? null,
          organizationId: row.organizationId,
          updatedAt: new Date(),
        },
      });
      if (boundCount > 0) {
        console.info(
          `[extension-runtime-activate] activation-coupled representation binding for ` +
            `"${packageName}": ${boundCount} provider(s) bound for org ${row.organizationId}`,
        );
      }
    } catch (err) {
      console.warn(
        `[extension-runtime-activate] activation-coupled representation binding threw for ` +
          `"${packageName}" (non-fatal):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // INSTALL-ANCHOR CLAIM ACTIVATION (cinatra#1493, epic #1424): tie the
  // finalized artifact install's manifest `objectTypes` claims to the
  // durable claim registry. Runs ONLY after the rescan actually registered
  // THIS package (so the per-claim validators the activation gate resolves
  // are in the registry, and a fail-closed rescan skip also skips claim
  // activation), and never for a durably rolled-back update. The hook is
  // idempotent against its own prior run (re-fires diff live claims vs the
  // manifest) and NON-THROWING — a claim conflict is a warning outcome,
  // never a pipeline throw that would roll back the finalized install. A
  // 'failed' outcome is not terminal: the boot claim-activation backstop
  // (`runInstallAnchorClaimBackstop`, fired from the artifact-bridge boot
  // phase) re-drives the idempotent hook at the next boot — the durable
  // path, parallel to the bridge rescan's own boot pass.
  if (bridgeRegistered && result.rolledBack !== true) {
    try {
      const { readInstallAnchorManifestClaims, runInstallAnchorClaimActivation } =
        await import("@/lib/objects/artifact-claim-install-anchor");
      const claims = await readInstallAnchorManifestClaims(result.storeDir);
      if (claims) {
        const activation = runInstallAnchorClaimActivation({
          scope: row.organizationId ? `org:${row.organizationId}` : "platform",
          extensionPackage: packageName,
          // The pipeline's RESOLVED concrete version — the requested
          // `version` may be a dist-tag (e.g. "latest") and must never be
          // recorded as claim provenance.
          extensionVersion: result.version,
          installId: row.id,
          claims,
        });
        if (activation.outcome === "failed") {
          console.warn(
            `[extension-runtime-activate] claim activation failed for "${packageName}" ` +
              `(non-fatal — the install stays finalized; ${
                activation.conflict ? "claim conflict" : "lifecycle error"
              }): ${activation.reason}`,
          );
        } else {
          console.info(
            `[extension-runtime-activate] claim activation for "${packageName}": ` +
              JSON.stringify(activation),
          );
        }
      }
    } catch (err) {
      console.warn(
        `[extension-runtime-activate] claim activation threw for "${packageName}" (non-fatal):`,
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/** Both roads' activation half for the kinds that have no in-process module. */
async function applyNoInProcessModule(
  deps: Pick<InstallPipelineDeps, "activateInProcess" | "activateUpdateWithRollback">,
  kind: string,
): Promise<void> {
  // cinatra#793: the METADATA-ONLY store kinds (agent/skill/artifact) ship NO
  // hot-loadable server module — the pipeline's in-process activation
  // semantics are meaningless for them (their run surface is projected by the
  // NATIVE handler after this hook returns / by the artifact rescan below).
  //   - a FRESH install has nothing to import → an inert activateInProcess;
  //   - an UPDATE must NOT durably roll back on the loader's inevitable
  //     `no-server-entry` skip — the committed NEW digest stands, and the
  //     superseded OLD digest dir(s) are RETAINED on disk as prior digests
  //     (cinatra#796 — the anchor-narrowed readers ignore them; the
  //     maintenance reaper enforces `current + 2`). The dispatcher gates
  //     these kinds on `finalized` ONLY.
  const { METADATA_ONLY_STORE_KINDS } = await import("@/lib/extension-package-store-core");
  if (METADATA_ONLY_STORE_KINDS.has(kind)) {
    deps.activateInProcess = async () => ({ activated: false, reason: "metadata-only-kind" });
    deps.activateUpdateWithRollback = async (i) => {
      const storeRoot =
        i.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();
      const superseded = await discoverSupersededStoreDirs(i.packageName, storeRoot, i.storeDir);
      // Metadata-only payloads have no server module — destroy is a no-op by
      // construction; skip it explicitly and retain the superseded dirs.
      await teardownSupersededDigests(i.packageName, storeRoot, i.storeDir, superseded, [], {
        destroyModules: false,
      });
      return { activated: false, reason: "metadata-only-kind" };
    };
  }
}

/**
 * Drive a SUPPLIED canonical row (cinatra#3204 D1) through the supplied pipeline
 * entry — the same finalize gate the registry road reports on.
 *
 * The snapshot: a supplied row NAMES where its immutable snapshot is
 * (`local.path`, or the repository snapshot a github row was fetched into), and
 * the entry re-verifies the row's `contentDigest` over what it materializes. A
 * row whose snapshot is no longer readable refuses with a NAMED reason rather
 * than silently reporting a non-install — the snapshot is the install's only
 * source of bytes, and its absence is a real, actionable failure.
 *
 * `finalized` is authoritative exactly as it is for the registry road: the entry
 * returns `installed:true` only after the journal is finalized, and throws
 * before that on any refusal.
 */
async function runSuppliedInstallAndActivate(
  row: {
    id: string;
    kind: string;
    status: string;
    version?: string | null;
    organizationId: string | null;
    source: unknown;
  },
  packageName: string,
  orgId: string | null,
  passedVersion?: string,
): Promise<ExtensionActivateResult> {
  const { isSuppliedDigestSource } = await import("@cinatra-ai/extensions/canonical-types");
  if (!isSuppliedDigestSource(row.source)) {
    return { activated: false, reason: "non-verdaccio-source" };
  }
  const source = row.source;
  const version = passedVersion || "0.0.0";

  let tarball: Uint8Array;
  try {
    const { readSuppliedSnapshot } = await import("@/lib/extension-package-store");
    tarball = await readSuppliedSnapshot(source);
  } catch (err) {
    return {
      finalized: false,
      activated: false,
      reason: `supplied-snapshot-unreadable:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const { installExtensionFromSuppliedSnapshot } = await import(
      "@/lib/extension-install-pipeline"
    );
    const { makeDefaultSuppliedInstallPipelineDeps } = await import(
      "@/lib/extension-install-pipeline-deps"
    );
    const deps = await makeDefaultSuppliedInstallPipelineDeps();
    // cinatra#793 parity: the SAME override the registry road applies, for a first
    // install and for other bytes over an earlier finalized install.
    await applyNoInProcessModule(deps, row.kind);
    const { isExtensionStoreKind } = await import("@/lib/extension-package-store-core");
    const result = await installExtensionFromSuppliedSnapshot(
      {
        packageName,
        version,
        orgId,
        supplied: {
          tarball,
          provenance:
            source.type === "git"
              ? {
                  type: "git",
                  host: source.host,
                  repo: source.repo,
                  ref: source.ref,
                  resolvedSha: source.resolvedSha,
                  ...(source.path ? { path: source.path } : {}),
                  contentDigest: source.contentDigest,
                }
              : {
                  type: "local",
                  path: source.path,
                  resolvedCommitOrTreeHash: source.resolvedCommitOrTreeHash,
                  contentDigest: source.contentDigest,
                },
        },
        ...(isExtensionStoreKind(row.kind) ? { expectedKind: row.kind } : {}),
      },
      deps,
    );
    // The artifact kind's post-install projection — the SAME one the registry
    // road runs. Without it a supplied artifact finalized and then registered no
    // object type in this process, so nothing rendered an object of its type and
    // its own settings address answered 404.
    await projectFinalizedArtifactInstall({ packageName, row, result });
    return {
      finalized: result.installed === true,
      activated: result.activated,
      ...(result.rolledBack ? { rolledBack: true, rollbackComplete: result.rollbackComplete === true } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  } catch (err) {
    return {
      finalized: false,
      activated: false,
      reason: `supplied-install-failed:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * The host activate-hook body. Records real provenance + activates a
 * verdaccio-source package in-process. Returns `{ activated, reason? }` for the
 * dispatcher's best-effort firer (which already swallows throws).
 */
export async function runHostExtensionInstallAndActivate(
  packageName: string,
  orgId: string | null,
  passedVersion?: string,
  anchor?: ExtensionActivateAnchor,
): Promise<ExtensionActivateResult> {
  // Resolve the canonical row to learn the source + version. The dispatcher
  // created it platform-scoped (organization_id IS NULL); the caller passes the
  // matching `orgId` (null for the dispatch path).
  //
  // cinatra#2694 / S4 (#2698): the caller may also pass the target row's ANCHOR
  // TIER. It matters at exactly one scope: `orgId === null`, where a
  // product-installed WORKSPACE row and a bundled PLATFORM anchor for the same
  // package can coexist (the org-NULL identity index keys on `owner_level`).
  // `pickSingleActiveRow(rows, null)` now applies the shared source-precedence
  // policy, so that particular pair resolves to the product install rather than
  // failing closed. The tier is still passed and still preferred: it selects the
  // workspace row DIRECTLY, by identity, instead of relying on a policy that
  // reads a source discriminant — so a row whose source is neither bundled nor
  // marketplace (a legacy or fixture row, which precedence deliberately leaves
  // alone) is still resolved here. With the tier we use the narrower
  // workspace-anchor pick, which sees ONLY the product-installed workspace tier.
  // Every other call is unchanged: no tier, or any tier other than `workspace`,
  // keeps the exact existing pick.
  const { readInstalledExtensionsByPackageName } = await import(
    "@cinatra-ai/extensions/canonical-store"
  );
  const rows = await readInstalledExtensionsByPackageName(packageName);
  // The workspace pick is imported ONLY on the branch that needs it, so every
  // existing caller (and every existing test double of this module) sees the
  // exact import shape it saw before #2698.
  let row: (typeof rows)[number] | null;
  if (orgId === null && anchor?.ownerLevel === "workspace") {
    const { pickSingleWorkspaceAnchoredActiveRow } = await import(
      "@/lib/extension-install-anchor"
    );
    row = pickSingleWorkspaceAnchoredActiveRow(rows);
  } else {
    const { pickSingleActiveRow } = await import("@/lib/extension-install-anchor");
    row = pickSingleActiveRow(rows, orgId);
  }
  if (!row) return { finalized: false, activated: false, reason: "no-active-canonical-row" };
  // cinatra#3204 D1 — a SUPPLIED row (local / github) that carries a well-formed
  // content digest IS drivable: the supplied pipeline entry materializes the
  // snapshot it names, re-verifies that digest over the delivered tree, and runs
  // the identical gate set. So this hook routes it instead of refusing it.
  //
  // The gate is the DIGEST, not the source type, and that is deliberate: it
  // cannot widen anything silently. No row written before #3204 carries a
  // content digest, so every local/github row that exists today answers false
  // here and keeps exactly the handling it had — the refusal below, and the
  // handler owning its install. Only a row created by the supplied road, whose
  // provenance the dispatcher recorded honestly, takes the new branch.
  const { isSuppliedDigestSource } = await import("@cinatra-ai/extensions/canonical-types");
  if (isSuppliedDigestSource(row.source)) {
    // cinatra#5567: an upload that replaces the installed version names its own
    // bytes; only a row that was itself supplied is ever replaced this way.
    const source = anchor?.suppliedSource ?? row.source;
    return runSuppliedInstallAndActivate({ ...row, source }, packageName, orgId, passedVersion);
  }
  if (!row.source || row.source.type !== "verdaccio") {
    // github / local / proposed sources WITHOUT a content digest, and bundled rows,
    // are not real-integrity-pipeline sources.
    // finalized:undefined (NOT false) — the dispatcher must NOT roll back a row
    // for a non-verdaccio source it cannot drive through this pipeline (the
    // handler owns those installs; e.g. a github skill the handler resolved).
    return { activated: false, reason: "non-verdaccio-source" };
  }
  // Prefer the REQUESTED install/target version (the dispatcher passes
  // `ref.version`). On an UPDATE the canonical row still carries the OLD version —
  // provenance (incl. the version) is rewritten only at the tail of the pipeline —
  // so using `row.source.version` here would re-install the OLD version and the
  // requested new one would never be materialized. Fall back to the row's recorded
  // version when no version is passed (a fresh install already matches).
  const version = passedVersion || row.source.version || "0.0.0";

  // Run the REAL-integrity pipeline (records real provenance + finalizes the
  // journal + materializes the store). `installExtensionFromRegistry` returns
  // `installed:true` ONLY after the journal is `finalized` — it THROWS on any
  // failure BEFORE finalize (resolve / materialize / provenance). So a clean
  // return ⇒ finalized:true; a throw ⇒ finalized:false. The dispatcher uses
  // `finalized` as the authoritative success gate (rolls back the placeholder row
  // when false). The in-process ACTIVATION half stays best-effort (the boot
  // loader is the durable path) — surfaced via `activated`/`reason`.
  try {
    const { installExtensionFromRegistry, makeDefaultInstallPipelineDeps } = await import(
      "@/lib/extension-install-pipeline"
    );
    const deps = await makeDefaultInstallPipelineDeps();
    await applyNoInProcessModule(deps, row.kind);
    // cinatra#791: thread the canonical row's kind — it is AUTHORITATIVE for the
    // kind-segregated store placement (the DDL constrains it to the store kinds;
    // the guard keeps the type narrow, an invalid value falls back to the
    // materializer's manifest-kind requirement).
    const { isExtensionStoreKind } = await import("@/lib/extension-package-store-core");
    const result = await installExtensionFromRegistry(
      {
        packageName,
        version,
        orgId,
        ...(isExtensionStoreKind(row.kind) ? { expectedKind: row.kind } : {}),
      },
      deps,
    );

    // The artifact kind's post-install projection — the SAME one the supplied
    // road runs, so an artifact is observable whichever road installed it.
    await projectFinalizedArtifactInstall({ packageName, row, result });

    return {
      finalized: result.installed === true,
      activated: result.activated,
      // Surface the durable-rollback verdict so the extensions_update
      // handler reports the update did NOT take (previous version retained).
      // ALSO surface rollbackComplete so the dispatcher distinguishes a
      // CLEAN rollback (calm "previous version retained") from a PARTIAL one (LOUD
      // manual-recovery error).
      ...(result.rolledBack ? { rolledBack: true, rollbackComplete: result.rollbackComplete === true } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  } catch (err) {
    // A throw means the pipeline did NOT finalize — the install is NOT anchorable.
    // Report finalized:false so the dispatcher rolls back the placeholder row.
    return {
      finalized: false,
      activated: false,
      reason: `pipeline-threw:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------

/**
 * Hot-update teardown for a package. Fires the package's in-memory capability
 * teardown, optionally imports + destroys the previously-ACTIVE module, and —
 * for the durable-rollback update path — QUARANTINES the superseded store
 * dir(s).
 *
 * RETENTION (cinatra#796): superseded dirs are NEVER hard-deleted here
 * anymore. Outside the quarantine path they are RETAINED on disk as prior
 * digests (the anchor-narrowed loader ignores them, cinatra#792) so the
 * epic's `current + 2` rollback window exists; the explicit maintenance
 * reaper (`extension-store-reaper.ts`) enforces the retention cap.
 *
 * Module destroy scope: with retention the store legitimately holds MULTIPLE
 * prior digests, but only the previously-ACTIVE one has a live module in this
 * process — so when `opts.priorDigest` is set, destroy targets ONLY that
 * record (re-importing an older retained prior would EXECUTE stale module
 * code and double-run its destroy hook). `opts.destroyModules === false`
 * skips module destroy entirely (the fresh-install path — nothing is live);
 * priorDigest absent/null with destroy enabled → legacy destroy-all fallback.
 * Of those targets only one that verifies against the anchor in force is
 * imported at all (cinatra#6790, `importVerifiedForTeardown`): a version an
 * update replaced is not, so its destroy hook does not run. The host's own
 * registrations are torn down either way.
 *
 * All steps best-effort — a teardown/destroy/rename failure is logged, never
 * thrown (in-memory + filesystem cleanup must not abort a committed install).
 */
async function teardownSupersededDigests(
  packageName: string,
  storeRoot: string,
  keepStoreDir: string | undefined,
  precomputedSuperseded?: PackageStoreRecord[],
  destroyPorts: readonly import("@cinatra-ai/sdk-extensions").HostPortName[] = [],
  opts: {
    /** QUARANTINE the superseded dir(s) (recoverable) — the durable-rollback
     *  update path. Default: retain them in place (cinatra#796). */
    quarantine?: boolean;
    /** The previously-ACTIVE digest — destroy ONLY its module. */
    priorDigest?: string | null;
    /** false → skip module destroy entirely (fresh-install path). Default true. */
    destroyModules?: boolean;
    /** The trusted anchor in force: only a version it names is imported for its destroy hook (cinatra#6790). */
    anchor?: InstallTrustAnchor | null;
  } = {},
): Promise<void> {
  const superseded =
    precomputedSuperseded ?? (await discoverSupersededStoreDirs(packageName, storeRoot, keepStoreDir));
  // Even with NO superseded dir (clean NEW install), still fire the capability
  // teardown defensively: a re-activate of the same package in one process must
  // replace, not stack. The teardown is idempotent + a no-op when nothing was
  // registered.
  try {
    const { fireExtensionCapabilityTeardown } = await import("@cinatra-ai/extensions");
    await fireExtensionCapabilityTeardown(packageName);
  } catch (err) {
    console.warn(
      '[extension-runtime-activate] capability teardown threw for "%s" (non-fatal):',
      packageName,
      err instanceof Error ? err.message : err,
    );
  }

  if (superseded.length === 0) return;

  // Destroy the previously-live module(s) — gives a hot-updated extension's
  // `destroy(ctx)` a chance to release resources it acquired. Scoped to the
  // previously-ACTIVE digest when known (see the doc comment above).
  const destroyTargets =
    opts.destroyModules === false
      ? []
      : opts.priorDigest
        ? superseded.filter((rec) => rec.declaredDigest === opts.priorDigest)
        : superseded;
  for (const rec of destroyTargets) {
    try {
      const loaded = await importVerifiedForTeardown(rec, opts.anchor ?? null);
      if (loaded) {
        const { mod, codeOrigin } = loaded;
        const { createExtensionHostContext } = await import("@/lib/extension-host-context");
        // Build the destroy ctx with the package's APPROVED ports (NOT
        // an empty grant set), so a destroy hook that releases a resource through
        // an approved host port (settings/secrets/jobs/…) gets the real wired impl
        // instead of a NOT-GRANTED fail-loud Proxy.
        // cinatra#982: thread the manifest-declared env-override input through
        // (same reasoning as the partial-new teardown above).
        // cinatra#4894: the store record's own `cinatra.consumes` reading.
        const { consumesDeclarationOfStoreRecord } = await import("@/lib/extension-declared-consumes");
        const ctx = createExtensionHostContext(
          rec.packageName,
          destroyPorts,
          { envOverrides: rec.envOverrides },
          {
            consumesDeclaration: consumesDeclarationOfStoreRecord(rec),
            codeOrigin,
          },
        );
        const res = await destroyExtensionModule(mod, ctx);
        if (res.status === "failed") {
          console.warn(
            '[extension-runtime-activate] destroy(ctx) threw for old "%s" digest (non-fatal):',
            packageName,
            res.error instanceof Error ? res.error.message : res.error,
          );
        }
      }
    } catch (err) {
      console.warn(
        '[extension-runtime-activate] could not destroy old "%s" module (non-fatal):',
        packageName,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // QUARANTINE (recoverable; the new activation may still fail and need OLD
  // restored — and a digest-UNBOUND legacy anchor would refuse multi-digest
  // discovery as ambiguous) for the durable-rollback update path; otherwise
  // RETAIN the superseded dir(s) in place (cinatra#796 — the reaper owns
  // deletion under the `current + 2` retention contract).
  if (opts.quarantine) {
    for (const rec of superseded) {
      await quarantineStoreDir(rec.storeDir);
    }
  }
}

/**
 * Public supersession probe for the install PIPELINE's pre-finalize gate:
 * the materialized store records for `packageName` whose store dir
 * is NOT `keepStoreDir` (the just-installed current digest). A non-empty result
 * means this materialize SUPERSEDES a prior digest (an UPDATE), so the pipeline
 * must prove the new digest activates BEFORE it overwrites provenance / finalizes.
 */
export async function discoverSupersededStoreDirsForPackage(
  packageName: string,
  storeRoot: string,
  keepStoreDir: string | undefined,
): Promise<PackageStoreRecord[]> {
  return discoverSupersededStoreDirs(packageName, storeRoot, keepStoreDir);
}

/**
 * The install pipeline's `verifyActivatableBeforeFinalize` DEFAULT (the
 * pre-finalize activation probe). It proves the just-materialized digest
 * imports, integrity-verifies and completes `register(ctx)` against an inert
 * probe ctx BEFORE the pipeline mutates any durable state.
 *
 * It now runs for a FRESH install as well as an update. It used to
 * short-circuit on `supersedes:false` (no prior digest = a fresh install) and
 * verify nothing, which is what let a fresh install commit and only then fail
 * to activate, leaving a live finalized row that could never serve. There is no
 * reason a fresh install should be proved less than an update: the probe is
 * read-only and the caller aborts before the first durable write either way.
 *
 * `supersedes` is retained because the caller's error copy and its store-dir GC
 * decision differ between the two cases: an update must leave the previous
 * digest as the sole survivor, a fresh install leaves nothing behind.
 *
 * cinatra#793: a manifest that declares NO serverEntry (a metadata-only
 * agent/skill/artifact payload) has nothing to import, so `metadataOnlyOk`
 * passes it on its integrity re-verify alone. Module-bearing kinds run the full
 * import/register probe.
 */
export async function probeUpdateActivatableBeforeFinalize(i: {
  packageName: string;
  orgId: string | null;
  storeDir: string;
  integrity: string;
  contentHash: string;
  approvedPorts: readonly string[];
  codeOrigin?: ExtensionCodeOrigin | null;
  storeRoot?: string;
}): Promise<{ supersedes: boolean; ok: boolean; reason?: string }> {
  const storeRoot =
    i.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();
  const superseded = await discoverSupersededStoreDirsForPackage(i.packageName, storeRoot, i.storeDir);
  const verdict = await verifyDigestImportsAndRegisters(
    i.packageName,
    storeRoot,
    i.storeDir,
    {
      integrity: i.integrity,
      contentHash: i.contentHash,
      approvedPorts: i.approvedPorts,
      codeOrigin: i.codeOrigin ?? null,
    },
    { metadataOnlyOk: true },
  );
  const supersedes = superseded.length > 0;
  return verdict.ok
    ? { supersedes, ok: true }
    : { supersedes, ok: false, reason: verdict.reason };
}

/**
 * Discover the materialized store records for `packageName` whose store dir is
 * NOT `keepStoreDir` (the just-installed current digest). These are the
 * superseded digests a hot-update must tear down + GC.
 */
async function discoverSupersededStoreDirs(
  packageName: string,
  storeRoot: string,
  keepStoreDir: string | undefined,
): Promise<PackageStoreRecord[]> {
  try {
    const { discoverStoreRecordsV2 } = await import("@/lib/extension-store-io");
    const all = await discoverStoreRecordsV2(storeRoot, await makeRealFs());
    return all.filter(
      (r) => r.packageName === packageName && r.storeDir !== keepStoreDir,
    );
  } catch {
    return [];
  }
}

/** Minimal node:fs/promises-backed store filesystem surface for discovery (the
 *  same shape the runtime loader injects; kept local to avoid coupling to the
 *  loader's private `realFs`). */
async function makeRealFs(): Promise<import("@cinatra-ai/sdk-extensions").PackageStoreFs> {
  const { readFile, readdir, stat } = await import("node:fs/promises");
  return {
    exists: async (p) => {
      try {
        await stat(p);
        return true;
      } catch {
        return false;
      }
    },
    isDirectory: async (p) => {
      try {
        return (await stat(p)).isDirectory();
      } catch {
        return false;
      }
    },
    readdir: (p) => readdir(p),
    readFile: (p) => readFile(p, "utf8"),
  };
}

/** Import + normalize a store record's server module (best-effort; null on any
 *  failure — an unloadable old module is just GC'd without a destroy). Applies
 *  the SAME refusal rules as the runtime loader's importServerEntry (cinatra#161,
 *  codex AB-r1 finding 1): a declared-but-invalid exports target and a
 *  non-importable (source/extensionless) entry are refused BEFORE any import —
 *  the pre-finalize probe must never execute top-level code the real loader
 *  would refuse. */
async function importStoreModule(rec: PackageStoreRecord): Promise<ExtensionModule | null> {
  if (rec.invalidExportsTargetDeclared) return null;
  const abs = resolveServerEntryPath(rec);
  if (!abs) return null;
  if (classifyServerEntryArtifact(abs) !== "importable") return null;
  try {
    // The loader's own import seam: realpath-bound, and it notes the tree it loads.
    const { importFileFromPackageDirRealpathBound } = await import("@/lib/runtime-package-loader");
    return normalizeServerModule(rec.packageName, await importFileFromPackageDirRealpathBound(abs, rec.storeDir));
  } catch {
    return null;
  }
}

/**
 * ATOMIC DEFAULT RE-ELECTION (cinatra#1040 S4 — the #1040 acceptance scenario 4).
 *
 * When a package's DEFAULT version changes (an update flips `is_default` in the
 * canonical store), the in-process GLOBAL registrations — MCP tool names,
 * capability providers, object types, UI surfaces, runtime cubes/portlets — must
 * move from the OLD default to the NEW default, and the NEW default must
 * re-register the package's unversioned global names. This drives that transition
 * REUSING the established hot-update invariants:
 *
 *  1. PRE-VERIFY the new default activates (register succeeds against an inert
 *     probe ctx) and ABORT before any teardown if it does not — a bad new default
 *     never strands the package with its old registrations gone (no-strand).
 *  2. TEARDOWN via `teardownExtensionCapabilities` — the single canonical
 *     chokepoint that removes EVERY global registry for the package (MCP tools,
 *     capability providers, UI, object types, runtime cubes, portlet kinds, the
 *     signed-activated marker).
 *  3. RE-ACTIVATE with the MULTI-VERSION resolver so the current default registers
 *     the global names and non-default siblings activate side-by-side against the
 *     side-effect-free context.
 *  4. On a post-teardown activation FAILURE, invoke `reactivatePriorDefault`
 *     (rollback) so the package is not left globally unregistered — matching the
 *     hot-update durable-rollback contract; the install saga's durable restore is
 *     the outer backstop.
 *
 * Dependency-injected so the transition is unit-testable at the REGISTRY level
 * without a real store/DB/boot: the caller may inject `preVerify` / `teardown` /
 * `activate` / `reactivatePriorDefault`. Production defaults wire the real probe,
 * the real teardown chokepoint, and the real plural boot activation.
 */
export async function reelectDefaultVersion(
  packageName: string,
  opts: {
    orgId?: string | null;
    storeRoot?: string;
    /** Prove the new default activates BEFORE teardown (no-strand). */
    preVerify?: (packageName: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
    /** Remove every global registry for the package (default: the teardown chokepoint). */
    teardown?: (packageName: string) => void | Promise<void>;
    /** Re-activate the package multi-version (default: plural boot activation, onlyPackage). */
    activate?: (packageName: string) => Promise<ActivationResult[]>;
    /** Rollback hook if the post-teardown activation fails (default: no-op; the saga is the backstop). */
    reactivatePriorDefault?: () => void | Promise<void>;
  } = {},
): Promise<{ ok: boolean; results: ActivationResult[]; reason?: string }> {
  const orgId = opts.orgId ?? null;

  // (1) PRE-VERIFY the new default is activatable BEFORE anything is torn down.
  const preVerify =
    opts.preVerify ??
    (async (pkg: string) => {
      // Default probe: resolve the current DEFAULT anchor, then prove its digest
      // imports + registers against an inert probe ctx (no live registry mutation).
      const { makeDefaultInstallAnchorResolver } = await import("@/lib/extension-install-anchor");
      const resolveDefault = await makeDefaultInstallAnchorResolver(orgId);
      const anchor = await resolveDefault(pkg);
      if (!anchor) return { ok: false as const, reason: "no-trusted-default-anchor" };
      if (!anchor.trustDecision) return { ok: false as const, reason: "default-anchor-not-trusted" };
      const storeRoot =
        opts.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();
      // Bind to the default's exact digest dir when the anchor is digest-bound;
      // otherwise fall back to the sole-record probe (metadata-only packages pass
      // the integrity re-verify without an import).
      let currentStoreDir: string | undefined;
      if (anchor.digest && anchor.kind) {
        const { storeSlugSegments } = await import("@/lib/extension-package-store-core");
        const { join } = await import("node:path");
        try {
          currentStoreDir = join(storeRoot, anchor.kind, ...storeSlugSegments(pkg), anchor.digest);
        } catch {
          currentStoreDir = undefined;
        }
      }
      return verifyDigestImportsAndRegisters(
        pkg,
        storeRoot,
        currentStoreDir,
        {
          integrity: anchor.integrity,
          contentHash: anchor.contentHash,
          approvedPorts: anchor.approvedPorts ?? [],
          codeOrigin: await provenCodeOrigin(pkg, anchor),
        },
        { metadataOnlyOk: true },
      );
    });

  const pv = await preVerify(packageName);
  if (!pv.ok) {
    console.warn(
      `[extension-runtime-activate] default re-election for "${packageName}" ABORTED before teardown — ` +
        `the new default is not activatable (${pv.reason}); the previous registrations are left intact.`,
    );
    return { ok: false, results: [{ packageName, status: "failed", reason: "register-threw" }], reason: pv.reason };
  }

  // (2) TEARDOWN every global registry for the package (the canonical chokepoint).
  const teardown =
    opts.teardown ??
    (async (pkg: string) => {
      const { teardownExtensionCapabilities } = await import("@/lib/extension-capability-teardown");
      teardownExtensionCapabilities(pkg);
    });
  await teardown(packageName);

  // (3) RE-ACTIVATE multi-version: the current default owns global names again;
  // non-default siblings activate against the side-effect-free context.
  const activate =
    opts.activate ??
    (async (pkg: string) => {
      const storeRoot =
        opts.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();
      const { makeDefaultInstallAnchorsResolver } = await import("@/lib/extension-install-anchor");
      const resolveInstallAnchors = await makeDefaultInstallAnchorsResolver(orgId);
      const { loadRuntimePackageExtensions } = await import("@/lib/runtime-package-loader");
      return loadRuntimePackageExtensions(storeRoot, { onlyPackage: pkg, resolveInstallAnchors });
    });
  const results = await activate(packageName);

  // (4) A post-teardown activation failure of the DEFAULT would leave the package
  // globally unregistered — roll back to the prior default (best-effort; the saga
  // durable restore is the outer backstop), matching the hot-update contract.
  const defaultFailed =
    results.some((r) => r.packageName === packageName && r.status === "failed") ||
    !results.some(
      (r) => r.packageName === packageName && (r.status === "registered" || r.status === "bootstrapped"),
    );
  if (defaultFailed) {
    console.warn(
      `[extension-runtime-activate] default re-election for "${packageName}" FAILED after teardown — ` +
        `rolling back to the prior default (durable saga restore is the backstop).`,
    );
    if (opts.reactivatePriorDefault) await opts.reactivatePriorDefault();
    return { ok: false, results, reason: "new-default-activation-failed" };
  }

  bumpActivationGeneration("reelect-default", packageName);
  return { ok: true, results };
}
