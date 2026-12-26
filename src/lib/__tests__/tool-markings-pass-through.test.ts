/**
 * The five tool markings reach `tools/list` unchanged (cinatra#6423).
 *
 * A tool declares the markings of the MCP standard revision 2026-07-28 in its
 * `annotations`: `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and
 * `openWorldHint`. Core's MCP server passes a registration's `annotations` to the MCP
 * server object as written, so a client reads them in `tools/list`:
 *   - a `(name, config, handler)` registration (core's own tools and a connector MCP
 *     module's) through the runtime server's one choke point;
 *   - a `ctx.mcp.registerTool` registration through the extension replay
 *     (`buildReplayedExtensionToolConfig`), which builds its config from scratch and so
 *     copies the field itself.
 * These cases drive the real `createMcpRuntimeServer` over a linked in-memory pair and the
 * real replay. How a call is held does not change here.
 */
import "server-only";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { buildReplayedExtensionToolConfig } from "@/lib/extension-mcp-registry";
import { planSelfInvokerRetainedUnion } from "@/lib/extension-edge-bound-serving";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";

const READS = { title: "Read a made-up record", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITES = { title: "Write a made-up record", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

async function listTools(register: (server: { registerTool: (n: string, c: unknown, h: unknown) => unknown }) => void) {
  const runtime = await createMcpRuntimeServer({
    name: "example-markings",
    version: "0.0.0",
    registerCapabilities: (server) => register(server as never),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "example-markings-client", version: "0.0.0" });
  await runtime.connect(serverSide);
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

describe("the five markings reach tools/list unchanged", () => {
  it("passes a (name, config, handler) registration's annotations through the runtime server", async () => {
    const tools = await listTools((server) => {
      server.registerTool("example_org_reads", { description: "reads", inputSchema: z.object({}), annotations: READS }, async () => ({ content: [] }));
      server.registerTool("example_org_silent", { description: "silent", inputSchema: z.object({}) }, async () => ({ content: [] }));
    });
    expect(tools.find((t) => t.name === "example_org_reads")?.annotations).toEqual(READS);
    expect(tools.find((t) => t.name === "example_org_silent")?.annotations).toBeUndefined();
  });

  it("copies a ctx.mcp.registerTool registration's annotations in the extension replay, and they reach tools/list", async () => {
    const replayed = buildReplayedExtensionToolConfig("example_org_writes", { description: "writes", annotations: WRITES });
    expect(replayed.annotations).toEqual(WRITES);
    const silent = buildReplayedExtensionToolConfig("example_org_silent", { description: "silent" });
    expect("annotations" in silent).toBe(false);
    const tools = await listTools((server) => {
      server.registerTool("example_org_writes", replayed, async () => ({ content: [] }));
    });
    expect(tools.find((t) => t.name === "example_org_writes")?.annotations).toEqual(WRITES);
  });

  it("carries a retained version's annotations in the self-invoker union", () => {
    const handler = async () => ({});
    const plan = planSelfInvokerRetainedUnion(
      [
        { packageName: "@example-org/markings-connector", version: "1.0.0", tool: { packageName: "@example-org/markings-connector", name: "example_org_writes", annotations: WRITES, handler } },
        { packageName: "@example-org/markings-connector", version: "1.0.0", tool: { packageName: "@example-org/markings-connector", name: "example_org_silent", handler } },
      ],
      { hostClaimedNames: new Set(), extensionClaimedNames: new Set() },
    );
    expect(plan.register.find((r) => r.name === "example_org_writes")?.annotations).toEqual(WRITES);
    expect("annotations" in (plan.register.find((r) => r.name === "example_org_silent") ?? {})).toBe(false);
  });
});
