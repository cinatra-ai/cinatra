/**
 * A CONNECTOR'S TOOL IS NOT SHADOWED BY THE HOST (cinatra#4527).
 *
 * `collectAllPrimitiveHandlers()` builds one flat object by spreading the
 * manifest-discovered connector handlers and then the host's own literal keys.
 * An object spread has no collision check: a host key under a name a connector
 * also ships silently replaces the connector's handler. The MCP registration
 * pass refuses the same duplicate loudly, so the host must not register a
 * tool name that a connector module registers.
 *
 * `appointment_schedule_add` was such a name: the host kept a bridge for it
 * while the connector came to register the tool itself. This file proves, on a
 * made-up connector handler map, that the composed registry hands out the
 * connector's own handler for that name, and that the trusted request (with
 * its actor) reaches that handler unchanged. Every other source of the
 * registry is stubbed empty, so nothing here loads or names a real extension.
 */
import { describe, expect, it, vi } from "vitest";

const TOOL = "appointment_schedule_add";

const madeUpConnectorHandler = vi.fn(async (request: unknown) => ({ handledBy: "connector", request }));

vi.mock("@cinatra-ai/agents/mcp-handlers", () => ({
  createAgentsPrimitiveHandlers: () => ({}),
  createAgentBuilderPrimitiveHandlers: () => ({}),
}));
vi.mock("@/lib/blog/mcp/handlers", () => ({ createBlogContentPrimitiveHandlers: () => ({}) }));
vi.mock("@cinatra-ai/objects/mcp-handlers", () => ({ createObjectsPrimitiveHandlers: () => ({}) }));
vi.mock("@/lib/extension-version-keyed-serving", () => ({}));
vi.mock("@/lib/register-test-delivery-send-port", () => ({}));
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({ createSkillsPrimitiveHandlers: () => ({}) }));
vi.mock("@/lib/connector-mcp-registration.server", () => ({
  loadConnectorPrimitiveHandlers: async () => ({ [TOOL]: madeUpConnectorHandler }),
}));
vi.mock("@cinatra-ai/permissions/mcp-handlers", () => ({ createPermissionsPrimitiveHandlers: () => ({}) }));
vi.mock("@cinatra-ai/trigger", () => ({ createTriggerHandlers: () => ({}) }));
vi.mock("@cinatra-ai/extensions/mcp-handlers", () => ({
  createExtensionsPrimitiveHandlers: () => ({ extensions_search: async () => ({}) }),
}));

describe("the passthrough registry keeps a connector's own tool", () => {
  it("hands out the connector's handler for a name the connector registers", async () => {
    const { collectAllPrimitiveHandlers } = await import("@/lib/primitive-handlers");
    const handlers = (await collectAllPrimitiveHandlers()) as Record<string, unknown>;
    expect(handlers[TOOL]).toBe(madeUpConnectorHandler);
  });

  it("passes the trusted request, actor included, to that handler unchanged", async () => {
    const { collectAllPrimitiveHandlers } = await import("@/lib/primitive-handlers");
    const handlers = (await collectAllPrimitiveHandlers()) as Record<
      string,
      (request: unknown) => Promise<unknown>
    >;
    const request = {
      primitiveName: TOOL,
      input: { url: "https://example.invalid/booking" },
      actor: { userId: "user-1" },
    };
    await handlers[TOOL](request);
    expect(madeUpConnectorHandler).toHaveBeenCalledWith(request);
  });
});
