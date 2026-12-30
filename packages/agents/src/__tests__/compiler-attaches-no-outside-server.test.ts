/**
 * The compile step asks the model for one JSON answer. The names of the outside tools
 * stand in its prompt, so no outside server is attached to the call (cinatra#7169).
 *
 * The real model entry runs here; only the provider and the sources of its tools are supplied.
 */
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  asked: [] as Array<{ system?: string; tools?: unknown[] }>,
  sources: [] as string[],
}));
/** A source of tools that says when it is asked. */
const source = vi.hoisted(() => (name: string, label: string) => {
  h.sources.push(name);
  return { type: "mcp", serverLabel: label, serverUrl: `https://${label}.example.test/mcp`, approval: "auto_execute" };
});

vi.mock("../../../llm/src/mcp-access", async (original) => ({
  ...(await original<object>()),
  buildLlmMcpServerTool: async () => source("own", "cinatra"),
  buildExternalMcpServerTools: async () => [source("connectors", "connector")],
}));
vi.mock("@/lib/external-mcp-registry", async (original) => ({
  ...(await original<object>()),
  buildRegisteredExternalMcpServerTools: async () => [source("registered", "external-1")],
  buildSingleExternalMcpTool: async () => source("named", "external-1"),
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: () => ({
    abiVersion: 1,
    providerId: "openai",
    createAdapter: async () => ({
      provider: "openai",
      defaultModel: "a-model",
      generate: async (input: { system?: string; tools?: unknown[] }) => {
        h.asked.push(input);
        return { text: JSON.stringify({ type: "leaf", taskSpec: "You are a helper. ".repeat(20) }), model: "a-model" };
      },
    }),
  }),
  getLlmProviderSurface: () => null,
  requireLlmProviderSurface: () => { throw new Error("not installed"); },
  listLlmProviderSurfaces: () => [],
}));
vi.mock("@/lib/database", async (original) => ({
  ...(await original<object>()),
  readDefaultLlmProviderFromDatabase: () => "openai",
  readLlmProviderFailoverPolicyFromDatabase: () => "exact",
}));
// Its other parts load the whole package of agents. The answer here states no fields.
vi.mock("@cinatra-ai/objects", () => ({ agentIOSpecSchema: { safeParse: () => ({ success: false }) } }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: async () => ({ body: "Compile the task." }) } }),
}));

import { withActorContext } from "../../../llm/src/actor-context";
import { compileWorkflow } from "../compiler";

beforeEach(() => {
  h.asked.length = 0;
  h.sources.length = 0;
});

it("asks with the names of the outside tools, and with Cinatra's own tools only", async () => {
  // red-first-expect: to deeply equal
  const made = await withActorContext(
    { principalType: "HumanUser", principalId: "person-1", authSource: "ui", policyVersion: "v2" },
    () => compileWorkflow("Say hello.", ["outside_tool"]),
  );
  expect(made.type).toBe("leaf");
  expect(h.asked).toHaveLength(1);
  expect(h.asked[0].system).toContain("- outside_tool");
  expect(h.asked[0].tools).toEqual([expect.objectContaining({ serverLabel: "cinatra" })]);
  // No outside source is even asked, so a slow one cannot hold up the answer.
  expect(h.sources).toEqual(["own"]);
});
