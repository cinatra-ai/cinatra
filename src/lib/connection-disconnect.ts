import "server-only";

// A person's disconnect ends the registration of the connection.
//
// A connector drops its saved record itself, and makes the same call when a new
// key turns out to be wrong. Only the action tells the two apart: the connector
// declares its disconnect button with `role: "disconnect"` in its setup surface.
// The surface read here is the one in the manifest that came with the running
// code: the loader of that code stored it beside the action's handler. So there
// is no choice between installed versions, and the code that runs decides.

import {
  listConnectionIdentitiesOfConnector,
  softDeleteNangoConnection,
} from "@cinatra-ai/extensions/connection-identity-store";
import { hasSavedRecord } from "@/lib/connection-identity-seam";
import { chooseConnectorUiRender, type ConnectorUiManifest } from "@/lib/connector-ui-render";

type Action = { packageName: string; actionId: string; setupManifest?: ConnectorUiManifest | null };

function isDisconnect({ actionId, setupManifest }: Action): boolean {
  const render = chooseConnectorUiRender(setupManifest);
  if (render.kind !== "schema-config") return false;
  const { fields, tabs = [] } = render.surface;
  return [fields, ...tabs.map((tab) => tab.fields)]
    .flat()
    .some((field) => field.kind === "named-action" && field.actionId === actionId && field.role === "disconnect");
}

/** The action has run (or is about to): a fault here is logged, never its answer. */
async function guarded<T>(packageName: string, otherwise: T, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    console.error(`[connection-disconnect] the registrations of ${packageName} could not be checked:`, error);
    return otherwise;
  }
}

/**
 * Run one named action. When it is a disconnect and ends without an error, end the
 * registrations whose saved record went away in it.
 */
export async function runEndingDisconnectedRegistrations(action: Action, run: () => unknown): Promise<unknown> {
  if (!isDisconnect(action)) return run();
  const { packageName } = action;
  const before = await guarded(packageName, [], async () =>
    (await listConnectionIdentitiesOfConnector(packageName)).filter(hasSavedRecord),
  );
  const result = await run();
  await guarded(packageName, undefined, async () => {
    // Asked again at the write: a connect in between has saved a new record.
    for (const row of before) await softDeleteNangoConnection(row.id, () => !hasSavedRecord(row));
  });
  return result;
}
