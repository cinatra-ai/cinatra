/**
 * A FLOW STEP STARTS RUNS AT A LATER TIME, WITHOUT A MODEL (cinatra#6834).
 *
 * Drives the real route, the real run binding, the real argument preparation and
 * the real start module. The host's `agent_run` handler is a stand-in that keeps
 * one run for each start key, as the real one does (the real one, on a real
 * database: packages/agents start-at-a-later-time-6834.integration.test.ts).
 * Every agent is a made-up one under the scope `example-org`.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-later-starts-6834.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

type Start = { input: Record<string, string>; actor: Record<string, unknown>; frame: Record<string, unknown> | undefined };
const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    run: {} as Record<string, unknown>,
    verifyRunExecutedSource: vi.fn(),
    starts: [] as Start[],
    runs: new Map<string, { runId: string; startAt: string }>(),
    refuse: null as null | string,
    person: true,
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true,
  readAgentRunById: async () => ({ ...h.run }),
  readAgentRunByContextId: async (ctx: string) => (ctx === "ctx-run-1" ? { ...h.run } : null),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  isRunExecutedSourceCurrent: async () => true,
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({
  mintRunWriteAuthorityForMcp: vi.fn(async () => Object.freeze({ authority: "run-authority-under-test" })),
}));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: vi.fn(async () => null) }));
vi.mock("@cinatra-ai/llm/actor-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/llm/actor-context")>()),
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: h.person ? "HumanUser" : "InternalWorker",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
    teamIds: ["team-1"],
    projectGrants: [],
    projectIds: [],
  })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "member"),
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => ({
    agent_run: async (request: { input: Record<string, string>; actor: Record<string, unknown> }) => {
      const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
      h.starts.push({ ...request, frame: mcpRequestContextStorage.getStore() as Record<string, unknown> | undefined });
      if (h.refuse === request.input.packageName) return { error: "Template not found: made-up. Nothing was started." };
      const key = request.input.idempotencyKey!;
      const first = h.runs.get(key);
      // As the real handler: the time it answers is the one the first start set.
      if (first) return { ...first, status: "armed", alreadyStarted: true };
      h.runs.set(key, { runId: `run-later-${h.runs.size + 1}`, startAt: request.input.startAt! });
      return { ...h.runs.get(key), status: "armed" };
    },
  }),
}));

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const RUN = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: "1.0.0", oboCeiling: null };
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

function sourceHeaders(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attempt = VERIFIED_SOURCE.executionAttemptId;
  const sig = createHmac("sha256", ATTEST_KEY)
    .update(`s2\n${CTX}\n${NODE}\n${attempt}\n${SOURCE.sourceSha256}\n${SOURCE.executedSourceSha256}\n${SOURCE.declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": attempt,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
    "x-cinatra-raw-source": SOURCE.sourceSha256,
    "x-cinatra-executed-source": SOURCE.executedSourceSha256,
    "x-cinatra-declaration-source": SOURCE.declarationSourceSha256,
  };
}

function call(tool: string, input: unknown): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...sourceHeaders() },
    body: JSON.stringify({ tool, input, agent_run_id: RUN.id }),
  });
}


const later = (starts: unknown) => call("agent_runs_start_later", { starts });
const at = (hours: number) => new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
const start = (hours: number, over: Record<string, unknown> = {}) => ({
  packageName: "@example-org/later-agent", startAt: at(hours), inputParams: { recordId: `record-${hours}` }, ...over,
});
type Answer = { runs: { runId: string; status: string; startAt: string | null; alreadyStarted?: true }[]; error?: string };

let POST: typeof import("@/app/api/agents/passthrough/route").POST;
beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

beforeEach(() => {
  h.run = { ...RUN };
  h.starts.length = 0;
  h.runs.clear();
  h.refuse = null;
  h.person = true;
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});
afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});
afterAll(() => {
  vi.resetModules();
});

describe("agent_runs_start_later", () => {
  // red-first-expect: expected 403 to be 200 // Object.is equality
  it("makes each start through agent_run, as the proven run's person and under that run", async () => {
    const starts = [start(1), start(2, { packageName: "@example-org/other-agent" })];
    const res = await POST(later(starts));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Answer;
    expect(body.runs).toEqual([
      { runId: "run-later-1", status: "armed", startAt: starts[0]!.startAt },
      { runId: "run-later-2", status: "armed", startAt: starts[1]!.startAt },
    ]);
    expect(h.starts.map((s) => [s.input.packageName, s.input.startAt, JSON.parse(s.input.inputParams!)])).toEqual(
      starts.map((s) => [s.packageName, s.startAt, s.inputParams]),
    );
    for (const made of h.starts) {
      expect(made.actor).toMatchObject({ userId: "user-1", orgId: "org-1", teamIds: ["team-1"] });
      expect(made.frame).toMatchObject({ verifiedRunScopeId: RUN.id, runId: RUN.id });
    }
  });

  it("a repeated step starts nothing twice, and another run of the same flow starts its own", async () => {
    const starts = [start(1), start(2)];
    const first = (await (await POST(later(starts))).json()) as Answer;
    const again = (await (await POST(later(starts))).json()) as Answer;
    expect(again.runs.map((r) => [r.runId, r.alreadyStarted])).toEqual(first.runs.map((r) => [r.runId, true]));
    const keys = h.starts.map((s) => s.input.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys.slice(2)).toEqual(keys.slice(0, 2));
    expect(keys[0]).toMatch(/^[A-Za-z0-9._:/-]{1,200}$/);
    h.run = { ...RUN, id: "run-2" };
    const other = new Request("http://localhost:3000/api/agents/passthrough", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...sourceHeaders() },
      body: JSON.stringify({ tool: "agent_runs_start_later", input: { starts }, agent_run_id: "run-2" }),
    });
    expect((await POST(other)).status).toBe(200);
    expect(keys).not.toContain(h.starts.at(-1)!.input.idempotencyKey);
  });

  it("a repeated step that asks for another time is told the time the first call set, and that the run existed", async () => {
    const [first] = ((await (await POST(later([start(1)]))).json()) as Answer).runs;
    const [again] = ((await (await POST(later([start(5)]))).json()) as Answer).runs;
    expect(h.starts[1]!.input.startAt).not.toBe(first!.startAt);
    expect(again).toEqual({ ...first, alreadyStarted: true });
  });

  it("takes the list and the inputs as the JSON text a flow fills in", async () => {
    const res = await POST(later(JSON.stringify([start(1, { inputParams: JSON.stringify({ n: 1 }) })])));
    expect(res.status).toBe(200);
    expect(JSON.parse(h.starts[0]!.input.inputParams!)).toEqual({ n: 1 });
  });

  it("asks a start whose time is over first, so its refusal comes before anything is started", async () => {
    h.refuse = "@example-org/over-agent";
    const res = await POST(later([start(1), start(-1, { packageName: "@example-org/over-agent" })]));
    expect(res.status).toBe(400);
    expect(((await res.json()) as Answer).error).toBe("Later start 2 of 2: Template not found: made-up. Nothing was started.");
    expect(h.runs.size).toBe(0);
  });

  it("says which start was refused and how many others are set", async () => {
    h.refuse = "@example-org/missing-agent";
    const res = await POST(later([start(1), start(2, { packageName: "@example-org/missing-agent" })]));
    expect(res.status).toBe(400);
    expect(((await res.json()) as Answer).error).toMatch(/^Later start 2 of 2: .* 1 other start\(s\) of the list are set\.$/);
  });

  it("refuses an empty list, more than 30 starts, two equal keys and an unknown field, and starts nothing", async () => {
    for (const starts of [
      [],
      Array.from({ length: 31 }, (_, i) => start(i + 1)),
      [start(1, { key: "a" }), start(2, { key: "a" })],
      [start(1, { runBy: "user-2" })],
      "not a list",
    ]) {
      const res = await POST(later(starts));
      expect(res.status).toBe(400);
      expect(((await res.json()) as Answer).error).toMatch(/Nothing was started\.$/);
    }
    expect((await POST(later(Array.from({ length: 30 }, (_, i) => start(i + 1))))).status).toBe(200);
    expect(h.starts).toHaveLength(30);
  });

  it("refuses a run that belongs to no person", async () => {
    h.person = false;
    const res = await POST(later([start(1)]));
    expect(res.status).toBe(403);
    expect(((await res.json()) as Answer).error).toBe("A later start needs a run that belongs to a person. Nothing was started.");
    expect(h.starts).toHaveLength(0);
  });
});
