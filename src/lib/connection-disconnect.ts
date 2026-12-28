import "server-only";

// A person's disconnect ends the registration of the connection.
//
// A connector drops its saved record itself, and makes the same call when a new
// key turns out to be wrong. Only the action tells the two apart: the connector
// declares its disconnect button with `role: "disconnect"` in its setup surface.
// So the host looks at the records around every named action, and ends the
// registrations whose record went away in an action with that role.

import {
  listConnectionIdentitiesOfConnector,
  softDeleteNangoConnection,
} from "@cinatra-ai/extensions/connection-identity-store";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import { hasSavedRecord } from "@/lib/connection-identity-seam";
import { chooseConnectorUiRender } from "@/lib/connector-ui-render";
import { resolveRuntimeConnectorUiRecord } from "@/lib/extension-install-resolution";

type Action = {
  packageName: string;
  actionId: string;
  actor: Parameters<typeof resolveRuntimeConnectorUiRecord>[1];
};

/** The same manifest the setup page draws its buttons from. */
async function isDisconnect({ packageName, actionId, actor }: Action): Promise<boolean> {
  const manifest =
    (await resolveRuntimeConnectorUiRecord(packageName, actor)) ?? STATIC_EXTENSION_MANIFEST[packageName];
  const render = chooseConnectorUiRender(manifest);
  if (render.kind !== "schema-config") return false;
  const fields = [render.surface.fields, ...(render.surface.tabs ?? []).map((tab) => tab.fields)].flat();
  return fields.some(
    (field) => field.kind === "named-action" && field.actionId === actionId && field.role === "disconnect",
  );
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

/** Run one named action and end the registrations it disconnected. */
export async function runEndingDisconnectedRegistrations(
  action: Action,
  run: () => unknown,
): Promise<unknown> {
  const { packageName } = action;
  const before = await guarded(packageName, [], async () =>
    (await listConnectionIdentitiesOfConnector(packageName)).filter(hasSavedRecord),
  );
  try {
    return await run();
  } finally {
    await guarded(packageName, undefined, async () => {
      const gone = before.filter((row) => !hasSavedRecord(row));
      if (gone.length === 0 || !(await isDisconnect(action))) return;
      // Asked again at the write: a connect in between has saved a new record.
      for (const row of gone) {
        await softDeleteNangoConnection(row.id, () => !hasSavedRecord(row), { byDisconnect: true });
      }
    });
  }
}
