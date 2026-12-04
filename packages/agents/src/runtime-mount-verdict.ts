// The verdict of a runtime reload for ONE package, shared by the install roads
// that must tell a person whether the agent they installed was mounted: the
// agent import (import-agent-core.ts) and the Upload Extension road
// (supplied-install-actions.ts, cinatra#5461). A pure function over the
// reload client's result; it sends nothing.
import type { ReloadResult } from "./wayflow-reload-client";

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
