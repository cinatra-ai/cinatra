/**
 * cinatra#7915: every start in a chat asks for the assistant of the turn.
 *
 * Real: the token of the turn (issued and verified), the tools `agent_run`,
 * `agent_named_start` and `schedule_proposal_render`, the check and the stored
 * config it reads. Doubles: stores, the check of the person, the queue, the
 * installed provider. Two made-up agents; the assistant "limited" may run the
 * first only, "free" has no limit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ONE, TWO, state } = vi.hoisted(() => ({
  ONE: "@example/one-agent",
  TWO: "@example/two-agent",
  state: { created: [] as string[], started: [] as string[] },
}));
const MCP = "https://cinatra-test.example/api/mcp";
const ISSUER = "https://cinatra-test.example/api/auth";

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/mcp-server/credentials", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPublicMcpServerUrl: () => "https://cinatra-test.example/api/mcp",
}));
vi.mock("@cinatra-ai/llm", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveBoundDefaultAdapter: async () => ({ provider: "openai", defaultModel: "m" }),
}));
vi.mock("@/lib/assistant-registry-reader", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readAssistantDeclarationByPrincipalId: async (id: string) => ({
    name: id === "limited" ? "Writer" : "Helper",
    assistantConfig: JSON.stringify({ persona: "p", skillBundle: ["s"], allowedAgents: id === "limited" ? [ONE] : [] }),
    delivery: "host-runtime",
  }),
}));
vi.mock("../../../packages/agents/src/store", async (importOriginal) => {
  const template = (packageName: string) =>
    packageName === ONE || packageName === TWO
      ? { id: `tpl:${packageName}`, name: packageName === ONE ? "One" : "Two", packageName, packageVersion: null, orgId: "org-1", triggerMode: "full", gatedSteps: [], connectorDependencies: {} }
      : null;
  let status = "queued";
  const run = (id: string) => ({ id, templateId: "tpl", status, runBy: "user-1", orgId: "org-1", inputParams: {} });
  return {
    ...(await importOriginal<object>()),
    readAgentTemplateById: async (id: string) => template(id.replace(/^tpl:/, "")),
    readAgentTemplateByPackageName: async (name: string) => template(name),
    readAgentVersionsByTemplate: async () => [],
    createAgentRun: async (input: { id: string; templateId: string; initialStatus?: string }) => {
      state.created.push(input.templateId.replace(/^tpl:/, ""));
      status = input.initialStatus ?? "queued";
      return run(input.id);
    },
    readAgentRunById: async (id: string) => run(id),
    assertAgentRunDispatchAuthorized: async () => undefined,
    transitionRunStatus: async (_id: string, _from: string, to: string) => void (status = to),
    recordRunLifecycleMoment: async () => undefined,
  };
});
vi.mock("../../../packages/agents/src/recommendation-hold", () => ({ maybeHoldRunForRecommendation: async () => ({ held: false }) }));
vi.mock("../../../packages/agents/src/runtime-install-gate", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertAgentPackageRunnable: async () => null,
}));
vi.mock("../../../packages/agents/src/wayflow-preflight", () => ({ preflightWayflowAgent: async () => ({ code: "OK" }) }));
// The person may start both agents: only the assistant decides here.
vi.mock("../../../packages/agents/src/agent-start-access", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  decideAgentStart: async () => ({ allowed: true, viaProject: null }),
}));
vi.mock("@/lib/lifecycle/bound-turn-actor", () => ({
  resolveBoundTurnActor: async () => ({ roleHints: { platformRole: "member", orgRole: "member" } }),
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueAgentRun: async ({ runId }: { runId: string }) => void state.started.push(runId),
}));
vi.mock("@/lib/agent-run-readiness", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertAgentRunReadyByPackage: async () => null,
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readOrgsWithTeamsForUser: async () => [{ id: "org-1", teams: [] }],
  readProjectGrantsForUser: async () => [],
  readUserIsPlatformAdmin: async () => false,
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({ ...(await importOriginal<object>()), logAuditEvent: async () => undefined }));
vi.mock("@/lib/authz", async (importOriginal) => ({ ...(await importOriginal<object>()), logAuditEvent: async () => undefined }));
vi.mock("@/lib/org-write/authority", async (importOriginal) => ({ ...(await importOriginal<object>()), verifySessionAuthority: async () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", async (importOriginal) => ({ ...(await importOriginal<object>()), readOrgArchivedAtForDispatch: async () => false }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAuthSession: async () => ({ user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } }),
  isPlatformAdmin: () => false,
  resolveOrgRoleForUser: async () => "member",
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { issueChatMcpActorToken, verifyChatMcpActorToken } from "@/lib/chat-mcp-actor-token";
import { issueWidgetMcpActorToken, verifyWidgetMcpActorToken } from "@/lib/widget-mcp-actor-token";
import { handleNamedAgentStart } from "@/lib/lifecycle/named-agent-start-mcp";
import { handleScheduleProposalRender } from "@/lib/lifecycle/schedule-proposal-mcp";
import { recognizeLifecycleViewEnvelope } from "@/lib/assistant-runtime/lifecycle-view-envelope";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";

process.env.BETTER_AUTH_SECRET = "test-secret-for-assistant-agent-start";

const person = { userId: "user-1", orgId: "org-1", platformRole: "member" as const };
const checked = (token: string) => ({
  authHeader: `Bearer ${token}`, request: new Request(MCP), expectedAudience: MCP, expectedIssuer: ISSUER,
});

/** One tool call in a turn of this assistant: the frame comes from the turn's own token. */
function inTurn<T>(chat: "chat" | "website", assistant: string, call: () => Promise<T>): Promise<T> {
  const delegatedActor =
    chat === "chat"
      ? verifyChatMcpActorToken(checked(issueChatMcpActorToken({ delegation: "chat", ...person, assistant })))
      : verifyWidgetMcpActorToken(checked(issueWidgetMcpActorToken({
          ...person, instanceId: "i", kind: "wordpress", jti: "j", parentJti: "p", turnRunId: "r", lifecycleRead: true, assistant,
        })));
  expect(delegatedActor).not.toBeNull();
  return mcpRequestContextStorage.run({ ...person, delegatedActor, delegatedRestricted: chat === "chat" } as never, call);
}

type Said = { error?: string; code?: string; runId?: string };
const agentRun = (assistant: string, packageName: string, extra: object = {}) =>
  inTurn("chat", assistant, async () =>
    (await createAgentBuilderPrimitiveHandlers()["agent_run"]!({
      primitiveName: "agent_run",
      input: { packageName, ...extra },
      actor: { actorType: "human", source: "mcp", ...person },
      mode: "deterministic",
    } as never)) as Said);
const namedStart = (assistant: string, packageName: string) =>
  inTurn("website", assistant, async () =>
    (await handleNamedAgentStart({ packageName })).structuredContent as { ok: boolean; message?: string; code?: string });
const offer = async (chat: "chat" | "website", assistant: string, packageName: string) =>
  (await inTurn(chat, assistant, () =>
    handleScheduleProposalRender({ packageName, schedule: { kind: "immediate" } }))).content[0].text;
const isCard = (result: string) =>
  recognizeLifecycleViewEnvelope({ serverLabel: "cinatra", toolName: "schedule_proposal_render", result }) !== null;

const REFUSED = "Writer cannot run Two. Nothing was started.";

beforeEach(() => {
  state.created = [];
  state.started = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

describe("agent_run", () => {
  it("the limited assistant starts its agent with agent_run", async () => {
    expect((await agentRun("limited", ONE)).error).toBeUndefined();
    expect(state.created).toEqual([ONE]);
    expect(state.started).toHaveLength(1);
  });

  it("another agent is refused and no run exists", async () => {
    expect(await agentRun("limited", TWO)).toEqual({ code: "ASSISTANT_CANNOT_RUN_THIS_AGENT", error: REFUSED });
    expect(state.created).toEqual([]);
    expect(state.started).toEqual([]);
  });

  it("an assistant without a limit starts both agents with agent_run", async () => {
    await agentRun("free", ONE);
    await agentRun("free", TWO);
    expect(state.created).toEqual([ONE, TWO]);
  });

  it("a named assistant answers in the chat of the limited one: the token of its turn decides", async () => {
    expect((await agentRun("limited", TWO)).error).toBe(REFUSED);
    expect((await agentRun("free", TWO)).error).toBeUndefined();
    expect(state.created).toEqual([TWO]);
  });

  it("an argument that names another assistant changes nothing", async () => {
    for (const extra of [{ assistant: "free" }, { asst: "free", assistantUserId: "free" }]) {
      expect((await agentRun("limited", TWO, extra)).error).toBe(REFUSED);
    }
    expect(state.created).toEqual([]);
  });
});

describe("agent_named_start", () => {
  it("the limited assistant starts its agent in the website chat window", async () => {
    expect((await namedStart("limited", ONE)).ok).toBe(true);
    expect(state.created).toEqual([ONE]);
  });

  it("another agent is refused in the website chat window, and the sentence is relayed", async () => {
    expect(await namedStart("limited", TWO)).toEqual({ ok: false, message: REFUSED, code: "ASSISTANT_CANNOT_RUN_THIS_AGENT" });
    expect(state.created).toEqual([]);
  });
});

describe("the offer of a schedule", () => {
  it("the limited assistant offers a schedule for its agent", async () => {
    for (const chat of ["chat", "website"] as const) expect(isCard(await offer(chat, "limited", ONE))).toBe(true);
  });

  it.each(["chat", "website"] as const)("an offer for another agent is refused (%s)", async (chat) => {
    const said = await offer(chat, "limited", TWO);
    expect(said).toBe(REFUSED);
    expect(isCard(said)).toBe(false);
    expect(isCard(await offer(chat, "free", TWO))).toBe(true);
  });
});
