import "server-only";

// Wires the host-injected DURABLE data-teardown hook (the cross-process
// settings/secrets cleanup fired on HARD removal — uninstall hard-delete branch,
// forceDelete, connector purge). Kept SEPARATE from `@/lib/extensions` (which
// eagerly registers all five kind handlers and pulls the heavy host handler
// graph) so it can be loaded cheaply on every path that can hard-remove an
// extension — including the UI Server Actions in `@cinatra-ai/extensions`,
// which must NOT pull the full handler graph.
//
// This module only touches `@cinatra-ai/extensions` (the hook setter) and
// `@/lib/database` (the real prefix delete), so importing it is cheap. The
// cleanup IMPLEMENTATION must live host-side because `deleteConnectorConfigByPrefix`
// is a `@/lib` function the extensions package cannot import.
//
// Loaded at web-process boot via `src/instrumentation.node.ts` (so a UI Server
// Action's hard-removal always finds the hook wired) and re-imported as a side
// effect from `@/lib/extensions` (the MCP path) — both idempotent (last set wins).

import { setExtensionDataTeardownHook } from "@cinatra-ai/extensions";
import { deleteConnectorConfigByPrefix } from "@/lib/database";
// TYPE-ERASED, LIGHTWEIGHT slot accessor (globalThis-backed; no heavy
// execution-plane graph). Reaching the environment-teardown participant here
// keeps this module cheap on every hard-remove path (incl. UI Server Actions).
// Both halves of the plane's teardown ride the SAME lightweight slot module —
// the environment-layer reference drop and, since cinatra#1705 AC9, the RUN
// teardown (cancel queued sandbox work, collect retained run workspaces).
// Reached lazily; no execution-plane graph is pulled at this module's load.
import {
  getEnvironmentTeardownParticipant,
  getExecutionRunTeardownParticipant,
  isExecutionPlaneDecided,
} from "@/lib/execution/register-execution-environment-service";
import type { ExtensionDataTeardownContext } from "@cinatra-ai/extensions";

let wired = false;

/** Idempotently install the durable data-teardown hook. */
export function wireExtensionDataTeardownHook(): void {
  if (wired) return;
  wired = true;
  // ASYNC with PER-HALF failure isolation (exec-plane S3 A3, cinatra#1708 §2.2 /
  // Codex finding 4): the DB deletes are AWAITED (were fire-and-forget) and each
  // half is ISOLATED so a throwing delete never short-circuits the env-layer
  // reference drop (both idempotent). Fires ONLY on HARD removal (the hook
  // contract guarantees this — never archive). A failed half is logged and
  // reported: the caller finishes it later.
  setExtensionDataTeardownHook(async (
    packageName: string,
    context?: ExtensionDataTeardownContext,
  ) => {
    const isolate = (label: string, p: () => Promise<unknown> | unknown): Promise<boolean> =>
      Promise.resolve()
        .then(p)
        .then(() => true)
        .catch((e) => {
          console.warn(
            `[teardown] ${label} failed for ${packageName} (idempotent; retried next fire):`,
            e,
          );
          return false;
        });
    const data = context?.keepData ? [] : [
      // Physically delete the package's org-scoped settings + secrets + dev-
      // fixture provenance across all orgs. These prefixes map 1:1 to the keys
      // the host writes: `ext:<pkg>:<orgId>:<key>` (settings) /
      // `ext-secret:<pkg>:<orgId>:<key>` (secrets) /
      // `ext-fixture-prov:<pkg>:<orgId>:<key>` (dev-fixture provenance sidecars).
      // The prefix delete escapes LIKE wildcards, so a literal package name can
      // never widen the match.
      isolate("connector-config", () => deleteConnectorConfigByPrefix(`ext:${packageName}:`)),
      isolate("connector-secret", () =>
        deleteConnectorConfigByPrefix(`ext-secret:${packageName}:`),
      ),
      isolate("fixture-prov", () =>
        deleteConnectorConfigByPrefix(`ext-fixture-prov:${packageName}:`),
      ),
    ];
    const plane = [
      // Drop the package's L1 environment-layer references (all orgs); the
      // layers are left to the retention GC. Reached lazily via the A2 DI slot;
      // a no-op when the execution-environment service is not `ready`.
      isolate("env-layer-refs", async () => {
        const participant = context?.keepReferences ? undefined : getEnvironmentTeardownParticipant();
        if (participant) await participant(packageName);
      }),
      // AC9's two remaining hard-removal duties: CANCEL the package's queued
      // sandbox jobs (and terminate its in-flight ones) and put its RETAINED run
      // workspaces on immediate GC. The run ids come from the destructive step
      // itself — by the time this hook fires, `agent_runs` is already deleted, so
      // they cannot be resolved here. NO ids ⇒ nothing to do; that is never read
      // as "there were none" (see ExtensionDataTeardownContext).
      isolate("run-jobs", async () => {
        const runIds = context?.runIds;
        if (!runIds || runIds.length === 0) return;
        const participant = getExecutionRunTeardownParticipant();
        if (!participant) return;
        await participant({
          packageName,
          runIds,
          ...(context?.runIdsTruncated === undefined
            ? {}
            : { runIdsTruncated: context.runIdsTruncated }),
        });
      }),
    ];
    const dataDeleted = !(await Promise.all(data)).includes(false);
    const planeDone = !(await Promise.all(plane)).includes(false);
    // Before the boot has decided on the plane, a missing participant is no answer.
    const nothingForPlane = context?.keepReferences === true && !context.runIds?.length;
    return { dataDeleted, complete: dataDeleted && planeDone && (nothingForPlane || isExecutionPlaneDecided()) };
  });
}

// Wire on import — a side-effect import (`import "@/lib/extension-data-teardown-wiring"`)
// is enough to install the hook.
wireExtensionDataTeardownHook();
