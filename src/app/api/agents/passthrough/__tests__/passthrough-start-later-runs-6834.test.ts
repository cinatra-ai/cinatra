/**
 * A FLOW STEP WITHOUT A MODEL STARTS LATER RUNS (cinatra#6834): what the route
 * reads, refuses and hands to `agent_run`.
 *
 * The starts themselves, their times and their repeats are proven on a real
 * database in packages/agents (start-at-a-later-time-6834). Here the `agent_run`
 * handler is a stand-in, so a test can say what it was given and refuse a start.
 * Stand-ins too: the bridge token, the run binding, the run row, the owner's
 * facts and the executing-source proof.
 */
import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bind: vi.fn(),
  agentRun: vi.fn(),
  frame: null as null | (() => unknown),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", async () => ({
  // The real rules of an agent_run input, so the list is judged by what the handler asks. Without that module
  // (a source from before it) the file still loads, and each case fails on its own assertion.
  ...(await import("../../../../../../packages/agents/src/agent-run-input").catch(() => ({}))),
  publishCallAllowed: async () => true,
  readAgentRunById: async () => ({ id: "run-1", runBy: "user-1", orgId: "org-1", templateId: "tpl-1", oboCeiling: [{ tier: "team", id: "team-1" }] }),
}));
vi.mock("@cinatra-ai/agents/store", () => ({ verifyRunExecutedSource: vi.fn() }));
vi.mock("@/lib/extension-self-mcp", () => ({ readDeclaredStepOf: async () => null }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: async () => ({ agent_run: h.agentRun }) }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/bridge-run-binding", () => ({ bindBridgeRunId: h.bind }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({
    principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member",
    teamIds: ["team-1"], projectGrants: [{ projectId: "project-1", effectiveRole: "write", accessSource: "user" }], projectIds: ["project-1"],
  }),
  resolveRunOwnerMembershipOrgRole: async () => "member",
}));
vi.mock("@cinatra-ai/llm/actor-context", () => ({ withActorContext: (_ctx: unknown, fn: () => unknown) => fn() }));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: vi.fn() }));
vi.mock("@/lib/extension-host-context", () => ({ prepareDeclaredRunToolArguments: async (_tool: string, input: unknown) => input }));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { POST } from "../route";

const TOOL = "agent_runs_start_later";
const at = (day: number) => `2027-03-0${day}T09:00:00Z`;
const start = (n: number, over: object = {}) => ({ packageName: "@example-org/later-agent", startAt: at(1), idempotencyKey: `task-${n}`, ...over });
const starts = (count: number) => Array.from({ length: count }, (_, n) => start(n));

async function call(input: unknown, tool = TOOL): Promise<{ status: number; body: { error?: string; runs?: unknown[] } }> {
  const res = await POST(new Request("http://localhost/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, input, agent_run_id: "run-1" }),
  }));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  h.bind.mockReset().mockResolvedValue({ ok: true, runId: "run-1", executionAttemptId: "attempt-1" });
  h.agentRun.mockReset().mockImplementation(async ({ input }: { input: { idempotencyKey: string } }) => ({ runId: `run-of-${input.idempotencyKey}`, status: "armed" }));
});

describe("agent_runs_start_later (cinatra#6834)", () => {
  it("hands each start to agent_run with its own time, inputs and key, as the owner of the bound run and in its frame", async () => {
    const frames: unknown[] = [];
    h.agentRun.mockImplementation(async ({ input }: { input: { idempotencyKey: string } }) => {
      frames.push(mcpRequestContextStorage.getStore());
      return { runId: `run-of-${input.idempotencyKey}`, status: "armed" };
    });
    const list = [start(1, { inputParams: { note: "first" }, timeoutSeconds: 60 }), start(2, { startAt: at(2), inputParams: { note: "second" } }), start(3)];
    const answer = await call({ starts: list });
    expect(answer).toEqual({ status: 200, body: { runs: [1, 2, 3].map((n) => ({ idempotencyKey: `task-${n}`, runId: `run-of-task-${n}`, status: "armed" })) } });

    const requests = h.agentRun.mock.calls.map(([request]) => request);
    expect(requests.map((request) => request.input)).toEqual([
      { ...list[0], inputParams: '{"note":"first"}' },
      { ...list[1], inputParams: '{"note":"second"}' },
      list[2],
    ]);
    for (const [n, request] of requests.entries()) {
      expect(request.actor).toMatchObject({
        userId: "user-1", orgId: "org-1", platformRole: "member", orgRole: "member", oboCeiling: [{ tier: "team", id: "team-1" }],
        teamIds: ["team-1"], projectIds: ["project-1"], projectGrants: [{ projectId: "project-1", effectiveRole: "write" }],
      });
      expect(frames[n]).toMatchObject({ runId: "run-1", verifiedRunScopeId: "run-1", userId: "user-1", orgId: "org-1" });
    }
  });

  it("reads a list that a flow built as JSON text, and inputs that are JSON text", async () => {
    const list = [start(1, { inputParams: '{"note":"text"}' }), start(2)];
    expect((await call({ starts: JSON.stringify(list) })).status).toBe(200);
    expect(h.agentRun.mock.calls.map(([request]) => request.input)).toEqual(list);
  });

  it("takes thirty starts, and refuses thirty-one before the first one", async () => {
    expect((await call({ starts: starts(30) })).status).toBe(200);
    expect(h.agentRun).toHaveBeenCalledTimes(30);
    h.agentRun.mockClear();
    const refused = await call({ starts: starts(31) });
    expect(refused).toEqual({ status: 400, body: { error: expect.stringMatching(/^agent_runs_start_later: starts: .*Nothing was started\.$/) } });
    expect(h.agentRun).not.toHaveBeenCalled();
  });

  it("refuses a list that is wrong anywhere, and starts nothing of it", async () => {
    const good = start(1);
    const wrong: Record<string, unknown> = {
      "no list": undefined, "an empty list": [], "text that is no list": "tomorrow",
      "no key": [good, start(2, { idempotencyKey: undefined })],
      "an empty key": [good, start(2, { idempotencyKey: "" })],
      "a key used twice": [good, start(2, { idempotencyKey: good.idempotencyKey })],
      "no time": [good, start(2, { startAt: undefined })],
      "inputs that are a list": [good, start(2, { inputParams: ["a"] })],
      "a run or a person it names": [good, start(2, { startedByRunId: "run-2" })],
    };
    for (const [name, list] of Object.entries(wrong)) {
      const answer = await call({ starts: list });
      expect(answer.status, name).toBe(400);
      expect(answer.body.error, name).toContain("Nothing was started.");
    }
    expect((await call({ starts: [good], runId: "run-2" })).status).toBe(400);
    expect(h.agentRun).not.toHaveBeenCalled();
  });

  // The first group fails when the list is not checked with agent_run's own input rules before the first start; the
  // second when the list's own schema takes what agent_run alone would take or read as absent. Either way the good
  // first entry would be started.
  it.each([
    ["names no agent", { packageName: undefined }, ": Pass exactly one of templateId or packageName"],
    ["names two agents", { templateId: "tpl-2" }, ": Pass exactly one of templateId or packageName"],
    ["has a time that is no exact instant", { startAt: "tomorrow at nine" }, ": startAt must be one exact instant"],
    ["has a key outside the grammar", { idempotencyKey: "a key\nof two lines" }, ": idempotencyKey must be"],
    ["has a timeout of zero", { timeoutSeconds: 0 }, ": timeoutSeconds must be an integer between 1 and 86400"],
    ["has a timeout with a fraction", { timeoutSeconds: 1.5 }, ": timeoutSeconds must be an integer between 1 and 86400"],
    ["has a timeout beyond a day", { timeoutSeconds: 86_401 }, ": timeoutSeconds must be an integer between 1 and 86400"],

    ["names an empty agent", { packageName: "" }, ".packageName"],
    ["names an empty agent beside a good one", { templateId: "" }, ".templateId"],
    ["names an agent of spaces", { packageName: " " }, ".packageName"],
    ["names null as an agent", { templateId: null }, ".templateId"],
    ["has a timeout as a text", { timeoutSeconds: "60" }, ".timeoutSeconds"],
    ["has null as a timeout", { timeoutSeconds: null }, ".timeoutSeconds"],
    ["has null as a time", { startAt: null }, ".startAt"],
    ["has null as a key", { idempotencyKey: null }, ".idempotencyKey"],
    ["has an unknown field", { runBy: "user-2" }, ": "],
    ["repeats the first key", { idempotencyKey: "task-1" }, ".idempotencyKey names another start of this list"],
    ...["", " ", "{note", "null", "[]", "5", "true", '"x"', null, 5, ["a"]].map((inputParams) =>
      [`has the inputs ${JSON.stringify(inputParams)}`, { inputParams }, ".inputParams: must be a record, or the JSON text of one"] as const),
  ] as const)("starts nothing of a list whose second entry %s", async (_name, over, why) => {
    const { status, body } = await call({ starts: [start(1), start(2, over)] });
    expect({ status, calls: h.agentRun.mock.calls.length }).toEqual({ status: 400, calls: 0 });
    expect(body.error).toContain(`agent_runs_start_later: starts.1${why}`);
    expect(body.error!.match(/Nothing was started\./g)).toHaveLength(1);
  });

  // Fails when a throw is not caught for its own entry (the third start is never tried and the first answer is
  // lost), when the error's text is handed on, or when the failure is not logged.
  it("keeps the other answers and tries the rest when one start throws, without the error's text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.agentRun.mockImplementation(async ({ input }: { input: { idempotencyKey: string } }) => {
      if (input.idempotencyKey === "task-1") throw new Error('duplicate key value violates "agent_runs_pkey"');
      return { runId: `run-of-${input.idempotencyKey}`, status: "armed" };
    });
    const answer = await call({ starts: starts(3) });
    const logged = log.mock.calls.length;
    log.mockRestore();
    expect(h.agentRun).toHaveBeenCalledTimes(3);
    expect(answer).toMatchObject({ status: 422, body: { runs: [
      { runId: "run-of-task-0" },
      { error: "The start could not be confirmed. Repeating the step with the same key is safe." },
      { runId: "run-of-task-2" },
    ] } });
    expect(JSON.stringify(answer.body)).not.toContain("agent_runs_pkey");
    expect(logged).toBe(1);
  });

  // Fails when an answer is spread without asking whether it is an object: a text would give one field per letter.
  it.each([["nothing", undefined], ["null", null], ["a text", "ok"], ["a list", [{ runId: "run-9" }]]])(
    "a start answered with %s is not confirmed", async (_name, said) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      h.agentRun.mockResolvedValueOnce(said);
      const answer = await call({ starts: starts(2) });
      log.mockRestore();
      expect(answer).toMatchObject({ status: 422, body: { runs: [
        { error: expect.stringContaining("could not be confirmed") }, { runId: "run-of-task-1" },
      ] } });
      expect(Object.keys(answer.body.runs![0]!).sort()).toEqual(["error"]);
    });

  // Fails when a caller's key, which may hold a name of the caller's own, is in the answer of a failed step or in the log.
  it("answers a refused start as a failure of the step, by its place in the list and without any key, after it tried every start", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const keys = ["order-of-customer-a", "order-of-customer-b", "order-of-customer-c", "order-of-customer-d"];
    h.agentRun.mockImplementation(async ({ input }: { input: { idempotencyKey: string } }) => {
      const n = keys.indexOf(input.idempotencyKey);
      if (n === 2) throw new Error(`no answer for ${input.idempotencyKey}`);
      return n === 1 ? { error: "Template not found." } : { runId: `run-${n}`, status: "armed" };
    });
    const answer = await call({ starts: keys.map((idempotencyKey, n) => start(n, { idempotencyKey })) });
    const logged = inspect(log.mock.calls, { depth: null });
    log.mockRestore();
    expect(answer).toEqual({
      status: 422,
      body: {
        error: "2 of 4 later starts were not made or not confirmed. The first one is starts.1: Template not found.",
        runs: [
          { runId: "run-0", status: "armed" },
          { error: "Template not found." },
          { error: "The start could not be confirmed. Repeating the step with the same key is safe." },
          { runId: "run-3", status: "armed" },
        ],
      },
    });
    expect(JSON.stringify(answer)).not.toContain("order-of-customer");
    expect(logged).toContain("a later start failed");
    expect(logged).not.toContain("order-of-customer");
  });

  // red-first-pin: starts nothing for a run that is not the executing one, and agent_run itself stays outside the list
  it("starts nothing for a run that is not the executing one, and agent_run itself stays outside the list", async () => {
    expect((await call(start(1), "agent_run")).status).toBe(403);
    h.bind.mockResolvedValue({ ok: false, status: 403, error: "not the executing run" });
    expect((await call({ starts: starts(1) })).status).toBe(403);
    expect(h.agentRun).not.toHaveBeenCalled();
  });
});
