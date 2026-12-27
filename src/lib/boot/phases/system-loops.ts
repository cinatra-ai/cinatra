// System-loops boot phases (engineering #302).
//
// The BullMQ recurring-loop seeds + the eager worker registration + the skills
// relocation worker, extracted verbatim from
// `instrumentation.node.ts`. Each seed dedups by a stable jobId (BullMQ-level
// crash-restart dedup) and self-reschedules in the handler — the boot job only
// PRIMES the loop. All `retryable`/`degraded`: each had its own log+swallow
// ("Redis unavailable -> non-fatal"); none aborted boot.
//
// ORDERING preserved: the loop seeds run with skipWorker:true FIRST, then the
// eager worker registration runs AFTER so queued jobs from a prior process are
// drained without waiting for the first user request.
//
// Deliberately NOT importing "server-only": unit tests import the phase list.

import type { BootPhase } from "@/lib/boot/boot-phase";

export function systemLoopPhases(): BootPhase[] {
  return [
    {
      name: "register-job-system-runtime",
      policy: "retryable",
      run: async () => {
        // cinatra#1941 S2 — register the boot-time job-system runtime BEFORE
        // any loop seed below runs, so a system-maintenance job dispatched
        // from a freshly-booted process never observes an empty slot (the
        // ordering guarantee this array's comment already documents for the
        // loop-seeds-then-eager-worker split). MUST stay the first element —
        // pinned by a source-order test (system-loops-job-system-runtime-
        // boot-seed.test.ts). Dynamic-imports the (boot-only)
        // background-jobs-system-frame module ONLY — this phase (and that
        // module) never appear in the locked dev-perf routes' reachable
        // graph, mirroring the runner-slot pattern below (e.g.
        // registerArtifactReviewResumeDeliveryRunner), which wires an
        // implementation module into a slot the dispatcher/registry read
        // WITHOUT importing it themselves.
        const {
          registerJobSystemRuntime,
          runWithJobFrame,
          buildJobSystemIdentity,
          auditUnclassifiedRefusal,
          auditFrameAnomaly,
        } = await import("@/lib/background-jobs-system-frame");
        registerJobSystemRuntime({
          runWithJobFrame,
          buildSystemIdentity: buildJobSystemIdentity,
          auditUnclassifiedRefusal,
          auditFrameAnomaly,
        });
        console.log("[background-jobs-system-frame] job-system runtime registered at boot");
        // cinatra#5075 — the extension package-job dispatcher and its
        // per-organisation check, by the same slot pattern (boot-only modules).
        const { registerExtensionJobAccess } = await import("@/lib/extension-job-access");
        registerExtensionJobAccess();
        const { registerExtensionJobDispatch } = await import("@/lib/extension-job-dispatch");
        registerExtensionJobDispatch();
      },
    },
    {
      name: "seed-litellm-pricing-sync",
      policy: "retryable",
      run: async () => {
        // Schedule weekly LiteLLM pricing sync (one-time at startup). BullMQ
        // deduplicates by jobId, so restarts don't create duplicates.
        //
        // While no price list is stored, a new job is first due after a minute
        // instead of a week (cinatra#5066). It is the weekly job itself: the one
        // jobId makes it one read however many processes boot together, a job
        // that already waits keeps its time, and a failed read re-delays it by
        // a week like any other cycle.
        let listStored = true;
        try {
          const { hasStoredPriceList } = await import("@cinatra-ai/metric-cost-api");
          listStored = hasStoredPriceList();
        } catch (err) {
          console.warn("[metric-cost-api] could not read the stored price list; keeping the weekly schedule:", err);
        }
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          LITELLM_PRICING_SYNC_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.LITELLM_PRICING_SYNC,
          {},
          {
            jobId: LITELLM_PRICING_SYNC_LOOP_JOB_ID,
            delay: listStored ? 7 * 24 * 60 * 60 * 1000 : 60_000, // 7 days, or 1 minute
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          listStored
            ? "[metric-cost-api] LiteLLM weekly sync scheduled (7-day delay)"
            : "[metric-cost-api] no price list stored: the weekly sync is due in 1 minute unless a job already waits",
        );
      },
    },
    {
      name: "seed-audit-retention-sweep",
      policy: "retryable",
      run: async () => {
        // Seed the daily audit-log retention sweep (one-time at startup; BullMQ
        // dedups by jobId). The worker handler self-reschedules at 24h cadence.
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          AUDIT_RETENTION_ENFORCE_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.AUDIT_RETENTION_ENFORCE,
          {},
          {
            jobId: AUDIT_RETENTION_ENFORCE_LOOP_JOB_ID,
            delay: 24 * 60 * 60 * 1000, // 24h
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log("[authz/audit] daily retention sweep scheduled (24h delay)");
      },
    },
    {
      name: "seed-extension-newest-versions-refresh",
      policy: "retryable",
      run: async () => {
        // Seed the hourly run that stores the newest version of each package. The
        // handler self-reschedules at 1h cadence after each run via moveToDelayed.
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          EXTENSION_NEWEST_VERSIONS_REFRESH_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.EXTENSION_NEWEST_VERSIONS_REFRESH,
          {},
          {
            jobId: EXTENSION_NEWEST_VERSIONS_REFRESH_LOOP_JOB_ID,
            delay: 60 * 60 * 1000, // 1h
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log("[extension-newest-versions-refresh] hourly loop scheduled (1h delay)");
      },
    },
    {
      name: "seed-vendor-application-reconcile",
      policy: "retryable",
      run: async () => {
        // Seed the vendor-application state reconcile loop. The handler
        // self-reschedules at 5-min cadence after each run via moveToDelayed.
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          VENDOR_APPLICATION_STATE_RECONCILE_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.VENDOR_APPLICATION_STATE_RECONCILE,
          {},
          {
            jobId: VENDOR_APPLICATION_STATE_RECONCILE_LOOP_JOB_ID,
            delay: 5 * 60 * 1000, // 5m
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[vendor-application-state-reconcile] 5-minute reconcile loop scheduled (5m delay)",
        );
      },
    },
    {
      name: "seed-pm-schedule-reconcile",
      policy: "retryable",
      run: async () => {
        // Seed the PM schedule reconcile loop (cinatra#318). The handler self-
        // reschedules at ~10-min cadence after each run via moveToDelayed.
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          PM_SCHEDULE_RECONCILE_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.PM_SCHEDULE_RECONCILE,
          {},
          {
            jobId: PM_SCHEDULE_RECONCILE_LOOP_JOB_ID,
            delay: 10 * 60 * 1000, // 10m
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[pm-schedule-reconcile] ~10-minute reconcile loop scheduled (10m delay)",
        );
      },
    },
    {
      name: "seed-graphiti-projection-repair",
      policy: "retryable",
      run: async () => {
        // Schedule the Graphiti projection repair loop. The shared jobId is the
        // BullMQ-level dedup key: on crash-restart, re-enqueuing the same jobId
        // returns the existing delayed job rather than creating a duplicate loop.
        const { enqueueBackgroundJob, BACKGROUND_JOB_NAMES, GRAPHITI_PROJECTION_REPAIR_LOOP_JOB_ID } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.GRAPHITI_PROJECTION_REPAIR,
          {},
          {
            jobId: GRAPHITI_PROJECTION_REPAIR_LOOP_JOB_ID,
            delay: 30_000,
            skipWorker: true,
            overwriteIfStale: true,
            inheritActorContext: false,
          },
        );
        console.log("[graphiti-projection-repair] repair loop scheduled (30s delay)");
      },
    },
    {
      name: "seed-artifact-provider-cache-evict",
      policy: "retryable",
      run: async () => {
        // Schedule the provider-file ref-cache eviction sweep (4h period, 5min
        // initial delay so boot traffic settles first). The handler re-delays THIS
        // canonical job in place (moveToDelayed) each cycle.
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          ARTIFACT_PROVIDER_CACHE_EVICT_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.ARTIFACT_PROVIDER_CACHE_EVICT,
          {},
          {
            jobId: ARTIFACT_PROVIDER_CACHE_EVICT_LOOP_JOB_ID,
            delay: 5 * 60_000,
            skipWorker: true,
            overwriteIfStale: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[artifact-provider-cache-evict] loop scheduled (5m initial delay, 4h period)",
        );
      },
    },
    {
      name: "seed-extension-store-gc-reap",
      policy: "retryable",
      run: async () => {
        // Seed the extension-store GC reaper loop (cinatra#796). The GC itself
        // NEVER runs at boot — boot only creates this delayed job; the worker
        // handler enforces the `current + 2` per-{kind, slug} retention and
        // self-reschedules at 24h cadence via moveToDelayed.
        //
        // The reaper IMPLEMENTATION is registered here (boot-only graph)
        // rather than imported by the handler registry: the registry sits in
        // the locked dev-perf routes' reachable graph (route-graph ratchet),
        // and maintenance-only code must not ride in every enqueuer's
        // request-path graph. Register BEFORE seeding so the loop can never
        // fire against an empty slot in this process.
        const { registerExtensionStoreReaper } = await import("@/lib/background-jobs-registry");
        const { reapExtensionStore } = await import("@/lib/extension-store-reaper");
        registerExtensionStoreReaper(() => reapExtensionStore());
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          EXTENSION_STORE_GC_REAP_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.EXTENSION_STORE_GC_REAP,
          {},
          {
            jobId: EXTENSION_STORE_GC_REAP_LOOP_JOB_ID,
            delay: 24 * 60 * 60 * 1000, // 24h
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log("[extension-store-gc-reap] daily store GC reap scheduled (24h delay)");
      },
    },
    {
      name: "seed-extension-auto-update",
      policy: "retryable",
      run: async () => {
        // Seed the in-app extension auto-update loop (cinatra#1042) — ONLY
        // when the master flag is enabled. Default OFF: with the flag unset
        // the loop is NOT seeded at all this boot (no job, no runner) and
        // this phase only logs the fact. NOTE: a canonical job left over from
        // a previously-ENABLED boot is not removed here — it keeps re-delaying
        // as an inert no-op (the runner slot stays empty and the cycle
        // re-checks the flag), which is safer than boot-time queue removal.
        //
        // The cycle IMPLEMENTATION is registered here (boot-only graph)
        // rather than imported by the handler registry — same route-graph-
        // ratchet posture as the GC reaper above. Register BEFORE seeding so
        // the loop can never fire against an empty slot in this process.
        const { isExtensionAutoUpdateEnabled, runExtensionAutoUpdateCycle } =
          await import("@/lib/extension-auto-update");
        if (!isExtensionAutoUpdateEnabled()) {
          console.log(
            "[extension-auto-update] disabled (CINATRA_EXTENSION_AUTO_UPDATE is not \"true\") — loop not seeded this boot",
          );
          return;
        }
        const { registerExtensionAutoUpdateRunner } = await import(
          "@/lib/background-jobs-registry"
        );
        registerExtensionAutoUpdateRunner(() => runExtensionAutoUpdateCycle());
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          EXTENSION_AUTO_UPDATE_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.EXTENSION_AUTO_UPDATE,
          {},
          {
            jobId: EXTENSION_AUTO_UPDATE_LOOP_JOB_ID,
            delay: 60 * 60 * 1000, // 1h initial (post-boot settle + one run of the newest-versions loop first); 24h cadence thereafter
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[extension-auto-update] enabled — daily auto-update loop scheduled (1h initial delay)",
        );
      },
    },
    {
      name: "seed-environment-layer-gc-reap",
      policy: "retryable",
      run: async () => {
        // Seed the L1 environment-layer retention GC reaper loop (exec-plane S3
        // A3, cinatra#1708). The GC NEVER runs at boot — boot only creates this
        // delayed job; the worker handler runs the advisory-lock-serialized
        // delete→commit→rmi reap over the durable layer store (reached via the
        // A2 DI slot, no-op when the slot is not `ready`) and self-reschedules at
        // 24h cadence via moveToDelayed. Unlike the extension-store reaper this
        // seed registers NO runner — the reap implementation lives in the A2
        // execution service registered by the environment-execution-service boot
        // phase, so this phase only PRIMES the delayed loop.
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          ENVIRONMENT_LAYER_GC_REAP_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.ENVIRONMENT_LAYER_GC_REAP,
          {},
          {
            jobId: ENVIRONMENT_LAYER_GC_REAP_LOOP_JOB_ID,
            delay: 24 * 60 * 60 * 1000, // 24h
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log("[environment-layer-gc-reap] daily L1 layer GC reap scheduled (24h delay)");
      },
    },
    {
      // THE RUN FOLDER'S RETENTION TIER (cinatra#3030, item 0.21): "deleted
      // after pickup plus a grace period". The sweep is pure and takes no
      // lock, so it runs where the pickup runs — once at boot, and again after
      // every pickup (see default-road-pickup-run.ts). Without a caller the
      // grace period would be a rule nothing applies.
      name: "run-folder-retention-sweep",
      policy: "retryable",
      run: async () => {
        const { sweepRunFolders } = await import("@/lib/artifacts/run-folder-retention");
        const summary = await sweepRunFolders();
        console.log(
          `[run-folder-retention] boot sweep: ${summary.deleted} of ${summary.scanned} ` +
            "run folder(s) deleted",
        );
      },
    },
    {
      name: "seed-unbound-output-derive-sweep",
      policy: "retryable",
      run: async () => {
        // Seed the unbound-output derivation reconciliation sweep (cinatra#1893,
        // epic #1883 A5). The sweep NEVER runs at boot — boot only creates this
        // delayed job; the worker handler drains `pending` outbox rows / reclaims
        // expired `deriving` leases and self-reschedules at ~5-min cadence via
        // moveToDelayed. It is the backstop for a lost/crashed one-shot derive
        // enqueue.
        //
        // The derivation IMPLEMENTATION is registered here (boot-only graph)
        // through the runner slot rather than imported into
        // background-jobs-registry — same route-graph-ratchet posture as the
        // GC reaper / auto-update runners: the registry sits in the LOCKED
        // dev-perf routes' graph, so the derivation core must not be reachable
        // (even dynamically) from it. Register BEFORE seeding so neither the loop
        // NOR the one-shot derive handler can observe an empty slot on a healthy
        // boot.
        // THE DEFAULT ROAD's pickup core (cinatra#3029, epic #3023 W5) is
        // registered into its runner slot HERE, on the boot-only graph, for the
        // same route-graph-ratchet reason the derivation runner is: the WayFlow
        // terminal path (packages/agents/src/execution.ts) sits in the reachable
        // graph of the LOCKED dev-perf routes, so it reads the slot instead of
        // importing the pickup, the ladder, the artifact writer and the pooled-db
        // modules behind them. Registered FIRST, before anything can complete a
        // run in this bundle.
        const { registerDefaultRoadPickupRunner } = await import(
          "@cinatra-ai/agents"
        );
        const { runDefaultRoadPickup } = await import(
          "@/lib/artifacts/default-road-pickup-run"
        );
        registerDefaultRoadPickupRunner({
          pickup: (input) => runDefaultRoadPickup(input),
        });
        console.log("[default-road] pickup runner registered");

        const { registerUnboundOutputDerivationRunner } = await import(
          "@/lib/background-jobs-registry"
        );
        const { deriveUnboundRunOutput, sweepPendingUnboundDerivations } =
          await import("@/lib/artifacts/unbound-output-derivation");
        registerUnboundOutputDerivationRunner({
          derive: (input) => deriveUnboundRunOutput(input),
          sweep: () => sweepPendingUnboundDerivations(),
        });
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          UNBOUND_OUTPUT_DERIVE_SWEEP_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.UNBOUND_OUTPUT_DERIVE_SWEEP,
          {},
          {
            jobId: UNBOUND_OUTPUT_DERIVE_SWEEP_LOOP_JOB_ID,
            delay: 5 * 60 * 1000, // 5m
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[unbound-output-derive-sweep] ~5-minute reconcile loop scheduled (5m delay)",
        );
      },
    },
    {
      name: "bind-artifact-review-gate-seam",
      policy: "retryable",
      run: async () => {
        // Bind the run executor's artifact-review gate seam (cinatra#1796) to the
        // live #2009 store, BEFORE any run can reach a marked gate. execution.ts
        // reads this seam off globalThis (never importing the store — that would
        // grow every locked route's reachable graph and trip the route-graph
        // ratchet); the binder lives in the boot graph so the store rides only
        // boot, never a route. Idempotent (last write wins).
        const { bindArtifactReviewGateSeam } = await import(
          "@cinatra-ai/agents/artifact-review-gate-seam"
        );
        bindArtifactReviewGateSeam();
        console.log("[artifact-review-gate] gate seam bound to the #2009 store at boot");
      },
    },
    {
      name: "seed-artifact-review-resume-delivery",
      policy: "retryable",
      run: async () => {
        // Seed the artifact-review resume-delivery drain (cinatra#1796, epic
        // #1620 S13). The drain NEVER runs at boot — boot only creates this
        // delayed job; the worker handler leases pending review-decision resume
        // intents from the #2009 outbox (reclaiming expired `delivering` leases)
        // and delivers each typed approve/reject payload to its paused WayFlow run
        // via the A2A resume, self-rescheduling at ~30-second cadence via
        // moveToDelayed. It is the AT-LEAST-ONCE delivery backstop for the
        // exactly-once-persisted decision intent.
        //
        // The drain IMPLEMENTATION is registered here (boot-only graph) through
        // the runner slot rather than imported into background-jobs-registry —
        // same route-graph-ratchet posture as the sweep runners above: the
        // registry sits in the LOCKED dev-perf routes' graph, so the A2A/execution
        // drain must not be reachable (even dynamically) from it. Register BEFORE
        // seeding so the loop never observes an empty slot on a healthy boot.
        const { registerArtifactReviewResumeDeliveryRunner } = await import(
          "@/lib/background-jobs-registry"
        );
        const { sweepArtifactReviewResumeIntents, sweepPublishDecisionsOnce, sweepDeadSendersOnce } = await import(
          "@cinatra-ai/agents/artifact-review-resume-delivery"
        );
        // cinatra#4150: the publish-decision sweep rides this UNFENCED loop, first in each
        // cycle; its fault is logged and never stops the resume drain. It closes the open
        // decisions of ended runs and finishes unmade stops; since cinatra#6437 it ends no
        // decision because of its age. cinatra#5983: the dead-sender sweep rides it the same way: a run
        // whose sender of a person's answer died leaves `running` with a reason a person can read.
        registerArtifactReviewResumeDeliveryRunner({
          sweep: async () => {
            await sweepPublishDecisionsOnce().catch((err: unknown) => {
              console.error("[publish-decision-sweep] pass failed:", err instanceof Error ? err.name : "error");
            });
            await sweepDeadSendersOnce().catch((err: unknown) => {
              console.error("[dead-sender-sweep] pass failed:", err instanceof Error ? err.name : "error");
            });
            return sweepArtifactReviewResumeIntents();
          },
        });
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          ARTIFACT_REVIEW_RESUME_DELIVERY_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.ARTIFACT_REVIEW_RESUME_DELIVERY,
          {},
          {
            jobId: ARTIFACT_REVIEW_RESUME_DELIVERY_LOOP_JOB_ID,
            delay: 30 * 1000, // 30s
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[artifact-review-resume-delivery] ~30-second resume-delivery drain scheduled (30s delay)",
        );
      },
    },
    {
      name: "seed-lifecycle-review-orchestration",
      policy: "retryable",
      run: async () => {
        // Seed the lifecycle-interceptions S1 loops (cinatra#2039, epic #2037):
        // the ~30s review-orchestration drain (ArtifactProduced outbox → policy-
        // matched review gates) and the ~60s gate-maintenance drain (reject
        // tombstones, TTL expiry, checkpointed-park release). Neither runs at
        // boot — boot only creates the delayed loop jobs.
        //
        // SWITCHED default-ON (the #2047 activation ruling): the whole slice is
        // behind CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION, which is ACTIVE unless a
        // deployment sets it to `off`. On the opted-out path the runner slot is
        // NEVER registered and the loops are NEVER seeded — so no new BullMQ loop
        // appears and the emitters (switched the same way) add no outbox row,
        // keeping the slice INERT for that deployment.
        const { isLifecycleReviewOrchestrationActive } = await import(
          "@/lib/lifecycle/lifecycle-activation"
        );
        if (!isLifecycleReviewOrchestrationActive()) {
          console.log(
            "[lifecycle-review-orchestration] S1 activation switch explicitly OFF — not seeding the orchestration/maintenance loops",
          );
          return;
        }
        // The drain IMPLEMENTATIONS are registered here (boot-only graph) through
        // the runner slot rather than imported into background-jobs-registry —
        // same route-graph-ratchet posture as the sweep runners above: the
        // registry sits in the LOCKED dev-perf routes' graph, so the agents
        // gate/park/outbox + objects-store graph must not be reachable (even
        // dynamically) from it. Register BEFORE seeding so neither loop observes
        // an empty slot on a healthy activated boot.
        const { registerLifecycleReviewRunner } = await import(
          "@/lib/background-jobs-registry"
        );
        const {
          sweepReviewOrchestration,
          sweepLifecycleGateMaintenance,
          drainProducedProductionForRun,
          withProducedProductionLock,
        } = await import("@cinatra-ai/agents/lifecycle-review-orchestration");
        registerLifecycleReviewRunner({
          orchestrate: () => sweepReviewOrchestration(),
          maintain: () => sweepLifecycleGateMaintenance(),
          // cinatra#3007 — the EXECUTOR's inline drain rides the same slot, for
          // the same reason: the run that is about to write a terminal status
          // has to decide its review moment through this store, and the store
          // must stay unreachable from the locked dev-perf routes the executor
          // sits in. Registered here, read from the slot there.
          drainProducedProductionForRun: async (input) => {
            await drainProducedProductionForRun(input);
          },
          withProducedProductionLock,
        });
        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          LIFECYCLE_REVIEW_ORCHESTRATION_LOOP_JOB_ID,
          LIFECYCLE_GATE_MAINTENANCE_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.LIFECYCLE_REVIEW_ORCHESTRATION,
          {},
          {
            jobId: LIFECYCLE_REVIEW_ORCHESTRATION_LOOP_JOB_ID,
            delay: 30 * 1000, // 30s
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.LIFECYCLE_GATE_MAINTENANCE,
          {},
          {
            jobId: LIFECYCLE_GATE_MAINTENANCE_LOOP_JOB_ID,
            delay: 60 * 1000, // 60s
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[lifecycle-review-orchestration] S1 activation ACTIVE (default) — review-orchestration (30s) + gate-maintenance (60s) loops scheduled",
        );
      },
    },
    {
      name: "seed-anthropic-skill-upload-reconcile",
      policy: "retryable",
      run: async () => {
        // Upload-on-install reconcile (cinatra#2092, epic #2086 S5). Boot binds
        // the two seams and seeds the safety-net sweep; NOTHING reconciles at
        // boot itself.
        //
        //   1. the DRAIN runner slot the one-shot kick handler and the sweep
        //      handler both resolve, and
        //   2. the KICK slot `@/lib/database` fires after a catalog / consent
        //      transaction COMMITS.
        //
        // Both are boot-only bindings rather than imports, for the same
        // route-graph-ratchet reason as the runner slots above: the drain core
        // reaches the Anthropic sync/GC services and the @cinatra-ai/llm engine
        // graph, and the kick reaches the BullMQ runtime — neither may be
        // reachable from `background-jobs-registry` / `database`, even
        // dynamically. Register BEFORE seeding so no handler observes an empty
        // slot on a healthy boot.
        //
        // UNCONDITIONAL (no activation fence): the slice is INERT by data, not
        // by flag — the drain no-ops and RECORDS the no-op whenever the
        // workspace Anthropic opt-in is OFF or no API key is configured, and the
        // derived per-skill projection stays `false` until a consent row exists.
        const { bindAnthropicSkillReconcileRuntime } = await import(
          "@/lib/register-anthropic-skill-reconcile-runtime"
        );
        await bindAnthropicSkillReconcileRuntime();

        const {
          enqueueBackgroundJob,
          BACKGROUND_JOB_NAMES,
          ANTHROPIC_SKILL_UPLOAD_RECONCILE_SWEEP_LOOP_JOB_ID,
        } = await import("@/lib/background-jobs");

        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.ANTHROPIC_SKILL_UPLOAD_RECONCILE_SWEEP,
          {},
          {
            jobId: ANTHROPIC_SKILL_UPLOAD_RECONCILE_SWEEP_LOOP_JOB_ID,
            delay: 5 * 60 * 1000, // 5 min
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[anthropic-skill-upload-reconcile] drain runner + commit kick bound; ~5-minute safety-net sweep scheduled",
        );
      },
    },
    {
      name: "seed-lease-expiry-finalizer",
      policy: "retryable",
      run: async () => {
        // Seed the lease-expiry finalizer sweep (cinatra#1940 P4).
        // The sweep NEVER runs at boot — boot only creates this delayed job;
        // the worker handler settles EXPIRED org_archive_lease rows (durable
        // runtime cancel with retry/escalation, then the audited fence
        // settle) and self-reschedules at ~60s cadence via moveToDelayed.
        //
        // The finalizer core is registered here (boot-only graph) through the
        // runner slot rather than imported into background-jobs-registry —
        // same route-graph-ratchet posture as the sweep runners above: the
        // registry sits in the LOCKED dev-perf routes' graph, so the org-write
        // kernel fence + A2A cancel + agents store graph must not be
        // reachable (even dynamically) from it. Register BEFORE seeding so
        // the loop never observes an empty slot on a healthy boot.
        const { registerLeaseExpiryFinalizerRunner } = await import(
          "@/lib/background-jobs-registry"
        );
        const { runLeaseExpiryFinalizerSweep } = await import(
          "@cinatra-ai/agents/lease-expiry-finalizer"
        );
        registerLeaseExpiryFinalizerRunner({
          sweep: () => runLeaseExpiryFinalizerSweep(),
        });
        const { enqueueBackgroundJob, BACKGROUND_JOB_NAMES } = await import(
          "@/lib/background-jobs"
        );
        // Imported directly from the leaf constants module (not the
        // `background-jobs` barrel re-export) — the barrel sits at its
        // file-size ceiling and this leaf is already reachable from this
        // same boot phase via `background-jobs-registry`'s static import
        // above, so this adds no new route-graph edge.
        const { LEASE_EXPIRY_FINALIZE_LOOP_JOB_ID } = await import(
          "@/lib/background-jobs-names"
        );
        await enqueueBackgroundJob(
          BACKGROUND_JOB_NAMES.LEASE_EXPIRY_FINALIZE,
          {},
          {
            jobId: LEASE_EXPIRY_FINALIZE_LOOP_JOB_ID,
            delay: 60 * 1000, // 60s
            overwriteIfStale: true,
            skipWorker: true,
            inheritActorContext: false,
          },
        );
        console.log(
          "[lease-expiry-finalizer] ~60-second lease-expiry sweep loop scheduled (60s delay)",
        );
      },
    },
    {
      name: "eager-background-worker",
      policy: "degraded",
      run: async () => {
        // Eager BullMQ worker registration. The bootstrap enqueues above use
        // skipWorker:true, which never registers the BullMQ Worker. Calling
        // ensureBackgroundJobRuntime() AFTER them registers the Worker before any
        // user request lands, so queued jobs from a prior process drain promptly.
        // Idempotent; Redis unavailable -> degraded (jobs wait until the runtime
        // comes up via a later lazy enqueue).
        const { ensureBackgroundJobRuntime } = await import("@/lib/background-jobs");
        await ensureBackgroundJobRuntime();
        console.log("[background-jobs] worker registered eagerly at boot");
      },
    },
    {
      name: "skills-relocation-worker",
      policy: "degraded",
      run: async () => {
        // Relocation worker boot. The crash-recovery sweep MUST run BEFORE
        // startRelocationWorker(): the recovery pass reconciles 'in_progress' rows
        // left over from a crash mid-rename; if the worker started first it would
        // ignore those rows and silently leak partial renames forever.
        const { recoverPendingMoves, startRelocationWorker } = await import(
          "@cinatra-ai/skills"
        );
        await recoverPendingMoves();
        await startRelocationWorker();
        console.log("[skills-relocation] relocation worker started at boot");
      },
    },
  ];
}
