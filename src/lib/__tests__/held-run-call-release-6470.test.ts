/**
 * cinatra#6470: the release of one held call of an agent run.
 *
 * The real executor, the real door of the host's tools, the real `enforceMcpBoundary`, the real guarded outward run
 * action and the real single-use release run. Doubles: the map of the registered tools, the audit writer, the
 * classification reader, the run's bound policy, and the record of the held calls, which keeps one row and takes it
 * with the same condition as the store's SQL (the SQL itself: `run-held-call-release-6470.integration.test.ts`).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import { bumpActivationGeneration } from "@/lib/extension-activation-generation";
import { recordLoadedExtensionIdentity, retireLoadedExtensionIdentity } from "@/lib/extension-capabilities-registry";
import {
  __resetVersionKeyedServingForTests, beginVersionKeyedRegistration, resolveVersionKeyedMcpTool,
} from "@/lib/extension-version-keyed-serving";

const SEND = "example_mail_send";
const NEVER = "approvals_decide";

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    tools: new Map<string, unknown>(),
    sourceIsCurrent: true,
    onSourceRead: null as null | (() => unknown),
    onRunRead: null as null | (() => unknown),
    onBoundary: null as null | (() => unknown),
    /** The run is bound to one version of the extension. */
    pinned: false,
    onPinnedVersionRead: null as null | (() => unknown),
    /** The call's step is a model step inside an optional step. */
    insideOptionalStep: false,
    consumeDecision: vi.fn(),
  };
});
vi.mock("@/lib/mcp-server", () => ({ buildHostSelfPrimitiveHandlers: async () => new Map(h.tools) }));
vi.mock("@cinatra-ai/agents/store", () => ({
  readCurrentRunStepToolPolicy: async () => {
    await h.onSourceRead?.();
    if (!h.sourceIsCurrent) throw new h.RunStepToolPolicyRefusal("step_tool_run_source_inactive");
    return { source: "bound-source-under-test" };
  },
  readTrustedOptionalModelStep: () => h.insideOptionalStep,
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
  consumeRunActionDecision: (...args: unknown[]) => h.consumeDecision(...args),
}));

// The run is bound to no version of an extension, so the default one serves it, unless a test pins one.
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: async (id: string) => {
    await h.onRunRead?.();
    return { id, orgId: "org-1", templateId: "t-1", dependentInstallId: h.pinned ? "install-agent" : null };
  },
  readAgentTemplateById: async () => null,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (original) => ({
  ...(await original<object>()),
  readInstalledExtensionById: async (id: string) => {
    if (id === "install-agent") {
      return { id, status: "active", dependencyEdges: [{ packageName: "@example-org/mail", resolvedInstallId: "install-pinned" }] };
    }
    await h.onPinnedVersionRead?.();
    return { id, status: "active", isDefault: false, version: "1.0.0" };
  },
}));

import { __resetHostSelfPrimitiveHandlers, callHeldRunPrimitive, callHostPrimitive, readRunToolRegistration } from "@/lib/extension-self-mcp";
import { releaseRunToolCall, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";
import {
  computeArgsDigest, computeOutwardTargetFingerprint, computeRunToolFingerprint, runWithOutwardHoldRelease,
  takeOutwardHoldRelease, type ConnectorInstancePendingCallRecord,
} from "@/lib/connector-instance-pending-call-store";

const ARGS = { to: "a@example.com", body: "hi" };
const source = { contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64) };
const frame = (over: Partial<McpRequestContext> = {}): McpRequestContext =>
  ({ orgId: "org-1", userId: "user-1", runId: "run-1", verifiedStepId: "step-1", verifiedExecutedSource: source,
    orgWriteAuthority: { orgId: "org-1" }, ...over }) as McpRequestContext;

type Registration = { handler: (input: unknown) => Promise<unknown>; schema: unknown; markings: unknown; outward: unknown; version: string; owner: string };
const calls: Array<{ input: unknown; frame: McpRequestContext | undefined }> = [];
const registration = (over: Partial<Registration> = {}): Registration => ({
  handler: async (input) => {
    calls.push({ input, frame: mcpRequestContextStorage.getStore() });
    return { structuredContent: { sent: true, id: "m-1" } };
  },
  schema: z.object({ to: z.string(), body: z.string() }), markings: { destructiveHint: true }, outward: { subject: null },
  version: "1.0.0", owner: "@cinatra-ai/host", ...over,
});
/** Register the tool as the server does now. A new registration is a new capture, as after an install. */
function register(name: string, over: Partial<Registration> = {}) {
  const r = registration(over);
  h.tools.set(name, { handler: r.handler, inputSchema: r.schema, markings: r.markings,
    planned: { name, registeredName: name, order: 0, declaredClass: undefined, declarationMalformed: false,
      declaredOutward: r.outward, ownerPackage: r.owner, resolvedVersion: r.version, capabilityKey: null,
      dispatchTarget: { kind: "host", packageName: r.owner, version: r.version, name },
      identityFailure: null, reserved: false } });
  __resetHostSelfPrimitiveHandlers();
}

/** Register the tool as an extension's: `handler` is the extension's own, which the authorized dispatch runs. */
function registerExtensionTool(answer: unknown, loaded = true, outward: unknown = { subject: null }) {
  const loadedIdentity = loaded
    ? recordLoadedExtensionIdentity({ packageName: "@example-org/mail", version: "1.0.0", installId: "install-1", digest: "d-1" }) : null;
  const tool = { name: SEND, packageName: "@example-org/mail", resolvedVersion: "1.0.0", loadedIdentity, handler: async (input: unknown) => {
    calls.push({ input, frame: mcpRequestContextStorage.getStore() });
    return answer;
  } };
  register(SEND, { outward });
  const entry = h.tools.get(SEND) as { planned: Record<string, unknown> };
  h.tools.set(SEND, { ...entry, planned: { ...entry.planned, ownerPackage: tool.packageName,
    dispatchTarget: { kind: "extension-default", packageName: tool.packageName, version: "1.0.0", name: SEND, registration: tool, loadedIdentity } } });
  __resetHostSelfPrimitiveHandlers();
  const listed = [tool];
  vi.spyOn(extensionRegistryModule, "listExtensionMcpTools").mockImplementation(() => listed as never);
  return listed;
}

/** Register the tool as an extension's in the version the run is bound to. The default registration is not there. */
function registerPinnedExtensionTool(answer: unknown) {
  const listed = registerExtensionTool(answer);
  const [tool] = listed.splice(0);
  h.pinned = true;
  const sink = beginVersionKeyedRegistration("@example-org/mail", "1.0.0");
  sink.retainMcpTool(tool as never);
  sink.commit();
  const kept = resolveVersionKeyedMcpTool("@example-org/mail", "1.0.0", SEND);
  if (kept.kind === "refuse") throw new Error(kept.message);
  const entry = h.tools.get(SEND) as { planned: { dispatchTarget: object } };
  h.tools.set(SEND, { ...entry, planned: { ...entry.planned,
    dispatchTarget: { ...entry.planned.dispatchTarget, kind: "extension-versioned", registration: kept.value } } });
  __resetHostSelfPrimitiveHandlers();
}

const delegatedFrame = async () => frame({ delegatedActor: { delegation: "agent_run", runId: "run-1" } as never });
/** With `delegatedFrame`, the run is read once more after the boundary: at the last lookup of the version, right before
 * the extension's handler. `then` runs at that lookup. */
function atTheLastLookup(then: () => unknown) {
  h.onBoundary = () => { h.onRunRead = then; };
}
/** Another extension is loaded, updated or removed. */
const loadAnother = () => { bumpActivationGeneration("activate", "@example-org/other"); };

let row: ConnectorInstancePendingCallRecord;
/** Leave a call waiting, bound to the registration as it is now. */
async function hold(name = SEND, over: Partial<ConnectorInstancePendingCallRecord> = {}) {
  const now = (await mcpRequestContextStorage.run(frame(), () => readRunToolRegistration(name)))!;
  const { kind, packageName, version } = now.owner;
  row = { id: "cipc_1", callKind: "tool", connectorKey: packageName, instanceId: `tool:${version}`, serverId: "run:v",
    toolName: name, args: { ...ARGS }, argsHash: computeArgsDigest(ARGS).hash, argsBytes: 10, argsPreview: "{}",
    toolFingerprint: computeRunToolFingerprint({ name, ...now }),
    targetFingerprint: computeOutwardTargetFingerprint({ kind, packageName, version, name }),
    derivedClass: "outward", surface: "agent_run", userId: "user-1", orgId: "org-1", primitiveName: name, intent: null,
    causation: null, context: null, status: "pending", failureCode: null, resultSummary: null, decidedBy: null,
    decidedAt: null, consumedAt: null, executingDeadline: null, executedAt: null, expiresAt: null,
    createdAt: "2026-12-29T10:00:00.000Z", updatedAt: "2026-12-29T10:00:00.000Z",
    run: { orgId: "org-1", runId: "run-1", generation: 0, attemptId: "attempt-1", stepId: "step-1", stepCallId: "visit-1" },
    ...over };
}

const audit = vi.fn<NonNullable<PendingCallExecutorDeps["audit"]>>(async () => {});
const store = {
  readPendingCall: async (id: string, _deps: unknown, of: { runId?: string } = {}) =>
    row.id === id && row.run?.runId === of.runId ? { ...row } : null,
  consumePendingCall: async (id: string, by: { decidedBy: string; runId?: string }) => {
    if (row.id !== id || row.run?.runId !== by.runId || row.status !== "pending") return null;
    row = { ...row, status: "executing", decidedBy: by.decidedBy };
    return { ...row };
  },
  recordOutcome: async (_id: string, end: { status: "executed" | "failed"; failureCode?: string | null; resultSummary?: unknown }) => {
    const late = row.status === "failed" && row.failureCode === "execution_interrupted";
    if (row.status !== "executing" && !late) return null;
    row = { ...row, status: end.status, failureCode: end.failureCode ?? null, resultSummary: end.resultSummary ?? null, args: null };
    return { record: { ...row }, lateUpgrade: late };
  },
};
const release = (over: Partial<PendingCallExecutorDeps> = {}, input: Partial<Parameters<typeof releaseRunToolCall>[0]> = {}) =>
  releaseRunToolCall({ pendingCallId: "cipc_1", runId: "run-1", orgId: "org-1", decidedBy: "person-1", ...input },
    { ...store, audit, callHeldRunPrimitive, buildRunFrame: async () => frame(), ...over } as PendingCallExecutorDeps);

beforeEach(async () => {
  calls.length = 0;
  h.tools.clear();
  h.sourceIsCurrent = true;
  h.onSourceRead = null;
  h.onRunRead = null;
  h.onBoundary = null;
  h.pinned = false;
  h.onPinnedVersionRead = null;
  __resetVersionKeyedServingForTests();
  h.insideOptionalStep = false;
  audit.mockClear();
  h.consumeDecision.mockReset().mockRejectedValue(new h.RunStepToolPolicyRefusal("action_person_decision_missing"));
  const realLookup = augmentModule.lookupPrimitiveClassification;
  vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
  vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) => {
    h.onBoundary?.();
    return name === SEND || name === NEVER ? { resourceType: "agent_run", action: "execute", status: "enforced" } : realLookup(name);
  });
  vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  register(SEND);
  await hold();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const LIMIT_MS = 120_000;
/** The clock stands still until the test moves it, up to the end of the test. */
const stopTheClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
/** The time limit passes when the test says so: `reached` is the point the release has to be at by then. Until the last
 *  millisecond the release has not answered. */
async function whenTheLimitPasses<T>(start: () => Promise<T>, reached: Promise<void>): Promise<T> {
  stopTheClock();
  let answered = false;
  const outcome = start().then((value) => ({ value }), (err: unknown) => ({ err })).finally(() => { answered = true; });
  await reached;
  vi.advanceTimersByTime(LIMIT_MS - 1);
  await new Promise((resolve) => setImmediate(resolve)); // whatever can go on without the clock does it now
  expect(answered).toBe(false);
  vi.advanceTimersByTime(1);
  const settled = await outcome;
  if ("err" in settled) throw settled.err;
  return settled.value;
}
afterAll(() => {
  __resetHostSelfPrimitiveHandlers();
  vi.doUnmock("@/lib/mcp-server");
  vi.doUnmock("@cinatra-ai/agents/store");
  vi.resetModules();
});

describe("a held call of a run that a person confirmed", () => {
  it("reaches the tool once, with the held arguments and in the run's own frame, and its answer comes back", async () => {
    expect(await release()).toEqual({ outcome: "executed", result: { sent: true, id: "m-1" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual(ARGS);
    expect(calls[0]!.frame).toMatchObject({ runId: "run-1", userId: "user-1", orgId: "org-1", verifiedStepId: "step-1" });
    expect(row).toMatchObject({ status: "executed", decidedBy: "person-1", args: null });
  });

  it("uses up no recorded decision, and the boundary writes which held call it let through", async () => {
    await release();
    expect(h.consumeDecision).not.toHaveBeenCalled();
    expect(vi.mocked(auditModule.logAuditEvent).mock.calls.map(([e]) => e.metadata)).toContainEqual(
      expect.objectContaining({ via: "held_call_release", pendingCallId: "cipc_1" }));
    expect(audit.mock.calls.map(([e]) => e.operation)).toEqual(["pending_call_confirmed", "pending_call_executed"]);
  });

  it("is not released a second time", async () => {
    await release();
    expect(await release()).toEqual({ outcome: "already_decided", status: "executed", failureCode: null });
    expect(calls).toHaveLength(1);
  });

  it("runs once when it is released twice at the same time", async () => {
    const both = await Promise.all([release(), release()]);
    expect(both.map((r) => r.outcome).sort()).toEqual(["already_decided", "executed"]);
    expect(calls).toHaveLength(1);
  });

  it("lets no second call through, also not the same one made by the tool itself", async () => {
    let second: unknown;
    register(SEND, { handler: async (input) => {
      calls.push({ input, frame: undefined });
      if (calls.length === 1) second = await callHostPrimitive(SEND, input).catch((e: Error) => e.message);
      return { structuredContent: { sent: true } };
    } });
    expect((await release()).outcome).toBe("executed");
    expect(second).toContain("outward_effect_requires_recorded_decision");
    expect(calls).toHaveLength(1);
  });
});

describe("a held call of an extension's tool", () => {
  it("reaches the extension's handler once, and its answer comes back", async () => {
    registerExtensionTool({ sent: true });
    await hold();
    expect(row.targetFingerprint).toBe(computeOutwardTargetFingerprint({ kind: "extension-default", packageName: "@example-org/mail", version: "1.0.0", name: SEND }));
    expect(await release()).toEqual({ outcome: "executed", result: { sent: true } });
    expect(calls).toMatchObject([{ input: ARGS, frame: { runId: "run-1" } }]);
  });

  it.each<[string, unknown, string]>([
    ["with words", { isError: true, content: [{ type: "text", text: "no such address" }] }, "no such address"],
    ["without words", { isError: true, content: [] }, '{"isError":true,"content":[]}'],
    ["with values only", { isError: true, content: [], structuredContent: { reason: 7 } }, '{"isError":true,"content":[],"structuredContent":{"reason":7}}'],
  ])("that answers with an error %s has failed", async (_name, answer, message) => {
    registerExtensionTool(answer);
    await hold();
    expect(await release()).toMatchObject({ outcome: "failed", failureCode: "error", refused: false, error: { message } });
    expect(row).toMatchObject({ status: "failed", failureCode: "error" });
  });

  it("is refused when the extension's loaded files are not proven", async () => {
    registerExtensionTool({ sent: true }, false);
    await hold();
    expect(await release()).toEqual({ outcome: "failed", failureCode: "action_loaded_identity_missing_or_stale", refused: true });
    expect(calls).toEqual([]);
  });

  it.each<[string, boolean, object]>([
    ["is refused without a", false, { outcome: "failed", failureCode: "action_loaded_identity_missing_or_stale", refused: true }],
    ["runs with the", true, { outcome: "executed", result: { sent: true } }],
  ])("that does not say it acts outward %s proof of its loaded files", async (_name, loaded, outcome) => {
    registerExtensionTool({ sent: true }, loaded, null);
    await hold();
    expect(await release()).toEqual(outcome);
    expect(calls).toHaveLength(loaded ? 1 : 0);
  });

  it("does not run when the extension is taken away during the last lookup before its handler", async () => {
    const listed = registerExtensionTool({ sent: true });
    await hold();
    atTheLastLookup(() => { listed.length = 0; });
    expect(await release({ buildRunFrame: delegatedFrame })).toEqual({ outcome: "failed", failureCode: "tool_not_found", refused: true });
    expect(calls).toEqual([]);
  });

  it.each<[string, (retire: () => void) => void]>([
    ["while the boundary decides", (retire) => { h.onBoundary = retire; }],
    ["during the last lookup before its handler", atTheLastLookup],
  ])("does not run when its loaded files are no longer the current ones, although it is still listed: %s", async (_name, when) => {
    const listed = registerExtensionTool({ sent: true });
    await hold();
    const retired = vi.fn(() => retireLoadedExtensionIdentity("@example-org/mail", "1.0.0"));
    when(retired);
    expect(await release({ buildRunFrame: delegatedFrame })).toEqual({ outcome: "failed", failureCode: "action_loaded_identity_stale", refused: true });
    expect(retired).toHaveBeenCalled();
    expect(listed).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it("reaches the handler of the version that the run is bound to", async () => {
    registerPinnedExtensionTool({ sent: true });
    await hold();
    expect(row.targetFingerprint).toBe(computeOutwardTargetFingerprint({ kind: "extension-versioned", packageName: "@example-org/mail", version: "1.0.0", name: SEND }));
    expect(await release({ buildRunFrame: delegatedFrame })).toEqual({ outcome: "executed", result: { sent: true } });
    expect(calls).toMatchObject([{ input: ARGS, frame: { runId: "run-1" } }]);
  });

  it.each<[string, () => unknown, string]>([
    ["its loaded files stop being the current ones", () => retireLoadedExtensionIdentity("@example-org/mail", "1.0.0"), "action_loaded_identity_stale"],
    ["the time limit passes", () => { vi.spyOn(performance, "now").mockReturnValue(performance.now() + LIMIT_MS); }, "execution_not_started"],
  ])("does not run in the version that the run is bound to, when %s during the last lookup before its handler", async (_name, change, failureCode) => {
    registerPinnedExtensionTool({ sent: true });
    await hold();
    const changed = vi.fn(change);
    // The first reading of the registration reads the version too; only what is read after the boundary is the last lookup.
    h.onBoundary = () => { h.onPinnedVersionRead = changed; };
    expect(await release({ buildRunFrame: delegatedFrame })).toEqual({ outcome: "failed", failureCode, refused: true });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it("does not run when the extension is taken away right before", async () => {
    const listed = registerExtensionTool({ sent: true });
    await hold();
    h.onSourceRead = () => { listed.length = 0; };
    expect(await release()).toMatchObject({ outcome: "failed", refused: true });
    expect(calls).toEqual([]);
  });
});

// cinatra#6477: what the server lets through to the tool is exactly what was held. The run of these cases holds no
// recorded decision, so only the release of the held call can let the call through.
describe("an argument that changes after a held call was confirmed", () => {
  type Args = Record<string, unknown>;
  type Change = (args: Args) => void;
  const recipient: Change = (args) => { args.to = "b@example.com"; };
  const audited = () => vi.mocked(auditModule.logAuditEvent).mock.calls.map(([e]) => e.metadata as { via?: string; reason?: string });

  /** The executor hands the server's door another object: the held call with the change. */
  const handedOver = (change: Change): Partial<PendingCallExecutorDeps> => ({
    callHeldRunPrimitive: (name, args, asks) => {
      const sent = { ...args };
      change(sent);
      return callHeldRunPrimitive(name, sent, asks);
    },
  });
  /** The very object of the confirmed call changes inside the door, before the server copies it. */
  const inPlace = (change: Change): Partial<PendingCallExecutorDeps> => ({
    callHeldRunPrimitive: (name, args, asks) => callHeldRunPrimitive(name, args, {
      ...asks, changedSinceHold: (current) => { change(args); return asks.changedSinceHold(current); },
    }),
  });

  const hostTool = (): Partial<PendingCallExecutorDeps> => ({});
  const extensionTool = () => { registerExtensionTool({ sent: true }); return {}; };
  const boundVersion = () => { registerPinnedExtensionTool({ sent: true }); return { buildRunFrame: delegatedFrame }; };

  it.each<[string, () => Partial<PendingCallExecutorDeps>, typeof handedOver, Change]>([
    ["another recipient", hostTool, handedOver, recipient],
    ["another body", hostTool, handedOver, (args) => { args.body = "bye"; }],
    ["one argument more", hostTool, handedOver, (args) => { args.cc = "b@example.com"; }],
    ["one argument less", hostTool, handedOver, (args) => { delete args.body; }],
    ["another recipient, written into the confirmed object", hostTool, inPlace, recipient],
    ["another recipient, for an extension's tool", extensionTool, handedOver, recipient],
    ["another recipient, for the version that the run is bound to", boundVersion, handedOver, recipient],
  ])("is refused before the tool starts, and the unchanged call is released: %s", async (_name, registerTool, road, change) => {
    const over = registerTool();
    await hold();
    const changed = vi.fn(change);
    expect(await release({ ...over, ...road(changed) })).toEqual({ outcome: "failed", failureCode: "action_person_decision_missing", refused: true });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(audited().map((m) => m.reason)).toContain("outward_effect_requires_recorded_decision:action_person_decision_missing");

    await hold();
    expect((await release(over)).outcome).toBe("executed");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual(ARGS);
  });

  it.each<[string, () => (change: () => void) => Partial<PendingCallExecutorDeps>]>([
    ["a tool of the host, while the run is read again", () => (change) => {
      let read = 0;
      return { buildRunFrame: async () => { if (++read === 2) change(); return frame(); } };
    }],
    ["an extension's tool, at the last lookup before its handler", () => {
      registerExtensionTool({ sent: true });
      return (change) => { atTheLastLookup(change); return { buildRunFrame: delegatedFrame }; };
    }],
  ])("does not reach the tool when it changes after the server let the call through: %s", async (_name, registerTool) => {
    const after = registerTool();
    await hold();
    const confirmed = row.args!;
    let letThrough: boolean | undefined;
    const over = after(() => {
      letThrough = audited().some((m) => m.via === "held_call_release");
      recipient(confirmed);
    });
    expect((await release(over)).outcome).toBe("executed");
    expect(letThrough).toBe(true);
    expect(confirmed.to).toBe("b@example.com");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toEqual(ARGS);
  });
});

describe("a held call whose tool changed after the hold is refused", () => {
  it.each<[string, Partial<Registration>, string]>([
    ["another input schema", { schema: z.object({ to: z.string(), body: z.string(), cc: z.string().optional() }) }, "tool_changed"],
    ["no input schema", { schema: undefined }, "tool_changed"],
    ["other markings", { markings: { destructiveHint: false } }, "tool_changed"],
    ["another outward statement", { outward: { subject: { artifactId: "to", representationRevisionId: "body" } } }, "tool_changed"],
    ["no outward statement", { outward: null }, "tool_changed"],
    ["another version", { version: "1.0.1" }, "target_changed"],
    ["another owner", { owner: "@example-org/other" }, "target_changed"],
  ])("%s", async (_name, changed, failureCode) => {
    register(SEND, changed);
    expect(await release()).toEqual({ outcome: "failed", failureCode, refused: true });
    expect(calls).toEqual([]);
    expect(row).toMatchObject({ status: "failed", failureCode });
    register(SEND);
    expect((await release()).outcome).toBe("already_decided");
    expect(calls).toEqual([]);
  });

  it.each<[string, () => Partial<PendingCallExecutorDeps> | void]>([
    ["at the other checks", () => { h.onSourceRead = loadAnother; }],
    ["when the frame is read again", () => {
      let read = 0;
      return { buildRunFrame: async () => { if (++read === 2) loadAnother(); return frame(); } };
    }],
  ])("a tool of the host, when the loaded extensions change %s: its registration may be another one", async (_name, change) => {
    const over = change() ?? {};
    expect(await release(over)).toEqual({ outcome: "failed", failureCode: "tool_changed", refused: true });
    expect(calls).toEqual([]);
  });

  it("not a tool of an extension that is still served, when another extension changes", async () => {
    registerExtensionTool({ sent: true });
    await hold();
    h.onSourceRead = loadAnother;
    expect((await release()).outcome).toBe("executed");
  });

  it("also when the tool is gone", async () => {
    h.tools.clear();
    __resetHostSelfPrimitiveHandlers();
    expect(await release()).toEqual({ outcome: "failed", failureCode: "tool_not_found", refused: true });
  });
});

const IN_PROJECT = (id: string): Partial<McpRequestContext> => ({ oboCeiling: [{ tier: "organization", id: "org-1" }, { tier: "project", id }] });

describe("a call that may not be released now", () => {
  it.each<[string, Partial<ConnectorInstancePendingCallRecord>, Partial<Parameters<typeof releaseRunToolCall>[0]>]>([
    ["of another run", {}, { runId: "run-2" }],
    ["of another organization", {}, { orgId: "org-2" }],
    ["that is no call of a tool", { callKind: "connector_instance" }, {}],
    ["of another surface", { surface: "chat" }, {}],
  ])("stays as it is: one %s", async (_name, over, input) => {
    await hold(SEND, over);
    expect(await release({}, input)).toEqual({ outcome: "not_released", reason: "not_found" });
    expect(row.status).toBe("pending");
    expect(calls).toEqual([]);
  });

  it("goes on waiting while its run is not running, and can be released after it", async () => {
    expect(await release({ buildRunFrame: async () => null })).toEqual({ outcome: "not_released", reason: "run_not_running" });
    expect(row.status).toBe("pending");
    expect((await release()).outcome).toBe("executed");
  });

  it.each<[string, McpRequestContext | null]>([
    ["the run or the person's place in the organization ended", null],
    ["the person has another role in the organization", frame({ orgRole: "member" })],
    ["the person has another role on the instance", frame({ platformRole: "platform_admin" })],
    ["the run has another project as its scope", frame(IN_PROJECT("p-2"))],
    ["the run has a wider scope", frame({ ...IN_PROJECT("p-1"), oboCeiling: [{ tier: "organization", id: "org-1" }] })],
  ])("is refused when %s before the tool starts", async (_name, second) => {
    const first = frame(second?.oboCeiling ? IN_PROJECT("p-1") : {});
    const buildRunFrame = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect(await release({ buildRunFrame })).toEqual({ outcome: "failed", failureCode: "run_frame_changed", refused: true });
    expect(row).toMatchObject({ status: "failed", failureCode: "run_frame_changed" });
    expect(calls).toEqual([]);
  });

  it("runs when the scope of the run is still the same", async () => {
    expect((await release({ buildRunFrame: async () => frame(IN_PROJECT("p-1")) })).outcome).toBe("executed");
  });

  it("is refused when the run changes while the boundary decides", async () => {
    let now: McpRequestContext | null = frame();
    h.onBoundary = () => { now = null; };
    expect(await release({ buildRunFrame: async () => now })).toEqual({ outcome: "failed", failureCode: "run_frame_changed", refused: true });
    expect(calls).toEqual([]);
  });

  it("is refused when the frame cannot be read again", async () => {
    const buildRunFrame = vi.fn().mockResolvedValueOnce(frame()).mockRejectedValueOnce(new Error("database down"));
    expect(await release({ buildRunFrame })).toEqual({ outcome: "failed", failureCode: "action_admission_unavailable", refused: true });
    expect(row.status).toBe("failed");
    expect(calls).toEqual([]);
  });

  it("runs with the write authority made after the call was taken", async () => {
    const [before, after] = [{ orgId: "org-1", made: 1 }, { orgId: "org-1", made: 2 }] as never[];
    const buildRunFrame = vi.fn().mockResolvedValueOnce(frame({ orgWriteAuthority: before })).mockResolvedValueOnce(frame({ orgWriteAuthority: after }));
    expect((await release({ buildRunFrame })).outcome).toBe("executed");
    expect(calls[0]!.frame!.orgWriteAuthority).toBe(after);
  });

  it("goes on waiting when no door to the tools was passed in", async () => {
    expect(await release({ callHeldRunPrimitive: undefined })).toEqual({ outcome: "not_released", reason: "tool_executor_unavailable" });
    expect(row.status).toBe("pending");
  });
});

describe("the checks of every other call of a run hold for a released one", () => {
  const refused = async (code: string) => {
    const got = await release();
    expect(got).toMatchObject({ outcome: "failed", refused: true, failureCode: code });
    expect(calls).toEqual([]);
  };

  it("the source of the call is no longer current", async () => {
    h.sourceIsCurrent = false;
    await refused("action_executed_source_missing_or_stale");
  });

  it("the step is inside an optional step, which may only read", async () => {
    h.insideOptionalStep = true;
    await refused("optional_step_only_reads");
  });

  it("a tool that is never admitted on a run", async () => {
    register(NEVER);
    await hold(NEVER);
    await refused("tool_not_authorized");
  });

  it("the run has no right to write", async () => {
    expect(await release({ buildRunFrame: async () => frame({ orgWriteAuthority: undefined }) }))
      .toMatchObject({ outcome: "failed", refused: true, failureCode: "action_write_authority_missing" });
    expect(calls).toEqual([]);
  });

  // Whether the person is a member is read with the frame (`run-held-call-frame-6470.test.ts`).
  it.each<[string, Partial<McpRequestContext>, string]>([
    ["person", { userId: undefined }, "tool_not_authorized"],
    ["organization", { orgId: undefined }, "action_executed_source_missing_or_stale"],
  ])("the frame names no %s", async (_name, over, code) => {
    expect(await release({ buildRunFrame: async () => frame(over) })).toMatchObject({ outcome: "failed", refused: true, failureCode: code });
    expect(calls).toEqual([]);
  });
});

describe("a released call that does not end well is used up", () => {
  it("the tool throws", async () => {
    register(SEND, { handler: async () => { throw new Error("mail server down"); } });
    expect(await release()).toMatchObject({ outcome: "failed", failureCode: "error", refused: false, error: { message: "mail server down" } });
    expect((await release()).outcome).toBe("already_decided");
  });

  it("the tool answers with an error", async () => {
    register(SEND, { handler: async () => ({ isError: true, content: [{ type: "text", text: "no such address" }] }) });
    expect(await release()).toMatchObject({ outcome: "failed", failureCode: "error", refused: false, error: { message: "no such address" } });
    expect(row.status).toBe("failed");
  });

  it("the tool answers after the time limit: the late answer is written, and it is not run again", async () => {
    let answer!: (value: unknown) => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    register(SEND, { handler: (input) => {
      calls.push({ input, frame: undefined });
      started();
      return new Promise((resolve) => { answer = resolve; });
    } });
    expect(await whenTheLimitPasses(() => release(), running)).toEqual({ outcome: "failed", failureCode: "execution_interrupted", refused: false });
    expect(row).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
    answer({ structuredContent: { sent: true } });
    await vi.waitFor(() => expect(row).toMatchObject({ status: "executed", failureCode: null }));
    expect((await release()).outcome).toBe("already_decided");
    expect(calls).toHaveLength(1);
  });

  const atItsChecks = (stalled: () => unknown) => { h.onSourceRead = stalled; };
  it.each<[string, boolean, (stalled: () => Promise<void>) => Partial<PendingCallExecutorDeps> | void]>([
    ["a tool of the host, held up at its checks", false, atItsChecks],
    ["an extension's tool, held up at its checks", true, atItsChecks],
    ["the frame, held up when it is read again", false, (stalled) => {
      let read = 0;
      return { buildRunFrame: async () => { if (++read === 2) await stalled(); return frame(); } };
    }],
    ["an extension's tool, held up at the last lookup before its handler", true, (stalled) => {
      atTheLastLookup(stalled);
      return { buildRunFrame: delegatedFrame };
    }],
  ])("the time limit passes before the tool started: it does not start afterwards (%s)", async (_name, ofExtension, holdUp) => {
    if (ofExtension) { registerExtensionTool({ sent: true }); await hold(); }
    let goOn!: () => void;
    let heldUp!: () => void;
    const waiting = new Promise<void>((resolve) => { heldUp = resolve; });
    const stalled = vi.fn(() => new Promise<void>((resolve) => { goOn = resolve; heldUp(); }));
    const over = holdUp(stalled) ?? {};
    expect(await whenTheLimitPasses(() => release(over), waiting)).toEqual({ outcome: "failed", failureCode: "execution_interrupted", refused: false });
    expect(stalled).toHaveBeenCalledTimes(1);
    goOn();
    await vi.waitFor(() => expect(row).toMatchObject({ status: "failed", failureCode: "execution_not_started" }));
    expect(calls).toEqual([]);
    expect((await release()).outcome).toBe("already_decided");
  });

  const slow = <A extends unknown[], R>(ms: number, then: (...asked: A) => R) => {
    let first = true;
    return (...asked: A) => {
      if (first) vi.advanceTimersByTime(ms);
      first = false;
      return then(...asked);
    };
  };
  it.each(([
    ["reading the call", (ms) => ({ readPendingCall: slow(ms, store.readPendingCall) })],
    ["reading its run", (ms) => ({ buildRunFrame: slow(ms, async () => frame()) })],
    ["taking the call", (ms) => ({ consumePendingCall: slow(ms, store.consumePendingCall) })],
  ] as Array<[string, (ms: number) => object]>).flatMap(([what, over]): Array<[string, (ms: number) => object, number, string]> => [
    [`${what} took all of it: the tool does not start`, over, LIMIT_MS, "no_answer"],
    [`${what} took not all of it: the tool runs`, over, LIMIT_MS - 1, "executed"],
  ]))("the time limit counts from the start of the release: %s", async (_name, over, ms, outcome) => {
    stopTheClock();
    expect((await release(over(ms) as never)).outcome).toBe(outcome);
    expect(calls).toHaveLength(outcome === "executed" ? 1 : 0);
  });

  it("the preparation keeps the process busy past the limit: a call that was not taken goes on waiting", async () => {
    stopTheClock();
    const start = performance.now();
    expect(await release({ buildRunFrame: async () => {
      vi.spyOn(performance, "now").mockReturnValue(start + 2 * LIMIT_MS);
      return frame();
    } })).toEqual({ outcome: "no_answer" });
    expect([row.status, calls]).toEqual(["pending", []]);
  });

  // No timer runs here: the clock passes the limit inside one step, and the preparation ends right after it.
  it.each<[string, (busy: () => void) => Partial<PendingCallExecutorDeps>, object, string?]>([
    ["the call is not found", (busy) => ({ readPendingCall: async () => { busy(); return null; } }), { status: "pending" }],
    ["the call cannot be read", (busy) => ({ readPendingCall: async () => { busy(); throw new Error("database down"); } }), { status: "pending" }, "database down"],
    ["it was decided before", (busy) => ({ readPendingCall: async () => { row.status = "executed"; busy(); return row; } }), { status: "executed" }],
    ["its run is not running", (busy) => ({ buildRunFrame: async () => { busy(); return null; } }), { status: "pending" }],
    ["somebody else decided it", (busy) => ({ consumePendingCall: async () => { row.status = "executed"; busy(); return null; } }), { status: "executed" }],
    ["the release cannot be written to the audit log", (busy) => ({ audit: async (event) => {
      if (event.operation === "pending_call_confirmed") { busy(); throw new Error("audit log down"); } } }), { status: "failed", failureCode: "error" }],
    ["it has no arguments", (busy) => ({ consumePendingCall: async (...asked) => {
      const taken = await store.consumePendingCall(...asked as Parameters<typeof store.consumePendingCall>); busy(); return taken && { ...taken, args: null }; } }),
      { status: "failed", failureCode: "args_missing" }],
    ["the call was taken", (busy) => ({ consumePendingCall: async (...asked) => {
      const taken = await store.consumePendingCall(...asked as Parameters<typeof store.consumePendingCall>); busy(); return taken; } }),
      { status: "failed", failureCode: "execution_not_started" }],
  ])("a step of the preparation keeps the process busy past the limit, and %s: the caller hears no answer, and the tool never starts", async (_name, over, afterwards, logs) => {
    const start = performance.now();
    const busy = vi.fn(() => { vi.spyOn(performance, "now").mockReturnValue(start + 2 * LIMIT_MS); });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const buildRunFrame = vi.fn(async () => frame());
    const call = vi.fn();
    const recordOutcome = vi.fn(store.recordOutcome);
    expect(await release({ buildRunFrame, callHeldRunPrimitive: call, recordOutcome, ...over(busy) })).toEqual({ outcome: "no_answer" });
    expect(busy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(row).toMatchObject(afterwards));
    // Neither the admission nor the second look at the run began: a stall there would have been the next answer.
    expect(call).not.toHaveBeenCalled();
    expect(buildRunFrame.mock.calls.length).toBeLessThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 20)); // whatever the release still does, it does it now
    expect(recordOutcome).toHaveBeenCalledTimes((afterwards as { status: string }).status === "failed" ? 1 : 0);
    expect(logged.mock.calls.map(([, err]) => (err as Error).message)).toEqual(logs ? [logs] : []);
  });

  it("the timer fires while the clock still stands before the limit: the caller hears no answer, and waits no longer", async () => {
    const start = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(start);
    const call = vi.fn();
    expect(await release({ executeTimeoutMs: 20, readPendingCall: () => new Promise<never>(() => {}), callHeldRunPrimitive: call })).toEqual({ outcome: "no_answer" });
    expect(call).not.toHaveBeenCalled();
  });

  // `stall` is where the release hangs, before or after the store or the audit log did its part. The last column: the call
  // when the step that hung went on.
  const WAITS = { status: "pending", failureCode: null };
  const NOT_STARTED = { status: "failed", failureCode: "execution_not_started" };
  it.each<[string, (stall: () => Promise<void>) => Partial<PendingCallExecutorDeps>, object]>([
    ["the call is being read", (stall) => ({ readPendingCall: async (...asked) => { await stall(); return store.readPendingCall(...asked as Parameters<typeof store.readPendingCall>); } }), WAITS],
    ["its run is being read", (stall) => ({ buildRunFrame: async () => { await stall(); return frame(); } }), WAITS],
    ["the call is about to be taken", (stall) => ({ consumePendingCall: async (...asked) => {
      await stall(); return store.consumePendingCall(...asked as Parameters<typeof store.consumePendingCall>); } }), NOT_STARTED],
    ["the call is taken, and the answer to that hangs", (stall) => ({ consumePendingCall: async (...asked) => {
      const taken = await store.consumePendingCall(...asked as Parameters<typeof store.consumePendingCall>); await stall(); return taken; } }), NOT_STARTED],
    ["the release is being written to the audit log", (stall) => ({ audit: async (event) => { if (event.operation === "pending_call_confirmed") await stall(); } }), NOT_STARTED],
  ])("the time limit passes while %s: the caller hears it, and the tool never starts", async (_name, holdUp, afterwards) => {
    let goOn!: () => void;
    let heldUp!: () => void;
    const waiting = new Promise<void>((resolve) => { heldUp = resolve; });
    let wentOn!: Promise<void>;
    const stall = vi.fn(() => (wentOn = new Promise<void>((resolve) => { goOn = resolve; heldUp(); })));
    expect(await whenTheLimitPasses(() => release(holdUp(stall)), waiting)).toEqual({ outcome: "no_answer" });
    goOn();
    await wentOn;
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 20)); // whatever the release still does, it does it now
    expect(row).toMatchObject(afterwards);
    expect(calls).toEqual([]);
    expect(stall).toHaveBeenCalledTimes(1);
    expect((await release()).outcome).toBe(afterwards === WAITS ? "executed" : "already_decided");
  });

  it("the read of the call fails after the time limit passed in it: that is logged, and the call goes on waiting", async () => {
    let fail!: (err: Error) => void;
    let heldUp!: () => void;
    const waiting = new Promise<void>((resolve) => { heldUp = resolve; });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const over = { readPendingCall: () => new Promise<never>((_resolve, reject) => { fail = reject; heldUp(); }) };
    expect(await whenTheLimitPasses(() => release(over), waiting)).toEqual({ outcome: "no_answer" });
    expect(logged).not.toHaveBeenCalled();
    const down = new Error("database down");
    fail(down);
    await vi.waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith(expect.any(String), down));
    expect(row.status).toBe("pending");
  });

  it("leaves no timer behind when the run is gone, when the call cannot be read, and when the tool answered", async () => {
    stopTheClock();
    await release({ buildRunFrame: async () => null });
    await expect(release({ readPendingCall: async () => { throw new Error("database down"); } })).rejects.toThrow("database down");
    await release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<[string, number, () => unknown, object, object]>([
    ["then answers", LIMIT_MS, () => ({ structuredContent: { sent: true } }), { outcome: "failed", failureCode: "execution_interrupted", refused: false }, { status: "executed", failureCode: null }],
    ["then throws", LIMIT_MS, () => { throw new Error("mail server down"); }, { outcome: "failed", failureCode: "execution_interrupted", refused: false }, { status: "failed", failureCode: "error" }],
    ["answers just before it", LIMIT_MS - 1, () => ({ structuredContent: { sent: true } }), { outcome: "executed", result: { sent: true } }, { status: "executed", failureCode: null }],
  ])("the tool keeps the process busy up to the time limit, so that no timer runs, and %s", async (_name, ms, end, outcome, written) => {
    stopTheClock();
    register(SEND, { handler: async () => {
      vi.spyOn(performance, "now").mockReturnValue(performance.now() + ms);
      return end();
    } });
    const recordOutcome = vi.fn(store.recordOutcome);
    expect(await release({ recordOutcome })).toEqual(outcome);
    await vi.waitFor(() => expect(row).toMatchObject(written));
    expect(recordOutcome.mock.calls.map(([, { failureCode }]) => failureCode ?? null)[0]).toBe(ms === LIMIT_MS ? "execution_interrupted" : null);
  });

  it("the time limit passes while the release is written to the audit log, and the call cannot be ended then: that is logged", async () => {
    let goOn!: () => void;
    let heldUp!: () => void;
    const waiting = new Promise<void>((resolve) => { heldUp = resolve; });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = new Error("database down");
    expect(await whenTheLimitPasses(() => release({
      audit: async () => { await new Promise<void>((resolve) => { goOn = resolve; heldUp(); }); },
      recordOutcome: async () => { throw down; },
    }), waiting)).toEqual({ outcome: "no_answer" });
    goOn();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith(expect.any(String), down));
    expect([row.status, calls]).toEqual(["executing", []]);
  });

  const INTERRUPTED = { outcome: "failed", failureCode: "execution_interrupted", refused: false };
  const silent = () => new Promise<never>(() => {});
  // The write of the end hangs. The caller still hears the end when the time limit passes, and the row says it when the write went on.
  it.each<[string, () => Promise<unknown>, object, object]>([
    ["no answer of the tool in time", silent, INTERRUPTED, { status: "failed", failureCode: "execution_interrupted" }],
    ["the answer of the tool", async () => ({ structuredContent: { sent: true } }), { outcome: "executed", result: { sent: true } }, { status: "executed", failureCode: null }],
    ["a fault of the tool", async () => { throw new Error("mail server down"); }, { outcome: "failed", failureCode: "error", refused: false, error: new Error("mail server down") }, { status: "failed", failureCode: "error" }],
    ["a refusal", async () => { throw new Error("not reached"); }, { outcome: "failed", failureCode: "target_changed", refused: true }, { status: "failed", failureCode: "target_changed" }],
  ])("the end cannot be written, because the write hangs (%s): the caller waits no longer than the time limit", async (what, handler, heard, written) => {
    let goOn!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    register(SEND, { handler: () => { if (handler === silent) started(); return handler(); }, ...(what === "a refusal" ? { version: "2.0.0" } : {}) });
    const recordOutcome = async (...asked: Parameters<typeof store.recordOutcome>) => {
      await new Promise<void>((resolve) => { goOn = resolve; started(); });
      return store.recordOutcome(...asked);
    };
    expect(await whenTheLimitPasses(() => release({ recordOutcome }), waiting)).toEqual(heard);
    expect(row.status).toBe("executing");
    goOn();
    await vi.waitFor(() => expect(row).toMatchObject(written));
  });

  // The same four ends, and no timer runs: the clock passes the limit inside the write of the end.
  const pastTheLimit = () => { vi.spyOn(performance, "now").mockReturnValue(performance.now() + 2 * LIMIT_MS); };
  it.each(([
    ["an answer of the tool that comes too late", async () => { pastTheLimit(); return { structuredContent: { sent: true } }; }, INTERRUPTED],
    ["the answer of the tool", async () => ({ structuredContent: { sent: true } }), { outcome: "executed", result: { sent: true } }],
    ["a fault of the tool", async () => { throw new Error("mail server down"); }, { outcome: "failed", failureCode: "error", refused: false, error: new Error("mail server down") }],
    ["a refusal", async () => { throw new Error("not reached"); }, { outcome: "failed", failureCode: "target_changed", refused: true }],
  ] as Array<[string, () => Promise<unknown>, object]>).flatMap((end) => (["is stored", "fails"] as const).map((write) => [end[0], write, end[1], end[2]] as const)))(
    "the write of the end keeps the process busy past the time limit (%s) and %s: the caller hears the end all the same", async (what, write, handler, heard) => {
      const fails = write === "fails";
      register(SEND, { handler, ...(what === "a refusal" ? { version: "2.0.0" } : {}) });
      const down = new Error("database down");
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const recordOutcome = vi.fn(store.recordOutcome).mockImplementationOnce(async (...asked) => {
        pastTheLimit();
        if (fails) throw down;
        return store.recordOutcome(...asked);
      });
      expect(await release({ recordOutcome })).toEqual(heard);
      await new Promise((resolve) => setTimeout(resolve, 20)); // whatever the release still does, it does it now
      expect(logged.mock.calls.map(([, err]) => err)).toEqual(fails ? [down] : []);
      // Only an answer that comes too late is written twice: that no answer came in time, and how the call ended.
      expect(recordOutcome).toHaveBeenCalledTimes(heard === INTERRUPTED ? 2 : 1);
      expect(row.status).toBe(heard === INTERRUPTED ? "executed" : fails ? "executing" : (heard as { outcome: string }).outcome);
    });

  it("a refusal that keeps the process busy past the time limit is told as the refusal it is", async () => {
    register(SEND, { handler: async () => { throw new Error("not reached"); } });
    h.onSourceRead = () => { h.onSourceRead = () => {}; pastTheLimit(); };
    expect(await release()).toEqual({ outcome: "failed", failureCode: "execution_not_started", refused: true });
    expect(row).toMatchObject({ status: "failed", failureCode: "execution_not_started" });
  });

  it.each<[string, () => Promise<unknown>, string?]>([
    ["a fault of the tool", async () => { throw new Error("mail server down"); }],
    ["a refusal", async () => ({}), "2.0.0"],
  ])("the end cannot be written in time after %s: the caller is told that", async (_name, handler, version) => {
    register(SEND, { handler, ...(version ? { version } : {}) });
    const down = new Error("database down");
    await expect(release({ recordOutcome: async () => { throw down; } })).rejects.toBe(down);
    expect(row.status).toBe("executing");
  });

  it("the write of the answer fails past the time limit: that is logged", async () => {
    let fail!: (err: Error) => void;
    let writing!: () => void;
    const waiting = new Promise<void>((resolve) => { writing = resolve; });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordOutcome = () => new Promise<never>((_resolve, reject) => { fail = reject; writing(); });
    expect(await whenTheLimitPasses(() => release({ recordOutcome }), waiting)).toMatchObject({ outcome: "executed" });
    const down = new Error("database down");
    fail(down);
    await vi.waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith(expect.any(String), down));
  });

  it("the time limit cannot be written: that is logged, and a late answer still is written", async () => {
    let answer!: (value: unknown) => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    register(SEND, { handler: () => new Promise((resolve) => { answer = resolve; started(); }) });
    const recordOutcome = vi.fn(store.recordOutcome).mockRejectedValueOnce(new Error("database down"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await whenTheLimitPasses(() => release({ recordOutcome }), running)).toEqual(INTERRUPTED);
    await vi.waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith(expect.any(String), new Error("database down")));
    answer({ structuredContent: { sent: true } });
    await vi.waitFor(() => expect(row).toMatchObject({ status: "executed" }));
  });

  it("the release cannot be written to the audit log: the tool is not reached", async () => {
    audit.mockRejectedValueOnce(new Error("audit log down"));
    expect(await release()).toMatchObject({ outcome: "failed", failureCode: "error", refused: true });
    expect(calls).toEqual([]);
  });

  it("the outcome cannot be written: the answer still comes back", async () => {
    const recordOutcome = vi.fn(async () => { throw new Error("database down"); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await release({ recordOutcome })).toEqual({ outcome: "executed", result: { sent: true, id: "m-1" } });
    expect((await release()).outcome).toBe("already_decided");
    expect(calls).toHaveLength(1);
  });
});

describe("the single-use release names its run", () => {
  const held = { pendingCallId: "cipc_1", toolName: SEND, args: ARGS };
  it("serves the run it names, once, and nothing else", async () => {
    await runWithOutwardHoldRelease({ ...held, runId: "run-1" }, async () => {
      expect(takeOutwardHoldRelease(SEND, ARGS, "run-2")).toBeNull();
      expect(takeOutwardHoldRelease(SEND, ARGS)).toBeNull();
      expect(takeOutwardHoldRelease(SEND, ARGS, "run-1")).toBe("cipc_1");
      expect(takeOutwardHoldRelease(SEND, ARGS, "run-1")).toBeNull();
    });
  });

  it("of a chat serves no run", async () => {
    await runWithOutwardHoldRelease(held, async () => {
      expect(takeOutwardHoldRelease(SEND, ARGS, "run-1")).toBeNull();
      expect(takeOutwardHoldRelease(SEND, ARGS)).toBe("cipc_1");
    });
  });
});

it("a registration whose schema converts to a list is no registration, as at the tool server", async () => {
  register(SEND, { schema: { "~standard": { jsonSchema: { input: () => [] } } } });
  expect(await mcpRequestContextStorage.run(frame(), () => readRunToolRegistration(SEND))).toBeNull();
});

describe("the markings of a registration", () => {
  const captured = (config: object) => {
    const tools = new Map<string, extensionRegistryModule.CapturedHostPrimitive>();
    extensionRegistryModule.createSelfPrimitiveRecordingServer(tools).registerTool(SEND, config as never, (async () => ({ content: [] })) as never);
    return tools.get(SEND)!.markings;
  };

  it("are captured as the registration wrote them, so a changed one is seen", () => {
    expect(captured({ annotations: { destructiveHint: true } })).toEqual({ destructiveHint: true });
    expect(captured({})).toBeUndefined();
  });

  it("are never read as none when they cannot be read", () => {
    expect(captured({ get annotations() { throw new Error("no"); } })).toEqual({ unreadable: true });
  });
});
