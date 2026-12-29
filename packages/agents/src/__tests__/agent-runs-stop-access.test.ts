import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import type { BulkStopResult } from "../store";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEventInput } from "@/lib/authz";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const store = vi.hoisted(() => ({
  readAgentTemplateById: vi.fn(),
  readStoppableRunIdsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readRunCoOwners: vi.fn(async (_runId: string): Promise<{ userId: string }[]> => []),
  bulkStopAgentRuns: vi.fn(async (ids: string[], _authority: unknown): Promise<BulkStopResult> => ({
    stopped: ids.length, alreadyTerminal: 0, resuming: 0, total: ids.length,
  })),
}));
vi.mock("../store", () => store);
const stopRunRespectingPauseClaim = vi.hoisted(() => vi.fn(async (): Promise<Record<string, unknown> | null> => null));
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
  store.readRunCoOwners.mockImplementation(async () => []);
  store.readStoppableRunIdsByTemplate.mockResolvedValue(runs.map(run => run.id));
  store.readAgentRunById.mockImplementation(async (id: string) => {
    const run = runs.find(row => row.id === id);
    return run ? { ...run, orgId, templateId, status: "running" } : null;
  });
}

type Overrides = {
  orgId?: string;
  teamIds?: string[];
  orgRole?: "org_admin" | "member";
  platformRole?: "platform_admin" | "member";
  tokenScopes?: string[];
  orgWriteAuthority?: OrgWriteAuthority;
};

const selections = ["templateId", "runIds"];
const selectRuns = (selection: string, runIds: string[]) => selection === "templateId" ? { templateId } : { runIds };
const denied = (id: string) => ({
  resourceType: "agent_run", resourceId: id, runId: id, operation: "stop",
  decision: "denied", deniedCooldown: "record_every",
});
const events = () => audit.mock.calls.map(([event]) => event);

async function stop(
  roles: Overrides = {},
  input: { templateId?: string; runIds?: string[] } = { templateId },
) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const actor = { ...member, ...roles };
  return createAgentBuilderPrimitiveHandlers().agent_runs_stop({
    primitiveName: "agent_runs_stop", actor, input, mode: "deterministic",
  });
}

async function stopOne(overrides: Overrides = {}, runId = own.id) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return createAgentBuilderPrimitiveHandlers().agent_run_stop({
    primitiveName: "agent_run_stop", actor: { ...member, ...overrides }, input: { runId }, mode: "deterministic",
  });
}

describe("agent_runs_stop follows each run's cancel access", { timeout: 30000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.readAgentTemplateById.mockResolvedValue({ id: templateId, orgId, agentAuthPolicy: null });
  });

  const emptyBulk = {
    operation: "bulk_stop", decision: "allowed", resourceId: templateId, metadata: { runIds: [] },
  };

  it("a template without active runs has one bulk record with an empty list", async () => {
    seed();
    expect(await stop()).toEqual(zero);
    expect(events()).toMatchObject([emptyBulk]);
  });

  it("a template with no allowed runs has each denial and one bulk record with an empty list", async () => {
    seed(other, team);
    expect(await stop()).toEqual(zero);
    expect(events()).toMatchObject([denied(other.id), denied(team.id), emptyBulk]);
  });

  it("a list of ids with no allowed runs has only the individual denials", async () => {
    seed(other, team);
    expect(await stop({}, { runIds: [other.id, team.id] })).toEqual(zero);
    expect(events()).toMatchObject([denied(other.id), denied(team.id)]);
  });

  it("by template, execute access alone cannot stop a run the caller cannot read", async () => {
    const { readAgentRunById, readRunCoOwners } = await vi.importActual<typeof import("../store")>("../store");
    const { extensionCoOwners } = await import("../schema");
    const runs = ["owner", "org"].map((visibility) => ({
      id: `read-${visibility}`, templateId, orgId, runBy: "u2", status: "running", inputParams: "{}",
      authPolicy: JSON.stringify({
        runListVisibility: ["org"], runDataVisibility: [visibility],
        runExecuteVisibility: ["org"], allowRunSharing: false,
      }),
    }));
    const read = new Set<unknown>();
    select.mockImplementation(() => ({
      from: (table: unknown) => ({
        where: (condition: SQL) => {
          read.add(table);
          if (table === extensionCoOwners) return { orderBy: async () => [] };
          const [id] = new PgDialect().sqlToQuery(condition).params;
          return runs.filter(run => run.id === id);
        },
      }),
    }));
    store.readStoppableRunIdsByTemplate.mockResolvedValue(runs.map(run => run.id));
    store.readAgentRunById.mockImplementation(readAgentRunById);
    store.readRunCoOwners.mockImplementation(readRunCoOwners);

    expect(await stop()).toEqual(one);
    expect(store.readStoppableRunIdsByTemplate).toHaveBeenCalledWith(templateId);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledTimes(1);
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith(["read-org"], authority);
    // The co-owners of a run are asked of the one list that holds them (cinatra#6973).
    expect([...read].some((table) => table === extensionCoOwners)).toBe(true);
    const denied = audit.mock.calls.filter(([event]) => event.decision === "denied");
    expect(denied.map(([event]) => event)).toMatchObject([
      { operation: "stop", resourceId: "read-owner", deniedCooldown: "record_every" },
    ]);
  });

  it.each(selections)("by %s, each role stops only the runs it may cancel", async selection => {
    for (const [roles, runs, allowed, coOwner] of [
      [{}, [own], [own.id], false],
      [{}, [other], [other.id], true],
      [teamMember, [team], [team.id], false],
      [{ platformRole: "platform_admin" }, [own, other, team], [own.id, other.id, team.id], false],
      [{ orgRole: "org_admin" }, [other], [], false],
    ] as const) {
      vi.clearAllMocks();
      seed(...runs);
      if (coOwner) store.readRunCoOwners.mockResolvedValueOnce([{ userId: member.userId }]);
      const ids = runs.map(run => run.id);
      expect(await stop(roles, selectRuns(selection, ids))).toEqual({ ...zero, stopped: allowed.length, total: allowed.length });
      expect(store.readAgentRunById.mock.calls).toEqual(ids.map(id => [id]));
      if (selection === "templateId") expect(store.readStoppableRunIdsByTemplate).toHaveBeenCalledWith(templateId);
      if (allowed.length) {
        expect(store.bulkStopAgentRuns).toHaveBeenCalledWith(allowed, authority);
        expect(events()).toMatchObject([{ operation: "bulk_stop", decision: "allowed", metadata: { runIds: allowed } }]);
      } else if (selection === "templateId") {
        expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([], authority);
        expect(events()).toMatchObject([denied(other.id), emptyBulk]);
      } else {
        expect(store.bulkStopAgentRuns).not.toHaveBeenCalled();
        expect(events()).toMatchObject([denied(other.id)]);
      }
    }
  });

  it.each(selections)("by %s, read and resume scopes deny each stop for the owner", async (selection) => {
    const second = { ...own, id: "own-2" };
    seed(own, second);
    const input = selection === "templateId" ? { templateId } : { runIds: [own.id, second.id] };
    expect(await stop(readResume, input)).toEqual(zero);
    if (selection === "templateId") expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([], authority);
    else expect(store.bulkStopAgentRuns).not.toHaveBeenCalled();
    const denied = audit.mock.calls.filter(([event]) => event.decision === "denied");
    expect(denied.map(([event]) => event)).toMatchObject([
      { operation: "stop", resourceId: own.id, deniedCooldown: "record_every" },
      { operation: "stop", resourceId: second.id, deniedCooldown: "record_every" },
    ]);
  });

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
    expect(store.bulkStopAgentRuns).toHaveBeenCalledWith([], authority);
  });

  it.each(selections)("by %s, only the bound run stops in either order", async selection => {
    const bound = { ...authority, runId: own.id };
    const others = ["second", "third"].map(id => ({ ...own, id }));
    for (const runs of [[own, ...others], [...others, own]]) {
      vi.clearAllMocks();
      seed(...runs);
      const input = selectRuns(selection, runs.map(run => run.id));
      expect(await stop({ orgWriteAuthority: bound }, input)).toEqual(one);
      expect(store.bulkStopAgentRuns.mock.calls).toEqual([[[own.id], bound]]);
      expect(events()).toMatchObject([
        ...others.map(run => denied(run.id)),
        { operation: "bulk_stop", decision: "allowed", metadata: { runIds: [own.id] } },
      ]);
      expect(audit.mock.invocationCallOrder[1]).toBeLessThan(store.bulkStopAgentRuns.mock.invocationCallOrder[0]!);
    }
  });

  it.each(selections)("by %s, missing runs leave no record and repeated runs count once", async selection => {
    seed(own);
    const ids = ["missing", own.id, own.id];
    store.readStoppableRunIdsByTemplate.mockResolvedValue(ids);
    expect(await stop({}, selectRuns(selection, ids))).toEqual(one);
    expect(store.readAgentRunById.mock.calls).toEqual([["missing"], [own.id]]);
    expect(store.bulkStopAgentRuns.mock.calls).toEqual([[[own.id], authority]]);
    expect(events()).toMatchObject([{ operation: "bulk_stop", decision: "allowed", metadata: { runIds: [own.id] } }]);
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

  const allowed = (runId: string) => ({
    operation: "stop", decision: "allowed", runId, resourceId: runId,
  });

  it("stops the owner's run with read and cancel scopes", async () => {
    expect(await stopOne(readCancel)).toMatchObject({ runId: own.id, status: "stopped" });
    expect(store.readAgentRunById.mock.calls).toEqual([[own.id]]);
    expect(store.readRunCoOwners).toHaveBeenCalledTimes(1);
    expect(stopRunRespectingPauseClaim).toHaveBeenCalledWith(
      expect.objectContaining({ runId: own.id, fromStatus: "running", authority }),
    );
    expect(events()).toMatchObject([allowed(own.id)]);
  });

  // red-first-pin: a co-owner stops the run
  it("a co-owner stops the run", async () => {
    seed(other);
    store.readRunCoOwners.mockResolvedValueOnce([{ userId: member.userId }]);
    expect(await stopOne({}, other.id)).toMatchObject({ runId: other.id, status: "stopped" });
    expect(stopRunRespectingPauseClaim).toHaveBeenCalledTimes(1);
  });

  it("a platform administrator can stop another owner's run and an organization administrator needs access", async () => {
    seed(other);
    expect(await stopOne({ platformRole: "platform_admin" }, other.id)).toMatchObject({ status: "stopped" });
    expect(await stopOne({ orgRole: "org_admin" }, other.id)).toEqual({ error: "Run access denied." });
    expect(stopRunRespectingPauseClaim).toHaveBeenCalledTimes(1);
    expect(events()).toMatchObject([allowed(other.id), denied(other.id)]);
  });

  it("records each refusal for read and resume scopes, a hidden run and a restricted run", async () => {
    seed(own, other, team);
    expect(await stopOne(readResume)).toEqual({ error: "Run access denied." });
    expect(await stopOne({ orgId: "org-2" }, other.id)).toEqual({ error: "Run not found: other" });
    expect(await stopOne({}, team.id)).toEqual({ error: "Run access denied." });
    expect(events()).toMatchObject([denied(own.id), denied(other.id), denied(team.id)]);
    expect(stopRunRespectingPauseClaim).not.toHaveBeenCalled();
  });

  it("refuses each stop without authority to complete this run", async () => {
    const authorities: (OrgWriteAuthority | undefined)[] = [
      { ...authority, runId: other.id }, { ...authority, orgId: "org-2" },
      { orgId, can: capability => capability !== "run.complete" }, undefined,
    ];
    for (const orgWriteAuthority of authorities) {
      audit.mockClear();
      expect(await stopOne({ orgWriteAuthority })).toEqual({ error: "Run access denied." });
      expect(events()).toMatchObject([denied(own.id)]);
    }
    expect(stopRunRespectingPauseClaim).not.toHaveBeenCalled();
  });

  // red-first-pin: authority bound to this run permits the stop
  it("authority bound to this run permits the stop", async () => {
    const bound = { ...authority, runId: own.id };
    expect(await stopOne({ orgWriteAuthority: bound })).toMatchObject({ status: "stopped" });
    expect(stopRunRespectingPauseClaim).toHaveBeenCalledWith(expect.objectContaining({ authority: bound }));
  });

  // red-first-pin: a missing run leaves no record
  it("a missing run leaves no record", async () => {
    expect(await stopOne({}, "missing")).toEqual({ error: "Run not found: missing" });
    expect(stopRunRespectingPauseClaim).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  // red-first-pin: an ended run returns its status and leaves no record
  it("an ended run returns its status and leaves no record", async () => {
    store.readAgentRunById.mockResolvedValueOnce({ ...own, orgId, templateId, status: "completed" });
    expect(await stopOne()).toEqual({
      runId: own.id, status: "completed", message: "Run already in terminal state: completed",
    });
    expect(stopRunRespectingPauseClaim).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
