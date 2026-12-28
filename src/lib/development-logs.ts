import "server-only";

import {
  resolveLinkedInConnectionClient,
  resolveWordPressInstanceAdmin,
} from "@/lib/connector-client-providers";
import { getLlmProviderSurface } from "@/lib/llm-provider-surfaces";
import { saveAnthropicLoggingSettings } from "@/lib/logging";
import { getMcpLoggingSettings, saveMcpLoggingSettings } from "@/lib/mcp-logging";

type DevelopmentLog = {
  id: string;
  label: string;
  description: string;
  /** Null when the connector that owns the log is not active: the page shows no box and a save skips it. */
  read(): { enabled: boolean; directory: string } | null;
  save(enabled: boolean): Promise<void> | undefined;
};

/** A log whose setting an LLM connector owns. */
function connectorLog(id: string, label: string, description: string): DevelopmentLog {
  return {
    id,
    label,
    description,
    read: () => getLlmProviderSurface(id)?.getLoggingSettings?.() ?? null,
    save: (enabled) => getLlmProviderSurface(id)?.saveLoggingSettings?.(enabled),
  };
}

/** The logs of Configuration > Telemetry, in the order of the page. The page draws its boxes from this list and the
 *  save action saves by it. */
const DEVELOPMENT_LOGS: DevelopmentLog[] = [
  connectorLog("apollo", "Apollo", "Persist Apollo request and response payloads for connection checks and Apollo-backed workflows."),
  connectorLog("gemini", "Gemini API", "Persist Gemini request and response payloads for transcript generation and other Gemini workflows."),
  {
    id: "linkedin",
    label: "LinkedIn API",
    description: "Persist LinkedIn OAuth and API request and response payloads for account connection, profile lookup, and organization authorization checks.",
    read: () => resolveLinkedInConnectionClient()?.getLoggingSettings() ?? null,
    save: (enabled) => resolveLinkedInConnectionClient()?.saveLoggingSettings?.(enabled),
  },
  {
    id: "mcpServer",
    label: "MCP server",
    description: "Persist shared MCP server transport requests and responses handled by the app-hosted MCP runtime.",
    read: () => {
      const mcp = getMcpLoggingSettings();
      return { enabled: mcp.serverEnabled, directory: mcp.serverDirectory };
    },
    save: (serverEnabled) => saveMcpLoggingSettings({ serverEnabled, clientEnabled: getMcpLoggingSettings().clientEnabled }),
  },
  {
    id: "mcpClient",
    label: "MCP client",
    description: "Persist MCP client invocation events from deterministic package-side MCP client execution.",
    read: () => {
      const mcp = getMcpLoggingSettings();
      return { enabled: mcp.clientEnabled, directory: mcp.clientDirectory };
    },
    save: (clientEnabled) => saveMcpLoggingSettings({ serverEnabled: getMcpLoggingSettings().serverEnabled, clientEnabled }),
  },
  connectorLog("openai", "OpenAI API", "Persist OpenAI request and response payloads for model calls and related API operations."),
  {
    ...connectorLog("anthropic", "Anthropic API", "Persist Anthropic request and response payloads for Claude model calls."),
    save: saveAnthropicLoggingSettings,
  },
  {
    id: "wordpress",
    label: "WordPress API",
    description: "Persist WordPress API request and response payloads for connection checks, latest-post retrieval, media uploads, and draft creation.",
    read: () => resolveWordPressInstanceAdmin()?.getWordPressLoggingSettings() ?? null,
    save: (enabled) => resolveWordPressInstanceAdmin()?.saveWordPressLoggingSettings(enabled),
  },
];

/** The logs that have a box on the page now, each with its present setting. */
export function readDevelopmentLogs() {
  return DEVELOPMENT_LOGS.flatMap(({ id, label, description, read }) => {
    const settings = read();
    return settings ? [{ id, label, description, ...settings }] : [];
  });
}

/** Saves each log that the form showed; `isEnabled` answers null for one that it did not show, for example because its
 *  connector became active after the page was drawn. One after the other: the two MCP logs share one stored value. */
export async function saveDevelopmentLogs(isEnabled: (logId: string) => boolean | null): Promise<void> {
  for (const log of DEVELOPMENT_LOGS) {
    const enabled = isEnabled(log.id);
    if (enabled !== null && log.read()) await log.save(enabled);
  }
}
