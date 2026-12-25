/**
 * The actor the agents tools receive, built from the request store: a caller
 * that is recorded under another user's id (a service account, the local
 * development fallback) states `member`, so the stored role of that user is
 * never looked up for it. A person's own verified token states no role, and the
 * stored role of that person decides.
 *
 * red-first-pin: a person's own verified token states no role
 * red-first-pin: a stated role is forwarded as it is
 */
import { describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRuntimeToolServer } from "@cinatra-ai/mcp-server";

const seen = vi.hoisted(() => ({ actor: undefined as Record<string, unknown> | undefined }));
vi.mock("../mcp/handlers", () => ({
  createAgentBuilderPrimitiveHandlers: () => ({
    agent_list: async (request: { actor?: Record<string, unknown> }) => {
      seen.actor = request.actor;
      return [];
    },
  }),
  createAgentsPrimitiveHandlers: () => ({}),
}));
vi.mock("../mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: vi.fn(async () => undefined) }));
vi.mock("../mcp/discovery", () => ({ registerAgentBuilderDiscovery: vi.fn(async () => undefined) }));
vi.mock("../mcp/schemas", () => ({
  AGENT_BUILDER_TOOL_META: { agent_list: { description: "List agents", inputSchema: { type: "object", properties: {} } } },
  AGENTS_TOOL_META: {},
}));

import { registerAgentBuilderPrimitives } from "../mcp/registry";

async function actorFor(store: Record<string, unknown>) {
  const tools = new Map<string, (input: unknown) => Promise<unknown>>();
  await registerAgentBuilderPrimitives({
    registerTool: (name: string, _meta: unknown, run: (input: unknown) => Promise<unknown>) => void tools.set(name, run),
    registerResource: () => undefined,
    registerPrompt: () => undefined,
    registerScreen: () => undefined,
  } as unknown as McpRuntimeToolServer);
  await mcpRequestContextStorage.run(store as Parameters<typeof mcpRequestContextStorage.run>[0], () => tools.get("agent_list")!({}));
  return seen.actor;
}

describe("the actor of an agents tool call", () => {
  // Catches: forwarding the borrowed user id without a role.
  it("a caller recorded under another user's id states member", async () => {
    expect(await actorFor({ clientId: "c", userId: "user-admin", orgId: "org-1", userIsCaller: false })).toMatchObject({
      userId: "user-admin",
      platformRole: "member",
    });
  });

  it("a person's own verified token states no role", async () => {
    const actor = await actorFor({ clientId: "c", userId: "user-admin", orgId: "org-1", userIsCaller: true });
    expect(actor).toMatchObject({ userId: "user-admin" });
    expect(actor).not.toHaveProperty("platformRole");
  });

  it("a stated role is forwarded as it is", async () => {
    expect(
      await actorFor({ clientId: "c", userId: "user-admin", platformRole: "platform_admin", userIsCaller: false }),
    ).toMatchObject({ platformRole: "platform_admin" });
  });
});
