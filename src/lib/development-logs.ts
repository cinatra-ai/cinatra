import "server-only";

import { getLlmProviderSurface } from "@/lib/llm-provider-surfaces";
import { getMcpLoggingSettings, saveMcpLoggingSettings } from "@/lib/mcp-logging";

/** The two MCP logs share one stored value, so one write saves both. A log that was not changed keeps its setting. */
async function saveMcpLogs(server: boolean | undefined, client: boolean | undefined): Promise<void> {
  if (server === undefined && client === undefined) return;
  const stored = getMcpLoggingSettings();
  await saveMcpLoggingSettings({ serverEnabled: server ?? stored.serverEnabled, clientEnabled: client ?? stored.clientEnabled });
}

/** Has the active connector that owns the log `id` save its setting; refuses when none offers the common save. */
async function saveConnectorLog(id: string, enabled: boolean): Promise<void> {
  const surface = getLlmProviderSurface(id);
  if (!surface?.saveLoggingSettings) throw new Error(`No active connector saves the log "${id}".`);
  await surface.saveLoggingSettings(enabled);
}

/** Saves each log in `changes`, by the id of its box on Configuration > Telemetry. A log that is refused or cannot be
 *  saved does not stop the others; the save then fails when all are through. */
export async function saveDevelopmentLogs(changes: ReadonlyMap<string, boolean>): Promise<void> {
  const { mcpServer, mcpClient, ...connectorLogs } = Object.fromEntries(changes);
  const saves = await Promise.allSettled([
    saveMcpLogs(mcpServer, mcpClient),
    ...Object.entries(connectorLogs).map(([id, enabled]) => saveConnectorLog(id, enabled)),
  ]);
  const failed = saves.find((save) => save.status === "rejected");
  if (failed) throw failed.reason;
}
