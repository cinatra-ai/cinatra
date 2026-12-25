/**
 * Every tool that lists runs judges each run by its own access setting, else
 * its agent's, else owner-only, and by its co-owners. A denied run is left out
 * and recorded.
 *
 * Real here: the tools, the access decision and the policy behind it.
 * Stand-ins: the rows of the store, the membership reads, the audit record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
const READER = "user-reader";

const state = vi.hoisted(() => {
  const only = (who: string) => ({
    runListVisibility: [who],
    runDataVisibility: [who],
    runExecuteVisibility: ["owner"],
    allowRunSharing: false,
  });
  const run = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    templateId: "tpl-plain",
    runBy: "user-other",
    orgId: "org-1",
    authPolicy: null,
    title: null,
    status: "completed",
    inputParams: {},
    startedAt: null,
    completedAt: null,
    createdAt: new Date(0),
    ...over,
  });
  return {
    agents: {
      "tpl-plain": { id: "tpl-plain", name: "Plain", agentAuthPolicy: null },
      "tpl-open": { id: "tpl-open", name: "Open", agentAuthPolicy: only("org:org-1") },
    } as Record<string, unknown>,
    runs: [
      run("own", { runBy: "user-reader" }),
      run("shared-with-reader"),
      run("other"),
      run("opened-by-its-setting", { authPolicy: only("org:org-1") }),
      run("opened-by-its-agent", { templateId: "tpl-open" }),
      run("closed-by-its-setting", { templateId: "tpl-open", authPolicy: only("owner") }),
    ],
    denied: [] as Array<string | undefined>,
    templateReads: [] as string[],
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: () => false,
  resolveOrgRoleForUser: vi.fn(async () => "member"),
  resolveActorGrantsForUserInOrg: vi.fn(async () => ({ teamIds: [], projectGrants: [], orgRole: "member" })),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readUserIsPlatformAdmin: vi.fn(async (userId: string) => userId === "user-admin"),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  logAuditEvent: vi.fn(async (event: { decision: string; operation: string; resourceId?: string }) => {
    if (event.decision === "denied" && event.operation === "read") state.denied.push(event.resourceId);
  }),
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  readAgentRuns: vi.fn(async () => ({ items: state.runs, total: state.runs.length })),
  readAgentRunsByTemplateRaw: vi.fn(async (templateId: string) => {
    const items = state.runs.filter((run) => run.templateId === templateId);
    return { items, total: items.length };
  }),
  readAgentTemplateById: vi.fn(async (id: string) => {
    state.templateReads.push(id);
    return state.agents[id] ?? null;
  }),
  resolveRunCoOwnerUserIds: vi.fn(async (runId: string) => (runId === "shared-with-reader" ? ["user-reader"] : [])),
}));

import { createAgentBuilderPrimitiveHandlers, createAgentsPrimitiveHandlers } from "../mcp/handlers";

async function listed(name: string, userId: string, input: Record<string, unknown> = {}): Promise<string[]> {
  const handlers = { ...createAgentsPrimitiveHandlers(), ...createAgentBuilderPrimitiveHandlers() } as unknown as Record<
    string,
    (req: unknown) => Promise<Array<{ id: string }> | { items: Array<{ id: string }> }>
  >;
  const actor = { actorType: "model", source: "agent", userId, orgId: ORG };
  const answer = await handlers[name]!({ primitiveName: name, input, actor, mode: "agentic" });
  return (Array.isArray(answer) ? answer : answer.items).map((run) => run.id);
}

beforeEach(() => {
  state.denied = [];
  state.templateReads = [];
});

describe("a list of runs", () => {
  // Catches: returning the fetched rows without judging each one, or judging
  // without the run's own setting, its agent's setting or its co-owners.
  it("agents_list gives the runs the caller may read and records the others", async () => {
    expect(await listed("agents_list", READER)).toEqual([
      "own",
      "shared-with-reader",
      "opened-by-its-setting",
      "opened-by-its-agent",
    ]);
    expect(state.denied).toEqual(["other", "closed-by-its-setting"]);
  });

  // Catches: the two tools drifting apart.
  it("agent_run_list gives the same runs as agents_list to an administrator", async () => {
    const all = state.runs.map((run) => run.id);
    expect(await listed("agents_list", "user-admin")).toEqual(all);
    expect(await listed("agent_run_list", "user-admin")).toEqual(all);
    expect(state.denied).toEqual([]);
  });

  // Catches: the list of one agent leaving out the setting of the run itself.
  it("agent_run_list of one agent follows the setting of each run", async () => {
    expect(await listed("agent_run_list", READER, { templateId: "tpl-open" })).toEqual(["opened-by-its-agent"]);
    expect(state.denied).toEqual(["closed-by-its-setting"]);
  });

  // Catches: reading the agent again for every run of it.
  it("reads each agent once for a page", async () => {
    await listed("agent_run_list", READER);
    expect(state.templateReads.sort()).toEqual(["tpl-open", "tpl-plain"]);
  });
});
