// cinatra#9267: which row an update of an extension works on. The settings page asks
// this to draw its button, and the action behind "Update" and "Update now" asks it
// again, so no button is live where the action always refuses.
//
// An update aims at the row that is LIVE. An archived row beside it is not asked: it
// only says what stood there before, for example after "Roll back to bundled".
import type { Actor } from "@cinatra-ai/extension-types";
import type { InstalledExtension } from "./canonical-types";
import {
  addressableLifecycleRows,
  evaluateLifecycleCapability,
  pickLifecycleTargetRow,
} from "./lifecycle-target-resolver";
import { isStaticBundleAnchorSource } from "./static-bundle-anchor";

export type UpdateTarget =
  /** `row` is updated in its place. Null: the update is installed at the person's own
   *  place. Then there is no row yet, or only the bundled one is live. That one
   *  describes the image, and each start writes the image's version back on it. */
  | { ok: true; row: InstalledExtension | null }
  /** `reason`: a sentence for the person. `error`: the rows could not be read. */
  | { ok: false; reason: string; error?: unknown };

/** Pure. The actor's right to write over the live row is part of the answer. */
export function resolveUpdateTarget(rows: readonly InstalledExtension[], actor: Actor): UpdateTarget {
  // A second version for other extensions (`isDefault: false`) is not the extension.
  const main = rows.filter((row) => row.isDefault !== false);
  if (main.length === 0) return { ok: true, row: null };
  const live = main.filter((row) => row.status !== "archived");
  const right = evaluateLifecycleCapability(live, actor, "activate");
  if (right.allowed) {
    const row = pickLifecycleTargetRow(live, actor);
    return { ok: true, row: isStaticBundleAnchorSource(row.source) ? null : row };
  }
  const inReach = (some: readonly InstalledExtension[]) => addressableLifecycleRows(some, actor).all.length > 0;
  const archived = !inReach(live) && inReach(main);
  return { ok: false, reason: archived ? "Activate the extension to update it." : right.reason };
}

export async function readUpdateTarget(packageName: string, actor: Actor): Promise<UpdateTarget> {
  let rows: InstalledExtension[];
  try {
    const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
    rows = await readInstalledExtensionsByPackageName(packageName);
  } catch (err) {
    console.warn("[update-target] canonical read failed for %s:", packageName, err instanceof Error ? err.message : err);
    return { ok: false, reason: "Couldn't check this extension's install scope. Try again.", error: err };
  }
  return resolveUpdateTarget(rows, actor);
}
