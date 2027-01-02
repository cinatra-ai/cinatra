/**
 * cinatra#6310: the limits of a test run at the MCP boundary and in the destructive-call hook. The real boundary, the
 * real inventory, the real hook and the real look at the run; the query runner, the audit writer and the extension
 * registry stand in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.unmock("@/lib/authz/test-agent-run");
const look = vi.hoisted(() => vi.fn<(runId: string) => Promise<unknown[]>>());
vi.mock("@/lib/postgres-async", () => ({
  runPostgresQueriesAsync: async ({ queries: [query] }: { queries: { values: [string] }[] }) => look(query!.values[0]),
}));
// The person's decision of the run, and its use: the store's own rules have their own tests.
const consume = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agents/store", () => ({
  readDecisionOfRun: async () => ({ id: "decision-1", runId: "run-test", orgId: "org-1", status: "released", decidedBy: "user-1" }),
  consumeRunActionDecision: consume,
  RunStepToolPolicyRefusal: class extends Error {},
}));

import * as auditModule from "@/lib/authz/audit";
import { PASSTHROUGH_TOOL_CLASSIFICATIONS, PRIMITIVE_CLASSIFICATIONS } from "@/lib/authz/inventory-augment";
import { enforceMcpBoundary, type McpBoundaryRequest } from "@/lib/authz/mcp-boundary";
import { buildConnectorInstanceDestructiveHook } from "@/lib/connector-instance-destructive-hook";
import * as extensionRegistry from "@/lib/extension-mcp-registry";

const JOB_FRAME = Symbol.for("@cinatra-ai/host:package-job-worker-frame");
const REFUSED = {
  allowed: false, shouldBlock: true, reason: "test_run_only_reads",
  message: expect.stringMatching(/only read, and write only their own results/),
};
/** The stored runs: whether the agent of each is an ordinary one. */
const RUNS: Record<string, boolean> = { "run-test": false, "run-1": true, "run-scheduled": true };

type Frame = NonNullable<McpBoundaryRequest["ctx"]>;
const call = (primitiveName: string, ctx: Partial<Frame>, over: Partial<McpBoundaryRequest> = {}) =>
  enforceMcpBoundary({ primitiveName, ctx: { orgId: "org-1", userId: "user-1", ...ctx }, delegatedRestricted: false, ...over });

beforeEach(() => {
  vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
  vi.spyOn(extensionRegistry, "getEffectiveExtensionMcpTool").mockImplementation(((name: string) =>
    name.startsWith("fixture_") ? { packageName: "@fixture/connector" } : undefined) as never);
  vi.spyOn(extensionRegistry, "effectiveExtensionToolAccessClass").mockImplementation(((name: string) =>
    name === "fixture_search" ? "read" : "execute") as never);
  look.mockReset().mockImplementation(async (runId) => [{ rows: runId in RUNS ? [{ ordinary: RUNS[runId] }] : [] }]);
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[JOB_FRAME];
  vi.mocked(auditModule.logAuditEvent).mockRestore();
});

describe("a test run at the MCP boundary (cinatra#6310)", () => {
  it("is served every tool that reads and its own writes, and refused every other tool of the inventory", async () => {
    const own: string[] = [];
    for (const [name, row] of Object.entries(PRIMITIVE_CLASSIFICATIONS)) {
      look.mockClear();
      const decision = await call(name, { runId: "run-test", platformRole: "platform_admin" });
      const served = row.action === "read" || row.action === "list" || row.onlyOwnRun === true;
      if (row.onlyOwnRun) own.push(name);
      if (served) expect([name, decision.reason]).not.toEqual([name, REFUSED.reason]);
      else expect([name, decision]).toEqual([name, REFUSED]);
      // A call that is served anyway costs no look at the run.
      expect([name, look.mock.calls.length]).toEqual([name, served ? 0 : 1]);
    }
    expect(own.sort()).toEqual(["agent_run_hitl_prompts_exclude", "objects_save"]);
    expect(Object.entries(PASSTHROUGH_TOOL_CLASSIFICATIONS).filter(([, row]) => row.onlyOwnRun).map(([name]) => name).sort())
      .toEqual(["agent_run_hitl_prompts_exclude", "artifact_materialize", "objects_save", "objects_save_many", "run_folder_write", "run_refuse"]);
  });

  it.each([["fixture_search", true], ["fixture_create", false]] as const)("an extension's tool: %s served %s", async (tool, served) => {
    for (const over of [{}, { declaredPassthroughStep: true }]) {
      const decision = await call(tool, { runId: "run-test", platformRole: "platform_admin" }, over);
      if (served) expect(decision).toEqual({ allowed: true });
      else expect(decision).toEqual(REFUSED);
    }
  });

  // The same limits whatever place the run stands in and whatever its person may do.
  it.each([
    ["workspace", [{ tier: "workspace", id: "workspace" }]],
    ["organization", [{ tier: "organization", id: "org-1" }]],
    ["team", [{ tier: "organization", id: "org-1" }, { tier: "team", id: "team-1" }]],
    ["project", [{ tier: "organization", id: "org-1" }, { tier: "project", id: "project-1" }]],
    ["personal area", [{ tier: "organization", id: "org-1" }, { tier: "user", id: "user-1" }]],
  ])("has the same limits in every scope: %s", async (_scope, oboCeiling) => {
    for (const role of [{}, { orgRole: "org_owner" }, { platformRole: "platform_admin" }]) {
      const frame = { runId: "run-test", oboCeiling, ...role } as Partial<Frame>;
      expect(await call("objects_update", frame)).toEqual(REFUSED);
      expect(await call("trigger_config_set", frame)).toEqual(REFUSED);
      expect(await call("fixture_create", frame)).toEqual(REFUSED);
      expect(await call("objects_save", frame)).toEqual({ allowed: true });
      expect(await call("agent_run_hitl_prompts_exclude", frame)).toEqual({ allowed: true });
    }
  });

  it.each([
    ["a run that is not known, or has no agent", async () => [{ rows: [] }]],
    ["an empty answer", async () => []],
    ["a look that fails", async () => { throw new Error("the store does not answer"); }],
  ])("is assumed when it cannot be excluded: %s", async (_name, answer) => {
    look.mockImplementation(answer);
    expect(await call("objects_update", { runId: "run-x" })).toEqual(REFUSED);
    expect(await call("objects_get", { runId: "run-x" })).toEqual({ allowed: true });
  });

  it("refuses a write of a package job that the test run queued", async () => {
    (globalThis as Record<symbol, unknown>)[JOB_FRAME] = {
      getStore: () => ({ agentRun: { runId: "run-test", orgId: "org-1", publishDecisionId: null } }),
    };
    expect(await call("objects_update", {})).toEqual(REFUSED);
    expect(auditModule.logAuditEvent).toHaveBeenLastCalledWith(expect.objectContaining({ runId: "run-test", decision: "denied" }));
  });
});

describe("a call of a test run that a person released (cinatra#6310)", () => {
  const PUBLISH = "agent_registry_publish";
  const outward = { declaresOutward: true, outwardOwner: { kind: "host", packageName: "@cinatra-ai/host", version: "1.0.0" } } as const;

  it("is made on the run's frame, and refused without the release", async () => {
    const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(64));
    const frame = {
      runId: "run-test", verifiedStepId: "step-1", orgWriteAuthority: { orgId: "org-1" },
      verifiedExecutedSource: {
        contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
        sourceSha256: a, executedSourceSha256: b, declarationSourceSha256: c,
      },
    } as never;
    consume.mockResolvedValue({ consumptionKey: "key-1", decisionId: "decision-1", decidedBy: "user-1", stepId: "step-1", action: {} });
    expect(await call(PUBLISH, frame, outward)).toMatchObject({ allowed: true });
    consume.mockRejectedValue(new Error("no decision"));
    expect(await call(PUBLISH, frame, outward)).toMatchObject({ allowed: false });
  });

  it("is made by a package job that carries the release, and refused without it", async () => {
    const carry = (publishDecisionId: string | null) => {
      (globalThis as Record<symbol, unknown>)[JOB_FRAME] = {
        getStore: () => ({ agentRun: { runId: "run-test", orgId: "org-1", publishDecisionId } }),
      };
    };
    carry("decision-1");
    expect(await call(PUBLISH, {}, { declaresOutward: true })).toEqual({ allowed: true });
    carry(null);
    expect(await call(PUBLISH, {}, { declaresOutward: true })).toMatchObject({ allowed: false });
  });
});

// Every way a frame gets a run id, or none. Each is an ordinary one here, and its write is decided as before.
describe("an ordinary caller is unchanged (cinatra#6310)", () => {
  const job = (agentRun?: object) => ({ getStore: () => ({ agentRun }) });
  it.each([
    ["a run's model step (the run of its signed token)", { runId: "run-1" }, undefined, ["run-1"]],
    ["a run started by a schedule (the same token)", { runId: "run-scheduled", oboCeiling: [{ tier: "organization", id: "org-1" }] }, undefined, ["run-scheduled"]],
    ["a run's flow step (the run the passthrough proved)", { runId: "run-1", verifiedStepId: "step-1" }, undefined, ["run-1"]],
    ["a package job that a run queued", {}, job({ runId: "run-1", orgId: "org-1", publishDecisionId: null }), ["run-1"]],
    ["a package job that no run queued", {}, job(), []],
    ["a chat turn", { delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1" } }, undefined, []],
    ["an outside assistant", { clientId: "outside-client" }, undefined, []],
    ["a person's own session", {}, undefined, []],
  ])("%s", async (_caller, frame, jobFrame, looked) => {
    if (jobFrame) (globalThis as Record<symbol, unknown>)[JOB_FRAME] = jobFrame;
    expect(await call("objects_update", frame as Partial<Frame>)).toEqual({ allowed: true });
    expect(look.mock.calls.map(([runId]) => runId)).toEqual(looked);
  });
});

describe("a standing consent of a connected site (cinatra#6310)", () => {
  const fire = async (sourceType: string, runId?: string) => {
    const readPolicy = vi.fn(async () => ({ mode: "disabled" }) as never);
    const hook = buildConnectorInstanceDestructiveHook({
      readPolicy, audit: async () => {}, getForensicsContext: () => (runId ? { runId } : undefined),
    });
    const answer = await hook.fire({
      connectorKey: "site", instanceId: "instance-1", serverId: "server-1", toolName: "delete-post", sourceType,
      actor: { userId: "user-1", orgId: "org-1" }, args: { id: 7 }, derivedClass: "destructive", floorHit: true,
    } as never).catch((err: unknown) => err);
    return { answer, read: readPolicy.mock.calls.length };
  };

  it.each(["agent_run", "chat"])("does not serve a test run: %s", async (surface) => {
    const { answer, read } = await fire(surface, "run-test");
    expect(answer).toMatchObject({ code: "confirmation_unavailable", message: expect.stringMatching(/tried out before its approval/) });
    expect(read).toBe(0);
  });

  it("does not serve a package job that a test run queued", async () => {
    (globalThis as Record<symbol, unknown>)[JOB_FRAME] = { getStore: () => ({ agentRun: { runId: "run-test" } }) };
    expect(await fire("chat")).toMatchObject({ answer: { code: "confirmation_unavailable" }, read: 0 });
    (globalThis as Record<symbol, unknown>)[JOB_FRAME] = { getStore: () => ({ agentRun: { runId: "run-1" } }) };
    expect((await fire("chat")).answer).toMatchObject({ action: "continue", reason: "org_disabled" });
  });

  it("serves any other call as before", async () => {
    expect((await fire("agent_run", "run-1")).answer).toMatchObject({ action: "continue", reason: "surface_default_off" });
    expect((await fire("chat", "run-1")).answer).toMatchObject({ action: "continue", reason: "org_disabled" });
    expect((await fire("chat")).answer).toMatchObject({ action: "continue", reason: "org_disabled" });
  });
});
