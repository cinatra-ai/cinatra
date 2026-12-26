import { expect, it, vi } from "vitest";
import { runSkillAwareDeterministicLlmTask } from "@cinatra-ai/llm";
import { POST } from "../route";

const ledger = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "user-1" } }),
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => false }));
vi.mock("@/lib/authz/bridge-run-binding", () => ({ bindBridgeRunId: vi.fn() }));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: async (id: string) => ({ id, runBy: "user-1", orgId: "org-1" }),
  readRunCoOwners: async () => [],
  readAllHitlPromptsForRun: async () => [],
}));
vi.mock("@cinatra-ai/agents/auditor-apply", async () => {
  const { z } = await import("zod");
  return { SuggestionPatchSchema: z.object({ id: z.string() }).passthrough() };
});
vi.mock("@cinatra-ai/llm", async () => ({
  injectedSkillSetCatalogIds: (await import("@cinatra-ai/skills/injection")).injectedCatalogSkillIds,
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
  runSkillAwareDeterministicLlmTask: vi.fn(async () => ({
    text: JSON.stringify({ suggestions: [], preview: { name: "", description: "", content: "" } }),
  })),
}));
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSelectedSkillRevisions: () => [] }));
vi.mock("@/lib/agent-run-skills-used", () => ({ listSkillsUsedForRun: ledger }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalId: "user-1", organizationId: "org-1" }),
}));
vi.mock("@cinatra-ai/mcp-client", () => ({
  createInProcessPrimitiveTransport: vi.fn(),
  invokePrimitive: vi.fn(),
}));
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({ createSkillsPrimitiveHandlers: vi.fn() }));

it.each([
  { deliveryMode: null, calls: 0, ids: [] },
  { deliveryMode: "hosted_shell", calls: 1, ids: ["@example/check"] },
])("audits a ledger row with deliveryMode $deliveryMode", async ({ deliveryMode, calls, ids }) => {
  vi.clearAllMocks();
  ledger.mockReturnValue([{ skillId: "@example/check", deliveryMode }]);
  const response = await POST(new Request("http://localhost/api/auditor/run-skills", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent_run_id: "run-1", parentPackageName: "@example/parent", data: {}, phase: "run",
    }),
  }));
  expect(response.status).toBe(200);
  expect(runSkillAwareDeterministicLlmTask).toHaveBeenCalledTimes(calls);
  expect((await response.json()).preview.basedOnSkillIds).toEqual(ids);
});
