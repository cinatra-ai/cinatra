// A run's recorded skill choice and the strict list of what the run may use:
// a chosen skill that list lacks leaves only on a fact that was read. The table
// here follows the one above `keepChosenSkills` row by row. The strict list is
// handed over without the skill, which is what any filter on the way that
// removes it without saying anything looks like.
// red-first-expect: keepChosenSkills is not a function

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
  readFails: boolean;
};

const facts = vi.hoisted(() => ({ now: {} as Facts }));
const catalogReads = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSkillChoice: () =>
    facts.now.chosen.length
      ? { kind: "selected", selections: facts.now.chosen.map((skillId) => ({ skillId, skillRevisionId: "rev-1" })) }
      : { kind: "unanswered" },
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readInstalledAgentTemplates: async () =>
    facts.now.agents.map((agent) => ({ packageName: agent.packageId, name: agent.id, description: "" })),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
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
      if (facts.now.readFails) throw new Error("made-up read failure");
      return { skills: facts.now.catalog, skillPackages: [] };
    },
    skillMatchesStore: {
      readSkillMatchesByAgent: async () => (facts.now.match ? [{ agentId: AGENT, skillId: SKILL, ...facts.now.match }] : []),
    },
  };
});

// The real module: the root alias points `@/lib/agents-store` at a stub.
import * as store from "../agents-store";

const WORKSPACE = { scopeKind: "workspace", scopeId: "" };
const OTHER_PROJECT = { scopeKind: "project", scopeId: "project-other" };
const answered = { matched: true, status: "ok", source: "llm" };
const noMatch = { matched: false, status: "ok", source: "llm" };
const excluded = { matched: false, status: "ok", source: "manual" };
const failed = { matched: false, status: "error" };
const NOT_EVALUATED = "it is not assigned in the run's scope or role, and was never evaluated";
// The agent is gone and the only assignment is stored under its short name.
const GONE = { agents: [], older: [{ agent: "made-up-agent", ownerType: "user", ownerId: PERSON }] };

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
  readFails: false,
});

// One block for each row of the table, in its order. A case of a row that stops
// gives the reason the caller hears; a case of a row that leaves, the log line's.
const TABLE: Array<[row: string, outcome: "stops" | "leaves", cases: Array<[string, Partial<Facts>, string]>]> = [
  ["no catalog row, or a read that fails", "stops", [
    ["it has no catalog row", { catalog: [] }, "could not be confirmed"],
    ["a read fails", { readFails: true }, "could not be confirmed"],
  ]],
  ["assigned in the run's scope and role, even when it cannot be delivered", "stops", [
    ["a filter removed it without saying anything", { own: [WORKSPACE] }, "could not be confirmed"],
    ["its package is archived", { own: [WORKSPACE], verdict: { assignable: false, reason: "archived" } }, "archived"],
    ["its package is not installed", { own: [WORKSPACE], verdict: { assignable: false, reason: "not-installed" } }, "not-installed"],
    ["it is refused for a reason added later", { own: [WORKSPACE], verdict: { assignable: false, reason: "a-reason-added-later" } }, "a-reason-added-later"],
    ["its own state is archived", { own: [WORKSPACE], state: "archived" }, "lifecycle-state-archived"],
    ["it is assigned in the older table", { older: [{ agent: AGENT, ownerType: "workspace", ownerId: "" }] }, "could not be confirmed"],
    ["it is assigned under the short name in the older table", { older: [{ agent: "made-up-agent", ownerType: "user", ownerId: PERSON }] }, "could not be confirmed"],
    ["the agent is not installed any more", { own: [WORKSPACE], agents: [] }, "agent-unresolved"],
    ["a manual exclusion of its match stands", { own: [WORKSPACE], verdict: { assignable: false, reason: "archived" }, match: excluded }, "archived"],
    ["the evaluation says no match", { own: [WORKSPACE], verdict: { assignable: false, reason: "archived" }, match: noMatch }, "archived"],
  ]],
  ["given by its level or the system list, or matched and visible to the run's person", "stops", [
    ["its level gives it to every agent", { catalog: [{ id: SKILL, level: "system" }] }, "could not be confirmed"],
    ["its level gives it to this agent", { catalog: [{ id: SKILL, level: "agent", agentId: AGENT }] }, "could not be confirmed"],
    ["the system list names it", { listed: [SKILL] }, "could not be confirmed"],
    ["a match of it is visible", { match: answered }, "could not be confirmed"],
    ["a match of it is visible beside an assignment outside the run's scopes", { match: answered, own: [OTHER_PROJECT] }, "could not be confirmed"],
  ]],
  ["the last evaluation ended in an error", "stops", [
    ["nothing else is stored", { match: failed }, "could not be confirmed"],
    ["it is assigned only outside the run's scopes", { match: failed, own: [OTHER_PROJECT] }, "could not be confirmed"],
  ]],
  ["the agent of the run is no longer installed", "stops", [
    ["nothing is stored", { agents: [] }, "agent-unresolved"],
    ["the evaluation says no match", { ...GONE, match: noMatch }, "agent-unresolved"],
    ["a manual exclusion of its match stands", { ...GONE, match: excluded }, "agent-unresolved"],
    ["a match of it is not visible", { ...GONE, match: answered, catalog: [{ id: SKILL, level: "personal", scope: "user-other" }] }, "agent-unresolved"],
  ]],
  ["a manual exclusion stands", "leaves", [
    ["nothing else grants it", { match: excluded }, "a manual exclusion stands"],
  ]],
  ["the last evaluation answered that it does not match", "leaves", [
    ["nothing else grants it", { match: noMatch }, "the last evaluation says it does not match"],
  ]],
  ["matched, but not visible to the run's person", "leaves", [
    ["it is another person's skill", { match: answered, catalog: [{ id: SKILL, level: "personal", scope: "user-other" }] }, "it is not visible to the run's person"],
  ]],
  ["not assigned in the run's scope or role, never evaluated", "leaves", [
    ["its assignment is gone", {}, NOT_EVALUATED],
    ["it is assigned only outside the run's scopes", { own: [OTHER_PROJECT] }, NOT_EVALUATED],
    ["its role is not one that is delivered", { own: [WORKSPACE], verdict: { assignable: false, reason: "not-injectable" } }, NOT_EVALUATED],
    ["the run has no person and only the older table names it", { person: false, older: [{ agent: AGENT, ownerType: "workspace", ownerId: "" }] }, NOT_EVALUATED],
  ]],
];

const onStopped = vi.fn();
const actor = async () =>
  facts.now.person
    ? { principalId: PERSON, organizationId: RUN.orgId, teamIds: [], projectIds: [], platformRole: "member" as const }
    : undefined;
let warn: ReturnType<typeof vi.spyOn>;
const keep = () => store.keepChosenSkills(["another-skill"], RUN, AGENT, actor, onStopped);

beforeEach(() => {
  facts.now = nothing();
  onStopped.mockReset();
  catalogReads.mockReset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe.each(TABLE)("a chosen skill the strict list lacks: %s", (_row, outcome, cases) => {
  it.each(cases)(`${outcome} when %s`, async (_name, over, why) => {
    facts.now = { ...nothing(), ...over };
    if (outcome === "stops") {
      expect(await keep()).toEqual(["another-skill", SKILL]);
      expect(onStopped).toHaveBeenCalledExactlyOnceWith(SKILL, why);
    } else {
      expect(await keep()).toEqual(["another-skill"]);
      expect(onStopped).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(`[skill-injection] run run-1 leaves out chosen skill ${SKILL}: ${why}`);
    }
  });
});

describe("no second look is taken", () => {
  it("when the strict list has every chosen skill", async () => {
    expect(await store.keepChosenSkills([SKILL], RUN, AGENT, actor, onStopped)).toEqual([SKILL]);
    expect(catalogReads).not.toHaveBeenCalled();
  });

  it("when the run has no recorded choice", async () => {
    facts.now.chosen = [];
    expect(await keep()).toEqual(["another-skill"]);
    expect(catalogReads).not.toHaveBeenCalled();
  });
});
