/**
 * The outside tools that `agent_compile` tells the compiler about are the ones
 * of the servers that the person who calls may use (cinatra#7169).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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

describe("agent_compile reads the outside tools only for a person who calls", () => {
  const compile = (frame: McpRequestContext | null, actor: Record<string, unknown>) => {
    const call = () => agentCompile({ primitiveName: "agent_compile", input: { sourceNl: "Say hello." }, mode: "agentic", actor });
    return frame ? mcpRequestContextStorage.run(frame, call) : call();
  };
  const own = { userId: "person-1", orgId: "org-1" };
  const envelope = { actorType: "model", source: "agent", ...own };
  const request = { ...own, userIsCaller: true };

  it.each([
    ["the organization that the call names", "org-2"],
    ["no organization when the call names none", null],
  ])("for the person of the call, with %s", async (_which, organizationId) => {
    // The envelope can carry another organization: a development installation fills one in.
    await compile({ ...request, personOfCall: { userId: "person-1", organizationId } }, envelope);
    // red-first-expect: to deeply equal
    expect(fetchExternalMcpToolNames.mock.calls).toEqual([[{ userId: "person-1", organizationId, authSource: "mcp" }]]);
    expect(compileWorkflow.mock.calls[0]?.[1]).toContain("outside_tool");
  });

  const person = { userId: "person-1", organizationId: "org-1" };
  const run = { ...own, delegation: "agent_run", runId: "run-1", platformRole: "member" };
  it.each<[string, McpRequestContext | null, Record<string, unknown>]>([
    ["a call in process by the system, with a member's ids", null, { ...envelope, actorType: "system", source: "worker" }],
    ["a call in process by a person", null, { ...envelope, actorType: "human", source: "ui" }],
    ["a request that names no person of the call", request, envelope],
    ["a delegated run", { ...request, personOfCall: null, runId: "run-1", delegatedActor: run as never }, envelope],
    ["an agent of another system", { ...request, a2aActorContext: own as never }, { ...envelope, actorType: "a2a", source: "a2a" }],
    ["the system inside the request of a person", { ...request, personOfCall: person }, { ...envelope, actorType: "system", source: "worker" }],
    ["another user inside the request of a person", { ...request, personOfCall: person }, { ...envelope, userId: "person-2" }],
  ])("not for %s", async (_who, frame, actor) => {
    await compile(frame, actor);
    // red-first-expect: not be called
    expect(fetchExternalMcpToolNames).not.toHaveBeenCalled();
    // The compile itself goes on, with the tools of Cinatra.
    expect(compileWorkflow).toHaveBeenCalledOnce();
    expect(compileWorkflow.mock.calls[0]?.[1]).not.toContain("outside_tool");
  });
});
