import { beforeEach, expect, it, vi } from "vitest";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { _resetDeniedCooldownForTests } from "@/lib/authz/audit";
import { auditSentinelDeny, enforceConnectionUse } from "@/lib/connection-use-gate";
import { decideExternalMcpServerUse } from "@/lib/external-mcp-server-use";
import { enforceConnectionUseForCurrentCall } from "@/lib/instance-connection-actor";
import { runAgentBuilderExecutionJob } from "../../../packages/agents/src/execution";

const { readRun, insert, grants } = vi.hoisted(() => ({
  readRun: vi.fn(),
  grants: vi.fn(async () => ({ orgRole: "member" as string | undefined, projectGrants: [], teamIds: [] })),
  insert: vi.fn(() => ({ returning: async () => [] })),
}));
vi.mock("@cinatra-ai/agents/store", () => ({ readAgentRunById: readRun }));
vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("drizzle-orm/node-postgres", () => ({
  drizzle: () => ({ insert: () => ({ values: insert }) }),
}));
vi.mock("@/lib/external-mcp-registry", () => ({
  listExternalMcpServers: () => [],
  toExternalMcpServerRecord: () => ({ id: "server", enabled: true, nangoConnectionId: "own" }),
}));
vi.mock("@/lib/db/pooled", () => ({
  initializePostgresAsyncRunner: () => undefined,
  getPooledDb: () => ({
    query: async () => ({ rows: [{
      scope: "org", org_id: "home", member_role: "member",
      connection: {
        id: "record", connector_key: "externalMcp", connection_id: "own", connector_package_id: "package",
        owner_user_id: "member", organization_id: "home", created_at: "2026-01-01",
      },
    }] }),
  }),
}));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: grants,
}));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {}, readUsersByIds: async () => [] }));
vi.mock("@/lib/static-bundle-lifecycle", () => ({ readConnectionKeyDeclarers: async () => [] }));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  readNangoConnectionByNaturalKey: async (_key: string, id: string) =>
    id === "missing" ? null : { ...identity, connectionId: id, ownerUserId: id === "own" ? "member" : "owner" },
}));

const identity = {
  id: "record", connectorKey: "key", connectorPackageId: "package", connectionId: "private",
  ownerUserId: "owner", organizationId: null, createdAt: new Date(), deletedAt: null,
};
const actor = {
  principalType: "InternalWorker", principalId: "worker", runAsUserId: "member",
  organizationId: "home", authSource: "worker", policyVersion: "test",
} as const;

beforeEach(() => {
  insert.mockClear();
  _resetDeniedCooldownForTests();
});

async function inRun(runId: string, action: () => Promise<void>) {
  readRun.mockResolvedValueOnce({ id: runId, projectId: null, resetGeneration: 1 });
  // The second read runs inside the execution frame. Stop before dispatch.
  readRun.mockImplementationOnce(async () => {
    await action();
    return null;
  });
  await withActorContext(actor, () => runAgentBuilderExecutionJob({ runId }, "job"));
}

function ask(connectionId: string) {
  return enforceConnectionUseForCurrentCall({ connectorKey: "key", connectionId, source: "test" });
}

it.each(["private", "missing"])("records one refusal per worker run for %s", async (connectionId) => {
  for (const id of ["first", "second"]) {
    await inRun(id, async () => {
      for (let i = 0; i < 2; i++) {
        await expect(ask(connectionId)).rejects.toMatchObject({ connectionUseDenied: true });
      }
    });
  }
  expect(insert.mock.calls.flat()).toMatchObject(["first", "second"].map(runId => ({
    decision: "denied", actorPrincipalId: "member", runId,
    metadata: { reason: connectionId === "missing" ? "no_recorded_owner" : "not_visible" },
  })));
});

it("records the worker run on allowed use", async () => {
  await inRun("allowed", () => ask("own"));
  expect(insert.mock.calls.flat()).toMatchObject([{ decision: "allowed", actorPrincipalId: "member", runId: "allowed" }]);
});

it.each(["no_actor", "no_candidate"])("records the run and applies the default cooldown for %s", async (reason) => {
  await inRun("same", async () => {
    for (let i = 0; i < 2; i++) {
      if (reason === "no_actor") {
        await expect(enforceConnectionUse({ identity, subjectUserId: undefined, actor: null }))
          .rejects.toMatchObject({ connectionUseDenied: true });
      } else {
        await auditSentinelDeny({ actor, subjectUserId: "member", connectorKey: "key", reason: "no_candidate" });
      }
    }
  });
  const refusal = { decision: "denied", runId: "same", metadata: { reason } };
  expect(insert.mock.calls.flat()).toMatchObject([refusal]);
});

it("prefers the verified scope, then the step, then the attempt", async () => {
  const runAttempt = { runId: "attempt", resetGeneration: 0 };
  for (const frame of [{ runId: "step", verifiedRunScopeId: "scope" }, { runId: "step" }, {}]) {
    await mcpRequestContextStorage.run({ ...frame, runAttempt }, () => withActorContext(actor, () => ask("own")));
  }
  expect(insert.mock.calls.flat()).toMatchObject([{ runId: "scope" }, { runId: "step" }, { runId: "attempt" }]);
});

it("records a delegated run", async () => {
  await mcpRequestContextStorage.run({
    delegatedActor: {
      delegation: "agent_run", userId: "member", orgId: "home", platformRole: "member", runId: "delegated", oboCeiling: [],
    },
  }, () => withActorContext(actor, () => ask("own")));
  expect(insert.mock.calls.flat()).toMatchObject([{ runId: "delegated" }]);
});

it("requires membership when grants are read", async () => {
  grants.mockResolvedValueOnce({ orgRole: "member", projectGrants: [], teamIds: [] })
    .mockResolvedValueOnce({ orgRole: undefined, projectGrants: [], teamIds: [] });
  await inRun("membership", async () => {
    await expect(ask("own")).rejects.toMatchObject({ connectionUseDenied: true });
  });
  expect(insert.mock.calls.flat()).toMatchObject([{
    decision: "denied", runId: "membership", metadata: { reason: "not_a_member" },
  }]);
});

it("checks current membership for a registered server and records the explicit run", async () => {
  grants.mockResolvedValueOnce({ orgRole: undefined, projectGrants: [], teamIds: [] });
  await inRun("worker", async () => {
    await expect(decideExternalMcpServerUse("server", {
      userId: "member", organizationId: "home", runId: "bridge",
    })).rejects.toMatchObject({ connectionUseDenied: true });
  });
  expect(insert.mock.calls.flat()).toMatchObject([{
    decision: "denied", runId: "bridge", metadata: { reason: "not_a_member", registrationId: "server" },
  }]);
});
