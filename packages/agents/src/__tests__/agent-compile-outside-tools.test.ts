/**
 * The outside tools that `agent_compile` tells the compiler about are the ones
 * of the servers that the caller may use (cinatra#7169).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";

const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => ({
    user: { id: "person-1" },
    session: { activeOrganizationId: "org-1" },
  })),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  resolveOrgRoleForUser: vi.fn(async (): Promise<string | undefined> => "member"),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

const storeMock = vi.hoisted(() => ({ readAgentRunById: vi.fn(), resolveDefaultOrgId: vi.fn(async () => "org-oldest") }));
vi.mock("../store", () => storeMock);

const authzMock = vi.hoisted(() => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error {
    statusCode: number;
    reason: string;
    constructor({ statusCode, reason, message }: { statusCode: number; reason: string; message: string }) {
      super(message);
      this.statusCode = statusCode;
      this.reason = reason;
    }
  },
}));
vi.mock("@/lib/authz", () => authzMock);

const betterAuthDbMock = vi.hoisted(() => ({
  readTeamsForUser: vi.fn(async (): Promise<Array<{ id: string }>> => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("@/lib/better-auth-db", () => betterAuthDbMock);

vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(async () => undefined) }));
const compileWorkflow = vi.hoisted(() => vi.fn(async (..._asked: unknown[]) => ({ type: "leaf" })));
vi.mock("../compiler", () => ({ compileWorkflow }));
const fetchExternalMcpToolNames = vi.hoisted(() => vi.fn(async (..._asked: unknown[]) => ["outside_tool"]));
vi.mock("../external-mcp-caller", () => ({ fetchExternalMcpToolNames }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: () => true,
  assertSafePathSegment: () => undefined,
  listAgentPackages: vi.fn(),
}));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));

type Handler = (request: Record<string, unknown>) => Promise<unknown>;
let agentCompile: Handler;

beforeEach(async () => {
  vi.clearAllMocks();
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  agentCompile = (createAgentBuilderPrimitiveHandlers() as unknown as Record<string, Handler>)["agent_compile"]!;
  // The first import of the handlers is slow on a loaded machine.
}, 60_000);

afterEach(() => void vi.unstubAllEnvs());

describe("agent_compile reads the outside tools for its caller", () => {
  it.each([
    ["the organization that the call states", { userId: "person-1", orgId: "org-2" }, { userId: "person-1", organizationId: "org-2" }],
    ["the organization of the caller's own session", { userId: "person-1" }, { userId: "person-1", organizationId: "org-1" }],
    ["no organization beside the session of another person", { userId: "person-2" }, { userId: "person-2", organizationId: null }],
    ["nobody for a call without a person", {}, { userId: null, organizationId: null }],
  ])("for %s", async (_whom, actor, call) => {
    // red-first-expect: to deeply equal
    await agentCompile({
      primitiveName: "agent_compile", input: { sourceNl: "Say hello." }, mode: "deterministic",
      actor: { actorType: "human", source: "mcp", ...actor },
    });
    expect(fetchExternalMcpToolNames.mock.calls).toEqual([[{ ...call, authSource: "mcp" }]]);
    expect(compileWorkflow.mock.calls[0]?.[1]).toContain("outside_tool");
  });

  it("goes on without an organization when the one of the session is refused", async () => {
    // red-first-expect: to deeply equal
    authSessionMock.resolveOrgRoleForUser.mockResolvedValueOnce(undefined);
    await agentCompile({
      primitiveName: "agent_compile", input: { sourceNl: "Say hello." }, mode: "deterministic",
      actor: { actorType: "human", source: "mcp", userId: "person-1" },
    });
    expect(fetchExternalMcpToolNames.mock.calls).toEqual([[{ userId: "person-1", organizationId: null, authSource: "mcp" }]]);
    expect(compileWorkflow).toHaveBeenCalledOnce();
  });

  it("for no organization when the call names none, also where a development installation fills one in", async () => {
    vi.stubEnv("A2A_DEV_BYPASS", "true");
    const compile = (actor: Record<string, unknown>) => agentCompile({
      primitiveName: "agent_compile", input: { sourceNl: "Say hello." }, mode: "deterministic",
      actor: { actorType: "human", source: "mcp", userId: "person-1", ...actor },
    });
    const asked = () => fetchExternalMcpToolNames.mock.calls.splice(0).map(([call]) => (call as { organizationId: unknown }).organizationId);

    // No session, and nothing stated.
    authSessionMock.getAuthSession.mockResolvedValueOnce(null);
    await compile({});
    // red-first-expect: to deeply equal
    expect(asked()).toEqual([null]);

    // The transport filled one in: for a chat without one, and for a session without one.
    const filled = { userId: "person-1", orgId: "org-oldest", userIsCaller: true, orgIsFilledIn: true };
    const over = (frame: object) => mcpRequestContextStorage.run({ ...filled, ...frame } as McpRequestContext, () => compile({ orgId: "org-oldest" }));
    const chat = { delegation: "chat", userId: "person-1", platformRole: "member" };
    authSessionMock.getAuthSession.mockResolvedValueOnce(null);
    await over({ delegatedActor: { ...chat, orgId: null } });
    authSessionMock.getAuthSession.mockResolvedValueOnce({ user: { id: "person-1" }, session: {} });
    await over({});
    expect(asked()).toEqual([null, null]);

    // One that the call names stays: in process, for a chat, and for a verified token. The session is not asked.
    const named = { userId: "person-1", orgId: "org-2", userIsCaller: true, orgIsFilledIn: false };
    await compile({ orgId: "org-2" });
    for (const frame of [{ ...named, delegatedActor: { ...chat, orgId: "org-2" } }, named]) {
      await mcpRequestContextStorage.run(frame as McpRequestContext, () => compile({ orgId: "org-2" }));
    }
    // So does the one of the session, where the transport filled one in.
    await over({});
    expect(asked()).toEqual(["org-2", "org-2", "org-2", "org-1"]);
    expect(storeMock.resolveDefaultOrgId).not.toHaveBeenCalled();
  });

  it("for the organization that the transport states when there is no session", async () => {
    vi.stubEnv("A2A_DEV_BYPASS", "");
    authSessionMock.getAuthSession.mockResolvedValueOnce(null);
    const call = { userId: "person-1", orgId: "org-2" };
    await mcpRequestContextStorage.run({ ...call, userIsCaller: true } as McpRequestContext, () => agentCompile({
      primitiveName: "agent_compile", input: { sourceNl: "Say hello." }, mode: "agentic",
      actor: { actorType: "model", source: "agent", ...call },
    }));
    // red-first-expect: to deeply equal
    expect(fetchExternalMcpToolNames.mock.calls).toEqual([[{ userId: "person-1", organizationId: "org-2", authSource: "mcp" }]]);
  });

  const own = { userId: "person-1", orgId: "org-1" };
  const run = { ...own, delegation: "agent_run", runId: "run-1", platformRole: "member" };
  it.each<[string, Partial<McpRequestContext>, string, string | null]>([
    ["the person whose own call it is", { ...own, userIsCaller: true }, "model", "person-1"],
    ["the person who delegated the run", { ...own, userIsCaller: true, runId: "run-1", delegatedActor: run as never }, "model", "person-1"],
    ["nobody when the id of the call is another one's than the caller's", { ...own, userIsCaller: false }, "model", null],
    ["nobody for an agent of another system", { ...own, a2aActorContext: { userId: "person-1" } as never }, "a2a", null],
  ])("over the transport for %s", async (_whom, frame, actorType, userId) => {
    // red-first-expect: to deeply equal
    await mcpRequestContextStorage.run(frame as McpRequestContext, () => agentCompile({
      primitiveName: "agent_compile", input: { sourceNl: "Say hello." }, mode: "agentic",
      actor: { actorType, source: "agent", ...own },
    }));
    expect(fetchExternalMcpToolNames.mock.calls).toEqual([[{ userId, organizationId: "org-1", authSource: "mcp" }]]);
    expect(compileWorkflow).toHaveBeenCalledOnce();
  });
});
