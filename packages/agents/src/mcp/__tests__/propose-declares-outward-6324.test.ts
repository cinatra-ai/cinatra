import { describe, expect, it, vi } from "vitest";
import { readOutwardStatement } from "@cinatra-ai/mcp-server/capability-plan";

// cinatra#6324: filing an agent proposal acts on the person's behalf (it lands
// in the admins' approval list; for a platform administrator it approves and
// publishes at once). Its registration states that, so a chat call of it is
// held until the person confirms it. The statement is made where the tool is
// registered; core's hold names no tool.

const captured: Array<{ name: string; config: Record<string, unknown> }> = [];

vi.mock("../handlers", () => ({
  createAgentBuilderPrimitiveHandlers: () => ({
    agent_creation_request_propose: vi.fn(),
    agent_creation_request_edit: vi.fn(),
    agent_creation_request_list: vi.fn(),
  }),
  createAgentsPrimitiveHandlers: () => ({}),
}));
vi.mock("../agent-tools-registry", () => ({
  registerPublishedAgentTools: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../discovery", () => ({
  registerAgentBuilderDiscovery: vi.fn(),
}));

async function register() {
  captured.length = 0;
  const { registerAgentBuilderPrimitives } = await import("../registry");
  await registerAgentBuilderPrimitives({
    registerTool: (name: string, config: Record<string, unknown>) => {
      captured.push({ name, config });
    },
    registerResource: vi.fn(),
    registerPrompt: vi.fn(),
    registerScreen: vi.fn(),
  } as never);
}

describe("agent_creation_request_propose states its outward effect at registration", () => {
  it("registers with an outward statement the host reads as acting outward", async () => {
    await register();
    const propose = captured.find((c) => c.name === "agent_creation_request_propose");
    expect(propose).toBeDefined();
    expect(propose!.config.outward).toEqual({});
    expect(readOutwardStatement(propose!.config).statement).toBe("acts-outward");
  });

  it("registers agent_creation_request_edit with the same outward statement (it re-files a rejected request)", async () => {
    await register();
    const edit = captured.find((c) => c.name === "agent_creation_request_edit");
    expect(edit).toBeDefined();
    expect(edit!.config.outward).toEqual({});
    expect(readOutwardStatement(edit!.config).statement).toBe("acts-outward");
  });

  it("leaves a tool without the statement exactly as it was", async () => {
    await register();
    const list = captured.find((c) => c.name === "agent_creation_request_list");
    expect(list).toBeDefined();
    expect("outward" in list!.config).toBe(false);
    expect(readOutwardStatement(list!.config).statement).toBe("unstated");
  });
});
