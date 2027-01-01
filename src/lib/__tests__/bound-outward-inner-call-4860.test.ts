/**
 * cinatra#4860 — the inner road of a bound outward tool.
 *
 * An extension's own in-process call (`ctx.mcp.callPrimitive`) of a tool that
 * declares `outward.bind` is prepared as the transport prepares it: on a run
 * frame with a released decision, the host fills the call from the decision's
 * drawn rows and the pinned revision's text, and the tool receives exactly
 * those arguments; a call that carries any argument beside the item and its
 * revision is refused before the tool runs.
 *
 * The real self-invoker, the real preparation, the real `enforceMcpBoundary`
 * and the real guarded action run. The host primitive map, the audit writer,
 * the classification reader, the run store (its bound-value read and its
 * consumption) and the revision text read are test doubles.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server";
import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";

const BOUND = "example_bound_send";
const SUBJECT = { artifactId: "itemId", representationRevisionId: "revisionId" };
const BIND = { fromRow: { heading: { input: "title" } }, revisionText: "content" };

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return { RunStepToolPolicyRefusal, consume: vi.fn(), readBound: vi.fn(), readText: vi.fn(),
    received: [] as unknown[] };
});

const CONNECTOR_TOOL = "example_connector_send";
/** A connector's own registration with its loaded identity, planned as the host's replay plans it. */
async function connectorTool() {
  const { buildReplayedExtensionToolConfig, createSelfPrimitiveRecordingServer, listExtensionMcpTools, registerExtensionMcpTool } = extensionRegistryModule;
  const { recordLoadedExtensionIdentity } = await import("@/lib/extension-capabilities-registry");
  const [packageName, name, version] = ["@example-org/mail-connector", CONNECTOR_TOOL, "1.0.0"];
  registerExtensionMcpTool(packageName, { name, outward: { subject: SUBJECT }, handler: async (args: unknown) => {
    h.received.push(args);
    return { sent: name };
  } } as unknown as Parameters<typeof registerExtensionMcpTool>[1], { resolvedVersion: version,
    loadedIdentity: recordLoadedExtensionIdentity({ packageName, version, installId: "install-1", digest: "sha256:abc" }) });
  extensionRegistryModule.markEffectiveExtensionMcpTools([{ name, packageName }]);
  const handlers = new Map() as Parameters<typeof createSelfPrimitiveRecordingServer>[0];
  (createSelfPrimitiveRecordingServer(handlers).registerTool as (...a: unknown[]) => unknown)(name,
    buildReplayedExtensionToolConfig(name, listExtensionMcpTools().find((tool) => tool.name === name)!, {
      ownerPackage: packageName, resolvedVersion: version, dispatchTarget: { kind: "extension-default", packageName, version, name } }),
    async () => { throw new Error("the call runs the pinned registration, never this handler"); });
  return handlers;
}

vi.mock("@/lib/mcp-server", async () => ({
  buildHostSelfPrimitiveHandlers: async () => new Map<string, unknown>([...await connectorTool(), [BOUND, {
    handler: async (args: unknown) => { h.received.push(args); return { structuredContent: { sent: BOUND } }; },
    planned: { name: BOUND, registeredName: BOUND, order: 0, declaredClass: undefined, declarationMalformed: false,
      declaredOutward: { subject: SUBJECT, bind: BIND }, ownerPackage: "@cinatra-ai/host", resolvedVersion: "1.0.0",
      capabilityKey: null, dispatchTarget: { kind: "host", packageName: "@cinatra-ai/host", version: "1.0.0", name: BOUND },
      identityFailure: null, reserved: false },
  }]]),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: () => ({ kind: "declared" }),
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
  consumeRunActionDecision: (...args: unknown[]) => h.consume(...args),
  readBoundRunActionValues: (...args: unknown[]) => h.readBound(...args),
}));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: (...args: unknown[]) => h.readText(...args),
}));

import { callHostPrimitive, __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";

const SOURCE = {
  contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
};
const runFrame = (): McpRequestContext =>
  ({ orgId: "org-1", userId: "user-1", runId: "run-1", verifiedStepId: "step-1", verifiedExecutedSource: SOURCE,
    orgWriteAuthority: { orgId: "org-1", lease: "run-lease" }, verifiedPublishDecisionId: "decision-1" }) as McpRequestContext;
const ITEM = { itemId: "item-2", revisionId: "rev-2" };
const inner = (args: unknown) => mcpRequestContextStorage.run(runFrame(), () => callHostPrimitive(BOUND, args));

beforeEach(() => {
  __resetHostSelfPrimitiveHandlers();
  h.received.length = 0;
  h.consume.mockReset().mockResolvedValue(Object.freeze({ consumptionKey: "publish_decision:decision-1",
    decisionId: "decision-1", decidedBy: "person-1", stepId: "step-1", decisionNodeId: "step-1",
    action: { toolName: BOUND } }));
  h.readBound.mockReset().mockResolvedValue(Object.freeze({ heading: "A plain heading" }));
  h.readText.mockReset().mockResolvedValue({ artifactId: "item-2", representationRevisionId: "rev-2",
    mime: "text/plain", text: "The pinned text.", truncated: false, bytesRead: 16, totalBytes: 16 });
  const realLookup = augmentModule.lookupPrimitiveClassification;
  vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
  vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) =>
    name === BOUND ? { resourceType: "agent_run", action: "execute", status: "enforced" } : realLookup(name));
  vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  __resetHostSelfPrimitiveHandlers();
  vi.doUnmock("@/lib/mcp-server");
  vi.doUnmock("@cinatra-ai/agents/store");
  vi.doUnmock("@/lib/artifacts/artifact-representation-text");
  vi.resetModules();
});

describe("an inner call of a bound outward tool is filled from the released decision", () => {
  // cinatra#7272
  it("tells the caller that the item was already sent before the retry", async () => {
    h.consume.mockRejectedValueOnce(new h.RunStepToolPolicyRefusal("action_already_used_in_run"));
    await expect(inner({ ...ITEM })).rejects.toThrow("This item was already sent, or sending it was tried, earlier in this run. It is settled. Do not call again for this item. It can be sent in a new run.");
    expect(h.received).toEqual([]);
  });

  it.each([
    { name: "records a connector tool that was gone before its handler ran", gone: true, ran: 0 },
    { name: "records nothing when the handler of the connector tool ran", gone: false, ran: 1 },
  ])("$name", async ({ gone, ran }) => {
    vi.mocked(extensionRegistryModule.getEffectiveExtensionMcpTool).mockRestore();
    const recordOutcome = vi.fn(async () => undefined);
    h.consume.mockImplementationOnce(async () => {
      if (gone) vi.spyOn(extensionRegistryModule, "listExtensionMcpTools").mockReturnValue([]);
      return { recordOutcome };
    });
    const sent = mcpRequestContextStorage.run(runFrame(), () => callHostPrimitive(CONNECTOR_TOOL, { ...ITEM }));
    if (gone) await expect(sent).rejects.toThrow("is no longer the registered");
    else await expect(sent).resolves.toEqual({ sent: CONNECTOR_TOOL });
    expect(h.received).toHaveLength(ran);
    expect(recordOutcome).toHaveBeenCalledTimes(gone ? 1 : 0);
  });

  it("fills the call on a run frame with a released decision, and the tool receives exactly the filled arguments", async () => {
    expect(await inner({ ...ITEM })).toEqual({ sent: BOUND });
    expect(h.received).toEqual([{ itemId: "item-2", revisionId: "rev-2", heading: "A plain heading",
      content: "The pinned text." }]);
    expect(h.readBound.mock.calls[0]![0]).toMatchObject({ runId: "run-1", publishDecisionId: "decision-1",
      subject: { artifactId: "item-2", representationRevisionId: "rev-2" }, fromRow: BIND.fromRow });
    expect(h.consume).toHaveBeenCalledTimes(1);
  });

  it("refuses a call that carries an argument beside the item and its revision, and the tool does not run", async () => {
    const refused = await inner({ ...ITEM, heading: "The model's own heading" }).then(() => null, (e: unknown) => e);
    expect(String((refused as Error | null)?.message ?? null)).toContain("action_bound_argument_refused");
    expect(h.received).toEqual([]);
    expect(h.readBound).not.toHaveBeenCalled();
    expect(h.consume).not.toHaveBeenCalled();
  });

  // cinatra#4860: the inner road's consumption uses up the item, not the decision, as the transport's does.
  it("consumes the filled inner call per item, for the item it was filled for", async () => {
    expect(await inner({ ...ITEM })).toEqual({ sent: BOUND });
    expect(h.consume.mock.calls[0]![0]).toMatchObject({ perItem: true, publishDecisionId: "decision-1",
      subject: { artifactId: "item-2", representationRevisionId: "rev-2" } });
  });
});
