import { beforeEach, expect, it, vi } from "vitest";
import { runSkillAwareDeterministicLlmTask as model } from "@cinatra-ai/llm";
import { POST } from "../route";

const { run, owners, ledger, choice, prompts, assigned } = vi.hoisted(() => ({
  run: vi.fn(), owners: vi.fn(), ledger: vi.fn(),
  choice: vi.fn(), prompts: vi.fn(), assigned: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "user-1" } }),
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => false }));
vi.mock("@/lib/authz/bridge-run-binding", () => ({ bindBridgeRunId: vi.fn() }));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: run,
  readRunCoOwners: owners,
  readAllHitlPromptsForRun: prompts,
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
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSelectedSkillRevisions: choice }));
vi.mock("@/lib/agent-run-skills-used", () => ({ listSkillsUsedForRun: ledger }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalId: "user-1", organizationId: "org-1" }),
}));
vi.mock("@cinatra-ai/mcp-client", () => ({
  createInProcessPrimitiveTransport: vi.fn(),
  invokePrimitive: assigned,
}));
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({ createSkillsPrimitiveHandlers: vi.fn() }));

const a = "@example/a";
const b = "@example/b";
const delivered = [a, b].map((skillId) => ({ skillId, deliveryMode: "hosted_shell" }));
const chosen = [{ skillId: a, skillRevisionId: "a@2" }];
const mine = { id: "run-1", runBy: "user-1", orgId: "org-1" };
const other = { ...mine, runBy: "user-2" };
const failure = new Error("store unavailable");

beforeEach(() => {
  vi.clearAllMocks();
  run.mockResolvedValue(mine);
  owners.mockResolvedValue([]);
  ledger.mockReturnValue(delivered);
  choice.mockReturnValue([]);
  prompts.mockResolvedValue([]);
});

function post(phase = "run") {
  return POST(new Request("http://localhost/api/auditor/run-skills", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent_run_id: mine.id, parentPackageName: "@example/parent", data: {}, phase,
    }),
  }));
}

it.each([
  { name: "empty ledger", rows: [], ids: [] },
  { name: "no delivery", rows: [{ skillId: a, deliveryMode: null }], ids: [] },
  { name: "full ledger", rows: delivered, ids: [a, b] },
  { name: "empty choice", selection: [], ids: [a, b] },
  { name: "fixed choice", selection: chosen, ids: [a] },
  { name: "no changes", changes: [], ids: [a, b] },
  { name: "with changes", changes: ["Fix spelling"], ids: [a, b] },
  { name: "co-owner", coOwner: true, ids: [a, b] },
])("$name", async ({ rows = delivered, selection = [], changes = [], coOwner, ids }) => {
  ledger.mockReturnValue(rows);
  choice.mockReturnValue(selection);
  prompts.mockResolvedValue(changes);
  if (coOwner) {
    run.mockResolvedValue(other);
    owners.mockResolvedValue([{ userId: mine.runBy }]);
  }
  const response = await post();
  expect(response.status).toBe(200);
  expect(model).toHaveBeenCalledTimes(ids.length ? 1 : 0);
  expect(await response.json()).toMatchObject({
    preview: { basedOnSkillIds: ids },
    edited: changes.length ? "edited" : "clean",
  });
  if (ids.length) {
    expect(vi.mocked(model).mock.calls[0][0].injectedSkills).toMatchObject({
      members: ids.map((skillId) => ({ skillId, revisionId: selection.length ? "a@2" : null })),
    });
  }
});

it.each([
  { name: "ledger", read: ledger },
  { name: "choice", read: choice },
  { name: "changes", read: prompts },
])("refuses a failed $name read", async ({ read }) => {
  choice.mockReturnValue(chosen);
  read.mockImplementationOnce(() => { throw failure; });
  const response = await post();
  expect(response.status).toBe(503);
  expect(model).toHaveBeenCalledTimes(0);
  expect(await response.json()).toEqual({ error: "The audit could not read what this run recorded." });
});

it.each([
  { record: null, status: 404 },
  { record: other, status: 403 },
])("returns $status", async ({ record, status }) => {
  run.mockResolvedValue(record);
  expect((await post()).status).toBe(status);
  expect(model).toHaveBeenCalledTimes(0);
});

it.each([{ skillIds: [] }, { skillIds: [a, b] }])("resolves $skillIds", async ({ skillIds }) => {
  assigned.mockResolvedValue({ skillIds });
  const response = await post("resolve");
  expect(response.status).toBe(200);
  expect(model).toHaveBeenCalledTimes(0);
  expect(await response.json()).toEqual({ skillIds });
});

it.each([
  { name: "run", read: run, phase: "run" },
  { name: "co-owners", read: owners, phase: "run" },
  { name: "assigned skills", read: assigned, phase: "resolve" },
])("propagates a failed $name read", async ({ read, phase }) => {
  if (read === owners) run.mockResolvedValue(other);
  read.mockRejectedValueOnce(failure);
  await expect(post(phase)).rejects.toBe(failure);
  expect(model).toHaveBeenCalledTimes(0);
});
