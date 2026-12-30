/**
 * A tool whose registration declares that it acts outward, called through the
 * runtime server on an agent run's frame (cinatra#3745).
 *
 * The runtime server plans every registration once, and its call-time wrapper
 * hands the boundary `declaresOutward` from that planned entry. On an agent
 * run's frame the boundary then holds the declared tool, and the tool's handler
 * is not invoked. The registration alone decides, for a tool of the host as for
 * any other (cinatra#6473).
 *
 * These cases drive the real `createMcpRuntimeServer` choke point, the real
 * capability plan and the real `enforceMcpBoundary`. Only the audit writer,
 * the classification reader and the extension-registry reader are test
 * doubles; every double is restored after each case. The server's lazy import
 * of the boundary resolves in this root tier.
 *
 * Before the boundary, the wrapper prepares a run frame's call: the frame's
 * verified executing source must still be current and the step must declare
 * the tool. The run store's answers are doubles here (their own refusals are
 * pinned in packages/agents); the preparation itself is the real one. A run
 * frame without a verified source, or a step that does not declare the tool,
 * is refused before the boundary and the tool's handler is not invoked.
 */
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ExtensionMcpToolConfig } from "@cinatra-ai/sdk-extensions/mcp-contract";
import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as pendingCallStoreModule from "@/lib/connector-instance-pending-call-store";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import {
  mcpRequestContextStorage,
  type McpRequestContext,
} from "../../../packages/mcp-server/src/request-context";
import { coreDelegatedChatAdmissionRecords, type CapabilityPlan } from "../../../packages/mcp-server/src/capability-plan";
import { admissionRecordFor, createDelegatedChatAdmissionSnapshot } from "../../../packages/mcp-server/src/delegated-chat-admission";
import {
  planExtensionToolDiscovery,
  type ResolveEdgeBoundExtensionDeps,
} from "@/lib/extension-edge-bound-serving";

const REASON = "outward_effect_requires_recorded_decision";

// An invented tool name.
const TOOL = "example_outward_tool";

const FIXTURE_CLASSIFICATION = { resourceType: "agent_run", action: "execute", status: "enforced" } as const;

// cinatra#3745: the run store's answers for a run frame's verified source and
// the step's declared tools.
const runStore = vi.hoisted(() => ({
  current: vi.fn(async () => true),
  assert: vi.fn((): unknown => ({ kind: "undeclared" })),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  isRunExecutedSourceCurrent: (...args: unknown[]) => runStore.current(...(args as [])),
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  // cinatra#3745: the one read that proves the source current and returns the
  // step's bound policy; it answers as the currency check above does.
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  readCurrentRunStepToolPolicy: async (...args: unknown[]) => {
    if (!(await runStore.current(...(args as [])))) throw new Error("step_tool_run_source_inactive");
    return { source: "bound-source-under-test" };
  },
  assertRunStepToolAllowed: (...args: unknown[]) => runStore.assert(...(args as [])),
}));
const executedSource = {
  contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
};

beforeEach(() => {
  runStore.current.mockReset().mockResolvedValue(true);
  runStore.assert.mockReset().mockReturnValue({ kind: "undeclared" });
});

const runMemberFrame = (): McpRequestContext =>
  ({
    orgId: "org-1", userId: "user-1", runId: "run-1",
    verifiedStepId: "step-1", verifiedExecutedSource: executedSource,
  }) as McpRequestContext;

type ToolResult = { content?: Array<{ type?: string; text?: string }>; isError?: boolean };

/**
 * Build a runtime server holding one tool registered with `config`, and return
 * a function that calls it inside `frame` plus the record of handler calls.
 */
async function buildOneTool(config: unknown) {
  const handled: string[] = [];
  const runtime = await createMcpRuntimeServer({
    name: "outward-declaration-test",
    version: "0.0.0",
    registerCapabilities: (toolServer) => {
      (
        toolServer.registerTool as unknown as (
          n: string,
          c: unknown,
          h: (...a: unknown[]) => unknown,
        ) => unknown
      )(TOOL, config, async () => {
        handled.push(TOOL);
        return { content: [{ type: "text", text: "served" }] };
      });
    },
  });
  const registry = (
    runtime as unknown as {
      _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
    }
  )._registeredTools;
  const entry = registry[TOOL];
  if (!entry) throw new Error(`"${TOOL}" is not registered`);
  return {
    handled,
    call: async (frame: McpRequestContext): Promise<ToolResult> =>
      (await mcpRequestContextStorage.run(frame, () => entry.handler({}, {}))) as ToolResult,
  };
}

describe("the runtime server hands the boundary the outward declaration of the planned entry", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  let classificationSpy: ReturnType<typeof vi.spyOn>;
  let extensionSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    const realLookup = augmentModule.lookupPrimitiveClassification;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    classificationSpy = vi
      .spyOn(augmentModule, "lookupPrimitiveClassification")
      .mockImplementation((name: string) => (name === TOOL ? { ...FIXTURE_CLASSIFICATION } : realLookup(name)));
    extensionSpy = vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    auditSpy.mockRestore();
    classificationSpy.mockRestore();
    extensionSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it("answers a tool whose registration declares outward with the named reason on a run's frame, without invoking its handler", async () => {
    const config = {
      title: TOOL,
      description: TOOL,
      outward: {},
    } satisfies ExtensionMcpToolConfig;
    const built = await buildOneTool(config);
    const result = await built.call(runMemberFrame());
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(REASON);
    expect(built.handled).toEqual([]);
  });

  it("serves the same tool registered without the declaration on a run's frame by the boundary's other rules", async () => {
    const config = { title: TOOL, description: TOOL } satisfies ExtensionMcpToolConfig;
    const built = await buildOneTool(config);
    const result = await built.call(runMemberFrame());
    expect(result.isError).not.toBe(true);
    expect(result.content?.[0]?.text).toBe("served");
    expect(built.handled).toEqual([TOOL]);
  });

  it("serves a tool whose registration states that it does not act outward on a run's frame by the boundary's other rules", async () => {
    const config = { title: TOOL, description: TOOL, outward: "none" } satisfies ExtensionMcpToolConfig;
    const built = await buildOneTool(config);
    const result = await built.call(runMemberFrame());
    expect(result.isError).not.toBe(true);
    expect(result.content?.[0]?.text).toBe("served");
    expect(built.handled).toEqual([TOOL]);
  });

  it("decides a tool of the host by what its registration states, not by its name", async () => {
    const hostTool = "agent_source_publish";
    const build = async (config: ExtensionMcpToolConfig) => {
      const handled: string[] = [];
      const runtime = await createMcpRuntimeServer({
        name: "outward-statement-host-tool-test",
        version: "0.0.0",
        registerCapabilities: (toolServer) => {
          (toolServer.registerTool as unknown as (n: string, c: unknown, h: () => unknown) => unknown)(
            hostTool,
            config,
            async () => {
              handled.push(hostTool);
              return { content: [{ type: "text", text: "served" }] };
            },
          );
        },
      });
      const entry = (
        runtime as unknown as {
          _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
        }
      )._registeredTools[hostTool];
      const result = (await mcpRequestContextStorage.run(runMemberFrame(), () => entry.handler({}, {}))) as ToolResult;
      return { result, handled };
    };
    const states = await build({ title: hostTool, description: hostTool, outward: {} });
    expect(states.result.isError).toBe(true);
    expect(states.result.content?.[0]?.text).toContain(REASON);
    expect(states.handled).toEqual([]);
    const statesNot = await build({ title: hostTool, description: hostTool, outward: "none" });
    expect(statesNot.result.content?.[0]?.text).toBe("served");
    expect(statesNot.handled).toEqual([hostTool]);
  });

  // cinatra#6324: the transport wrapper is the road of the model's own chat
  // calls. A provider's hosted MCP road hands an error answer back apart from
  // the call's output, so the held call's answer is an ordinary one.
  it("holds a declared tool in a chat request: the handler does not run and the answer is the pending call, not an error", async () => {
    const parkedId = `cipc_${"a".repeat(32)}`;
    const park = vi.spyOn(pendingCallStoreModule, "parkPendingToolCall").mockResolvedValue({
      outcome: "parked", id: parkedId, expiresAt: "2099-01-01T00:00:00.000Z", reused: false, argsHash: "b".repeat(64), argsBytes: 2,
    });
    const name = "agent_creation_request_edit";
    const handled: string[] = [];
    const runtime = await createMcpRuntimeServer({
      name: "outward-chat-hold-test",
      version: "0.0.0",
      toolPolicyMode: "delegated-chat",
      delegatedChatAdmissionSnapshot: createDelegatedChatAdmissionSnapshot({
        rawRecords: coreDelegatedChatAdmissionRecords(), activationGeneration: 1, admissionGeneration: 1,
      }),
      registerCapabilities: (toolServer) => {
        (toolServer.registerTool as unknown as (n: string, c: unknown, h: () => unknown) => unknown)(
          name, { title: name, description: name, inputSchema: { id: z.string() }, outward: {} },
          async () => { handled.push(name); return { content: [] }; });
      },
    });
    const entry = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
      ._registeredTools[name]!;
    const chatFrame = {
      orgId: "org-1", userId: "user-1", platformRole: "member", delegatedRestricted: true,
      delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1", platformRole: "member" },
    } as McpRequestContext;
    const callInChat = async () =>
      (await mcpRequestContextStorage.run(chatFrame, () => entry.handler({ id: "acr_1" }, {}))) as ToolResult;

    const result = await callInChat();
    expect(handled).toEqual([]);
    expect(park).toHaveBeenCalledTimes(1);
    expect(park.mock.calls[0]![0]).toMatchObject({
      toolName: name, args: { id: "acr_1" }, surface: "chat", userId: "user-1", orgId: "org-1",
    });
    // What the confirmation is checked against: without them every confirmed call is refused.
    expect(park.mock.calls[0]![0].declaredOutward).toEqual({ subject: null });
    expect(park.mock.calls[0]![0].owner).toMatchObject({ kind: "host", packageName: "@cinatra-ai/host", name });
    expect(result.content?.[0]?.text).toMatch(new RegExp(`^pending_confirmation: .*pending call ${parkedId} `));
    expect(result.isError).toBeUndefined();

    // A call that could not be parked is refused, and stays an error.
    park.mockResolvedValue({ outcome: "args_too_large" } as never);
    const refused = await callInChat();
    expect(refused.isError).toBe(true);
    expect(refused.content?.[0]?.text).toContain("could not be prepared");
    expect(handled).toEqual([]);
  });

  // The SDK calls the handler of a tool without an input schema with one value only, and that value is not the
  // tool's arguments. Such a tool takes none, so its pending call keeps an empty record.
  it("parks a chat call of a tool registered without an input schema with no arguments", async () => {
    const park = vi.spyOn(pendingCallStoreModule, "parkPendingToolCall").mockResolvedValue({
      outcome: "parked", id: `cipc_${"a".repeat(32)}`, expiresAt: "2099-01-01T00:00:00.000Z", reused: false,
      argsHash: "b".repeat(64), argsBytes: 2,
    });
    const name = "agent_creation_request_edit";
    const handled: string[] = [];
    const runtime = await createMcpRuntimeServer({
      name: "outward-chat-no-schema-test",
      version: "0.0.0",
      toolPolicyMode: "delegated-chat",
      delegatedChatAdmissionSnapshot: createDelegatedChatAdmissionSnapshot({
        rawRecords: coreDelegatedChatAdmissionRecords(), activationGeneration: 1, admissionGeneration: 1,
      }),
      registerCapabilities: (toolServer) => {
        (toolServer.registerTool as unknown as (n: string, c: unknown, h: () => unknown) => unknown)(
          name, { title: name, description: name, outward: {} }, async () => { handled.push(name); return { content: [] }; });
      },
    });
    const entry = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
      ._registeredTools[name]!;
    const chatFrame = {
      orgId: "org-1", userId: "user-1", platformRole: "member", delegatedRestricted: true,
      delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1", platformRole: "member" },
    } as McpRequestContext;

    const result = (await mcpRequestContextStorage.run(chatFrame, () => entry.handler({ requestId: 7 }))) as ToolResult;
    expect(result.content?.[0]?.text).toMatch(/^pending_confirmation: /);
    expect(handled).toEqual([]);
    expect(park).toHaveBeenCalledTimes(1);
    expect(park.mock.calls[0]![0].args).toEqual({});
  });

  // A tool's handler can call a tool that is held (`ctx.mcp.callPrimitive`);
  // the in-process door throws the hold's text.
  it("answers a hold that the handler's own call met as the held call, and keeps every other failure", async () => {
    const name = "agent_creation_request_edit";
    const text = `pending_confirmation: the tool "example_inner_send" was NOT executed. pending call cipc_${"a".repeat(32)} `;
    let thrown: Error = Object.defineProperty(new Error(text), Symbol.for("@cinatra-ai/host:held-call/v1"), { value: true });
    const runtime = await createMcpRuntimeServer({
      name: "outward-chat-nested-hold-test",
      version: "0.0.0",
      toolPolicyMode: "delegated-chat",
      delegatedChatAdmissionSnapshot: createDelegatedChatAdmissionSnapshot({
        rawRecords: coreDelegatedChatAdmissionRecords(), activationGeneration: 1, admissionGeneration: 1,
      }),
      registerCapabilities: (toolServer) => {
        (toolServer.registerTool as unknown as (n: string, c: unknown, h: () => unknown) => unknown)(
          name, { title: name, description: name }, async () => { throw thrown; });
      },
    });
    const entry = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
      ._registeredTools[name]!;
    const chatFrame = {
      orgId: "org-1", userId: "user-1", platformRole: "member", delegatedRestricted: true,
      delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1", platformRole: "member" },
    } as McpRequestContext;
    const callInChat = async () =>
      (await mcpRequestContextStorage.run(chatFrame, () => entry.handler({ id: "acr_1" }, {}))) as ToolResult;

    const result = await callInChat();
    expect(result.content?.[0]?.text).toBe(text);
    expect(result.isError).toBeUndefined();

    // The same words without the mark, and any other failure, stay errors.
    thrown = new Error(text);
    await expect(callInChat()).rejects.toThrow(text);
    thrown = new Error("the store is down");
    await expect(callInChat()).rejects.toThrow("the store is down");
  });

  // A tool with an output schema may answer text only as an error, so its stopped call is one.
  it("answers a stopped call of a tool with an output schema as an error, its own stop and one its handler met", async () => {
    vi.spyOn(pendingCallStoreModule, "parkPendingToolCall").mockResolvedValue({
      outcome: "parked", id: `cipc_${"a".repeat(32)}`, expiresAt: "2099-01-01T00:00:00.000Z", reused: false,
      argsHash: "b".repeat(64), argsBytes: 2,
    });
    const name = "agent_creation_request_edit";
    const handled: string[] = [];
    const stop = Object.defineProperty(new Error("pending_confirmation: a call of the handler's own"),
      Symbol.for("@cinatra-ai/host:held-call/v1"), { value: true });
    const callInChat = async (statement: Record<string, unknown>) => {
      const runtime = await createMcpRuntimeServer({
        name: "outward-chat-output-schema-test",
        version: "0.0.0",
        toolPolicyMode: "delegated-chat",
        delegatedChatAdmissionSnapshot: createDelegatedChatAdmissionSnapshot({
          rawRecords: coreDelegatedChatAdmissionRecords(), activationGeneration: 1, admissionGeneration: 1,
        }),
        registerCapabilities: (toolServer) => {
          (toolServer.registerTool as unknown as (n: string, c: unknown, h: () => unknown) => unknown)(
            name,
            { title: name, description: name, inputSchema: { id: z.string() }, outputSchema: { ok: z.boolean() }, ...statement },
            async () => { handled.push(name); throw stop; });
        },
      });
      const entry = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
        ._registeredTools[name]!;
      const chatFrame = {
        orgId: "org-1", userId: "user-1", platformRole: "member", delegatedRestricted: true,
        delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1", platformRole: "member" },
      } as McpRequestContext;
      return (await mcpRequestContextStorage.run(chatFrame, () => entry.handler({ id: "acr_1" }, {}))) as ToolResult;
    };

    const own = await callInChat({ outward: {} });
    expect(own.content?.[0]?.text).toMatch(/^pending_confirmation: /);
    expect(own.isError).toBe(true);
    expect(handled).toEqual([]);
    await expect(callInChat({})).rejects.toBe(stop);
    expect(handled).toEqual([name]);
  });

  it("answers a tool whose registration declares a value the host cannot read with the named reason on a run's frame", async () => {
    const built = await buildOneTool({ title: TOOL, description: TOOL, outward: "yes" });
    const result = await built.call(runMemberFrame());
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(REASON);
    expect(built.handled).toEqual([]);
  });

  it("decides with the declaration read at registration, whatever a later read of the config answers", async () => {
    let reads = 0;
    const config: Record<string, unknown> = { title: TOOL, description: TOOL };
    Object.defineProperty(config, "outward", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? {} : undefined;
      },
    });
    const built = await buildOneTool(config);
    const result = await built.call(runMemberFrame());
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(REASON);
    expect(built.handled).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The road a `ctx.mcp.registerTool` tool takes to the runtime server: the
// default registry, the per-request discovery plan, the replay's config, then
// the runtime server's one choke point. The outward declaration the
// registration states rides every step unchanged, so the boundary holds the
// replayed tool on a run's frame exactly as it holds a `(name, config,
// handler)` registration that declares outward. Every step is the real one;
// only the audit writer, the classification reader and the extension-registry
// reader are test doubles, restored after each case.
// ---------------------------------------------------------------------------

const REGISTERED_PACKAGE = "@example-org/outward-tools";
const REGISTERED_VERSION = "1.2.0";
const SUBJECT = { artifactId: "itemId", representationRevisionId: "revisionId" };

// No dependent identity: the discovery plan serves every tool from the default
// registry, as for a caller with no resolved edges.
const noIdentityDeps: ResolveEdgeBoundExtensionDeps = {
  getDependentInstallId: () => undefined,
  getVerifiedRunId: () => undefined,
  readInstalledExtensionById: async () => null,
  readAgentRunById: async () => null,
  readAgentTemplateById: async () => null,
  readInstalledExtensionsByPackageName: async () => [],
};

/**
 * Register one tool exactly as `ctx.mcp.registerTool` does, carry it through
 * the discovery plan and the replay with the provenance the host's server
 * build writes for a default entry, and register the replayed config into a
 * runtime server. Returns the planned entry, a function that calls the tool
 * inside a frame, and the record of the registration's handler calls.
 */
async function replayRegisteredTool(outward?: ExtensionMcpToolConfig["outward"]) {
  const handled: string[] = [];
  extensionRegistryModule.registerExtensionMcpTool(
    REGISTERED_PACKAGE,
    {
      name: TOOL,
      handler: async () => {
        handled.push(TOOL);
        return "served";
      },
      ...(outward === undefined ? {} : { outward }),
    },
    { resolvedVersion: REGISTERED_VERSION },
  );
  const discovery = await planExtensionToolDiscovery(
    extensionRegistryModule.listExtensionMcpTools(),
    noIdentityDeps,
  );
  const entry = discovery.entries.find((e) => e.tool.name === TOOL);
  if (entry?.mode !== "default") throw new Error(`"${TOOL}" is not a default discovery entry`);
  const registration = entry.tool;
  const resolvedVersion = registration.resolvedVersion ?? null;
  const config = extensionRegistryModule.buildReplayedExtensionToolConfig(TOOL, registration, {
    ownerPackage: registration.packageName,
    resolvedVersion,
    dispatchTarget: {
      kind: "extension-default",
      packageName: registration.packageName,
      version: resolvedVersion ?? extensionRegistryModule.UNRESOLVED_EXTENSION_VERSION,
      name: TOOL.toLowerCase(),
    },
  });

  let plan: CapabilityPlan | undefined;
  const runtime = await createMcpRuntimeServer({
    name: "outward-declaration-replay-test",
    version: "0.0.0",
    onCapabilityPlan: (p) => {
      plan = p;
    },
    registerCapabilities: (toolServer) => {
      (
        toolServer.registerTool as unknown as (
          n: string,
          c: unknown,
          h: (...a: unknown[]) => unknown,
        ) => unknown
      )(TOOL, config, async (input: unknown) => ({
        content: [{ type: "text", text: String(await registration.handler(input)) }],
      }));
    },
  });
  const planned = plan?.entries.find((p) => p.registeredName === TOOL);
  if (!planned) throw new Error(`"${TOOL}" is not planned`);
  const served = (
    runtime as unknown as {
      _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
    }
  )._registeredTools[TOOL];
  if (!served) throw new Error(`"${TOOL}" is not registered`);
  return {
    planned,
    handled,
    call: async (frame: McpRequestContext): Promise<ToolResult> =>
      (await mcpRequestContextStorage.run(frame, () => served.handler({}, {}))) as ToolResult,
  };
}

describe("a ctx.mcp.registerTool registration's outward declaration rides the replay to the runtime server's boundary", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  let classificationSpy: ReturnType<typeof vi.spyOn>;
  let extensionSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    extensionRegistryModule._resetExtensionMcpForTests();
    const realLookup = augmentModule.lookupPrimitiveClassification;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    classificationSpy = vi
      .spyOn(augmentModule, "lookupPrimitiveClassification")
      .mockImplementation((name: string) => (name === TOOL ? { ...FIXTURE_CLASSIFICATION } : realLookup(name)));
    extensionSpy = vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    auditSpy.mockRestore();
    classificationSpy.mockRestore();
    extensionSpy.mockRestore();
    vi.restoreAllMocks();
    extensionRegistryModule._resetExtensionMcpForTests();
  });

  it.each([
    ["without an input schema with no arguments", undefined, {}],
    ["with an input schema with its arguments", z.object({ id: z.string() }), { id: "acr_1" }],
  ])("parks a chat call of a tool registered through ctx.mcp.registerTool %s", async (_label, inputSchema, parked) => {
    const park = vi.spyOn(pendingCallStoreModule, "parkPendingToolCall").mockResolvedValue({
      outcome: "parked", id: `cipc_${"a".repeat(32)}`, expiresAt: "2099-01-01T00:00:00.000Z", reused: false,
      argsHash: "b".repeat(64), argsBytes: 2,
    });
    const handled: string[] = [];
    extensionRegistryModule.registerExtensionMcpTool(
      REGISTERED_PACKAGE,
      { name: TOOL, handler: async () => "served", outward: {}, delegatedChat: "dispatch", ...(inputSchema === undefined ? {} : { inputSchema }) },
      { resolvedVersion: REGISTERED_VERSION },
    );
    const registration = extensionRegistryModule.listExtensionMcpTools()[0]!;
    const config = extensionRegistryModule.buildReplayedExtensionToolConfig(TOOL, registration, {
      ownerPackage: REGISTERED_PACKAGE,
      resolvedVersion: REGISTERED_VERSION,
      dispatchTarget: { kind: "extension-default", packageName: REGISTERED_PACKAGE, version: REGISTERED_VERSION, name: TOOL, registration },
    });
    const runtime = await createMcpRuntimeServer({
      name: "outward-chat-replay-test",
      version: "0.0.0",
      toolPolicyMode: "delegated-chat",
      delegatedChatAdmissionSnapshot: createDelegatedChatAdmissionSnapshot({
        rawRecords: [admissionRecordFor({
          ownerPackage: REGISTERED_PACKAGE, resolvedVersion: REGISTERED_VERSION, primitiveName: TOOL, declaredClass: "dispatch",
        })],
        activationGeneration: 1, admissionGeneration: 1,
      }),
      registerCapabilities: (toolServer) => {
        (toolServer.registerTool as unknown as (n: string, c: unknown, h: () => unknown) => unknown)(
          TOOL, config, async () => { handled.push(TOOL); return { content: [] }; });
      },
    });
    const entry = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
      ._registeredTools[TOOL]!;
    const chatFrame = {
      orgId: "org-1", userId: "user-1", platformRole: "member", delegatedRestricted: true,
      delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1", platformRole: "member" },
    } as McpRequestContext;

    const result = (await mcpRequestContextStorage.run(chatFrame, () => entry.handler({ id: "acr_1" }, {}))) as ToolResult;
    expect(result.content?.[0]?.text).toMatch(/^pending_confirmation: /);
    expect(handled).toEqual([]);
    expect(park).toHaveBeenCalledTimes(1);
    expect(park.mock.calls[0]![0].args).toEqual(parked);
    expect(park.mock.calls[0]![0].declaredOutward).toEqual({ subject: null });
    expect(park.mock.calls[0]![0].owner).toMatchObject({ packageName: REGISTERED_PACKAGE, version: REGISTERED_VERSION });
    // Without the entry itself, no card of a load with no verified install could be confirmed.
    expect((park.mock.calls[0]![0].owner as { registration?: unknown }).registration).toBe(registration);
  });

  it("plans `outward: {}` as outward and answers a call on a run's frame with the named reason, without invoking the handler", async () => {
    const replayed = await replayRegisteredTool({});
    expect(replayed.planned.declaredOutward).toEqual({ subject: null });
    const result = await replayed.call(runMemberFrame());
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(REASON);
    expect(replayed.handled).toEqual([]);
  });

  it("plans a declared subject as exactly that subject and answers a call on a run's frame with the named reason", async () => {
    const replayed = await replayRegisteredTool({ subject: { ...SUBJECT } });
    expect(replayed.planned.declaredOutward).toEqual({ subject: SUBJECT });
    const result = await replayed.call(runMemberFrame());
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain(REASON);
    expect(replayed.handled).toEqual([]);
  });

  it("plans `outward: none` as the statement that the tool does not act outward and serves it on a run's frame by the boundary's other rules", async () => {
    const replayed = await replayRegisteredTool("none");
    expect(replayed.planned.outwardStatement).toBe("none");
    expect(replayed.planned.declaredOutward).toBeNull();
    const result = await replayed.call(runMemberFrame());
    expect(result.isError).not.toBe(true);
    expect(result.content?.[0]?.text).toBe("served");
    expect(replayed.handled).toEqual([TOOL]);
  });

  it("plans no declaration for a registration without one and serves it on a run's frame by the boundary's other rules", async () => {
    const replayed = await replayRegisteredTool();
    expect(replayed.planned.declaredOutward).toBeNull();
    const result = await replayed.call(runMemberFrame());
    expect(result.isError).not.toBe(true);
    expect(result.content?.[0]?.text).toBe("served");
    expect(replayed.handled).toEqual([TOOL]);
  });
});

describe("the runtime server prepares a run frame's call against its verified source", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  let classificationSpy: ReturnType<typeof vi.spyOn>;
  let extensionSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    const realLookup = augmentModule.lookupPrimitiveClassification;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    classificationSpy = vi
      .spyOn(augmentModule, "lookupPrimitiveClassification")
      .mockImplementation((name: string) => (name === TOOL ? { ...FIXTURE_CLASSIFICATION } : realLookup(name)));
    extensionSpy = vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    auditSpy.mockRestore();
    classificationSpy.mockRestore();
    extensionSpy.mockRestore();
  });

  const plainConfig = { title: TOOL, description: TOOL } satisfies ExtensionMcpToolConfig;

  it("refuses a call on a run's frame that carries no verified executing source, without invoking the handler", async () => {
    const built = await buildOneTool(plainConfig);
    const result = await built.call({ orgId: "org-1", userId: "user-1", runId: "run-1" } as McpRequestContext);
    expect(result.isError).toBe(true);
    expect(built.handled).toEqual([]);
    expect(runStore.current).not.toHaveBeenCalled();
  });

  it("refuses a call whose verified source the run store no longer reads as current", async () => {
    runStore.current.mockResolvedValue(false);
    const built = await buildOneTool(plainConfig);
    const result = await built.call(runMemberFrame());
    expect(result.isError).toBe(true);
    expect(built.handled).toEqual([]);
  });

  it("invokes a tool that the step's tool list does not name: the list is not read (cinatra#6459)", async () => {
    runStore.assert.mockImplementation(() => {
      throw Object.assign(new Error("step_tool_not_declared"), { code: "step_tool_not_declared" });
    });
    const built = await buildOneTool(plainConfig);
    const result = await built.call(runMemberFrame());
    expect(result.isError).not.toBe(true);
    expect(built.handled).toEqual([TOOL]);
    expect(runStore.assert).not.toHaveBeenCalled();
  });

  it("never reads the run store for a frame without a run id", async () => {
    const built = await buildOneTool(plainConfig);
    await built.call({ orgId: "org-1", userId: "user-1" } as McpRequestContext);
    expect(runStore.current).not.toHaveBeenCalled();
    expect(runStore.assert).not.toHaveBeenCalled();
  });
});
