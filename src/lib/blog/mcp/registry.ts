import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";

// Core registers no blog tool (cinatra#4862). The function stays while the blog
// module is listed among the MCP server's platform modules.
export function registerBlogContentPrimitives(_server: McpRuntimeToolServer): void {}
