/**
 * Each run signal protects a shared skill.
 * red-first-expect: a run must refuse the shared skill
 * red-first-expect: a run must not edit a package's skill
 * red-first-expect: the save must keep the owner and the agent
 * red-first-expect: the skill must be looked up without a write
 */
import { beforeEach, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { createSkillsPrimitiveHandlers } from "../handlers";

type Write = { content: string; guardWrite?: (catalog: unknown) => Promise<Array<{ values: unknown[] }>> };
const catalog = vi.hoisted(() => ({ skills: [] as object[], skillPackages: [] as object[] }));
/** Runs the check of the write on the catalog; the last value of its statement says whether the owner alone reads the skill. */
const save = vi.hoisted(() => vi.fn(async ({ content, guardWrite }: Write) => {
  const statements = (await guardWrite?.(catalog)) ?? [];
  if (statements.length > 0 && statements.at(-1)!.values.at(-1) !== true) throw new Error("cinatra.private_skill_changed_shared");
  return { content };
}));
const everyone = { runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: false };
const draft = { id: "draft", ownerUserId: "owner", agentId: "agent", level: "personal", packageId: "custom:personal-skills" };
const read = vi.hoisted(() => vi.fn());
vi.mock("../../skills-store", () => ({ upsertSkill: save, DEFAULT_CUSTOM_SKILL_PACKAGE_ID: "custom:personal-skills", resolveEffectiveSkillAccessPolicy: () => null }));
vi.mock("../../skills-registry", () => ({
  getInstalledSkillById: read,
  parseFrontmatter: (body: string) => ({ body }),
}));
vi.mock("../../skill-packages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../skill-packages")>()),
  readSkillsCatalogSnapshot: async () => catalog,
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
  Object.assign(catalog, { skills: [draft], skillPackages: [] });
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

it.each(signals)("a call with only %s changes a skill that its owner alone reads, and no shared one", async (_, context, actorCeiling) => {
  expect(await call(context, actorCeiling)).toMatchObject({ content: "Updated" });
  expect(save.mock.calls[0]?.[0]).toMatchObject({ type: "personal" });
  catalog.skills = [{ ...draft, accessPolicy: everyone }];
  expect(await call(context, actorCeiling).catch(() => "no answer"), "a run must refuse the shared skill").toEqual(refused);
  Object.assign(catalog, { skills: [draft], skillPackages: [{ id: draft.packageId, accessPolicy: everyone }] });
  expect(await call(context, actorCeiling).catch(() => "no answer"), "a run must refuse the shared skill").toEqual(refused);
});

it("a call without a run changes a shared skill, and looks it up without a write", async () => {
  catalog.skills = [{ ...draft, accessPolicy: everyone }];
  expect(await call({})).toMatchObject({ content: "Updated" });
  expect(read, "the skill must be looked up without a write").toHaveBeenCalledWith("draft", { snapshot: true });
});

it("tells a concurrent change apart from sharing", async () => {
  save.mockRejectedValueOnce(new Error("Guard: cinatra.private_skill_changed"));
  expect(await call({ runId: "run" }).catch(() => "no answer"), "a run must refuse the shared skill").toEqual({
    error: "The skill changed while it was being written, so it was not changed.",
  });
});

it("a call without a run keeps the owner and the agent, and checks them at the write", async () => {
  expect(await call({})).toMatchObject({ content: "Updated" });
  expect(save.mock.calls[0]?.[0], "the save must keep the owner and the agent").toMatchObject({ ownerUserId: "owner", agentId: "agent" });
  for (const now of [undefined, { ...draft, ownerUserId: "other" }, { ...draft, agentId: "other" }]) {
    catalog.skills = now ? [now] : [];
    expect(await call({})).toEqual({ error: "The skill changed while it was being written, so it was not changed." });
  }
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
