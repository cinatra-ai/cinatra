import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEventInput } from "@/lib/authz";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const store = vi.hoisted(() => ({
  readAgentTemplateById: vi.fn(),
  readStoppableRunIdsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  bulkStopAgentRuns: vi.fn(async (ids: string[], _authority: unknown) => ({
    stopped: ids.length, alreadyTerminal: 0, resuming: 0, total: ids.length,
  })),
}));
vi.mock("../store", () => store);
const stopRunRespectingPauseClaim = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../run-resume-under-claim", async (original) => ({
  ...(await original<typeof import("../run-resume-under-claim")>()),
  stopRunRespectingPauseClaim,
}));
const select = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({ db: { select }, agentBuilderPool: { end: vi.fn() } }));
const audit = vi.hoisted(() => vi.fn(async (_event: AuditEventInput) => undefined));
vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  logAuditEvent: audit,
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  listAccessibleOrgIdsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../actions", () => ({ createAgentRunForLaunchFrame: vi.fn() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn() }));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueDepsForTemplate: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));

const templateId = "tpl-1";
const orgId = "org-1";
const authority = { orgId, can: () => true };
const member = {
  userId: "u1", actorType: "human" as const, source: "ui" as const,
  orgId, orgRole: "member" as const, platformRole: "member" as const,
  teamIds: [] as string[], projectGrants: [], orgWriteAuthority: authority,
};
const own = { id: "own", runBy: "u1", authPolicy: null };
const other = { id: "other", runBy: "u2", authPolicy: null };
const team = {
  id: "team", runBy: "u2",
  authPolicy: {
    runListVisibility: ["org"], runDataVisibility: ["org"],
    runExecuteVisibility: ["team:t1"], allowRunSharing: false,
  },
};
const teamMember = { teamIds: ["t1"] };
const readResume = { tokenScopes: ["run.read", "run.resume"] };
const readCancel = { tokenScopes: ["run.read", "run.cancel"] };
const zero = { stopped: 0, alreadyTerminal: 0, resuming: 0, total: 0 };
const one = { ...zero, stopped: 1, total: 1 };

function seed(...runs: (typeof own | typeof team)[]) {
  store.readStoppableRunIdsByTemplate.mockResolvedValue(runs.map(run => run.id));
  store.readAgentRunById.mockImplementation(async (id: string) => {
    const run = runs.find(row => row.id === id);
    return run ? { ...run, orgId, templateId, status: "running" } : null;
  });
}

async function stop(
  roles: {
    teamIds?: string[];
    orgRole?: "org_admin" | "member";
    platformRole?: "platform_admin" | "member";
    tokenScopes?: string[];
  } = {},
  input: { templateId?: string; runIds?: string[] } = { templateId },
) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const actor = { ...member, ...roles };
  return createAgentBuilderPrimitiveHandlers().agent_runs_stop({
    primitiveName: "agent_runs_stop", actor, input, mode: "deterministic",
  });
}

async function stopOne(scopes: { tokenScopes: string[] }) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return createAgentBuilderPrimitiveHandlers().agent_run_stop({
    primitiveName: "agent_run_stop", actor: { ...member, ...scopes }, input: { runId: own.id }, mode: "deterministic",
  });
}

describe("agent_runs_stop follows each run's cancel access", { timeout: 30000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.readAgentTemplateById.mockResolvedValue({ id: templateId, orgId, agentAuthPolicy: null });
  });

  it("by template, execute access alone cannot stop a run the caller cannot read", async () => {
    const { readAgentRunById } = await vi.importActual<typeof import("../store")>("../store");
    const { runCoOwners } = await import("../schema");
    const runs = ["owner", "org"].map((visibility) => ({
      id: `read-${visibility}`, templateId, orgId, runBy: "u2", status: "running", inputParams: "{}",
      authPolicy: JSON.stringify({
        runListVisibility: ["org"], runDataVisibility: [visibility],
        runExecuteVisibility: ["org"], allowRunSharing: false,
      }),
    }));
    select.mockImplementation(() => ({
      from: (table: unknown) => ({
        where: (condition: SQL) => {
          if (table === runCoOwners) return { orderBy: async () => [] };
          const [id] = new PgDialect().sqlToQuery(condition).params;
          return runs.filter(run => run.id === id);
        },
      }),
    }));
    store.readStoppableRunIdsByTemplate.mockResolvedValue(runs.map(run => run.id));
    store.readAgentRunById.mockImplementation(readAgentRunById);

    expect(await stop()).toEqual(one);
    expect(store.readStoppableRunIdsByTemplate).toHaveBeenCalledWith(templateId);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledTimes(1);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith(["read-org"], authority);
    const denied = audit.mock.calls.filter(([event]) => event.decision === "denied");
    expect(denied.map(([event]) => event)).toMatchObject([
      { operation: "stop", resourceId: "read-owner", deniedCooldown: "record_every" },
    ]);
  });

  it("the owner stops their own run by template", async () => {
    seed(own);
    expect(await stop()).toEqual(one);
    expect(store.readStoppableRunIdsByTemplate).toHaveBeenCalledWith(templateId);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([own.id], authority);
  });

  it.each(["templateId", "runIds"])("by %s, read and resume scopes deny each stop for the owner", async (selection) => {
    const second = { ...own, id: "own-2" };
    seed(own, second);
    const input = selection === "templateId" ? { templateId } : { runIds: [own.id, second.id] };
    expect(await stop(readResume, input)).toEqual(zero);
    expect(store.bulkStopAgentRuns).not.toHaveBeenCalled();
    const denied = audit.mock.calls.filter(([event]) => event.decision === "denied");
    expect(denied.map(([event]) => event)).toMatchObject([
      { operation: "stop", resourceId: own.id, deniedCooldown: "record_every" },
      { operation: "stop", resourceId: second.id, deniedCooldown: "record_every" },
    ]);
  });

  // red-first-pin: the owner stops a run by templateId with read and cancel scopes
  it("the owner stops a run by templateId with read and cancel scopes", async () => {
    seed(own);
    expect(await stop(readCancel, { templateId })).toEqual(one);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([own.id], authority);
  });

  it("the owner stops a run by runIds with read and cancel scopes", async () => {
    seed(own);
    expect(await stop(readCancel, { runIds: [own.id] })).toEqual(one);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([own.id], authority);
  });

  it("an organization member with only read access gets zero counts", async () => {
    seed(team);
    expect(await stop()).toEqual(zero);
    expect(store.bulkStopAgentRuns).not.toHaveBeenCalled();
  });

  it("a team member stops a run open for execution to that team", async () => {
    seed(team);
    expect(await stop(teamMember)).toEqual(one);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([team.id], authority);
  });

  it("an organization administrator cannot stop another owner's run without a setting", async () => {
    seed(other);
    expect(await stop({ orgRole: "org_admin" })).toEqual(zero);
    expect(store.bulkStopAgentRuns).not.toHaveBeenCalled();
  });

  it("a platform administrator stops all runs by template", async () => {
    seed(own, other, team);
    expect(await stop({ platformRole: "platform_admin" })).toEqual({ ...zero, stopped: 3, total: 3 });
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([own.id, other.id, team.id], authority);
  });

  it("a mixed set counts only allowed runs and records one denial per refused run", async () => {
    seed(other, own, team);
    expect(await stop()).toEqual(one);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledTimes(1);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([own.id], authority);
    const denied = audit.mock.calls.filter(([event]) => event.decision === "denied");
    expect(denied.map(([event]) => event)).toMatchObject([
      { operation: "stop", resourceId: other.id, deniedCooldown: "record_every" },
      { operation: "stop", resourceId: team.id, deniedCooldown: "record_every" },
    ]);
  });

  it("templateId and runIds give the same answer for the same runs", async () => {
    seed(own, other, team);
    const byIds = await stop(teamMember, { runIds: [own.id, other.id, team.id] });
    expect(byIds).toEqual({ ...zero, stopped: 2, total: 2 });
    expect(await stop(teamMember)).toEqual(byIds);
  });

  // red-first-pin: explicit runIds take precedence over templateId
  it("explicit runIds take precedence over templateId", async () => {
    seed(own, team);
    expect(await stop(teamMember, { templateId, runIds: [own.id] })).toEqual(one);
    expect(store.readStoppableRunIdsByTemplate).not.toHaveBeenCalled();
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([own.id], authority);
  });

  it("an empty runIds list selects no runs with or without templateId", async () => {
    seed(own);
    const schema = AGENT_BUILDER_TOOL_META["agent_runs_stop"].inputSchema;
    for (const input of [{ templateId, runIds: [] }, { runIds: [] }]) {
      expect(schema.safeParse(input).success).toBe(true);
      expect(await stop({}, input)).toEqual(zero);
    }
    expect(schema.safeParse({}).success).toBe(false);
    expect(store.readAgentTemplateById).not.toHaveBeenCalled();
    expect(store.readStoppableRunIdsByTemplate).not.toHaveBeenCalled();
    expect(store.bulkStopAgentRuns).not.toHaveBeenCalled();
  });

  it("records the selection and allowed run IDs for both bulk stop inputs", async () => {
    seed(own, other);
    const runIds = [own.id, other.id];
    expect(await stop({}, { templateId, runIds })).toEqual(one);
    expect(await stop()).toEqual(one);
    const allowed = audit.mock.calls.filter(([event]) =>
      event.operation === "bulk_stop" && event.decision === "allowed",
    );
    expect(allowed.map(([event]) => event)).toMatchObject([
      { resourceId: "run_ids", metadata: { runIds: [own.id] } },
      { resourceId: templateId, metadata: { runIds: [own.id] } },
    ]);
  });

  // red-first-pin: missing and other organization templates give the same answer
  it("missing and other organization templates give the same answer", async () => {
    store.readAgentTemplateById.mockResolvedValueOnce(null).mockResolvedValueOnce({ orgId: "org-2" });
    const missing = { error: `Template not found: ${templateId}` };
    expect(await stop()).toEqual(missing);
    expect(await stop()).toEqual(missing);
    expect(store.readStoppableRunIdsByTemplate).not.toHaveBeenCalled();
  });
});

describe("agent_run_stop checks cancel access", { timeout: 30000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seed(own);
  });

  it("denies the owner with read and resume scopes", async () => {
    expect(await stopOne(readResume)).toEqual({ error: "Run access denied." });
    expect(stopRunRespectingPauseClaim).not.toHaveBeenCalled();
  });

  it("stops the owner's run with read and cancel scopes", async () => {
    expect(await stopOne(readCancel)).toMatchObject({ runId: own.id, status: "stopped" });
    expect(stopRunRespectingPauseClaim).toHaveBeenCalledWith(
      expect.objectContaining({ runId: own.id, fromStatus: "running", authority }),
    );
  });
});
