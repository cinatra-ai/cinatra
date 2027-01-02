/**
 * cinatra#6956: a person switches execution off for an agent on the agent's settings page, and the
 * page says the agent never gets a sandbox. A run of that agent is then offered none, on each road
 * the bridge takes to a model step that can be offered one: the configured provider and the
 * provider a step pins. An agent that is switched on, or that has no setting, is offered it, except
 * in a model step inside an optional step, which only reads.
 *
 * Real: the page's save action, the agent store's write and read of the row, the bridge route, the
 * sandbox session, the model orchestration and its injection. Doubles: the database handle under
 * the agent store (it holds the rows and applies the ids a statement names), the reads of the
 * run row and its verified source, the provider adapter (it records what the call is offered) and
 * the executor. Core lists no reads. The execution plane is switched on.
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AGENT = { id: "tpl-made-up", packageName: "@example/made-up-agent" };
const OTHER = { id: "tpl-other", packageName: "@example/other-agent" };
const CTX = "ctx-1";
const STEP = "write_text";
const ATTEMPT = "attempt-1";
const HASH = "a".repeat(64);
const FLOW = JSON.stringify({ component_type: "Flow", $referenced_components: { [STEP]: { component_type: "ApiNode", id: STEP, metadata: { cinatra: {} } } } });

function optionalFlow() {
  const node = (component_type: string, id: string, extra: Record<string, unknown> = {}) => ({ component_type, id, name: id, ...extra });
  const step = node("ApiNode", STEP, {
    url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, outputs: [{ title: "text", type: "string" }],
    metadata: { cinatra: { tools: [], riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: { text: "" } } } },
  });
  const edge = (from: string, to: string) => ({ component_type: "ControlFlowEdge", name: `${from}_${to}`,
    from_node: { $component_ref: from }, to_node: { $component_ref: to } });
  return JSON.stringify({
    component_type: "Flow", id: "flow", name: "flow", start_node: { $component_ref: "start" },
    nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
    control_flow_connections: [edge("start", STEP), edge(STEP, "end")], data_flow_connections: [],
    $referenced_components: { start: node("StartNode", "start", { inputs: [] }), [STEP]: step, end: node("EndNode", "end", { outputs: [] }) },
  });
}

type Row = Record<string, unknown>;
const { rows, offers, runFor } = vi.hoisted(() => ({
  rows: [] as Row[],
  offers: [] as { provider: string; tools: { type?: string }[]; system: string }[],
  runFor: { templateId: "", source: "" },
}));

vi.mock("server-only", () => ({}));
// cinatra#5957: this file has no table of picks; nothing was picked as context for the runs here.
vi.mock("@/lib/artifacts/run-context-selections-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRunContextAnswers: () => [],
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" } })),
}));
// The made-up packages ship no environment declaration.
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STATIC_EXTENSION_MANIFEST: { "@example/made-up-agent": {}, "@example/other-agent": {} },
}));
vi.mock("../../../../../packages/agents/src/db", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const matching = (where: unknown) => {
    const { params } = new PgDialect().sqlToQuery(where as never);
    return rows.filter((r) => params.includes(r.id) || params.includes(r.packageName));
  };
  const answer = (read: () => Row[]) => {
    const step: Record<string, unknown> = {
      then: (ok: (v: Row[]) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(read).then(ok, no),
    };
    step.limit = () => step;
    step.returning = () => step;
    return step;
  };
  return {
    db: {
      select: () => ({ from: () => ({ where: (w: unknown) => answer(() => matching(w).map((r) => ({ ...r }))) }) }),
      update: () => ({ set: (patch: Row) => ({ where: (w: unknown) => answer(() => matching(w).map((r) => Object.assign(r, patch))) }) }),
    },
  };
});
vi.mock("@cinatra-ai/agents", async (importOriginal) => {
  const run = async () => ({
    id: "run-1", orgId: "org-1", runBy: "user-1", oboCeiling: [{ tier: "organization", id: "org-1" }], templateId: runFor.templateId, versionId: null, packageVersion: null,
    sourceType: null, projectId: null, a2aContextId: CTX, executionAttemptId: ATTEMPT,
  });
  return {
    ...(await importOriginal<object>()),
    readAgentRunByTokenHash: run,
    readAgentRunById: run,
    readAgentRunByContextId: run,
    publishCallAllowed: async () => true,
  };
});
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  verifyRunExecutedSource: async (_run: string, _org: string, proof: unknown) => proof,
  readCurrentRunStepToolPolicy: async () => ({ source: runFor.source }),
}));
vi.mock("@/lib/mcp-server", () => ({ listAgentRunServedReadOnlyToolNames: async () => [] }));
vi.mock("@/lib/agent-run-actor-resolve", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveAssignedSkillsActorForRun: async () => undefined,
  resolveAssignedSkillIdsForRun: async () => [],
  resolveAgentRunMcpActor: async () => null,
}));
vi.mock("@/lib/run-selected-skill-revisions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRunSkillChoice: () => ({ kind: "unanswered" }),
}));
vi.mock("../../../../../packages/llm/src/mcp-access", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withoutReservedFirstPartyLabelTools: (tools: unknown[]) => tools,
  buildLlmMcpServerTool: async () => null,
  buildExternalMcpServerTools: async () => [],
  getLlmMcpCredentials: () => null,
}));
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<object>("../../../../lib/database")),
  readDefaultLlmProviderFromDatabase: () => "openai",
  readLlmProviderFailoverPolicyFromDatabase: () => "exact",
}));
vi.mock("@/lib/external-mcp-registry", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildRegisteredExternalMcpServerTools: async () => [],
  buildSingleExternalMcpTool: async () => null,
}));
vi.mock("@/lib/llm-provider-surfaces", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getLlmProviderAdapterSurface: (providerId: string) => ({
    abiVersion: 1,
    providerId,
    createAdapter: async () => ({
      provider: providerId,
      defaultModel: "m",
      generate: async (input: { tools?: { type?: string }[]; system?: string }) => {
        offers.push({ provider: providerId, tools: input.tools ?? [], system: input.system ?? "" });
        return { text: "ok", artifacts: [] };
      },
      stream: vi.fn(),
    }),
  }),
  getLlmSkillDeliveryAdapterSurface: () => null,
  getLlmProviderSurface: () => null,
  requireLlmProviderSurface: () => { throw new Error("no provider surface in this test"); },
  listLlmProviderSurfaces: () => [],
  declaredSkillDeliveryTransport: () => ({ kind: "declared", transport: "system_prompt_inline" }),
}));
vi.mock("@cinatra-ai/llm", async () => await vi.importActual<object>("../../../../../packages/llm/src/index"));

import { saveAgentExecutionConfigAction } from "@/lib/execution/agent-execution-config-actions";
import { readTrustedOptionalModelStep } from "@cinatra-ai/agents/store";
import { _resetExecutionExecutorFactoryForTests, registerExecutionExecutorFactory } from "@/lib/execution/execution-executor-slot";
import { POST } from "../route";

const ATTEST_KEY = "step-attest-key-under-test";
const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";

beforeEach(() => {
  vi.stubEnv("CINATRA_EXECUTION_PLANE_ROLLOUT", "on");
  vi.stubEnv("EXECUTION_BROKER_SECRET", "broker-secret-under-test-0123456789abcdef");
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", BRIDGE_TOKEN);
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", ATTEST_KEY);
  registerExecutionExecutorFactory(() => async () => []);
  offers.length = 0;
  rows.splice(0, rows.length, ...[AGENT, OTHER].map((t) => ({
    ...t, name: t.id, status: "published", type: "leaf", compiledPlan: "[]", inputSchema: "{}", approvalPolicy: '{"steps":[]}',
    executionEnabled: null, executionEnvironment: null, createdAt: new Date(0), updatedAt: new Date(0),
  })));
  runFor.templateId = AGENT.id;
  runFor.source = FLOW;
});
afterEach(() => {
  _resetExecutionExecutorFactoryForTests();
  vi.unstubAllEnvs();
});

const save = (packageName: string, executionEnabled: "inherit" | "on" | "off") =>
  saveAgentExecutionConfigAction({ packageName, submission: { executionEnabled, os: "", pip: "", npm: "" } });

/** One model step of a run of the agent, as the flow runtime sends it: the provider it reached and the kinds of tool it was offered. */
async function modelStep(road: Record<string, unknown>): Promise<{ provider: string; sandbox: boolean }> {
  offers.length = 0;
  const expiry = Math.floor(Date.now() / 1000) + 60;
  const signature = createHmac("sha256", ATTEST_KEY).update(["s2", CTX, STEP, ATTEMPT, HASH, HASH, HASH, expiry].join("\n")).digest("hex");
  const res = await POST(new Request("http://localhost:3000/api/llm-bridge", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cinatra-bridge-token": BRIDGE_TOKEN,
      "x-cinatra-run-token": "raw-run-token",
      "x-cinatra-a2a-context-id": CTX,
      "x-cinatra-step-node": STEP,
      "x-cinatra-execution-attempt": ATTEMPT,
      "x-cinatra-step-attestation": `s2:${expiry}:${signature}`,
      "x-cinatra-raw-source": HASH,
      "x-cinatra-executed-source": HASH,
      "x-cinatra-declaration-source": HASH,
    },
    body: JSON.stringify({ user: "hi", toolbox_ids: [], ...road }),
  }));
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { output: "ok" } });
  expect(offers).toHaveLength(1);
  const sandbox = offers[0]!.tools.some((t) => t.type === "sandbox_execution");
  // The step is told that it has the sandbox exactly when it is offered it.
  expect(offers[0]!.system.includes("sandbox_execute")).toBe(sandbox);
  return { provider: offers[0]!.provider, sandbox };
}

/** Each road to a model step that can be offered the sandbox, and whether the step was offered it. */
async function offeredOnEachRoad(): Promise<Record<string, boolean>> {
  const configured = await modelStep({});
  const pinned = await modelStep({ cinatra_llm: { preferredProvider: "anthropic" } });
  expect([configured.provider, pinned.provider]).toEqual(["openai", "anthropic"]);
  return { "the configured provider": configured.sandbox, "the provider the step pins": pinned.sandbox };
}

describe("execution switched off on the agent's settings page (cinatra#6956)", () => {
  // red-first-expect: No "readTrustedOptionalModelStep" export is defined
  it("an optional model step is offered no sandbox and is not told that it has one, on each road, also with execution switched on", async () => {
    runFor.source = optionalFlow();
    expect(readTrustedOptionalModelStep(runFor.source, STEP)).toBe(true);
    expect(await save(AGENT.packageName, "on")).toEqual({ ok: true });
    expect(await offeredOnEachRoad()).toEqual({ "the configured provider": false, "the provider the step pins": false });
  });

  it("a run of an agent that is switched off is offered no sandbox, on each road to a model step", async () => {
    expect(await save(AGENT.packageName, "off")).toEqual({ ok: true });
    expect(await offeredOnEachRoad()).toEqual({ "the configured provider": false, "the provider the step pins": false });
  });

  // red-first-pin: a run of an agent that is switched on again is offered the sandbox
  it("a run of an agent that is switched on again is offered the sandbox", async () => {
    expect(await save(AGENT.packageName, "off")).toEqual({ ok: true });
    expect(await save(AGENT.packageName, "on")).toEqual({ ok: true });
    expect(await offeredOnEachRoad()).toEqual({ "the configured provider": true, "the provider the step pins": true });
  });

  // red-first-pin: a run of an agent with no setting is offered the sandbox, also when another agent is switched off
  it("a run of an agent with no setting is offered the sandbox, also when another agent is switched off", async () => {
    expect(await save(OTHER.packageName, "off")).toEqual({ ok: true });
    expect(await offeredOnEachRoad()).toEqual({ "the configured provider": true, "the provider the step pins": true });
  });
});
