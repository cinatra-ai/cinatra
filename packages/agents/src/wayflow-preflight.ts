/**
 * Preflight check for WayFlow agent registration.
 *
 * Problem: `agent_run` enqueues a BullMQ job that later fetches the agent
 * card from the WayFlow runtime. If the runtime hasn't picked up a freshly
 * published agent yet (because the reload signal didn't reach it, the
 * container was rebooted mid-publish, the materialize-to-disk step skipped
 * the package, or the runtime image does not expose the reload endpoint), the card endpoint
 * 404s and the BullMQ job fails ~60s later — by which point the user has
 * moved on.
 *
 * The WayFlow runtime exposes `/.internal/reload-agents`, and
 * `agent_source_publish` calls it after publish. When this preflight
 * sees a 404 it now ATTEMPTS A RELOAD then re-probes once before surfacing
 * the error, which closes the small window between publish → materialize
 * → reload during which the agent might briefly not be reachable.
 *
 * Three outcomes (callers must distinguish them):
 *
 *   1. `OK` — endpoint reachable and not 404 (200, 5xx, 4xx-non-404, etc.).
 *      The runtime might still have issues but the agent IS registered
 *      somehow. Proceed with normal dispatch; the BullMQ worker handles
 *      transient runtime errors via its own retry/error path.
 *
 *   2. `WAYFLOW_AGENT_NOT_REGISTERED` — explicit 404 from the runtime.
 *      Caller MUST surface this immediately. Refusing to enqueue keeps
 *      the agent_runs table free of "doomed" rows that will never
 *      complete and that the chat would have to poll uselessly.
 *
 *   3. `WAYFLOW_NOT_CONFIGURED` — deterministic configuration failure
 *      (missing WAYFLOW_BASE_URL, malformed packageName). The run will
 *      definitely fail; surface so the chat tells the operator/dev to
 *      fix the config or republish under a valid scope.
 *
 *   4. `PREFLIGHT_UNAVAILABLE` — transient probe failure (timeout, network
 *      error). The agent might be registered; we just couldn't tell.
 *      Proceed with normal dispatch. The worker has its own error paths.
 *
 * The preflight uses a 2s timeout so a slow WayFlow doesn't delay the chat.
 * Timeout is implemented via Promise.race AND AbortController to be robust
 * to fetch impls that ignore abort signals (custom mocks, polyfills).
 */

import { resolveWayflowUrl, wayflowComposeCommand } from "./wayflow-url";
import { triggerWayflowReload, type ReloadResult } from "./wayflow-reload-client";

export const WAYFLOW_PREFLIGHT_TIMEOUT_MS = 2000;

export type WayflowPreflightResult =
  | { code: "OK"; recoveredViaReload?: boolean }
  | {
      code: "WAYFLOW_AGENT_NOT_REGISTERED";
      error: string;
      packageName: string;
      expectedUrl: string;
      /** Preflight attempted /.internal/reload-agents and re-probed; this is the reload outcome. */
      reloadAttempt?: ReloadResult;
    }
  | {
      code: "WAYFLOW_NOT_CONFIGURED";
      error: string;
      reason: string;
    }
  | { code: "PREFLIGHT_UNAVAILABLE"; reason: string };

export type PreflightFetch = (
  url: string,
  init: { method: string; signal: AbortSignal },
) => Promise<{ status: number }>;

const defaultFetch: PreflightFetch = (url, init) =>
  fetch(url, init).then((res) => ({ status: res.status }));

const PREFLIGHT_TIMEOUT_SENTINEL = Symbol("wayflow-preflight-timeout");

// The verdict of a runtime reload for ONE package, shared by the install roads
// that must tell a person whether the agent they installed was mounted: the
// agent import (import-agent-core.ts) and, through `agentRuntimeNotLoaded`
// below, the Upload Extension road, the in-product publish and the registry
// batch install (cinatra#5461, cinatra#5586). A pure function over the
// reload client's result; it sends nothing. It lives here, beside the card
// read, because every route that reaches either road already reaches this
// module (the route-graph ratchet counts a new module on /chat).
/**
 * cinatra#3493 — did a runtime reload leave THIS package unmounted?
 *
 * The reload report (docker/wayflow/agent_loader.py) carries what CHANGED —
 * `added` / `changed` / `removed` / `failed`, each label `<vendor>/<slug>` —
 * plus `agents`, the total the runtime has mounted. It does NOT enumerate the
 * labels that were already mounted and unchanged, so a re-import of an
 * identical package is named by neither `added` nor `changed`. This predicate
 * therefore reports only what it can actually SEE to be a failure and never
 * guesses at the rest:
 *
 *   - the reload did not happen at all (no runtime configured, HTTP, timeout,
 *     network) — nothing confirms a mount;
 *   - the runtime tried this very label and FAILED it;
 *   - the runtime finished with ZERO agents mounted — the symptom measured on
 *     the instance in #3493 — so this one is certainly not among them.
 *
 * Returns the reason to report to the person, or null when the runtime reports
 * the package as mounted.
 */
export function runtimeMountFailureReason(
  reload: ReloadResult,
  packageName: string | null,
  wasReinstall: boolean,
): string | null {
  if (!reload.ok) {
    return `the runtime reload did not succeed: ${reload.reason}${
      reload.detail ? ` — ${reload.detail}` : ""
    }`;
  }
  // The mount label is the package name without its leading `@`: the mount is
  // `<mount>/<vendor>/<slug>` and the loader labels it `<vendor>/<slug>`.
  const label = packageName?.startsWith("@") ? packageName.slice(1) : packageName;
  const failedHere = label
    ? reload.report.failed.find((entry) => entry.label === label)
    : undefined;
  if (failedHere) {
    return `the runtime refused to mount ${label}: ${failedHere.error}`;
  }
  if (label && reload.report.removed.includes(label)) {
    return `the runtime UNMOUNTED ${label} on this reload`;
  }
  if (reload.report.agents === 0) {
    return "the runtime reports 0 mounted agents";
  }
  // cinatra#3493 (convergence round 1) — POSITIVE confirmation where the report
  // can give it. A FRESH mount (nothing was there before this import) is new to
  // the runtime, so the loader must name it in `added`; a non-zero total that
  // never names this label means the runtime is serving OTHER agents and not
  // this one — the aggregate count alone proves nothing about this package. A
  // RE-install cannot be held to that bar: the report enumerates what changed,
  // and a re-import of byte-identical content is named by neither `added` nor
  // `changed`, so there the checks above are all the report can support.
  if (!wasReinstall && label && !reload.report.added.includes(label)) {
    return `the runtime did not report ${label} among the agents it mounted`;
  }
  return null;
}

/** The agent card's address under an agent's runtime base URL
 *  (`resolveWayflowUrl`). Shared with the Upload Extension road's card read
 *  (supplied-install-actions.ts), which asks only and never reloads. */
export function wayflowAgentCardUrl(agentBaseUrl: string): string {
  // Trailing slashes are cut by a scan from the end, in linear time: the base
  // URL is derived from the package name, which an uploaded package controls.
  let end = agentBaseUrl.length;
  while (end > 0 && agentBaseUrl.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return `${agentBaseUrl.slice(0, end)}/.well-known/agent-card.json`;
}

/**
 * An operator's answer never carries a server filesystem path (convergence
 * finding, cinatra#3534). The agent loader reads a pack by absolute path, so
 * its own refusals — a missing document, an unreadable one — quote that path in
 * the message a road passes on. The full text still goes to the server log.
 */
export function withoutServerPaths(message: string): string {
  return message.replace(/(?:\/[\w.@+-]+){2,}\/?/g, "a path on the server");
}

/**
 * Has the flow runtime NOT loaded this agent after a reload? The one reading
 * shared by every road that installs an agent and must warn a person when the
 * runtime could not mount it: the Upload Extension road (cinatra#5461), the
 * in-product publish and the registry batch install (cinatra#5586).
 *
 * The report is judged with `runtimeMountFailureReason`, never with the
 * history of an install row: a re-anchored install has a new row for an agent
 * the runtime already serves, so the rule that a fresh mount must be named in
 * `added` is turned off, and where the report names nothing for the agent its
 * own card answers instead (see `notServedReason`).
 *
 * Returns null when the runtime serves the agent. Otherwise `reason` is the
 * full text for the server log and `warning` is the sentence for the person,
 * with any server path removed. A reload that was not delivered is a warning
 * too. A card read that fails or times out is a warning, never an exception:
 * it must not fail the install that already succeeded.
 */
export async function agentRuntimeNotLoaded(
  reload: ReloadResult,
  packageName: string,
): Promise<{ reason: string; warning: string } | null> {
  const reason =
    runtimeMountFailureReason(reload, packageName, true) ??
    (await notServedReason(reload, packageName));
  if (!reason) return null;
  return {
    reason,
    warning: `The agent is installed, but the flow runtime has not loaded it (${withoutServerPaths(reason)}), so it may not run until the runtime reloads or restarts.`,
  };
}

/**
 * Why the runtime is not serving THIS agent when its reload report names
 * nothing for it, or null when it is. Read only after the shared verdict found
 * no failure in the report.
 */
async function notServedReason(
  reload: ReloadResult,
  packageName: string,
): Promise<string | null> {
  if (!reload.ok) return null;
  const label = packageName.startsWith("@") ? packageName.slice(1) : packageName;
  // Named as mounted by this reload: newly (`added`) or with new bytes
  // (`changed`). `failed` and `removed` were judged by the shared verdict.
  if (reload.report.added.includes(label) || reload.report.changed.includes(label)) {
    return null;
  }
  // NO DELTA FOR IT. Either the runtime already serves these exact bytes (an
  // unchanged mount is in no list), or the loader skipped the folder without a
  // word: a folder whose published marker is not valid and that was never
  // mounted is a silent skip (docker/wayflow/agent_loader.py, the reload
  // discovery). The report carries only a count of mounted agents, not their
  // labels, so the agent's own card answers instead: the runtime routes it only
  // for a mounted agent. `preflightWayflowAgent` reads the same card at the
  // same address, but on a 404 it reloads by itself; this read only asks, so
  // the road sends exactly one reload. A 404 means not mounted; any other
  // answer means mounted, as the preflight reads it.
  let status: number;
  try {
    const res = await fetch(wayflowAgentCardUrl(resolveWayflowUrl(packageName)), {
      method: "GET",
      signal: AbortSignal.timeout(WAYFLOW_PREFLIGHT_TIMEOUT_MS),
    });
    status = res.status;
  } catch (probeErr) {
    return `the runtime's card for ${label} could not be read: ${
      probeErr instanceof Error ? probeErr.message : String(probeErr)
    }`;
  }
  return status === 404 ? `the runtime does not serve ${label} after the reload` : null;
}

/**
 * Probe the WayFlow agent-card endpoint for `packageName`. See module
 * docstring for full semantics. Returns one of OK |
 * WAYFLOW_AGENT_NOT_REGISTERED | WAYFLOW_NOT_CONFIGURED |
 * PREFLIGHT_UNAVAILABLE.
 */
export async function preflightWayflowAgent(
  packageName: string,
  options: { fetchImpl?: PreflightFetch; timeoutMs?: number } = {},
): Promise<WayflowPreflightResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? WAYFLOW_PREFLIGHT_TIMEOUT_MS;

  let baseUrl: string;
  try {
    baseUrl = resolveWayflowUrl(packageName);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      code: "WAYFLOW_NOT_CONFIGURED",
      error:
        `WayFlow is not configured for agent '${packageName}': ${reason}. ` +
        `Set WAYFLOW_BASE_URL (typically http://localhost:3010 in dev) ` +
        `and ensure the package name matches /^@<vendor>/<slug>$/ before retrying.`,
      reason,
    };
  }

  const expectedUrl = wayflowAgentCardUrl(baseUrl);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<typeof PREFLIGHT_TIMEOUT_SENTINEL>(
    (resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(PREFLIGHT_TIMEOUT_SENTINEL);
      }, timeoutMs);
    },
  );

  try {
    // Race fetch vs timeout: robust to fetch impls that ignore AbortSignal
    // (e.g. custom mocks). The AbortController still fires for impls that
    // do honour it, so well-behaved fetches abort cleanly.
    const raced = await Promise.race([
      fetchImpl(expectedUrl, {
        method: "GET",
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);

    if (raced === PREFLIGHT_TIMEOUT_SENTINEL) {
      return {
        code: "PREFLIGHT_UNAVAILABLE",
        reason: `WayFlow preflight exceeded ${timeoutMs}ms timeout`,
      };
    }

    if (raced.status === 404) {
      // Auto-recovery attempts /.internal/reload-agents and re-probes
      // once before surfacing the error. Closes the publish → materialize →
      // reload window during which the agent might briefly not be reachable.
      // Also self-heals the case where the chat-builder's reload call timed
      // out / hit a transient network blip but the materialize did land.
      const reloadAttempt = await triggerWayflowReload({ timeoutMs });
      if (reloadAttempt.ok) {
        // Re-probe once with a fresh controller. The original AbortController
        // already fired or is racing — must use a new one.
        const reprobeController = new AbortController();
        let reprobeTimer: ReturnType<typeof setTimeout> | null = null;
        const reprobeTimeout = new Promise<typeof PREFLIGHT_TIMEOUT_SENTINEL>(
          (resolve) => {
            reprobeTimer = setTimeout(() => {
              reprobeController.abort();
              resolve(PREFLIGHT_TIMEOUT_SENTINEL);
            }, timeoutMs);
          },
        );
        try {
          const reprobeRaced = await Promise.race([
            fetchImpl(expectedUrl, {
              method: "GET",
              signal: reprobeController.signal,
            }),
            reprobeTimeout,
          ]);
          if (
            reprobeRaced !== PREFLIGHT_TIMEOUT_SENTINEL &&
            reprobeRaced.status !== 404
          ) {
            return { code: "OK", recoveredViaReload: true };
          }
        } finally {
          if (reprobeTimer !== null) clearTimeout(reprobeTimer);
        }
      }

      // Reload didn't help (or itself failed). Surface the actual reason so
      // the operator knows whether to rebuild the container, check env vars,
      // or accept that the agent's tarball is missing cinatra/oas.json.
      const reloadDiagnostic = _formatReloadDiagnostic(reloadAttempt, packageName);
      // The runtime IS up (it answered with a 404, not a connection
      // failure) — the agent just isn't mounted on it. So the rebuild
      // fallback rebuilds and force-recreates the wayflow container rather
      // than starting a stopped one, and it goes through the same
      // project-pinned `wayflowComposeCommand` builder the down-recovery
      // fallback in `wayflow-url.ts` uses, so the two surfaces can't drift
      // apart on the project flag / profile again.
      const rebuildFallback =
        `\`${wayflowComposeCommand("build wayflow")} && ` +
        `${wayflowComposeCommand("up -d --force-recreate wayflow")}\``;
      return {
        code: "WAYFLOW_AGENT_NOT_REGISTERED",
        error:
          `Agent '${packageName}' is published but not registered with the WayFlow runtime at ${expectedUrl}. ` +
          `auto-recovery attempted a reload via /.internal/reload-agents — ${reloadDiagnostic}. ` +
          `Likely causes: (a) the wayflow container does not expose /.internal/reload-agents — rebuild and restart: ` +
          `${rebuildFallback}; ` +
          `(b) the agent's package tarball does not include cinatra/oas.json (use publishAgentPackageFromGitDir, not publishAgentPackage); ` +
          `(c) the agent's oas.json failed to parse on the runtime — check \`docker logs cinatra-wayflow-1\` for the parse error.`,
        packageName,
        expectedUrl,
        reloadAttempt,
      };
    }

    return { code: "OK" };
  } catch (err) {
    return {
      code: "PREFLIGHT_UNAVAILABLE",
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function _formatReloadDiagnostic(result: ReloadResult, packageName: string): string {
  if (result.ok) {
    // The runtime's own refusal of this agent says what to change in it.
    const label = packageName.startsWith("@") ? packageName.slice(1) : packageName;
    const refused = result.report.failed.find((entry) => entry.label === label);
    if (refused) return `the runtime refused to mount it: ${withoutServerPaths(refused.error)}`;
    return `reload succeeded but the agent is still not mounted (likely tarball-missing-oas or parse-failure on the runtime)`;
  }
  switch (result.reason) {
    case "no_token":
      return `reload skipped because CINATRA_BRIDGE_TOKEN is unset`;
    case "no_base_url":
      return `reload skipped because WAYFLOW_BASE_URL is unset`;
    case "timeout":
      return `reload timed out — wayflow runtime may be unreachable or missing reload endpoint support`;
    case "http_error":
      return `reload returned HTTP error: ${result.detail ?? "no detail"} — wayflow runtime may be missing /.internal/reload-agents support`;
    case "network":
      return `reload network error: ${result.detail ?? "no detail"}`;
    default: {
      const exhaustive: never = result.reason;
      return `reload failed: ${String(exhaustive)}`;
    }
  }
}
