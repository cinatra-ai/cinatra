/**
 * Each run signal protects a shared skill.
 * red-first-expect: a run must refuse the shared skill
 * red-first-expect: a text edit must omit type
 * red-first-expect: a text edit must omit prefillText
 * red-first-expect: no refusal of the move
 */
import { beforeEach, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { createSkillsPrimitiveHandlers } from "../handlers";

const save = vi.hoisted(() => vi.fn(async ({ content }: { content: string }) => ({ content })));
const draft = { id: "draft", ownerUserId: "owner", level: "workspace", isCustomSkill: true };
const read = vi.hoisted(() => vi.fn());
vi.mock("../../skills-store", () => ({ upsertSkill: save, resolveEffectiveSkillAccessPolicy: () => null }));
vi.mock("../../skills-registry", () => ({
  getInstalledSkillById: read,
  parseFrontmatter: (body: string) => ({ body }),
}));
vi.mock("../../skill-packages", () => ({
  readSkillsCatalogSnapshot: async () => ({ skillPackages: [] }),
  buildPrivateSkillUnchangedGuard: () => [],
  PRIVATE_SKILL_CHANGED: "private skill changed",
  EXTENSION_SKILL_MOVED: "extension skill moved",
  runSkillGuard: async () => { throw new Error("private skill changed"); },
}));
vi.mock("@cinatra-ai/agents/auth-policy", () => ({
  actorContextFromMcpRequest: vi.fn(), buildSkillResourceRef: vi.fn(), requireResourceAccess: vi.fn(),
}));
vi.mock("@/lib/database", () => ({ postgresSchema: "drafts" }));
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => null }));
vi.mock("@/lib/agents-store", () => ({}));
vi.mock("@/lib/background-jobs", () => ({}));
vi.mock("../../personal-skills", () => ({}));
vi.mock("../../llm-matching", () => ({}));
vi.mock("../../llm-matching/event-hooks", () => ({}));
vi.mock("../../recommendation/recommend.server", () => ({}));
vi.mock("../../extension-skill-resolver", () => ({}));

function call(context: McpRequestContext, actorCeiling = false) {
  const primitiveName = "skills_installed_upsert";
  return mcpRequestContextStorage.run(context, () => createSkillsPrimitiveHandlers()[primitiveName]({
    primitiveName, mode: "deterministic", input: { skillId: "draft", content: "Updated" },
    actor: { actorType: "model", source: "agent", oboCeiling: actorCeiling ? [] : undefined },
  }));
}

beforeEach(() => {
  save.mockClear();
  read.mockResolvedValue(draft);
});

const signals: [string, McpRequestContext, boolean][] = [
  ["runId", { runId: "run" }, false],
  ["runAttempt", { runAttempt: { runId: "run", resetGeneration: 1 } }, false],
  ["context ceiling", { oboCeiling: [] }, false],
  ["actor ceiling", {}, true],
  ["delegated run", { delegatedActor: {
    delegation: "agent_run", userId: "owner", orgId: "group", runId: "run", platformRole: "member", oboCeiling: [],
  } }, false],
];

it.each(signals)("guards a call with only %s", async (_, context, actorCeiling) => {
  const result = await call(context, actorCeiling);
  expect(result, "a run must refuse the shared skill").toEqual({
    error: "This skill can be read by other people, so it was not changed.",
  });
  expect(save).not.toHaveBeenCalled();
});

it("a call without a run saves without a guard", async () => {
  expect(await call({})).toMatchObject({ content: "Updated" });
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]?.[0]).not.toHaveProperty("guardWrite");
  expect(save.mock.calls[0]?.[0], "a text edit must omit type").not.toHaveProperty("type");
});

it("a text edit leaves the prefill text to the store", async () => {
  await call({});
  expect(save.mock.calls[0]?.[0], "a text edit must omit prefillText").not.toHaveProperty("prefillText");
});

it("answers with the refusal when the store would move an extension's skill", async () => {
  save.mockRejectedValueOnce(new Error("extension skill moved"));
  expect(await call({}).catch(() => "no refusal of the move")).toEqual({
    error: "This skill comes from an extension, so it was not changed.",
  });
});

it("refuses a run editing an ownerless extension skill", async () => {
  read.mockResolvedValueOnce({ ...draft, ownerUserId: undefined, source: { origin: "extension" } });
  expect(await call({ runId: "run" })).toEqual({
    error: "This skill can be read by other people, so it was not changed.",
  });
  expect(save).not.toHaveBeenCalled();
});
