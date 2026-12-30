// Boot orchestrator (engineering #302).
//
// `instrumentation.node.ts#register()` used to BE the implementation body for
// every boot side effect (~30 inline blocks). This module is the orchestrator: it
// runs the extracted phase modules in the SAME order, through the policy-aware
// `runBootPhase` runner, recording each outcome in the boot-state readiness
// surface. `register()` becomes a thin shim: install fatal handlers, guard the
// build phase, then `await runBoot()`.
//
// ORDER IS PRESERVED VERBATIM from the original file (see the inline markers).
// The two dev blocks that were DETACHED (fire-and-forget) stay detached AND keep
// their ORIGINAL, DIFFERENT interleave points: block 1 (agents/skills scan) fires
// EARLY (right after install-op cleanup, before the always-on system services);
// block 2 (dev-auto-setup) fires LAST (the trailing statement). Both are started
// WITHOUT awaiting so the dev server still starts serving ~18s sooner.
//
// STARTUP DEADLINE (cinatra#2554): the sequence runs under an `unref()`ed 180 s
// deadline. Every phase below is AWAITED before anything is served, so a phase
// that blocks forever used to present as a completely silent hang. The watchdog
// records a phase marker at each await boundary and, on the deadline, logs a loud
// diagnostic NAMING the in-flight phase — then exits non-zero in dev, or repeats
// the diagnostic every 60 s and keeps waiting in prod. See boot-stall-watchdog.ts.
//
// Deliberately NOT importing "server-only": vitest unit tests import this module.

import { beginBoot, markBootReady } from "@/lib/boot/boot-state";
import { runBootPhase, type BootPhase } from "@/lib/boot/boot-phase";
import {
  armBootStallWatchdog,
  type BootStallWatchdog,
} from "@/lib/boot/boot-stall-watchdog";
import { coreBootPhases } from "@/lib/boot/phases/core-boot";
import { schemaVersionPreconditionPhases } from "@/lib/boot/phases/schema-version-precondition";
import { extensionActivationPhases } from "@/lib/boot/phases/extension-activation";
import { unfinishedExtensionRemovalPhases } from "@/lib/boot/phases/unfinished-extension-removal";
import { requiredExtensionMaterializePhases } from "@/lib/boot/phases/required-extension-materialize";
import { agentMarkerBackfillPhases } from "@/lib/boot/phases/agent-marker-backfill";
import { bundledSkillRegistrationPhases } from "@/lib/boot/phases/bundled-skill-registration";
import { bundledArtifactClaimHealPhases } from "@/lib/boot/phases/bundled-artifact-claim-heal";
import { skillsCatalogRebuildPhases } from "@/lib/boot/phases/skills-catalog-rebuild";
import { agentRuntimeDepBackfillPhases } from "@/lib/boot/phases/agent-runtime-dep-backfill";
import { agentTemplateOrgReconcilePhases } from "@/lib/boot/phases/agent-template-org-reconcile";
import { dashboardContributionReconcilePhases } from "@/lib/boot/phases/dashboard-contribution-reconcile";
import { dashboardTemplateMaterializePhases } from "@/lib/boot/phases/dashboard-template-materialize";
import { agentMountProjectionPhases } from "@/lib/boot/phases/agent-mount-projection";
import { requiredEnvNotePhases } from "@/lib/boot/phases/required-env-note";
import { userStoreMountCheckPhases } from "@/lib/boot/phases/user-store-mount-check";
import { artifactDataRootGuardPhases } from "@/lib/boot/phases/artifact-data-root-guard";
import { runDataRootGuardPhases } from "@/lib/boot/phases/run-data-root-guard";
import { bootDegradeProbePhases } from "@/lib/boot/phases/boot-degrade-probe";
import { providerConnectionBootstrapPhases } from "@/lib/boot/phases/provider-connection-bootstrap";
import { executionPlaneHealthPhases } from "@/lib/boot/phases/execution-plane-health";
import { environmentExecutionServicePhases } from "@/lib/boot/phases/environment-execution-service";
import { executionBrokerPhases } from "@/lib/boot/phases/execution-broker";
import { systemServicesPhases } from "@/lib/boot/phases/system-services";
import { systemLoopPhases } from "@/lib/boot/phases/system-loops";
import {
  devAgentIngestPhases,
  devAwaitedPhases,
  startDetachedDevExtensionsPhase,
  startDetachedDevAutoSetupPhase,
} from "@/lib/boot/phases/dev-boot";
import type { ActivationResult } from "@cinatra-ai/sdk-extensions";
import { connectorAutoSetupAllowed } from "@/lib/install-profile";

/** Injectable seams so the orchestrator sequence is unit-testable. */
export type RunBootDeps = {
  isDevMode?: () => boolean;
  /** cinatra#4098: may the detached connector auto-setup start outside development (a preview instance)? */
  isConnectorAutoSetupMode?: () => boolean;
  runPhase?: typeof runBootPhase;
  startDetachedDevExtensions?: typeof startDetachedDevExtensionsPhase;
  startDetachedAutoSetup?: typeof startDetachedDevAutoSetupPhase;
  /** The #2554 startup deadline. Injectable so the fake-timer guard can drive it. */
  armStallWatchdog?: typeof armBootStallWatchdog;
};

function inDevMode(): boolean {
  return process.env.CINATRA_RUNTIME_MODE === "development";
}

// cinatra#4098: a preview instance (the `preview` install profile on a
// production runtime) also runs the connector auto-setup; a production
// deployment never does. Every other dev-only step keeps reading `inDevMode`.
function inConnectorAutoSetupMode(): boolean {
  return connectorAutoSetupAllowed(process.env);
}

/**
 * Run the full boot sequence under the #2554 bounded startup deadline.
 *
 * The deadline is armed BEFORE the first phase and disarmed once boot reaches
 * ready — or aborts. Its whole job is to make a stalled boot LOUD: every awaited
 * phase runs before anything is served, so a phase that blocks forever used to
 * present as a silent hang with no output at all. See boot-stall-watchdog.ts.
 */
export async function runBoot(deps: RunBootDeps = {}): Promise<void> {
  const { isDevMode = inDevMode, armStallWatchdog = armBootStallWatchdog } = deps;

  const watchdog = armStallWatchdog({ isDevMode });
  try {
    await runBootSequence(deps, watchdog);
  } finally {
    // Ready OR aborted — either way the deadline has nothing left to narrate.
    watchdog.disarm();
  }
}

/**
 * The ordered boot sequence. Mirrors the original `register()` body order
 * exactly. Each phase is recorded in the boot-state surface; a `fatal` phase that
 * throws aborts boot (the throw propagates out of `register()` as before).
 */
async function runBootSequence(deps: RunBootDeps, watchdog: BootStallWatchdog): Promise<void> {
  const {
    isDevMode = inDevMode,
    isConnectorAutoSetupMode = inConnectorAutoSetupMode,
    runPhase = runBootPhase,
    startDetachedDevExtensions = startDetachedDevExtensionsPhase,
    startDetachedAutoSetup = startDetachedDevAutoSetupPhase,
  } = deps;

  beginBoot();
  const dev = isDevMode();

  const run = async (phases: BootPhase[]): Promise<void> => {
    for (const phase of phases) {
      // #2554 phase markers: plain strings recorded at the EXISTING await
      // boundary so the startup deadline can NAME the phase still in flight.
      // Pure bookkeeping — no behavioral change to the phase or its policy.
      watchdog.phaseStarted(phase.name);
      try {
        await runPhase(phase);
      } finally {
        watchdog.phaseFinished(phase.name);
      }
    }
  };

  // Shared activation-results accumulator threaded through the dual loaders and
  // consumed by the required-activation assert (preserves the original shared
  // `bootActivationResults` array semantics exactly).
  const bootActivationResults: ActivationResult[] = [];

  // ── core boot: DI wiring, migrations, cache warm, identity, marketplace ──────
  await run(coreBootPhases());

  // ── schema-version precondition (cinatra#789 item 4) ─────────────────────────
  // AFTER core-migrations ran the chain `up`, BEFORE extension activation. In the
  // normal prod path applied==shipped so this passes; it catches the case where the
  // migrate step was SKIPPED (DB reachable now but couldn't run) yet the schema is
  // behind — a CLEAR abort instead of a cryptic downstream error. Prod fatal.
  await run(schemaVersionPreconditionPhases());

  // ── extension activation: dual loaders + required-set enforcement + cleanup ──
  await run(unfinishedExtensionRemovalPhases("early"));
  await run(extensionActivationPhases(bootActivationResults));

  // ── bundled artifact claim heal (cinatra#4158) ─────────────────────────────────
  // ALWAYS-ON (dev AND prod), right after extension activation, whose static
  // seeder wrote the image-bundled packages' platform rows. That seeder writes
  // no artifact type claim, and the claim-activation backstop above only
  // re-fires for runtime-store packages, so this phase runs the cinatra#2536
  // repair for every image-bundled artifact package whose row is live.
  // Idempotent; `retryable`: a failure logs and boot continues.
  await run(bundledArtifactClaimHealPhases());

  // ── required-extension OAS materialize (cinatra-ai/ops#436) ───────────────────
  // PROD: fail-closed reconcile of the image-baked required-extension OAS seed
  // into the live agent-install dir, so a new image tag REFRESHES the on-disk
  // `<vendor>/<slug>/cinatra/oas.json` trees that WayFlow + the host scan (the
  // ops#431 frozen-volume regression). Runs AFTER core boot (DB/identity) and
  // BEFORE the marker backfill below, so markers backfill against the freshly
  // materialized tree. DEV: non-fail-closed no-op when no seed is baked (the dev
  // git-native scan owns the tree). `fatal` policy — the dev/prod split is in the
  // phase body, so it only aborts boot in production.
  // ── user-store durable-mount check (cinatra#789 item 5) ──────────────────────
  // Probe the durable extension data root BEFORE the required-set reconcile and
  // the agent-mount projection below CREATE `<root>/.agent-mount` (cinatra#793):
  // the mount now lives INSIDE the data root, so probing after them would see a
  // dir the app itself just created and a missing durable mount would go
  // silently undetected. Retryable, non-blocking — the deficit is surfaced in
  // health degradedPhases + logs, never gates the deploy.
  await run(userStoreMountCheckPhases());

  // ── artifact data-root stranded-bytes guard (cinatra#926) ────────────────────
  // AFTER core boot (DB up, schema ensured), alongside the durable-mount checks:
  // warn loudly when artifact_blobs rows exist but the resolved artifact root has
  // no orgs/ dir (a mis-pointed root, not data loss). Read-only + retryable —
  // never gates the deploy.
  await run(artifactDataRootGuardPhases());
  // The THIRD data root (cinatra#3030, item 0.21): the run folder, guarded the
  // same way — an unwritable root makes every staged file invisible to the
  // pickup, which reads as an agent that wrote nothing.
  await run(runDataRootGuardPhases());

  await run(requiredExtensionMaterializePhases());

  // ── agent runtime-mount projection (cinatra#793) ──────────────────────────────
  // The agent runtime mount (`<extension-data-root>/.agent-mount`) is a
  // rebuildable projection of the unified content-addressed store. Self-heal it
  // here: any installed (active|locked) agent-kind canonical row with a trusted
  // finalized store digest whose mount slug dir is MISSING is re-projected
  // store→mount (fresh volume / wiped mount / crash-between-finalize-and-
  // materialize). AFTER the required-set reconcile above (same mount), BEFORE
  // the marker backfill below (markers must cover the projected dirs before
  // WayFlow reloads). `degraded`: per-package failures log and boot continues.
  await run(agentMountProjectionPhases());

  // ── agent published-marker self-heal (engineering #418) ──────────────────────
  // PROD-SAFE, always-on (dev AND prod). AWAITED here — before the dev detached
  // scan starts and before markBootReady() — so every installed agent's
  // `.cinatra-published.json` marker is present + matches its `oas.json` by the
  // time wayflow's loader scans. Idempotent / never clobbers a valid marker /
  // skips in-progress drafts (see the phase module). `degraded`: a failure logs
  // and boot continues (an unrepairable agent stays gated, as it did pre-#418).
  await run(agentMarkerBackfillPhases());

  // ── agent runtime-dependency projection backfill (cinatra#1056) ──────────────
  // Re-project each installed template's canonical dependency edges onto the two
  // runtime-gate columns the run layer reads (connector preflight + orchestrator
  // readiness). AFTER the extension activation + agent-mount phases above so the
  // canonical rows are loaded. `retryable`: a backfill failure logs and boot
  // continues (the pass is idempotent and retries next boot).
  await run(agentRuntimeDepBackfillPhases());

  // ── agent-template owning-org reconcile (cinatra#2619) ───────────────────────
  // MANDATORY, always-on (dev AND prod). Heals every template the bundled-agent
  // import seeded BEFORE any organization existed — the rows that carry
  // `owner_level='organization'` with no `org_id`/`owner_id` and make
  // `assertActorWithinAgentTemplateScope` deny every run with `unknown_scope`.
  // AFTER core-boot (its DDL backfill has stamped the level) and after the
  // extension/agent phases above, so this pass sees every row they wrote.
  // `degraded`: a failure logs and boot continues; the pass is idempotent and
  // retries next boot.
  await run(agentTemplateOrgReconcilePhases());


  // ── bundled colocated-skill registration (cinatra#2398) ───────────────────────
  // ALWAYS-ON (dev AND prod), immediately BEFORE the rebuild below. The
  // equivalent scan used to exist only on the detached DEV block further down,
  // so a production boot left every image-bundled extension's co-located
  // SKILL.md out of the catalog until something lazily self-healed it. Ordered
  // here so the rebuild that follows merges — and fences — a catalog that
  // already holds those rows. `degraded`: a failure logs and boot continues
  // (the lazy resolver still self-heals on demand, as before).
  await run(bundledSkillRegistrationPhases());

  // ── skills-catalog explicit rebuild (cinatra#1364) ────────────────────────────
  // AFTER extension activation + the materialize/projection phases above, so the
  // scanner merges the on-disk skill trees those phases produced. `degraded`: a
  // failure logs and boot continues (the legacy read path still self-heals).
  await run(skillsCatalogRebuildPhases());

  // (The dormant assistant-thread mirror backfill boot phase was RETIRED in the
  // cinatra#1037 PR2 write cutover: the structured mirror is now the sole writer
  // and the legacy chat_threads INSERT is dropped, so there is no dormant legacy
  // corpus left to shadow at boot. The one-time production cleanup of any
  // pre-guard backfilled durable content is the cutover-marker-cutoff purge in
  // src/lib/assistant-thread-dormant-content-purge.ts, run out-of-band.)

  // -- dashboardContribution adoption reconcile (cinatra#1628, S11c) ------------
  // The LIVE TRIGGER for the S11b adoption reconciler. AFTER extension activation
  // (the install store + generated manifest are loaded) so a successor meaning
  // pack (kind:"artifact" since cinatra#1896) that declares `adopts` re-homes
  // recoverably-archived orphan dashboard rows onto itself on boot. DORMANT until
  // a legacy orphan exists AND a successor ships;
  // `retryable` (idempotent, soft-failing, kill-switchable).
  await run(dashboardContributionReconcilePhases());

  // -- dashboard-template materialize (cinatra#1896 Scope 2 install trigger) -----
  // The LIVE TRIGGER for materializeExtensionTemplate (which had no app-side caller
  // on main). AFTER extension activation + the adoption reconcile above, so a
  // kind:"artifact" pack shipping a form:"dashboard" template materializes its
  // dashboard — with the paired substrate twin + the #1896 meaning assertion — on
  // the first boot after it ships. DORMANT until such a pack is installed;
  // `retryable` (idempotent, soft-failing, kill-switchable).
  await run(dashboardTemplateMaterializePhases());


  // ── dev block 1, first half: the git-native agent ingest (AWAITED) ───────────
  // Original interleave point: right after install-op cleanup, before the
  // always-on system services. AWAITED since cinatra#3626 — detached, it finished
  // after the instance had begun serving, so a freshly prepared instance was
  // incomplete until it was started a second time. AFTER the always-on
  // `agent-marker-backfill` phase above, which is what that ordering note meant.
  // `dev-only`: prod never executes it and a failure never blocks boot.
  if (dev) await run(devAgentIngestPhases());

  // ── dev block 1, remainder (DETACHED as in the original) ─────────────────────
  // The skill-package load, the catalog rebuild and the hot-reload watcher.
  // Fire-and-forget; NOT awaited — nothing the instance's agent rows depend on is
  // in here.
  if (dev) startDetachedDevExtensions();

  // ── provider connection bootstrap from the environment ───────────────────────
  // Seals `OPENAI_API_KEY` into the sealed connection row and completes the model
  // setup step, so a deployment that already carries the credential needs no
  // operator to re-type it. AFTER extension activation (the connector registers
  // the provider surface this phase's credential fingerprint reads) and BEFORE
  // the services and loops below, so the assistant bootstrap and every worker
  // start against a configured provider. Inert unless the variable is set, and a
  // sealed row always wins over it. `retryable`: never a reason to fail a deploy.
  await run(providerConnectionBootstrapPhases());

  // ── system services, part 1: assistant bootstrap + otel ──────────────────────
  const services = systemServicesPhases();
  await run(services.slice(0, 2)); // assistant-bootstrap, otel-tracing

  // ── a2a dev peers (AWAITED in the original) ──────────────────────────────────
  // Original interleave point: between otel and the usage subscriber.
  if (dev) await run(devAwaitedPhases());

  // ── system services, part 2: usage subscriber + anthropic skill map ──────────
  await run(services.slice(2)); // usage-event-subscriber, anthropic-skill-sync-map

  // ── system loops: 7 BullMQ seeds + eager worker + workflows + relocation ─────
  await run(systemLoopPhases());

  // ── deploy-robustness readiness signals (cinatra#789 items 3+5+1) ────────────
  // All NON-deploy-blocking (retryable) except the double-armed degrade probe:
  //   - required-env-soft-check: surfaces a missing soft-required var (bridge token)
  //     in the readiness surface (WayFlow deploy sees the deficit; boot not blocked).
  //   - boot-degrade-probe: inert unless DOUBLE-armed (CINATRA_BOOT_E2E +
  //     CINATRA_BOOT_SIMULATE_DEGRADED) — a `degraded`-policy failure to PROVE the
  //     deploy health gate rejects a durable-degraded boot (e2e acceptance).
  await run(requiredEnvNotePhases());
  await run(bootDegradeProbePhases());

  // ── execution-plane health (ops#517 / epic #1705 — the "health-view boot phase") ─
  // Surfaces exec-plane CLIENT readiness in the boot-state snapshot per instance
  // class: DEPLOY-BLOCKING where the class requires the plane (EXECUTION_PLANE_
  // REQUIRED=1 → degraded policy), non-blocking degraded otherwise. Inert (skipped)
  // on an instance that has not opted into the plane, so today's boots are unchanged.
  await run(executionPlaneHealthPhases());

  // ── execution-broker (exec-plane S1b activation — cinatra#2138) ──────────────
  // Wires the merged broker + local-dev worker + attributing egress gateway and
  // registers the executor factory — but ONLY past a completed broker↔worker
  // health handshake, and ONLY behind the epic's default-off ROLLOUT flag. With
  // the flag unset `executionBrokerPhases()` returns an EMPTY list, so this line
  // is a no-op and the boot sequence is byte-identical to today's. MUST run
  // BEFORE environment-execution-service: that phase resolves its tri-state
  // readiness from the registered factory.
  await run(executionBrokerPhases());

  // ── environment-execution-service (exec-plane S3 A2 — cinatra#1708) ──────────
  // Instantiates the A2 execution-environment singletons (durable layer store +
  // cache + trusted builder + broker-executor) and registers the tri-state DI
  // slot the run seam + the A3 GC/teardown reach through. AFTER
  // execution-plane-health (reuses that readiness signal) and AFTER core boot
  // (the core__0057 migration ran → the durable tables exist). Fail-closed +
  // never fatal: `disabled` for today's instances (byte-unchanged), `ready` when
  // fully wired, `unavailable` (declared-env runs fail closed) otherwise.
  await run(environmentExecutionServicePhases());
  await run(unfinishedExtensionRemovalPhases("late"));

  // Boot reached its serving prerequisites: the eager worker + runtime engines are
  // wired and the required-set was enforced. Mark ready (degraded if any
  // degraded/retryable phase failed). The detached dev blocks are NOT part of the
  // readiness contract (they were always fire-and-forget).
  markBootReady();

  // ── dev block 2 (DETACHED in the original — dev-auto-setup + fixtures) ────────
  // Original interleave point: the VERY END of register(), after everything else.
  // Fire-and-forget; NOT awaited. Placed after markBootReady() to match the
  // original (it was the trailing statement and is not a readiness prerequisite).
  // cinatra#4098: a preview instance starts it too; inside it, a non-development
  // runtime runs the connector hooks only (no fixture account, no fixtures).
  if (dev || isConnectorAutoSetupMode()) startDetachedAutoSetup();
}
