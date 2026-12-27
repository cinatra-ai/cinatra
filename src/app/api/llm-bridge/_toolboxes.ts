import type { LlmTool } from "@cinatra-ai/llm";

// Built-in provider tool names travel in the same `toolbox_ids` list as
// MCP toolbox ids. `resolveMcpToolsForDeclaredIds` (packages/llm registry) knows
// only MCP ids, so a built-in name would silently fall through there. The bridge
// sends it as a provider-native tool instead.
const BUILT_IN_BRIDGE_TOOLS: ReadonlyMap<string, LlmTool> = new Map([["web_search", { type: "web_search" } as LlmTool]]);

/**
 * What the bridge sends for a step's `toolbox_ids`: the MCP toolbox ids, and the
 * built-in tools. A step without the list gets Cinatra's own server. An id named
 * twice is sent once: the offer filter of an optional step takes two equal tools
 * as ambiguous and offers neither.
 */
export function splitToolboxIds(toolboxIds: readonly string[] | undefined): {
  mcpToolboxIds: string[];
  builtInTools: LlmTool[];
} {
  const ids = [...new Set(toolboxIds ?? ["cinatra-mcp"])];
  return {
    mcpToolboxIds: ids.filter((id) => !BUILT_IN_BRIDGE_TOOLS.has(id)),
    builtInTools: ids.flatMap((id) => {
      const tool = BUILT_IN_BRIDGE_TOOLS.get(id);
      return tool ? [{ ...tool }] : [];
    }),
  };
}
