/**
 * Every administrator-only skills tool asks for the caller's own platform role.
 *
 * Real here: the tools, `requireAdminActor`, the actor adapter and the role
 * function behind it. Stand-ins: the session, the stored role, the stores.
 *
 * red-first-pin: a stated administrator passes every administrator-only tool
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: null as unknown,
}));
// The work of each tool, all of it behind the administrator check.
const work = vi.hoisted(() => ({
  install: vi.fn(async (): Promise<unknown> => {
    throw new Error("made-up repository");
  }),
  uninstall: vi.fn(async () => false),
  refresh: vi.fn(async () => ({ matches: [{}, {}], matchedAt: "made-up time" })),
  readSchedule: vi.fn(async () => ({ enabled: false, cronExpression: null, timezone: "UTC" })),
  writeSchedule: vi.fn(async (next: unknown) => next),
  mintRunContext: vi.fn(async () => null),
  readAgents: vi.fn(async () => []),
  cancel: vi.fn(async () => ({ ok: false, reason: "not_found" })),
}));

vi.mock("server-only", () => ({}));
vi.mock("../../skills-store", () => ({
  readSkillsCatalog: vi.fn(async () => ({ skills: [], skillPackages: [] })),
  resolveEffectiveSkillAccessPolicy: () => null,
  uninstallSkillPackage: work.uninstall,
  listCustomSkills: vi.fn(async () => []),
  getCustomSkillById: vi.fn(async () => null),
  upsertCustomSkill: vi.fn(),
  upsertSkill: vi.fn(),
  deleteCustomSkill: vi.fn(),
  listCustomSkillsForAgent: vi.fn(async () => []),
}));
vi.mock("../../github", () => ({ installSkillPackageFromRepository: work.install }));
vi.mock("@/lib/anthropic-skill-config-service", () => ({ snapshotSkillPackageIds: () => [] }));
vi.mock("../../personal-skills", () => ({
  createOrUpdateCustomSkillForAgent: vi.fn(),
  resolveCustomSkillContent: vi.fn(),
}));
vi.mock("../../skills-registry", () => ({
  getInstalledSkillById: vi.fn(async () => null),
  listInstalledSkills: vi.fn(async () => []),
  listInstalledSkillPackages: vi.fn(async () => []),
  parseFrontmatter: vi.fn(),
}));
vi.mock("../../skill-packages", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSkillsCatalogSnapshot: async () => ({ skills: [], skillPackages: [] }),
}));
vi.mock("@/lib/agents-store", () => ({
  matchAgentsToSkills: work.refresh,
  readAgentsForSkillMatching: work.readAgents,
  readAgentsCatalog: vi.fn(async () => []),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => state.session),
  isPlatformAdmin: (session: { user?: { role?: string } } | null) => session?.user?.role === "admin",
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  lookupUserIsPlatformAdmin: vi.fn(async (userId: string) => userId === "user-admin"),
}));
vi.mock("../../llm-matching/event-hooks", () => ({ enqueueInlineForSkill: vi.fn(), cleanupForSkill: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("../../llm-matching", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluatePair: vi.fn(),
  estimateBatchCost: vi.fn(() => ({ pairCount: 0, estimatedUsd: 0 })),
  readSchedule: work.readSchedule,
  writeSchedule: work.writeSchedule,
  mintSkillMatchRunContext: work.mintRunContext,
  cancelBatchRun: work.cancel,
  registerSkillMatchScheduleAtBoot: vi.fn(),
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { createSkillsPrimitiveHandlers } from "../handlers";
import { registerSkillsPrimitives } from "../registry";
import { buildActorFromMcpContextWithStore } from "../build-actor-from-context";

const signIn = (id: string, role: string) => {
  state.session = { user: { id, role } };
};
const actor = (over: Record<string, unknown> = {}) => ({ actorType: "model", source: "agent", ...over });

/** The tool's result, or the code (else the message) of the error it throws. */
async function call(name: string, who: Record<string, unknown>, input: unknown): Promise<unknown> {
  const handlers = createSkillsPrimitiveHandlers() as unknown as Record<string, (req: unknown) => Promise<unknown>>;
  try {
    return await handlers[name]!({ primitiveName: name, input, actor: who, mode: "deterministic" });
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  state.session = null;
});

const SCHEDULE = { enabled: false, cronExpression: null, timezone: "UTC" };
/** Each tool with a valid input, the work it must reach, and its answer. */
const ADMIN_ONLY: Array<[name: string, input: unknown, reached: ReturnType<typeof vi.fn>, answer: unknown]> = [
  ["skills_packages_install_from_github", { repoRef: "made-up/repo" }, work.install, "made-up repository"],
  ["skills_packages_uninstall", { packageId: "made-up" }, work.uninstall, { ok: false }],
  ["skills_matches_refresh", {}, work.refresh, { matchCount: 2, matchedAt: "made-up time" }],
  ["skills_match_schedule_get", {}, work.readSchedule, SCHEDULE],
  ["skills_match_schedule_set", SCHEDULE, work.writeSchedule, SCHEDULE],
  ["skills_match_batch_run_now", { dryRun: true }, work.mintRunContext, expect.objectContaining({ dryRun: true, totalPairs: 0 })],
  ["skills_match_evaluate_pair", { agentId: "made-up", skillId: "made-up" }, work.readAgents, "agent_not_found"],
  ["skills_match_batch_cancel", { batchId: "made-up" }, work.cancel, "batch_not_found"],
];

describe.each(ADMIN_ONLY)("%s asks for the caller's own role", (name, input, reached, answer) => {
  const refused = async (who: Record<string, unknown>) => {
    expect(await call(name, who, input)).toBe("not_admin");
    expect(reached).not.toHaveBeenCalled();
  };

  // Catches: a session read beside the caller coming back into the check.
  it("a caller that states no role and names no user is refused beside an administrator's session", async () => {
    signIn("user-admin", "admin");
    await refused(actor());
  });

  it("a member that states no role is refused beside an administrator's session", async () => {
    signIn("user-admin", "admin");
    await refused(actor({ userId: "user-member" }));
  });

  it("an administrator with a member credential is refused beside their own session", async () => {
    signIn("user-admin", "admin");
    await refused(actor({ userId: "user-admin", platformRole: "member" }));
  });

  // Catches: refusing an administrator whose role is only in the store.
  it("an administrator that states no role passes beside a member's session", async () => {
    signIn("user-member", "user");
    expect(await call(name, actor({ userId: "user-admin" }), input)).toEqual(answer);
    expect(reached).toHaveBeenCalledTimes(1);
  });
});

const RUN = { userId: "user-admin", orgId: "org-1" };
const CEILING = [{ tier: "organization", id: "org-1" }];
/** Request frames of a call made for an administrator by something else, none of which states a role. */
const FRAMES_ON_BEHALF: Array<[string, Record<string, unknown>]> = [
  ["a run with a scope ceiling", { ...RUN, runId: "run-1", oboCeiling: CEILING }],
  ["a run without a recorded ceiling", { ...RUN, runId: "run-1" }],
  ["a run's job in the worker", { ...RUN, runAttempt: { runId: "run-1", resetGeneration: 0 } }],
  ["a ceiling without a run id", { ...RUN, oboCeiling: CEILING }],
  ["a delegated token", { ...RUN, delegatedActor: { delegation: "agent_run", userId: RUN.userId, orgId: RUN.orgId, runId: "run-1" } }],
  ["another agent", { ...RUN, a2aActorContext: { userId: RUN.userId, orgId: RUN.orgId } }],
  ["a borrowed user id", { ...RUN, userIsCaller: false }],
];

/** The registered tool, called inside a request frame: from the registry to the administrator check. */
async function callRegistered(name: string, input: unknown, frame: Record<string, unknown>): Promise<unknown> {
  const tools = new Map<string, (input: unknown) => Promise<{ structuredContent: unknown }>>();
  registerSkillsPrimitives({
    registerTool: (tool: string, _meta: unknown, run: never) => void tools.set(tool, run),
  } as unknown as McpRuntimeToolServer);
  try {
    return (await mcpRequestContextStorage.run(frame as never, () => tools.get(name)!(input))).structuredContent;
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
}

// Catches: the stored role of a run's owner reaching the check of a call the run makes, and
// refusing an administrator who calls with their own token.
it.each(ADMIN_ONLY)("%s through the registry takes an administrator's own token, not a call made for them", async (name, input, reached, answer) => {
  for (const [label, frame] of FRAMES_ON_BEHALF) {
    expect(await callRegistered(name, input, frame), label).toBe("not_admin");
    expect(reached, label).not.toHaveBeenCalled();
  }
  expect(await callRegistered(name, input, { ...RUN, userIsCaller: true })).toEqual(answer);
  expect(reached).toHaveBeenCalledTimes(1);
});

// Catches: a registry that drops the ceiling before the role is decided.
it("the actor of a skills tool carries the ceiling of the run", () => {
  expect(buildActorFromMcpContextWithStore({ ...RUN, oboCeiling: CEILING } as never)).toMatchObject({ oboCeiling: CEILING });
  expect(buildActorFromMcpContextWithStore(RUN)).not.toHaveProperty("oboCeiling");
});

// Catches: a tool that no longer lets a stated administrator through.
it("a stated administrator passes every administrator-only tool", async () => {
  for (const [name, input, reached, answer] of ADMIN_ONLY) {
    reached.mockClear();
    expect(await call(name, actor({ userId: "user-admin", platformRole: "platform_admin" }), input), name).toEqual(answer);
    expect(reached, name).toHaveBeenCalledTimes(1);
  }
});
