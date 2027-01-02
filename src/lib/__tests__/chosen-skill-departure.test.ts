// A run's recorded skill choice and the strict list of what the run may use:
// a chosen skill that list lacks leaves only on a fact that was read. The two
// tables follow the table in `chosen-skill-departure.ts` row by row. The strict
// list is handed over without the skill, which is what any filter on the way
// that removes it without saying anything looks like.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AGENT = "@example-org/made-up-agent";
const SKILL = "@example-org/made-up-pack:made-up-skill";
const PERSON = "user-1";
const RUN = { id: "run-1", runBy: PERSON, orgId: "org-1" };

type Facts = {
  chosen: string[];
  person: boolean;
  catalog: Array<{ id: string; level?: string; scope?: string; agentId?: string }>;
  agents: Array<{ id: string; packageId: string }>;
  match: { matched: boolean; status: string; source?: string } | null;
  own: Array<{ scopeKind: string; scopeId: string }>;
  older: Array<{ agent: string; ownerType: string; ownerId: string }>;
  listed: string[];
  verdict: { assignable: boolean; reason?: string };
  state: string;
};

const facts = vi.hoisted(() => ({ now: {} as Facts, catalogFails: false }));
const catalogReads = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSkillChoice: () =>
    facts.now.chosen.length
      ? { kind: "selected", selections: facts.now.chosen.map((skillId) => ({ skillId, skillRevisionId: "rev-1" })) }
      : { kind: "unanswered" },
}));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillsActorForRun: async () =>
    facts.now.person
      ? { principalId: PERSON, organizationId: RUN.orgId, teamIds: [], projectIds: [], platformRole: "member" }
      : undefined,
}));
vi.mock("@/lib/agents-store", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("../agents-store")),
  readAgentsForSkillMatching: async () => facts.now.agents,
}));
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@/lib/database")),
  readCustomSkillAssignmentsForAgent: (agent: string) =>
    facts.now.older.filter((row) => row.agent === agent).map((row) => ({ ...row, skillId: SKILL, createdBy: null })),
  readSystemGlobalSkillIdsForAgent: () => facts.now.listed,
  readSkillLifecycleStates: () => ({ ok: true, states: new Map([[SKILL, facts.now.state]]) }),
}));
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  readAssignedSkillsForAgentPackage: async () =>
    facts.now.own.map((row) => ({ ...row, skillId: SKILL, agentPackageName: AGENT, position: 1 })),
}));
vi.mock("@cinatra-ai/skills/agent-skill-assignability", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveSkillAssignability: async (ids: readonly string[]) => new Map(ids.map((id) => [id, facts.now.verdict])),
}));
vi.mock("@cinatra-ai/skills", async () => {
  const { filterMatchRowsByVisibility } = await vi.importActual<typeof import("../../../packages/skills/src/llm-matching/visibility")>(
    "../../../packages/skills/src/llm-matching/visibility",
  );
  const { isRuntimeDeliverableLifecycleState } = await vi.importActual<typeof import("../../../packages/skills/src/skill-source")>(
    "../../../packages/skills/src/skill-source",
  );
  return {
    filterMatchRowsByVisibility,
    isRuntimeDeliverableLifecycleState,
    resolveEffectiveSkillAccessPolicy: () => null,
    readSkillsCatalogSnapshot: async () => {
      catalogReads();
      if (facts.catalogFails) throw new Error("made-up read failure");
      return { skills: facts.now.catalog, skillPackages: [] };
    },
    skillMatchesStore: {
      readSkillMatchesByAgent: async () => (facts.now.match ? [{ agentId: AGENT, skillId: SKILL, ...facts.now.match }] : []),
    },
  };
});

import { keepChosenSkills } from "@/lib/chosen-skill-departure";

const WORKSPACE = { scopeKind: "workspace", scopeId: "" };
const OTHER_PROJECT = { scopeKind: "project", scopeId: "project-other" };
const answered = { matched: true, status: "ok", source: "llm" };
const NOT_EVALUATED = "it is not assigned in the run's scope or role, and was never evaluated";

/** Nothing grants the skill, it was never evaluated, and the agent is installed. */
const nothing = (): Facts => ({
  chosen: [SKILL],
  person: true,
  catalog: [{ id: SKILL }],
  agents: [{ id: "made-up-agent", packageId: AGENT }],
  match: null,
  own: [],
  older: [],
  listed: [],
  verdict: { assignable: true },
  state: "active",
});

const STOPS: Array<[string, Partial<Facts>, string]> = [
  ["it has no catalog row", { catalog: [] }, "could not be confirmed"],
  ["it is assigned and nothing says why it was left out", { own: [WORKSPACE] }, "could not be confirmed"],
  ["it is assigned and its package is archived", { own: [WORKSPACE], verdict: { assignable: false, reason: "archived" } }, "archived"],
  ["it is assigned and its package is not installed", { own: [WORKSPACE], verdict: { assignable: false, reason: "not-installed" } }, "not-installed"],
  ["it is assigned and refused for a reason added later", { own: [WORKSPACE], verdict: { assignable: false, reason: "a-reason-added-later" } }, "a-reason-added-later"],
  ["it is assigned and its own state is archived", { own: [WORKSPACE], state: "archived" }, "lifecycle-state-archived"],
  ["it is assigned in the older table", { older: [{ agent: AGENT, ownerType: "workspace", ownerId: "" }] }, "could not be confirmed"],
  ["it is assigned under the short name in the older table", { older: [{ agent: "made-up-agent", ownerType: "user", ownerId: PERSON }] }, "could not be confirmed"],
  ["it is assigned and the agent is not installed any more", { own: [WORKSPACE], agents: [] }, "agent-unresolved"],
  ["its level gives it to every agent", { catalog: [{ id: SKILL, level: "system" }] }, "could not be confirmed"],
  ["its level gives it to this agent", { catalog: [{ id: SKILL, level: "agent", agentId: AGENT }] }, "could not be confirmed"],
  ["the system list names it", { listed: [SKILL] }, "could not be confirmed"],
  ["a match of it is visible to the run's person", { match: answered }, "could not be confirmed"],
  ["a match of it is visible and an assignment outside the run's scopes exists", { match: answered, own: [OTHER_PROJECT] }, "could not be confirmed"],
  ["the last evaluation ended in an error", { match: { matched: false, status: "error" } }, "could not be confirmed"],
  ["the last evaluation ended in an error and it is assigned only elsewhere", { match: { matched: false, status: "error" }, own: [OTHER_PROJECT] }, "could not be confirmed"],
  ["it is archived for the assignment and a manual exclusion stands", { own: [WORKSPACE], verdict: { assignable: false, reason: "archived" }, match: { matched: false, status: "ok", source: "manual" } }, "archived"],
  ["it is archived for the assignment and the evaluation says no match", { own: [WORKSPACE], verdict: { assignable: false, reason: "archived" }, match: { matched: false, status: "ok", source: "llm" } }, "archived"],
  ["the agent is not installed any more and nothing else is stored", { agents: [] }, "agent-unresolved"],
];

const LEAVES: Array<[string, Partial<Facts>, string]> = [
  ["a manual exclusion stands", { match: { matched: false, status: "ok", source: "manual" } }, "a manual exclusion stands"],
  ["the last evaluation answered that it does not match", { match: { matched: false, status: "ok", source: "llm" } }, "the last evaluation says it does not match"],
  ["it is matched but not visible to the run's person", { match: answered, catalog: [{ id: SKILL, level: "personal", scope: "user-other" }] }, "it is not visible to the run's person"],
  ["its assignment is gone", {}, NOT_EVALUATED],
  ["it is assigned only outside the run's scopes", { own: [OTHER_PROJECT] }, NOT_EVALUATED],
  ["its role is not one that is delivered", { own: [WORKSPACE], verdict: { assignable: false, reason: "not-injectable" } }, NOT_EVALUATED],
  ["the run has no person and only the older table names it", { person: false, older: [{ agent: AGENT, ownerType: "workspace", ownerId: "" }] }, NOT_EVALUATED],
];

const onStopped = vi.fn();
let warn: ReturnType<typeof vi.spyOn>;
const keep = () => keepChosenSkills(["another-skill"], RUN, AGENT, onStopped);

beforeEach(() => {
  facts.now = nothing();
  facts.catalogFails = false;
  onStopped.mockReset();
  catalogReads.mockReset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("a chosen skill the strict list lacks stops and stays in the list", () => {
  it.each(STOPS)("when %s", async (_name, over, reason) => {
    facts.now = { ...nothing(), ...over };
    expect(await keep()).toEqual(["another-skill", SKILL]);
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(SKILL, reason);
  });

  it("when a read fails", async () => {
    facts.catalogFails = true;
    expect(await keep()).toEqual(["another-skill", SKILL]);
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(SKILL, "could not be confirmed");
  });
});

describe("a chosen skill the strict list lacks leaves on a fact that was read", () => {
  it.each(LEAVES)("when %s", async (_name, over, why) => {
    facts.now = { ...nothing(), ...over };
    expect(await keep()).toEqual(["another-skill"]);
    expect(onStopped).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(`[skill-injection] run run-1 leaves out chosen skill ${SKILL}: ${why}`);
  });
});

describe("no second look is taken", () => {
  it("when the strict list has every chosen skill", async () => {
    expect(await keepChosenSkills([SKILL], RUN, AGENT, onStopped)).toEqual([SKILL]);
    expect(catalogReads).not.toHaveBeenCalled();
  });

  it("when the run has no recorded choice", async () => {
    facts.now.chosen = [];
    expect(await keep()).toEqual(["another-skill"]);
    expect(catalogReads).not.toHaveBeenCalled();
  });
});
