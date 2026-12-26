/**
 * The skills an audit resolves are read as the caller of the route: the
 * signed-in person by their own user id, the bridge without naming a person.
 *
 * red-first-pin: the bridge names no person
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ isBridge: false, actors: [] as Array<Record<string, unknown>> }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(async () => ({ user: { id: "user-1" } })),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: vi.fn(() => h.isBridge) }));
vi.mock("@/lib/authz/bridge-run-binding", () => ({ bindBridgeRunId: vi.fn(async () => ({ ok: true })) }));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: vi.fn(async (id: string) => ({ id, runBy: "user-1", orgId: "org-1" })),
  readRunCoOwners: vi.fn(async () => []),
  readAllHitlPromptsForRun: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/agents/auditor-apply", async () => {
  const { z } = await import("zod");
  return { SuggestionPatchSchema: z.object({ id: z.string() }).passthrough() };
});
vi.mock("@cinatra-ai/llm", () => ({
  runSkillAwareDeterministicLlmTask: vi.fn(),
  withActorContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  injectedSkillSetCatalogIds: vi.fn(() => []),
}));
vi.mock("@cinatra-ai/skills/injection", () => ({ resolveInjectedSkillSet: vi.fn(async () => ({ members: [] })) }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSelectedSkillRevisions: vi.fn(() => []) }));
vi.mock("@/lib/agent-run-skills-used", () => ({ listSkillsUsedForRun: vi.fn(() => []) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({ buildActorContextFromRun: vi.fn() }));
vi.mock("@cinatra-ai/mcp-client", () => ({
  createInProcessPrimitiveTransport: vi.fn(),
  invokePrimitive: vi.fn(async (_transport: unknown, request: { actor: Record<string, unknown> }) => {
    h.actors.push(request.actor);
    return { skillIds: ["skill-a"] };
  }),
}));
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({ createSkillsPrimitiveHandlers: vi.fn(() => ({})) }));

import { POST } from "../route";

const resolve = () =>
  POST(
    new Request("http://localhost/api/auditor/run-skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_run_id: "run-1", parentPackageName: "@example-org/parent-agent", data: {}, phase: "resolve" }),
    }),
  );

beforeEach(() => {
  h.isBridge = false;
  h.actors.length = 0;
});

describe("the resolve phase of an audit", () => {
  // Catches: the read going out without the signed-in person, who would then lose their own skills.
  it("reads as the signed-in person", async () => {
    expect((await resolve()).status).toBe(200);
    expect(h.actors).toEqual([{ actorType: "human", source: "route", userId: "user-1" }]);
  });

  it("the bridge names no person", async () => {
    h.isBridge = true;
    expect((await resolve()).status).toBe(200);
    expect(h.actors).toEqual([{ actorType: "human", source: "route" }]);
  });
});
