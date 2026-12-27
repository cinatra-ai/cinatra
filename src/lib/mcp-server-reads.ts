import "server-only";

import { Client, StreamableHTTPClientTransport, type FetchLike } from "@modelcontextprotocol/client";
import { fetch as undiciFetch } from "undici";
import type { LlmMcpServerTool } from "@cinatra-ai/llm";
import { resolveSingleAuthorization } from "@cinatra-ai/llm/mcp-materializer";
import { isMarkedReadOnly } from "@cinatra-ai/mcp-server/delegated-chat-tool-policy";

/** Use only a complete list from the endpoint that will serve the tools. */
export async function listMcpServerReads(server: LlmMcpServerTool): Promise<string[]> {
  const budget = 5_000;
  const end = performance.now() + budget;
  const deadline = AbortSignal.timeout(budget);
  const remaining = () => {
    deadline.throwIfAborted();
    return { timeout: Math.max(1, Math.ceil(end - performance.now())) };
  };
  const client = new Client(
    { name: "cinatra", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  try {
    const auth = resolveSingleAuthorization(server);
    if (!auth.ok) return [];
    const headers = new Headers(auth.headers);
    if (auth.authorization) headers.set("Authorization", auth.authorization);
    const endpoint = new URL(server.serverUrl).href;
    const fetchEndpoint: FetchLike = async (url, init) => {
      if (String(url) !== endpoint) throw new Error("endpoint changed");
      return (undiciFetch as unknown as typeof fetch)(url, {
        ...init,
        redirect: "error",
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      });
    };
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      fetch: fetchEndpoint, requestInit: { headers },
    });
    await client.connect(transport, remaining());
    const names = new Set<string>();
    const reads: string[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor === undefined ? undefined : { cursor }, remaining());
      for (const tool of page.tools) {
        if (!tool.name || names.has(tool.name)) return [];
        names.add(tool.name);
        if (isMarkedReadOnly(tool)) reads.push(tool.name);
      }
      cursor = page.nextCursor;
      if (cursor === undefined) break;
      if (cursors.has(cursor)) return [];
      cursors.add(cursor);
    } while (true);
    return deadline.aborted || performance.now() >= end ? [] : reads;
  } catch {
    console.warn(`[mcp-server-reads] no tool list from "${server.serverLabel}": an optional step is offered none of its tools`);
    return [];
  } finally {
    await client.close().catch(() => {});
  }
}
