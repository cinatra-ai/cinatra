import "server-only";

// A person's disconnect ends the registration of the connection.
//
// A connector drops its saved record itself, and makes the same call when a new
// key turns out to be wrong. Only the action tells the two apart: the connector
// declares its disconnect button with `role: "disconnect"` in its setup surface.
// The surface read here is the one in the manifest that came with the running
// code: the loader of that code stored it beside the action's handler. So there
// is no choice between installed versions, and the code that runs decides.
//
// Which records the action removed is noted where they are removed, in the
// connection gateway, and for this action only. A connector that removes its
// record another way notes nothing, and the registration stays.
//
// A disconnect cleans up only the connections of the person's own organization,
// and of those only the person's own and the ones saved for the whole app.

import {
  readNangoConnectionByNaturalKey,
  softDeleteNangoConnection,
} from "@cinatra-ai/extensions/connection-identity-store";
import { hasSavedRecord } from "@/lib/connection-identity-seam";
import { chooseConnectorUiRender, type ConnectorUiManifest } from "@/lib/connector-ui-render";
import { runNotingRemovedRecords, type RemovedRecord } from "@/lib/extension-capabilities-registry";

type Action = { packageName: string; actionId: string; setupManifest?: ConnectorUiManifest | null };
/** From the session, as the save road reads them when it registers a connection. */
type Person = { organizationId: string | null; userId: string };

function isDisconnect({ actionId, setupManifest }: Action): boolean {
  const render = chooseConnectorUiRender(setupManifest);
  if (render.kind !== "schema-config") return false;
  const { fields, tabs = [] } = render.surface;
  return [fields, ...tabs.map((tab) => tab.fields)]
    .flat()
    .some((field) => field.kind === "named-action" && field.actionId === actionId && field.role === "disconnect");
}

/** End the registration of a removed record, when it is this connector's and within the person's reach. */
async function endRegistration(packageName: string, person: Person, removed: RemovedRecord): Promise<void> {
  const { connectorKey, connectionId, scope } = removed;
  const row = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  if (row?.connectorPackageId !== packageName) return;
  const own = row.ownerUserId === person.userId;
  if (row.organizationId === null ? !own : row.organizationId !== person.organizationId) return;
  if (scope === "user" && !own) return;
  // Asked at the write: a connect in between has saved a new record.
  await softDeleteNangoConnection(row.id, () => !hasSavedRecord(connectorKey, connectionId));
}

/**
 * Run one named action. When it is a disconnect and ends without an error, end the
 * registrations of the records it removed. The disconnect has happened by then, so
 * a fault is logged, never its answer, and does not stop the next registration.
 */
export async function runEndingDisconnectedRegistrations(
  action: Action,
  person: Person,
  run: () => unknown,
): Promise<unknown> {
  if (!isDisconnect(action)) return run();
  const { packageName } = action;
  const { result, removed } = await runNotingRemovedRecords(run);
  for (const record of removed) {
    try {
      await endRegistration(packageName, person, record);
    } catch (error) {
      console.error(`[connection-disconnect] a registration of ${packageName} could not be ended:`, error);
    }
  }
  return result;
}
