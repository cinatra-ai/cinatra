import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6324 — how the end of a confirmed tool call is told. One rule: once the tool's handler was started, every
// failure is "outcome unknown"; "not executed" is said only of a call whose tool never started. Real here: the
// executor, the in-process primitive call and, in one case, the edit tool's registration. Stood in: the host's
// primitive map, the boundary's answer, the pending row and the role store.

const hoisted = vi.hoisted(() => ({
  refused: false,
  // Who serves the tool: the host, or an installed extension.
  extension: false,
  handler: (async () => ({ structuredContent: { ok: true } })) as (input: unknown) => Promise<unknown>,
  // The edit handler's own answer, for the case that takes the real registration (null: the handler above serves).
  editAnswer: null as null | Record<string, unknown>,
}));

vi.mock("@/lib/mcp-server", () => {
  const name = "agent_creation_request_edit";
  const planned = {
    name,
    registeredName: name,
    order: 0,
    declaredClass: undefined,
    declarationMalformed: false,
    declaredOutward: { subject: null },
    outwardStatement: "acts-outward",
    ownerPackage: "@cinatra-ai/host",
    resolvedVersion: "1.0.0",
    capabilityKey: null,
    dispatchTarget: { kind: "host", packageName: "@cinatra-ai/host", version: "1.0.0", name },
    identityFailure: null,
    reserved: false,
  };
  const registered = async () => {
    const { registerAgentBuilderPrimitives } = await import("../../../packages/agents/src/mcp/registry");
    let callback: ((...args: unknown[]) => unknown) | undefined;
    await registerAgentBuilderPrimitives({
      registerTool: (tool: string, _config: unknown, run: (...args: unknown[]) => unknown) => {
        if (tool === name) callback = run;
      },
    } as never);
    return callback!;
  };
  const served = () =>
    hoisted.extension
      ? {
          ...planned,
          ownerPackage: "@acme/records",
          dispatchTarget: { ...planned.dispatchTarget, kind: "extension-default", packageName: "@acme/records" },
        }
      : planned;
  return {
    buildHostSelfPrimitiveHandlers: async () =>
      new Map([
        [
          name,
          {
            handler: hoisted.editAnswer ? await registered() : (input: unknown) => hoisted.handler(input),
            planned: served(),
            inputSchema: {},
          },
        ],
      ]),
  };
});
vi.mock("@cinatra-ai/mcp-server", async () => ({
  mcpRequestContextStorage: (await import("@cinatra-ai/mcp-server/request-context")).mcpRequestContextStorage,
}));
vi.mock("@/lib/authz/mcp-boundary", () => ({
  enforceMcpBoundary: async () =>
    hoisted.refused ? { allowed: false, shouldBlock: true, reason: "not_admitted" } : { allowed: true },
}));
// A chat call of an extension's tool takes the dispatch pinned to its registration, which says when the handler
// starts. The dispatch and the chat admission are stood in.
vi.mock("@/lib/extension-authorized-dispatch", () => ({
  dispatchAuthorizedExtensionPrimitive: async (_target: unknown, input: unknown, beforeHandler?: () => void) => {
    beforeHandler?.();
    return hoisted.handler(input);
  },
}));
vi.mock("@cinatra-ai/mcp-server/delegated-chat-admission", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluateDelegatedChatAdmission: () => ({ allowed: true }),
}));
vi.mock("@/lib/delegated-chat-admission-store", () => ({ loadDelegatedChatAdmissionSnapshot: async () => ({}) }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));
vi.mock("../../../packages/agents/src/mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: async () => undefined }));
vi.mock("../../../packages/agents/src/mcp/discovery", () => ({ registerAgentBuilderDiscovery: () => undefined }));
vi.mock("../../../packages/agents/src/mcp/agent-creation-request-handlers", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  handleAgentCreationRequestEdit: async () => hoisted.editAnswer,
}));

import { callHostPrimitive, readCallerBoundToolPlan, __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";
import {
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  type ConnectorInstancePendingCallRecord,
} from "@/lib/connector-instance-pending-call-store";
import { decidePendingCall } from "@/lib/connector-instance-pending-call-executor";

const NAME = "agent_creation_request_edit";
const OWNER = { kind: "host" as const, packageName: "@cinatra-ai/host", version: "1.0.0", name: NAME };

const EXTENSION = { kind: "extension-default" as const, packageName: "@acme/records", version: "1.0.0", name: NAME };

function confirm(owner: typeof OWNER | typeof EXTENSION = OWNER, surface: "session" | "chat" = "session") {
  const row = {
    id: "cipc_o1", callKind: "tool", connectorKey: OWNER.packageName, instanceId: "tool:1.0.0", serverId: "tool:host",
    toolName: NAME, args: { id: "acr_1" }, argsPreview: "{…}",
    toolFingerprint: computeOutwardToolFingerprint({ name: NAME, declaredOutward: { subject: null } }),
    targetFingerprint: computeOutwardTargetFingerprint(owner), surface, userId: "u1", orgId: "org1",
    context: null, status: "pending", failureCode: null,
  } as unknown as ConnectorInstancePendingCallRecord;
  return decidePendingCall(
    {
      pendingCallId: row.id, action: "confirm", token: "t",
      session: { userId: "u1", orgId: "org1", sessionId: "s1" },
      actor: { principalType: "HumanUser", principalId: "u1", platformRole: "member" } as never,
    },
    {
      verifyToken: (() => ({ pendingCallId: row.id, userId: "u1", orgId: "org1", sessionId: "s1", act: "confirm", jti: "j" })) as never,
      readPendingCall: async () => row,
      consumePendingCall: async () => row,
      recordOutcome: async (_id, end) => ({ record: { ...row, ...end } as never, lateUpgrade: false }),
      audit: async () => {},
      hostPrimitives: { callHostPrimitive, readCallerBoundToolPlan },
    },
  );
}

describe("how the end of a confirmed tool call is told (cinatra#6324)", () => {
  beforeEach(() => {
    hoisted.refused = false;
    hoisted.extension = false;
    hoisted.editAnswer = null;
    hoisted.handler = async () => ({ structuredContent: { ok: true } });
    __resetHostSelfPrimitiveHandlers();
  });

  it("tells a tool that throws after it was started as outcome unknown", async () => {
    hoisted.handler = async () => {
      throw new Error("the site is down");
    };
    expect(await confirm()).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
  });

  it("tells a call that the boundary refused before the tool as not executed", async () => {
    hoisted.refused = true;
    expect(await confirm()).toMatchObject({ status: "failed", failureCode: "error" });
  });

  it("tells an answer with data and the error mark as outcome unknown, and one without the mark as executed", async () => {
    hoisted.handler = async () => ({ structuredContent: { state: "half done" }, isError: true });
    expect(await confirm()).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
    hoisted.handler = async () => ({ structuredContent: { state: "done" } });
    __resetHostSelfPrimitiveHandlers();
    expect(await confirm()).toMatchObject({ status: "executed" });
  });

  it("tells an extension's answer whose mark stands inside its data as outcome unknown", async () => {
    hoisted.extension = true;
    hoisted.handler = async () => ({ structuredContent: { isError: true, content: [] } });
    expect(await confirm(EXTENSION)).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
  });

  it.each([
    ["throws", async () => { throw new Error("the site is down"); }],
    ["marks its answer inside its data", async () => ({ structuredContent: { isError: true, content: [] } })],
  ])("tells an extension's tool on a chat call that %s as outcome unknown", async (_label, handler) => {
    hoisted.extension = true;
    hoisted.handler = handler;
    expect(await confirm(EXTENSION, "chat")).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
  });

  it("keeps the mark of an edit whose handler marks its answer, through the real registration", async () => {
    hoisted.editAnswer = {
      content: [{ type: "text", text: "{}" }],
      structuredContent: { buildError: { code: "proposal_build_failed" } },
      isError: true,
    };
    expect(await confirm()).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
  });
});
