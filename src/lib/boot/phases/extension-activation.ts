// Extension-activation boot phases (engineering #302).
//
// The dual-loader activation chain + its required-set enforcement + the
// crashed-install cleanup, extracted verbatim from `instrumentation.node.ts`.
// ORDERING IS LOAD-BEARING and preserved exactly:
//
//   1. static-bundle-loader   (bundled extensions; bumps generation "boot-static")
//   2. signature-backfill      (BEFORE the runtime loader so it classifies signed)
//   3. runtime-package-loader  (on-disk store; bumps generation "boot-runtime")
//   4. required-activation-assert  (fatal in prod — boot must not come up half-wired)
//   5. extension-closure-gate      (fatal in prod — required-in-prod dep closure)
//   6. install-op-boot-cleanup     (best-effort crashed-half-install rollback)
//
// The four loaders' ActivationResults accumulate in a SHARED array consumed by the
// required-activation assert; `extensionActivationPhases(results)` threads that
// array through. Phases 1-3 + 6 are `retryable` (each had its own log+swallow);
// phases 4-5 are `fatal` (they rethrew outside development) — the dev/prod split
// lives inside the phase body, so they only throw when prod-abort was the policy.
//
// Deliberately NOT importing "server-only": unit tests import the phase list.

import type { BootPhase } from "@/lib/boot/boot-phase";
import type { ActivationResult } from "@cinatra-ai/sdk-extensions";

const SKIPPED_BY_KILL_SWITCH = (envKey: string) => ({ skipped: `disabled via ${envKey}` });

export function extensionActivationPhases(
  bootActivationResults: ActivationResult[],
): BootPhase[] {
  return [
    {
      name: "static-bundle-loader",
      policy: "retryable",
      run: async () => {
        // The StaticBundleLoader (the BUNDLED half of "dual loaders, single
        // activation"). Failure isolation is per-extension; the required-set
        // assertion below catches a silent miss. Kill-switchable.
        if (process.env.CINATRA_DISABLE_STATIC_BUNDLE_LOADER === "true") {
          return SKIPPED_BY_KILL_SWITCH("CINATRA_DISABLE_STATIC_BUNDLE_LOADER");
        }
        const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
        const results = await loadStaticBundleExtensions();
        bootActivationResults.push(...results);
        // Control-plane generation (#310): mark the static-bundle boot pass AFTER
        // it mutated the registries, so the first request sees the final boot
        // generation and the generation-keyed self-MCP cache builds against the
        // fully-activated boot surface.
        const { bumpActivationGeneration } = await import("@/lib/extension-activation-generation");
        bumpActivationGeneration("boot-static");
        if (results.length) {
          console.info(
            `[boot] StaticBundleLoader: ${results.length} result(s) — ` +
              results
                .map((r) => `${r.packageName.replace("@cinatra-ai/", "")}:${r.status}${r.reason ? `(${r.reason})` : ""}`)
                .join(", "),
          );
        }
      },
    },
    {
      name: "extension-signature-backfill",
      policy: "retryable",
      run: async () => {
        // Window-2 instance signature backfill — runs BEFORE the
        // RuntimePackageLoader so it sees the backfilled source.signature and can
        // classify rows trusted-signed. Inert until the host trusts a signing key;
        // kill-switchable, idempotent, bounded per-row, soft-failing.
        if ((process.env.CINATRA_EXTENSION_SIGNATURE_BACKFILL ?? "").trim().toLowerCase() === "off") {
          return SKIPPED_BY_KILL_SWITCH("CINATRA_EXTENSION_SIGNATURE_BACKFILL=off");
        }
        const { runExtensionSignatureBackfill } = await import("@/lib/extension-signature-backfill");
        const r = await runExtensionSignatureBackfill({ log: (m) => console.info(m) });
        if (r.skippedReason) {
          console.info(`[boot] ExtensionSignatureBackfill: skipped (${r.skippedReason})`);
        } else if (r.scanned > 0) {
          console.info(
            `[boot] ExtensionSignatureBackfill: scanned ${r.scanned}, ` +
              `written ${r.written}, skipped ${r.skipped}, failed ${r.failed}`,
          );
        }
      },
    },
    {
      name: "runtime-package-loader",
      policy: "retryable",
      run: async () => {
        // The RuntimePackageLoader (PROD half of "dual loaders, single
        // activation"). Activates packages materialized on disk by the live
        // installer WITHOUT an image rebuild. Trust-gated; re-verifies integrity
        // on every boot; fails closed until the installer wires resolveInstallAnchor.
        if (process.env.CINATRA_DISABLE_RUNTIME_PACKAGE_LOADER === "true") {
          return SKIPPED_BY_KILL_SWITCH("CINATRA_DISABLE_RUNTIME_PACKAGE_LOADER");
        }
        // Rematerialization sweep (cinatra#791): the store is a REBUILDABLE
        // CACHE — before the loader pass, best-effort re-materialize any live,
        // finalized, real-pipeline install whose digest dir is missing from the
        // configured data root (cutover instance / wiped volume self-heal).
        // Strictly non-fatal; per-package failures log + skip.
        if (process.env.CINATRA_DISABLE_EXTENSION_REMATERIALIZE !== "true") {
          try {
            const { rematerializeMissingInstalls } = await import(
              "@/lib/extension-store-rematerialize"
            );
            const sweep = await rematerializeMissingInstalls();
            if (sweep.rebuilt.length || sweep.failed.length) {
              console.info(
                `[boot] ExtensionStoreRematerialize: rebuilt ${sweep.rebuilt.length}, ` +
                  `skipped ${sweep.skipped.length}, failed ${sweep.failed.length}` +
                  (sweep.failed.length
                    ? ` (${sweep.failed.map((f) => f.packageName).join(", ")})`
                    : ""),
              );
            }
          } catch (err) {
            console.warn(
              "[boot] ExtensionStoreRematerialize failed (non-fatal):",
              err instanceof Error ? err.message : err,
            );
          }
        }
        const { loadRuntimePackageExtensions } = await import("@/lib/runtime-package-loader");
        // cinatra#1040 S4: boot wires the MULTI-VERSION resolver so side-by-side
        // installed versions activate together (the default owns global names; a
        // non-default sibling activates against a side-effect-free context). A
        // single-version package resolves to exactly its one default anchor, so
        // this is behavior-preserving for the common case.
        const { makeDefaultInstallAnchorsResolver } = await import("@/lib/extension-install-anchor");
        const resolveInstallAnchors = await makeDefaultInstallAnchorsResolver();
        const results = await loadRuntimePackageExtensions(undefined, { resolveInstallAnchors });
        bootActivationResults.push(...results);
        // Control-plane generation (#310): one bump per loader (see static-bundle).
        const { bumpActivationGeneration } = await import("@/lib/extension-activation-generation");
        bumpActivationGeneration("boot-runtime");
        if (results.length) {
          console.info(
            `[boot] RuntimePackageLoader: ${results.length} result(s) — ` +
              results
                .map((r) => `${r.packageName.replace("@cinatra-ai/", "")}:${r.status}${r.reason ? `(${r.reason})` : ""}`)
                .join(", "),
          );
        }
      },
    },
    {
      // STRANDED-INSTALL RECONCILIATION.
      //
      // Runs AFTER both loaders, so the set of packages that actually came up in
      // this process is complete, and BEFORE the required-activation assertion,
      // so a package this pass recovers counts as present rather than being
      // reported missing.
      //
      // It exists for rows written before the install path learned to refuse an
      // install it cannot activate: a live product install for a package that is
      // serving nothing. For each one it either activates the row, or leaves the
      // implementation bundled in the image in service and records why, under
      // the documented failure-class policy (a mutable host-configuration
      // failure stays retryable and is never durably archived; a byte-level
      // failure is archived canonically and its bytes are kept).
      //
      // Retryable, like every loader phase: a reconciliation problem must never
      // abort boot. Kill-switchable for the same reason the loaders are.
      name: "stranded-install-reconcile",
      policy: "retryable",
      run: async () => {
        if (process.env.CINATRA_DISABLE_STRANDED_INSTALL_RECONCILE === "true") {
          return SKIPPED_BY_KILL_SWITCH("CINATRA_DISABLE_STRANDED_INSTALL_RECONCILE");
        }
        // What the loaders actually brought up, from their own results.
        const activatedThisBoot = new Set(
          bootActivationResults
            .filter((r) => r.status === "registered" || r.status === "bootstrapped")
            .map((r) => r.packageName),
        );
        const { reconcileStrandedInstallsAtBoot, activationResultsFromReconcileSweep } =
          await import("@/lib/extension-boot-reconcile");
        const sweep = await reconcileStrandedInstallsAtBoot(activatedThisBoot);
        if (sweep.considered === 0) return;
        // WHAT THIS PASS CHANGED, as ActivationResults (cinatra#2762). The phase
        // runs before `assertRequiredExtensionActivations` precisely so a package
        // recovered here counts as present — but it pushed nothing into the array
        // that assert reads, so a REQUIRED package this pass had just activated
        // was still reported `missing` and a production boot aborted on its own
        // successful recovery. The results go in before the assert can read them;
        // a package left with nothing serving still contributes a `failed` result
        // and still fails it.
        bootActivationResults.push(...activationResultsFromReconcileSweep(sweep));
        const acted = sweep.outcomes.filter((o) => o.kind !== "skipped");
        console.info(
          `[boot] StrandedInstallReconcile: considered ${sweep.considered}, acted on ${acted.length}` +
            (acted.length
              ? `: ${acted
                  .map((o) => `${o.packageName.replace("@cinatra-ai/", "")}:${o.kind}`)
                  .join(", ")}`
              : ""),
        );
        // A recovered package registered in-process, so the generation-keyed
        // caches must rebuild before the first request reads them.
        if (sweep.outcomes.some((o) => o.kind === "activated")) {
          const { bumpActivationGeneration } = await import(
            "@/lib/extension-activation-generation"
          );
          bumpActivationGeneration("activate");
        }
      },
    },
    {
      name: "artifact-bridge-store-rescan",
      policy: "retryable",
      run: async () => {
        // PROD artifact-bridge rescan (cinatra#661). A RUNTIME-installed artifact
        // package is metadata-only (no serverEntry), so the runtime-package-loader
        // above returns `no-server-entry` for it and never registers its object
        // type in-process. This phase scans the runtime store (the configured
        // extension data root) and
        // registers each install-active `kind:"artifact"` package's object type
        // (WITH provenance) so a marketplace-installed artifact type appears after
        // boot WITHOUT an image rebuild — the registration path parallel to the
        // server-entry activator. NEVER imports/executes package code (reads
        // `package.json` only). Best-effort/retryable: an artifact-bridge failure
        // must never abort boot.
        if (process.env.CINATRA_DISABLE_RUNTIME_PACKAGE_LOADER === "true") {
          return SKIPPED_BY_KILL_SWITCH("CINATRA_DISABLE_RUNTIME_PACKAGE_LOADER");
        }
        const { rescanArtifactBridgeFromStore } = await import(
          "@/lib/extension-artifact-bridge-rescan"
        );
        const { registered, registeredRecords } = await rescanArtifactBridgeFromStore();
        if (registered.length) {
          console.info(
            `[boot] artifact-bridge rescan: registered ${registered.length} runtime artifact type(s) — ` +
              registered.map((p) => p.replace("@cinatra-ai/", "")).join(", "),
          );
        }

        // RUNTIME RENDERER ADMISSION (epic #1620 M1 Slice B, cinatra#1630): drive
        // every registered artifact package's published client-bundle manifests
        // through the full atomic admission chain (integrity + exact-tuple digest
        // + Ed25519 signature re-verification, fail-closed) so an installed runtime
        // renderer becomes `loadable` on THIS boot without a host rebuild — the
        // multi-process convergence path parallel to the hot-activate admission.
        // Best-effort: an admission failure must never abort boot.
        try {
          const { admitRuntimeArtifactRenderersForRecords } = await import(
            "@/lib/artifacts/admit-runtime-artifact-renderers"
          );
          const admitted = await admitRuntimeArtifactRenderersForRecords(registeredRecords);
          const ok = admitted.filter((a) => a.ok);
          if (admitted.length) {
            console.info(
              `[boot] runtime renderer admission: ${ok.length}/${admitted.length} client-bundle slot(s) admitted` +
                (ok.length < admitted.length
                  ? ` — refused: ${admitted.filter((a) => !a.ok).map((a) => `${a.packageName.replace("@cinatra-ai/", "")}:${a.slot}(${a.reason})`).join(", ")}`
                  : ""),
            );
          }
        } catch (err) {
          console.warn(
            "[boot] runtime renderer admission threw (non-fatal):",
            err instanceof Error ? err.message : err,
          );
        }
        // CLAIM-ACTIVATION BACKSTOP (cinatra#1493): the install-anchor hook is
        // NON-THROWING — a claim activation that failed/raced at install time
        // ended as a console.warn with nothing re-driving it. Re-fire the
        // idempotent hook here for every registered install-active artifact
        // package (validators are in the registry from the rescan above, so
        // the fail-closed activation gate can resolve them): a healthy install
        // no-ops, a failed one converges. Best-effort — never aborts boot.
        try {
          const { runInstallAnchorClaimBackstop } = await import(
            "@/lib/objects/artifact-claim-install-anchor"
          );
          const backstop = await runInstallAnchorClaimBackstop(registeredRecords);
          if (backstop.converged || backstop.failed) {
            console.info(
              `[boot] claim-activation backstop: converged=${backstop.converged} ` +
                `failed=${backstop.failed} skipped=${backstop.skipped}`,
            );
          }
        } catch (err) {
          console.warn(
            "[boot] claim-activation backstop threw (non-fatal):",
            err instanceof Error ? err.message : err,
          );
        }
      },
    },
    {
      name: "required-activation-assert",
      policy: "fatal",
      run: async () => {
        // After BOTH boot loaders ran, assert every REQUIRED serverEntry extension
        // actually activated. console.error always; THROWS outside development (a
        // prod boot must not come up half-wired). Kill-switchable for emergency
        // operability. The throw makes this `fatal` phase abort boot in prod.
        const { assertRequiredExtensionActivations } = await import(
          "@/lib/required-extension-activation"
        );
        assertRequiredExtensionActivations(bootActivationResults);
      },
    },
    {
      name: "extension-closure-gate",
      policy: "fatal",
      run: async () => {
        // Extension dependency-closure + required-in-prod boot gate (issue #78).
        // PROD: awaited + throwing (fail closed). DEV: fire-and-forget pure
        // advisory (never throws). The dev/prod split lives inside this body, so
        // the phase only throws — and only then aborts boot — in production.
        const { enforceExtensionClosureAtBoot } = await import(
          "@/lib/extension-closure-boot-gate"
        );
        if (process.env.CINATRA_RUNTIME_MODE === "development") {
          void enforceExtensionClosureAtBoot().catch((err) => {
            console.warn("[extension-closure] dev advisory failed (non-fatal):", err);
          });
          return;
        }
        await enforceExtensionClosureAtBoot();
      },
    },
    {
      name: "install-op-boot-cleanup",
      policy: "retryable",
      run: async () => {
        // install-op boot-orphan cleanup. A process killed mid-install leaves an
        // extension_install_ops row in a NON-terminal phase. Journal-unwind any
        // op idle beyond the threshold. Idempotent + best-effort: a transient DB
        // error here must NOT crash boot. Kill-switchable.
        if (process.env.CINATRA_DISABLE_INSTALL_OP_BOOT_CLEANUP === "true") {
          return SKIPPED_BY_KILL_SWITCH("CINATRA_DISABLE_INSTALL_OP_BOOT_CLEANUP");
        }
        const { withBootExtensionLock } = await import("@cinatra-ai/agents/materialize-agent-package");
        const { listUnfinalizedInstallOps, compensateOrphanInstallOp } = await import(
          "@/lib/extension-install-ops"
        );
        // Only sweep ops idle for >=5 minutes so an install in-flight in another
        // worker is never compensated out from under it.
        const STALE_MS = 5 * 60 * 1000;

        // dependency-BATCH sweep FIRST (#180). The batch sweeper OWNS batch-member
        // ops; the per-op cleanup below SKIPS ops owned by STILL-ACTIVE batches.
        const { sweepStaleInstallBatches, collectActiveBatchMemberKeys, gcOrphanedSideBySideCapsules } =
          await import("@/lib/extension-install-batch");
        // Collect the batch-owned (package, org) keys BEFORE sweeping.
        // FAIL-CLOSED (cinatra#158): if the active-batch key collection FAILS, we
        // cannot tell which orphan ops are owned by a still-active batch, so we SKIP
        // the per-op cleanup this boot (retries next boot) rather than risk
        // compensating a live batch member out from under its running install.
        let activeBatchKeys: Set<string> | null;
        try {
          activeBatchKeys = await collectActiveBatchMemberKeys();
        } catch (err) {
          console.warn(
            "[boot] active-batch key collection failed — SKIPPING per-op orphan cleanup this boot (fail-closed; retries next boot):",
            err,
          );
          activeBatchKeys = null;
        }
        try {
          const { swept } = await sweepStaleInstallBatches({ olderThanMs: STALE_MS });
          if (swept > 0) {
            console.info(`[boot] compensated ${swept} stale dependency install batch(es) from the ledger`);
          }
        } catch (err) {
          console.warn("[boot] install-batch sweep failed (non-fatal):", err);
        }

        // cinatra#1040 S6: orphan-GC — clear SPENT side-by-side declaration
        // capsules a crash left on TERMINAL batches (after the stale sweep,
        // which owns the capsules of still-active batches). Non-fatal.
        try {
          const { cleared } = await gcOrphanedSideBySideCapsules();
          if (cleared > 0) {
            console.info(`[boot] orphan-GC cleared ${cleared} spent side-by-side grant capsule(s)`);
          }
        } catch (err) {
          console.warn("[boot] side-by-side capsule orphan-GC failed (non-fatal):", err);
        }

        if (!activeBatchKeys) return;
        const list = () => listUnfinalizedInstallOps(STALE_MS);
        const orphans: Awaited<ReturnType<typeof list>> = [];
        // Without leftovers a start does not wait for the lock. Each one is read again under it.
        for (const op of await list()) {
          const key = `${op.packageName}::${op.orgId ?? "(global)"}`;
          if (activeBatchKeys.has(key)) continue;
          await withBootExtensionLock(async () => {
            if ((await collectActiveBatchMemberKeys()).has(key)) return;
            const current = (await list()).find((row) => row.installOpId === op.installOpId);
            if (!current || current.phase !== op.phase ||
                JSON.stringify(current.updatedAt) !== JSON.stringify(op.updatedAt)) return;
            await compensateOrphanInstallOp(current);
            orphans.push(current);
          });
        }
        if (orphans.length) {
          console.info(
            `[boot] install-ops: rolled back ${orphans.length} orphan install op(s) — ` +
              orphans.map((o) => `${o.packageName.replace("@cinatra-ai/", "")}(${o.phase})`).join(", "),
          );
        }
      },
    },
  ];
}
