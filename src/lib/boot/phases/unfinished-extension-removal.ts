// Finishes uninstalls of extensions that an earlier process did not finish.
//
// Runs twice. EARLY, before any loader: a half-removed extension is not
// activated, and the bundled extensions are recorded afterwards, as after any
// uninstall. LATE, after the execution services are registered: only they can
// drop the references of the removed package, and what failed early is tried
// once more.
//
// `retryable`: a failure keeps the record, is logged and never stops the boot.
//
// Deliberately NOT importing "server-only": unit tests import the phase list.

import type { BootPhase } from "@/lib/boot/boot-phase";

export function unfinishedExtensionRemovalPhases(when: "early" | "late"): BootPhase[] {
  return [
    {
      name: `unfinished-extension-removal-${when}`,
      policy: "retryable",
      run: async () => {
        const { listRemovals } = await import("@/lib/extension-removal-store");
        const removals = await listRemovals();
        if (removals.length === 0) return;
        // Registers the handlers; heavy, so only when there is something to finish.
        await import("@/lib/extensions");
        const { extensionRegistry } = await import("@cinatra-ai/extensions");
        const failed: string[] = [];
        for (const { packageName } of removals) {
          try {
            await extensionRegistry.finishUnfinishedRemoval(packageName);
          } catch (error) {
            failed.push(`${packageName}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (failed.length > 0) throw new Error(`unfinished removals are left (${failed.join("; ")})`);
      },
    },
  ];
}
