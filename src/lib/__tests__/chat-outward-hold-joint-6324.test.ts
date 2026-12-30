import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// cinatra#6324: the whole road of a held chat call, in one process —
// a chat request calls a tool that declares an outward effect through the
// in-process `callHostPrimitive` (directly, and nested inside another tool's
// handler) → the REAL boundary holds it (park) → the person confirms →
// the REAL executor rebuilds the chat frame and calls the REAL
// `callHostPrimitive` → the REAL boundary lets exactly that call through once
// (single-use release) → the tool runs once; a later identical call is held
// again. Changed rights or a changed owner between park and confirm run nothing.
//
// Replaced here: the host's primitive map (one counting handler per tool; one
// case takes the real registration of the edit tool), the
// delegated-chat admission reading (a switch), the park write, the store reads
// the executor makes (from the parked input), the audit sink and the
// classification of the invented nesting tool. In the cases of an installed
// extension's tool, the registration is a real entry of the extension registry
// and the confirmed call takes the real pinned dispatch of its default
// registration; only the
// dependent identity the edge reading starts from is watched, so a case can
// change the registry while that reading is awaited. The tool name is the real
// `agent_creation_request_edit`, with its real classification and chat
// carve-out; its declaration is `outward: {}`.
//
// Before the hold exists the outward call is not held, so the first call of
// each case resolves where the test expects it to be refused:
// red-first-expect: instead of rejecting

const hoisted = vi.hoisted(() => ({
  runs: 0,
  admitted: true,
  version: "2817.1.0",
  parks: [] as Array<Record<string, unknown>>,
  // The registration that replaces the outward tool's when the activation
  // changes (null: none; the original registration stays).
  replacement: null as null | { declaredOutward: unknown; registered?: { inputSchema?: unknown; takesNoArguments?: true } },
  replacementRuns: 0,
  received: [] as unknown[],
  // Registrations as they are with no input schema.
  noSchema: false,
  replayed: null as null | { inputSchema?: unknown },
  // Run once, at the next admission reading (null: nothing).
  duringAdmission: null as null | (() => void),
  // The registry entry of the outward tool when an installed extension owns it (null: a tool of the host).
  extension: null as null | { packageName: string; loadedIdentity?: unknown },
  // Run once, at the first edge reading of the version-pinned dispatch (null: nothing).
  duringEdgeReading: null as null | (() => void),
  dispatching: false,
  // The extension that makes the call (undefined: the chat model's own call), and the install rows its edges read.
  caller: undefined as undefined | { packageName: string; installId: string; version: string; isDefault: boolean },
  rows: {} as Record<string, unknown>,
  // The retained entry of the outward tool, when the caller has it only through a kept version.
  kept: null as null | { packageName: string },
  // The person's organisation role, as the store has it now.
  orgRole: undefined as undefined | "org_owner" | "org_admin" | "member",
  // The request frame each run of the host's tool saw.
  frames: [] as unknown[],
  // What the counting handler answers (undefined: a success that repeats its input), and how long it takes.
  answer: undefined as undefined | Record<string, unknown>,
  answerAfterMs: 0,
  // The whole envelope the counting handler answers, when a case names one.
  envelope: undefined as undefined | Record<string, unknown>,
  // What the counting handler throws (undefined: it answers).
  throws: undefined as undefined | string,
  // What the edit handler answers when a case takes its real registration (null: the counting handler serves).
  editAnswer: null as null | Record<string, unknown>,
  // What the installed extension's handler answers (undefined: a success that repeats its input).
  extensionAnswer: undefined as undefined | Record<string, unknown>,
}));

vi.mock("@/lib/mcp-server", () => {
  const planned = (name: string, declaredOutward: unknown) => ({
    name,
    registeredName: name,
    order: 0,
    declaredClass: undefined,
    declarationMalformed: false,
    declaredOutward,
    outwardStatement: declaredOutward ? "acts-outward" : "unstated",
    ownerPackage: "@cinatra-ai/host",
    resolvedVersion: hoisted.version,
    capabilityKey: null,
    dispatchTarget: {
      kind: "host", packageName: "@cinatra-ai/host", version: hoisted.version, name,
    },
    identityFailure: null,
    reserved: false,
  });
  const schema = () => (hoisted.noSchema ? undefined : {});
  const keptPlanned = (name: string) => {
    const registration = hoisted.kept!;
    return {
      ...planned(name, { subject: null }),
      ownerPackage: registration.packageName,
      resolvedVersion: "0.1.4",
      dispatchTarget: {
        kind: "extension-versioned", packageName: registration.packageName, version: "0.1.4", name, registration,
      },
    };
  };
  const extensionPlanned = (name: string) => {
    const registration = hoisted.extension!;
    const base = planned(name, { subject: null });
    return {
      ...base,
      ownerPackage: registration.packageName,
      dispatchTarget: {
        kind: "extension-default", packageName: registration.packageName, version: hoisted.version, name,
        registration, loadedIdentity: registration.loadedIdentity,
      },
    };
  };
  // An extension's `ctx.mcp.registerTool` registration, carried through the real replay and the real capture.
  const replayedHandlers = async (registered: { inputSchema?: unknown }) => {
    const registry = await import("@/lib/extension-mcp-registry");
    const name = "agent_creation_request_edit";
    const handler = async (input: unknown) => {
      hoisted.runs += 1;
      return { structuredContent: { ok: true, input } };
    };
    const handlers = new Map();
    (registry.createSelfPrimitiveRecordingServer(handlers).registerTool as unknown as (...a: unknown[]) => unknown)(
      name,
      registry.buildReplayedExtensionToolConfig(name, { ...registered, outward: {}, handler } as never,
        { ownerPackage: "@acme/records", resolvedVersion: hoisted.version }),
      handler,
    );
    return handlers;
  };
  // The edit tool as the host registers it: the real shape of what the registration hands on.
  const realEditTool = async () => {
    const { registerAgentBuilderPrimitives } = await import("../../../packages/agents/src/mcp/registry");
    let registered: ((...args: unknown[]) => unknown) | undefined;
    await registerAgentBuilderPrimitives({
      registerTool: (name: string, _config: unknown, callback: (...args: unknown[]) => unknown) => {
        if (name === "agent_creation_request_edit") registered = callback;
      },
    } as never);
    return new Map([
      [
        "agent_creation_request_edit",
        { handler: registered!, planned: planned("agent_creation_request_edit", { subject: null }), inputSchema: {} },
      ],
    ]);
  };
  return {
    buildHostSelfPrimitiveHandlers: async () =>
      hoisted.editAnswer ? realEditTool() : hoisted.replayed ? replayedHandlers(hoisted.replayed) : new Map<string, { handler: (...args: unknown[]) => unknown; planned: unknown; inputSchema?: unknown }>([
        [
          "agent_creation_request_edit",
          hoisted.kept
            ? {
                handler: () => {
                  throw new Error("the captured wrapper ran");
                },
                planned: keptPlanned("agent_creation_request_edit"),
                inputSchema: schema(),
              }
            : hoisted.extension
            ? {
                // The captured wrapper. A confirmed call of an extension's tool never takes it.
                handler: () => {
                  throw new Error("the captured wrapper ran");
                },
                planned: extensionPlanned("agent_creation_request_edit"),
                inputSchema: schema(),
              }
            : hoisted.replacement
            ? {
                handler: (input: unknown) => {
                  hoisted.replacementRuns += 1;
                  return { structuredContent: { ok: true, input } };
                },
                planned: planned("agent_creation_request_edit", hoisted.replacement.declaredOutward),
                ...(hoisted.replacement.registered ?? { inputSchema: schema() }),
              }
            : {
                handler: async (input: unknown) => {
                  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
                  hoisted.frames.push(mcpRequestContextStorage.getStore());
                  hoisted.runs += 1;
                  hoisted.received.push(input);
                  if (hoisted.answerAfterMs) await new Promise((done) => setTimeout(done, hoisted.answerAfterMs));
                  if (hoisted.throws) throw new Error(hoisted.throws);
                  return hoisted.envelope ?? { structuredContent: hoisted.answer ?? { ok: true, input } };
                },
                planned: planned("agent_creation_request_edit", { subject: null }),
                inputSchema: schema(),
              },
        ],
        [
          "example_nesting_tool",
          {
            // A tool without the declaration whose handler calls the outward
            // tool in-process, inside the same chat request.
            handler: async (input: unknown) => {
              const { callHostPrimitive } = await import("@/lib/extension-self-mcp");
              return { structuredContent: await callHostPrimitive("agent_creation_request_edit", input) };
            },
            planned: planned("example_nesting_tool", null),
            inputSchema: {},
          },
        ],
      ]),
  };
});
vi.mock("@cinatra-ai/mcp-server", async () => ({
  mcpRequestContextStorage: (await import("@cinatra-ai/mcp-server/request-context")).mcpRequestContextStorage,
}));
vi.mock("@cinatra-ai/mcp-server/delegated-chat-admission", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluateDelegatedChatAdmission: () =>
    hoisted.admitted ? { allowed: true } : { allowed: false, reason: "admission_revoked" },
}));
vi.mock("@/lib/delegated-chat-admission-store", () => ({
  loadDelegatedChatAdmissionSnapshot: async () => {
    const then = hoisted.duringAdmission;
    hoisted.duringAdmission = null;
    then?.();
    return {};
  },
}));
vi.mock("@/lib/extension-ctx-dependent-identity", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getExtensionCtxIdentity: () => {
    if (hoisted.dispatching) {
      const then = hoisted.duringEdgeReading;
      hoisted.duringEdgeReading = null;
      then?.();
    }
    return hoisted.caller;
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => hoisted.rows[id] ?? null,
  readInstalledExtensionsByPackageName: async () => [],
}));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => hoisted.orgRole,
}));
// The real registration of the edit tool, without the tools of the published agents, which need the instance's own
// store. The handler behind it answers as a case says.
vi.mock("../../../packages/agents/src/mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: async () => undefined }));
vi.mock("../../../packages/agents/src/mcp/discovery", () => ({ registerAgentBuilderDiscovery: () => undefined }));
vi.mock("../../../packages/agents/src/mcp/agent-creation-request-handlers", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  handleAgentCreationRequestEdit: async () => hoisted.editAnswer,
}));
vi.mock("@/lib/connector-instance-pending-call-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  parkPendingToolCall: async (input: Record<string, unknown>) => {
    hoisted.parks.push(input);
    return {
      outcome: "parked",
      id: `cipc_${String(hoisted.parks.length).padStart(32, "0")}`,
      expiresAt: "2099-01-01T00:00:00.000Z",
      reused: false,
    };
  },
}));

import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as keptVersionsModule from "@/lib/extension-version-keyed-serving";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { callHostPrimitive, readCallerBoundToolPlan, __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";
import {
  computeArgsDigest,
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  registrationMarkOf,
  type ConnectorInstancePendingCallRecord,
  type PendingToolCallOwner,
} from "@/lib/connector-instance-pending-call-store";
import { decidePendingCall, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";
import { bumpActivationGeneration } from "@/lib/extension-activation-generation";

const SESSION = { userId: "u1", orgId: "org1", sessionId: "s1" };
const ACTOR = { principalType: "HumanUser", principalId: "u1", platformRole: "member" } as never;

function chatFrame() {
  return {
    userId: SESSION.userId,
    orgId: SESSION.orgId,
    platformRole: "member" as const,
    delegatedActor: { delegation: "chat" as const, userId: SESSION.userId, orgId: SESSION.orgId, platformRole: "member" as const },
    delegatedRestricted: true,
  };
}

function inChat<T>(fn: () => Promise<T>): Promise<T> {
  return mcpRequestContextStorage.run(chatFrame(), fn);
}

/** The pending row the store would hold for the last park. */
function rowFromLastPark(status: "pending" | "executing"): ConnectorInstancePendingCallRecord {
  const park = hoisted.parks.at(-1)!;
  const owner = park.owner as PendingToolCallOwner;
  const args = park.args as Record<string, unknown>;
  return {
    id: `cipc_${String(hoisted.parks.length).padStart(32, "0")}`,
    callKind: "tool",
    connectorKey: owner.packageName,
    instanceId: `tool:${owner.version}`,
    serverId: `tool:${owner.kind}`,
    toolName: String(park.toolName),
    args: { ...args },
    argsHash: computeArgsDigest(args).hash,
    argsBytes: 10,
    argsPreview: "{…}",
    toolFingerprint: computeOutwardToolFingerprint({ name: String(park.toolName), declaredOutward: park.declaredOutward }),
    targetFingerprint: computeOutwardTargetFingerprint(owner),
    derivedClass: "outward",
    registrationMark: registrationMarkOf(owner),
    surface: String(park.surface),
    userId: String(park.userId),
    orgId: String(park.orgId),
    primitiveName: String(park.toolName),
    intent: null,
    causation: null,
    context: (park.context as Record<string, unknown> | undefined) ?? null,
    status,
    failureCode: null,
    resultSummary: null,
    decidedBy: null,
    decidedAt: null,
    consumedAt: null,
    executingDeadline: null,
    executedAt: null,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  };
}

function confirm(options: {
  afterIdentityRead?: () => void;
  row?: Partial<ConnectorInstancePendingCallRecord>;
  timeoutMs?: number;
  // Every outcome the executor writes down, in order.
  outcomes?: Array<{ status: string; failureCode: string | null }>;
} = {}) {
  const pending = { ...rowFromLastPark("pending"), ...options.row };
  const executing = { ...rowFromLastPark("executing"), ...options.row };
  const deps: PendingCallExecutorDeps = {
    verifyToken: (() => ({ pendingCallId: pending.id, userId: "u1", orgId: "org1", sessionId: "s1", act: "confirm", jti: "j" })) as never,
    readPendingCall: async () => pending,
    consumePendingCall: async () => executing,
    recordOutcome: async (_id, input) => {
      options.outcomes?.push({ status: input.status, failureCode: input.failureCode ?? null });
      return {
        record: { ...executing, status: input.status, failureCode: input.failureCode ?? null, resultSummary: input.resultSummary ?? null, args: null },
        lateUpgrade: false,
      };
    },
    ...(options.timeoutMs === undefined ? {} : { executeTimeoutMs: options.timeoutMs }),
    audit: async () => {},
    hostPrimitives: {
      callHostPrimitive,
      readCallerBoundToolPlan: options.afterIdentityRead
        ? (async (name: string) => {
            const plan = await readCallerBoundToolPlan(name);
            options.afterIdentityRead!();
            return plan;
          }) as typeof readCallerBoundToolPlan
        : readCallerBoundToolPlan,
    },
  };
  return decidePendingCall(
    { pendingCallId: pending.id, action: "confirm", token: "t", session: SESSION, actor: ACTOR },
    deps,
  );
}

describe("a held chat call, end to end in one process", () => {
  beforeEach(() => {
    hoisted.runs = 0;
    hoisted.admitted = true;
    hoisted.version = "2817.1.0";
    hoisted.parks.length = 0;
    hoisted.replacement = null;
    hoisted.replacementRuns = 0;
    hoisted.received = [];
    hoisted.noSchema = false;
    hoisted.replayed = null;
    hoisted.duringAdmission = null;
    hoisted.extension = null;
    hoisted.duringEdgeReading = null;
    hoisted.dispatching = false;
    hoisted.caller = undefined;
    hoisted.rows = {};
    hoisted.kept = null;
    hoisted.orgRole = undefined;
    hoisted.frames = [];
    hoisted.answer = undefined;
    hoisted.answerAfterMs = 0;
    hoisted.envelope = undefined;
    hoisted.throws = undefined;
    hoisted.editAnswer = null;
    hoisted.extensionAnswer = undefined;
    extensionRegistryModule._resetExtensionMcpForTests();
    keptVersionsModule.__resetVersionKeyedServingForTests();
    __resetHostSelfPrimitiveHandlers();
    vi.restoreAllMocks();
    const realLookup = augmentModule.lookupPrimitiveClassification;
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation(
      (name: string) => realLookup(name) ?? { resourceType: "agent_run", action: "execute", status: "enforced" },
    );
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterAll(() => {
    __resetHostSelfPrimitiveHandlers();
  });

  // A parked call is stored as JSON: the copy JSON makes is what is asked about, stored and run.
  it.each([
    ["a minus zero", -0],
    ["a list with a named property", Object.assign([1], { note: "x" })],
    ["a date inside a list in an object", { list: [{ at: new Date(0) }] }],
    ["a number that is none", Number.NaN],
    ["a list with a gap", [1, undefined]],
    ["nothing", undefined],
  ])("parks and runs the JSON copy when an argument is %s", async (_label, value) => {
    const args = { requestId: "acr_1", value };
    const copy = JSON.parse(JSON.stringify(args));
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", args))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(hoisted.parks[0]!.args).toStrictEqual(copy);
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    expect(hoisted.received).toStrictEqual([copy]);
  });

  const circle: Record<string, unknown> = {};
  circle.self = circle;
  it.each([
    ["a number JSON cannot write", BigInt(1)],
    ["a circle", circle],
  ])("parks and runs nothing when an argument is %s", async (_label, value) => {
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_1", value })))
      .rejects.toThrow(/could not be prepared \(arguments_unreadable\)/);
    expect(hoisted.parks).toHaveLength(0);
    expect(hoisted.runs).toBe(0);
  });

  it("holds the call, runs it once after the confirmation, and holds an identical later call again", async () => {
    const args = { requestId: "acr_1", packageName: "@acme/agent" };
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", args))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(hoisted.runs).toBe(0);
    expect(hoisted.parks).toHaveLength(1);
    expect(hoisted.parks[0]).toMatchObject({ toolName: "agent_creation_request_edit", surface: "chat", args });

    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    expect(hoisted.runs).toBe(1);

    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", args))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(hoisted.runs).toBe(1);
    expect(hoisted.parks).toHaveLength(2);
  });

  // A tool says that it failed with the protocol's error mark, also beside data, and throws nothing. A caller of the
  // tool reads the data; the confirmed run, which only records how the call went, keeps the mark.
  const marked = {
    content: [{ type: "text", text: '{"state":"half done"}' }],
    structuredContent: { state: "half done" },
    isError: true,
  };

  it("records a confirmed call as failed when the tool marks its answer with data as an error", async () => {
    hoisted.envelope = marked;
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_17" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_reported_failure" });
    expect(hoisted.runs).toBe(1);
    // A call that no confirmation runs still gets the data.
    const own = { userId: SESSION.userId, orgId: SESSION.orgId, platformRole: "member" as const };
    await expect(
      mcpRequestContextStorage.run(own, () => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_18" })),
    ).resolves.toEqual({ state: "half done" });
  });

  it("records a confirmed edit as failed when the edit handler marks its answer, through the real registration", async () => {
    hoisted.editAnswer = {
      content: [{ type: "text", text: "{}" }],
      structuredContent: { request: { id: "acr_19" }, buildError: { code: "proposal_build_failed" } },
      isError: true,
    };
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { id: "acr_19" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_reported_failure" });
  });

  it("records a confirmed call of an extension's tool as failed when its mark comes without words", async () => {
    registerExtensionTool();
    hoisted.extensionAnswer = { isError: true };
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_20" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_reported_failure" });
    expect(hoisted.runs).toBe(1);
  });

  // Only the protocol's mark counts: what an answer says in its data or text is the tool's own, as for every call.
  it.each([
    ["words of an error", { error: "no such request" }],
    ["no success", { success: false, message: "the site refused the write" }],
  ])("records a confirmed call that answers with %s and no mark as executed", async (_label, answer) => {
    hoisted.answer = answer;
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_15" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
  });

  it("records the failure also when the marked answer comes after the time limit", async () => {
    hoisted.envelope = marked;
    hoisted.answerAfterMs = 60;
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_16" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    const outcomes: Array<{ status: string; failureCode: string | null }> = [];
    expect(await confirm({ timeoutMs: 20, outcomes })).toMatchObject({ failureCode: "execution_interrupted" });
    await vi.waitFor(() => expect(outcomes).toHaveLength(2));
    expect(outcomes[1]).toEqual({ status: "failed", failureCode: "tool_reported_failure" });
  });

  it("records a confirmed call whose tool throws as a failure the tool reported", async () => {
    hoisted.throws = "the site is down";
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_21" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_reported_failure" });
    expect(hoisted.runs).toBe(1);
  });

  it("holds the outward call when another tool's handler makes it inside the chat request", async () => {
    const args = { requestId: "acr_2" };
    const stop = await inChat(() => callHostPrimitive("example_nesting_tool", args)).catch((error: unknown) => error);
    expect(String(stop)).toMatch(/pending_confirmation: /);
    // The mark reaches the outer call, so the tool server answers it as held.
    expect((stop as Record<symbol, unknown>)[Symbol.for("@cinatra-ai/host:held-call/v1")]).toBe(true);
    expect(hoisted.runs).toBe(0);
    expect(hoisted.parks).toHaveLength(1);
    expect(hoisted.parks[0]).toMatchObject({ toolName: "agent_creation_request_edit", surface: "chat", args });
  });

  // A confirmation runs the call as the person's own, on the default registration. A call an extension makes of a
  // tool it has only through a kept version cannot be run that way, so no card is made for it.
  function reachedThroughAKeptVersion(): void {
    const PACK = "@acme/example-tool";
    const sink = keptVersionsModule.beginVersionKeyedRegistration(PACK, "0.1.4");
    sink.retainMcpTool({
      name: "agent_creation_request_edit",
      packageName: PACK,
      outward: {},
      handler: async (input: unknown) => {
        hoisted.runs += 1;
        return { ok: true, input };
      },
    } as never);
    sink.commit();
    // The very entry the dispatch reads again.
    hoisted.kept = keptVersionsModule.listServableVersionKeyedMcpTools()[0]!.tool as never;
    const install = (over: Record<string, unknown>) =>
      ({ status: "active", organizationId: "org1", isDefault: true, dependencyEdges: [], ...over });
    hoisted.rows = {
      "install-caller": install({
        id: "install-caller",
        packageName: "@acme/caller",
        dependencyEdges: [{ packageName: PACK, resolvedInstallId: "install-kept" }],
      }),
      "install-kept": install({ id: "install-kept", packageName: PACK, isDefault: false, version: "0.1.4" }),
    };
    hoisted.caller = { packageName: "@acme/caller", installId: "install-caller", version: "1.0.0", isDefault: true };
  }

  it("makes no card for a call an extension makes through its kept version: the tool is called as before", async () => {
    reachedThroughAKeptVersion();
    await inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_11" }));
    expect(hoisted.parks).toHaveLength(0);
    expect(hoisted.runs).toBe(1);
  });

  it("still calls nothing through a kept version when the chat admission refuses it", async () => {
    reachedThroughAKeptVersion();
    hoisted.admitted = false;
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_11" })))
      .rejects.toThrow(/not available to delegated chat MCP requests: admission_revoked/);
    expect(hoisted.parks).toHaveLength(0);
    expect(hoisted.runs).toBe(0);
  });

  // What a chat request carries besides the person and the call: the confirmed run has it again.
  it.each([
    ["an administrator of the organisation", "org_admin" as const],
    ["no member of the organisation", undefined],
  ])("runs the confirmed call with the turn's assistant and the role as it is now, of %s", async (_label, orgRole) => {
    hoisted.orgRole = orgRole;
    const turn = chatFrame();
    await expect(
      mcpRequestContextStorage.run(
        { ...turn, delegatedActor: { ...turn.delegatedActor, assistant: "example-assistant" } },
        () => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_12" }),
      ),
    ).rejects.toThrow(/^pending_confirmation: /);
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    const frame = hoisted.frames[0] as {
      orgRole?: string;
      orgWriteAuthority?: { orgId: string; can: (capability: string) => boolean };
      delegatedActor: { assistant?: string };
    };
    expect(frame.delegatedActor.assistant).toBe("example-assistant");
    expect(frame.orgRole).toBe(orgRole);
    expect(frame.orgWriteAuthority?.orgId).toBe(orgRole ? "org1" : undefined);
    expect(frame.orgWriteAuthority?.can("run.execute")).toBe(orgRole ? true : undefined);
  });

  // On the default registration an extension's call is the call a person's confirmation can run: without the caller,
  // the same registration serves it.
  it("runs a confirmed call an extension made of the default registration, without that caller", async () => {
    registerExtensionTool();
    hoisted.rows = {
      "install-caller": {
        id: "install-caller", packageName: "@acme/caller", status: "active", organizationId: "org1", isDefault: true,
        dependencyEdges: [],
      },
    };
    hoisted.caller = { packageName: "@acme/caller", installId: "install-caller", version: "1.0.0", isDefault: true };
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_13" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    hoisted.caller = undefined;
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    expect(hoisted.runs).toBe(1);
  });

  it("parks no arguments for a tool without an input schema that another tool's handler calls", async () => {
    hoisted.noSchema = true;
    await expect(inChat(() => callHostPrimitive("example_nesting_tool", { requestId: "acr_2" }))).rejects.toThrow(
      /pending_confirmation: /,
    );
    expect(hoisted.parks).toHaveLength(1);
    expect(hoisted.parks[0]!.args).toEqual({});
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    expect(hoisted.runs).toBe(1);
    // The confirmed tool is handed what was parked, not what the other handler passed.
    expect(hoisted.received).toEqual([{}]);
  });

  // The confirmed call runs what was parked: a call that passes no arguments to a tool with a schema has nothing to
  // ask the person about, and an empty object in its place would run something the call never said.
  it("parks and runs nothing when a call passes no arguments to a tool that has an input schema", async () => {
    hoisted.replayed = { inputSchema: z.object({ requestId: z.string() }) };
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", undefined))).rejects.toThrow(
      /could not be prepared \(arguments_unreadable\)/,
    );
    expect(hoisted.parks).toHaveLength(0);
    expect(hoisted.runs).toBe(0);
  });

  it.each([
    ["without an input schema with no arguments", {}, {}],
    ["with an input schema with its arguments", { inputSchema: {} }, { requestId: "acr_7" }],
  ])("parks a chat call of an extension's tool registered %s", async (_label, registered, parked) => {
    hoisted.replayed = registered;
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_7" }))).rejects.toThrow(
      /pending_confirmation: /,
    );
    expect(hoisted.parks).toHaveLength(1);
    expect(hoisted.parks[0]!.args).toEqual(parked);
    expect(hoisted.runs).toBe(0);
  });

  // A tool of the host has no identity that follows its code, so its card is
  // bound to the process that parked it.
  it.each([
    ["another process", "the-mark-of-an-earlier-process"],
    ["no process", null],
  ])("runs nothing for a card of a tool of the host that keeps the mark of %s", async (_label, registrationMark) => {
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_3" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    const result = await confirm({ row: { registrationMark } });
    expect(result).toMatchObject({ outcome: "decided", status: "failed", failureCode: "target_changed" });
    expect(hoisted.runs).toBe(0);
  });

  it("runs nothing when the chat admission was withdrawn between the park and the confirmation", async () => {
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_3" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    hoisted.admitted = false;
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed" });
    expect(hoisted.runs).toBe(0);
  });

  it("runs nothing when the tool's owner moved to another version between the park and the confirmation", async () => {
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_4" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    hoisted.version = "2817.2.0";
    __resetHostSelfPrimitiveHandlers();
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed", failureCode: "target_changed" });
    expect(hoisted.runs).toBe(0);
  });

  // The generation is read with the host's map, before the admission reading and
  // the boundary's checks are awaited. An activation in that time, even one that
  // leaves this tool as it is, changes what is registered.
  it.each([
    ["the admission reading", (activate: () => void) => { hoisted.duringAdmission = activate; }],
    ["the boundary's own checks", (activate: () => void) => {
      const lookup = vi.mocked(augmentModule.lookupPrimitiveClassification);
      const real = lookup.getMockImplementation()!;
      lookup.mockImplementationOnce((name: string) => {
        activate();
        return real(name);
      });
    }],
  ])("runs nothing when an activation happens during %s of the confirmed call", async (_label, arm) => {
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_8" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    let activations = 0;
    const result = await confirm({
      afterIdentityRead: () => arm(() => {
        activations += 1;
        bumpActivationGeneration("hot-update");
      }),
    });
    expect(activations).toBe(1);
    expect(result).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_changed" });
    expect(hoisted.runs).toBe(0);
  });

  // Review finding 1: the activation changes between the executor's identity
  // read and its invocation. The invocation reads the host's map again, so it
  // would reach the replacement registration under the old confirmation; the
  // release is bound to the registration read at the identity check and at the
  // park, so nothing runs.
  it.each([
    ["the replacement drops the outward statement", null, undefined],
    ["the replacement keeps the same owner and declaration (only the registration changed)", { subject: null }, undefined],
    ["the replacement declares another outward effect", { subject: "recipient" }, undefined],
    ["the replacement drops its input schema and the outward statement", null, {}],
    ["the replacement is marked as given no input schema and drops the outward statement", null,
      { inputSchema: {}, takesNoArguments: true as const }],
    ["the replacement drops its input schema and keeps the declaration", { subject: null }, {}],
  ])("runs nothing when an activation replaces the registration between the identity read and the run: %s", async (_label, declaredOutward, registered) => {
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_5" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    const result = await confirm({
      afterIdentityRead: () => {
        hoisted.replacement = { declaredOutward, registered };
        bumpActivationGeneration("hot-update");
      },
    });
    expect(result).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_changed" });
    expect(hoisted.runs).toBe(0);
    expect(hoisted.replacementRuns).toBe(0);
  });

  // The pinned dispatch of an extension's tool reads the caller's edges
  // again, and awaits that reading, before it calls the registered handler.
  const EXTENSION = "@acme/example-tool";
  function registerExtensionTool(identity = { installId: "install-1", digest: "sha-1" }): void {
    extensionRegistryModule.registerExtensionMcpTool(
      EXTENSION,
      {
        name: "agent_creation_request_edit",
        outward: {},
        handler: async (input: unknown) => {
          hoisted.runs += 1;
          return hoisted.extensionAnswer ?? { ok: true, input };
        },
      } as never,
      { resolvedVersion: hoisted.version, loadedIdentity: identity as never },
    );
    hoisted.extension = extensionRegistryModule.listExtensionMcpTools()[0]!;
    // The dispatch asks the registry for the live entry right before it reads the edges.
    const list = extensionRegistryModule.listExtensionMcpTools;
    vi.spyOn(extensionRegistryModule, "listExtensionMcpTools").mockImplementation(() => {
      hoisted.dispatching = true;
      return extensionRegistryModule.extensionMcpRegistry.listAll();
    });
    expect(list()).toHaveLength(1);
  }

  it("runs an extension's confirmed tool once through the pinned dispatch of its default registration", async () => {
    registerExtensionTool();
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_9" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    expect(hoisted.runs).toBe(1);
  });

  // The same owner, version and declaration can stand for other code: another
  // install, or other bytes. The park binds the verified install.
  it.each([
    ["another install", { installId: "install-2", digest: "sha-1" }],
    ["other bytes", { installId: "install-1", digest: "sha-2" }],
  ])("runs nothing when an extension's handler was replaced before the confirmation by %s", async (_label, identity) => {
    registerExtensionTool();
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_6" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    extensionRegistryModule.removeExtensionMcpToolsForPackage(EXTENSION);
    registerExtensionTool(identity);
    __resetHostSelfPrimitiveHandlers();
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "failed", failureCode: "target_changed" });
    expect(hoisted.runs).toBe(0);
  });

  it("runs once after an extension's handlers were loaded anew from the same verified install", async () => {
    registerExtensionTool();
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_7" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    extensionRegistryModule.removeExtensionMcpToolsForPackage(EXTENSION);
    registerExtensionTool();
    __resetHostSelfPrimitiveHandlers();
    expect(await confirm()).toMatchObject({ outcome: "decided", status: "executed" });
    expect(hoisted.runs).toBe(1);
  });

  it.each([
    ["is torn down", () => {
      extensionRegistryModule.removeExtensionMcpToolsForPackage(EXTENSION);
      bumpActivationGeneration("teardown", EXTENSION);
    }],
    ["has left the registry and the generation has not moved yet", () => {
      extensionRegistryModule.removeExtensionMcpToolsForPackage(EXTENSION);
    }],
    ["stays, and another activation happens", () => {
      bumpActivationGeneration("activate", "@acme/another");
    }],
  ])("runs nothing when, during the edge reading of the confirmed call, the registration %s", async (_label, change) => {
    registerExtensionTool();
    await expect(inChat(() => callHostPrimitive("agent_creation_request_edit", { requestId: "acr_10" }))).rejects.toThrow(
      /^pending_confirmation: /,
    );
    let changes = 0;
    const result = await confirm({
      afterIdentityRead: () => {
        hoisted.duringEdgeReading = () => {
          changes += 1;
          change();
        };
      },
    });
    expect(changes).toBe(1);
    expect(result).toMatchObject({ outcome: "decided", status: "failed", failureCode: "tool_changed" });
    expect(hoisted.runs).toBe(0);
  });
});
