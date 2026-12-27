// cinatra#7117: a tool of an extension that answers with an error reads as an error for the
// model, with its words. The real MCP runtime server answers a real client; the boundary allows.
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/mcp-boundary", () => ({ enforceMcpBoundary: async () => ({ allowed: true }) }));

import { dispatchPlannedExtensionMcpTool, wrapExtensionToolResult } from "@/lib/extension-edge-bound-serving";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";

async function callAsModel(answer: unknown) {
  const tool = { packageName: "@example-org/mail-connector", name: "example_org_send", handler: async () => answer };
  const runtime = await createMcpRuntimeServer({
    name: "example-refusal",
    version: "0.0.0",
    registerCapabilities: (server) => {
      (server.registerTool as unknown as (n: string, c: unknown, h: (input: unknown) => unknown) => unknown)(
        tool.name,
        { description: "sends", inputSchema: z.object({}) },
        async (input) => wrapExtensionToolResult(await dispatchPlannedExtensionMcpTool({ expected: "default", tool }, input)),
      );
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "example-model", version: "0.0.0" });
  await runtime.connect(serverSide);
  await client.connect(clientSide);
  try {
    return await client.callTool({ name: tool.name, arguments: {} });
  } finally {
    await client.close();
  }
}

it("the model reads a refusal of the tool as an error, with its words", async () => {
  const content = [{ type: "text", text: "The mail service refused the message." }];
  const result = await callAsModel({ isError: true, content });
  expect(result.isError).toBe(true);
  expect(result.content).toEqual(content);
});

it("the model reads any other answer as data, as before", async () => {
  const result = await callAsModel({ sent: true });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toEqual({ sent: true });
});
