import "server-only";

import type { DevelopmentLoggingRow } from "@/components/development-logging-settings-panel";
import {
  resolveConnectorLoggingSurface,
  resolveLinkedInConnectionClient,
  resolveWordPressInstanceAdmin,
} from "@/lib/connector-client-providers";
import { getMcpLoggingSettings, saveMcpLoggingSettings } from "@/lib/mcp-logging";

type DevelopmentLog = Pick<DevelopmentLoggingRow, "id" | "label" | "description"> & {
  /** Set for the two MCP logs, which share one stored row. All other logs belong to a connector. */
  mcp?: "server" | "client";
  /** How to read the log of a connector; null when the connector is not active. Default: the logging surface of its connector. */
  read?: () => Pick<DevelopmentLoggingRow, "enabled" | "directory"> | null;
  /** How to save the log of a connector; returns undefined when the connector is not active. It has to go to the same
   *  package as `read`. Default: the logging surface of its connector. False: the page does not save this log. */
  save?: ((enabled: boolean) => Promise<void> | undefined) | false;
};

/** The logs of Configuration > Telemetry, in the order of the page. The page and its save action both work from this list. */
const DEVELOPMENT_LOGS: readonly DevelopmentLog[] = [
  {
    id: "apollo",
    label: "Apollo",
    description: "Persist Apollo request and response payloads for connection checks and Apollo-backed workflows.",
  },
  {
    id: "gemini",
    label: "Gemini API",
    description: "Persist Gemini request and response payloads for transcript generation and other Gemini workflows.",
  },
  {
    id: "linkedin",
    label: "LinkedIn API",
    description: "Persist LinkedIn OAuth and API request and response payloads for account connection, profile lookup, and organization authorization checks.",
    read: () => resolveLinkedInConnectionClient()?.getLoggingSettings() ?? null,
    save: false,
  },
  {
    id: "mcpServer",
    label: "MCP server",
    description: "Persist shared MCP server transport requests and responses handled by the app-hosted MCP runtime.",
    mcp: "server",
  },
  {
    id: "mcpClient",
    label: "MCP client",
    description: "Persist MCP client invocation events from deterministic package-side MCP client execution.",
    mcp: "client",
  },
  {
    id: "openai",
    label: "OpenAI API",
    description: "Persist OpenAI request and response payloads for model calls and related API operations.",
  },
  {
    id: "anthropic",
    label: "Anthropic API",
    description: "Persist Anthropic request and response payloads for Claude model calls.",
  },
  {
    id: "wordpress",
    label: "WordPress API",
    description: "Persist WordPress API request and response payloads for connection checks, latest-post retrieval, media uploads, and draft creation.",
    read: () => resolveWordPressInstanceAdmin()?.getWordPressLoggingSettings() ?? null,
    save: (enabled) => resolveWordPressInstanceAdmin()?.saveWordPressLoggingSettings(enabled),
  },
];

/** The rows of the page. The log of a connector that is not active has none. */
export function readDevelopmentLogs(): DevelopmentLoggingRow[] {
  const mcp = getMcpLoggingSettings();
  const mcpLogs = {
    server: { enabled: mcp.serverEnabled, directory: mcp.serverDirectory },
    client: { enabled: mcp.clientEnabled, directory: mcp.clientDirectory },
  };
  return DEVELOPMENT_LOGS.flatMap(({ id, label, description, mcp: side, read, save }) => {
    const setting = side ? mcpLogs[side] : read ? read() : resolveConnectorLoggingSurface(id)?.getLoggingSettings();
    return setting ? [{ id, label, description, enabled: setting.enabled, directory: setting.directory, savable: save !== false }] : [];
  });
}

async function saveConnectorLog(id: string, enabled: boolean): Promise<void> {
  const log = DEVELOPMENT_LOGS.find((entry) => entry.id === id);
  const save = log?.save ?? ((on: boolean) => resolveConnectorLoggingSurface(id)?.saveLoggingSettings?.(on));
  const saving = log && save && save(enabled);
  if (!saving) throw new Error(`No active connector saves the log "${id}".`);
  await saving;
}

/** Saves each log in `changes`, by its id, and no other. A log that cannot be saved does not stop the others; the save
 *  then fails when all are through. */
export async function saveDevelopmentLogs(changes: ReadonlyMap<string, boolean>): Promise<void> {
  const mcp: Parameters<typeof saveMcpLoggingSettings>[0] = {};
  const saves: Promise<void>[] = [];
  for (const [id, enabled] of changes) {
    const side = DEVELOPMENT_LOGS.find((log) => log.id === id)?.mcp;
    if (side === "server") mcp.serverEnabled = enabled;
    else if (side === "client") mcp.clientEnabled = enabled;
    else saves.push(saveConnectorLog(id, enabled));
  }
  // One write for both MCP logs.
  if (Object.keys(mcp).length > 0) saves.push(saveMcpLoggingSettings(mcp));
  const failed = (await Promise.allSettled(saves)).find((save) => save.status === "rejected");
  if (failed) throw failed.reason;
}
