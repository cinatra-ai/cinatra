/**
 * Each run signal protects a shared skill.
 * red-first-expect: a run must refuse the shared skill
 * red-first-expect: a run must not edit a package's skill
 * red-first-expect: the save must keep the owner and the agent
 */
import { beforeEach, expect, it, vi } from "vitest";
import { AuthzError } from "@/lib/authz";
import { buildSkillResourceRef, requireResourceAccess } from "@cinatra-ai/agents/auth-policy";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { createSkillsPrimitiveHandlers } from "../handlers";

const save = vi.hoisted(() => vi.fn(async ({ content }: { content: string }) => ({ content })));
const draft = { id: "draft", ownerUserId: "owner", agentId: "agent", level: "workspace", packageId: "custom:personal-skills" };
const read = vi.hoisted(() => vi.fn());
vi.mock("../../skills-store", () => ({ upsertSkill: save, DEFAULT_CUSTOM_SKILL_PACKAGE_ID: "custom:personal-skills", resolveEffectiveSkillAccessPolicy: () => null }));
vi.mock("../../skills-registry", () => ({
  getInstalledSkillById: read,
  parseFrontmatter: (body: string) => ({ body }),
}));
vi.mock("../../skill-packages", () => ({
  readSkillsCatalogSnapshot: async () => ({ skillPackages: [] }),
  buildPrivateSkillUnchangedGuard: () => [],
  PRIVATE_SKILL_CHANGED: "private skill changed",
  PRIVATE_SKILL_SHARED: "private skill changed and shared",
  retryWhileSkillCatalogMoves: (write: () => unknown) => write(),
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

const refused = { error: "This skill can be read by other people, so it was not changed." };

it.each(signals)("guards a call with only %s", async (_, context, actorCeiling) => {
  save.mockRejectedValueOnce(new Error("Guard: private skill changed and shared"));
  expect(await call(context, actorCeiling).catch(() => "no answer"), "a run must refuse the shared skill").toEqual(refused);
  expect(save.mock.calls[0]?.[0]).toMatchObject({ type: "personal", guardWrite: expect.any(Function) });
});

it("tells a concurrent change apart from sharing", async () => {
  save.mockRejectedValueOnce(new Error("Guard: private skill changed"));
  expect(await call({ runId: "run" }).catch(() => "no answer"), "a run must refuse the shared skill").toEqual({
    error: "The skill changed while it was being written, so it was not changed.",
  });
});

it("a call without a run keeps the owner and the agent, and checks them at the write", async () => {
  expect(await call({})).toMatchObject({ content: "Updated" });
  const { guardWrite } = save.mock.calls[0]![0] as unknown as { guardWrite: (catalog: unknown) => Promise<unknown> };
  const catalog = (skill?: object) => ({ skillPackages: [], skills: skill ? [skill] : [] });
  expect(await guardWrite(catalog(draft))).toEqual([]);
  for (const now of [undefined, { ...draft, ownerUserId: "other" }, { ...draft, agentId: "other" }, { ...draft, packageId: "other" },
    { ...draft, name: "other" }, { ...draft, description: "other" }, { ...draft, level: "personal" }]) {
    await expect(guardWrite(catalog(now))).rejects.toThrow("private skill changed");
  }
  expect(save.mock.calls[0]?.[0], "the save must keep the owner and the agent").toMatchObject({ ownerUserId: "owner", agentId: "agent" });
});

it("a call without a run checks the permission again at the write", async () => {
  const now = { ...draft, accessPolicy: { runListVisibility: ["owner"] } };
  save.mockImplementationOnce(async (input) => {
    vi.mocked(requireResourceAccess).mockImplementationOnce(() => { throw new AuthzError({ statusCode: 403, reason: "forbidden" }); });
    await (input as unknown as { guardWrite: (catalog: unknown) => Promise<unknown> }).guardWrite({ skillPackages: [], skills: [now] });
    return input;
  });
  expect(await call({})).toEqual({ error: "Access denied. You do not have permission to update this skill." });
  expect(buildSkillResourceRef).toHaveBeenLastCalledWith(expect.objectContaining({ id: "draft", ownerUserId: "owner" }));
});

it("refuses a run for a personal skill without an owner", async () => {
  read.mockResolvedValueOnce({ ...draft, ownerUserId: undefined });
  expect(await call({ runId: "run" }), "a run must refuse the shared skill").toEqual(refused);
  expect(save).not.toHaveBeenCalled();
});

it("refuses a run for a skill that comes from a package, and leaves a person's call as it is", async () => {
  read.mockResolvedValue({ ...draft, packageId: "github:vendor/outlines" });
  expect(await call({ runId: "run" }), "a run must not edit a package's skill").toEqual({
    error: "This skill comes from a package, so it was not changed.",
  });
  expect(save).not.toHaveBeenCalled();
  expect(await call({})).toMatchObject({ content: "Updated" });
});
