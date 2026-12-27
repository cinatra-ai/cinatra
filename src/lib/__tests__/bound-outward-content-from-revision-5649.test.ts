/**
 * cinatra#5649: only a bound outward call whose text the host reads from the item's pinned revision
 * (`outward.bind.revisionText`) is marked so for the bound-value read and the consumption; a bound tool that takes no
 * revision text is never marked, so an item a person approved in an earlier run is not admitted for it (the store
 * refuses the unmarked call's item, run-action-decision-consumption.ts).
 *
 * These cases drive the real `createMcpRuntimeServer` choke point, the real capability plan, the real argument
 * preparation and the real `enforceMcpBoundary`; the run store and the revision text read are doubles, and the audit
 * writer, the classification reader and the extension-registry reader are spies. A made-up tool.
 */
// red-first-expect: to deeply equal
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import { prepareDeclaredRunToolArguments } from "@/lib/extension-host-context";
import { readDeclaredOutward } from "../../../packages/mcp-server/src/capability-plan";
import { mcpRequestContextStorage, type McpRequestContext } from "../../../packages/mcp-server/src/request-context";

const store = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return { RunStepToolPolicyRefusal, consume: vi.fn(), readBound: vi.fn() };
});
vi.mock("@cinatra-ai/agents/store", () => ({
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: () => ({ kind: "declared" }),
  RunStepToolPolicyRefusal: store.RunStepToolPolicyRefusal,
  consumeRunActionDecision: (...args: unknown[]) => store.consume(...args),
  readBoundRunActionValues: (...args: unknown[]) => store.readBound(...args),
}));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: async (input: { representationRevisionId: string }) => ({ artifactId: "item-2",
    representationRevisionId: input.representationRevisionId, mime: "text/markdown",
    text: `Text of ${input.representationRevisionId}.`, truncated: false, bytesRead: 16, totalBytes: 16 }),
}));

const BOUND = "example_bound_send";
const SUBJECT = { artifactId: "itemId", representationRevisionId: "revisionId" };
const FROM_ROW = { heading: { input: "title" } };
const ITEM = { itemId: "item-2", revisionId: "rev-2" };
const SOURCE = {
  contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
};
const runFrame = (): McpRequestContext =>
  ({ orgId: "org-1", userId: "user-1", runId: "run-1", verifiedStepId: "step-1", verifiedExecutedSource: SOURCE,
    orgWriteAuthority: { orgId: "org-1", lease: "run-lease" }, verifiedPublishDecisionId: "decision-1" }) as McpRequestContext;

/** One runtime server with the made-up bound tool, its bind as given. */
async function buildServer(bind: object) {
  const { createMcpRuntimeServer } = await import("../../../packages/mcp-server/src/runtime-server");
  const runtime = await createMcpRuntimeServer({
    name: "bound-outward-5649-test",
    version: "0.0.0",
    registerCapabilities: (toolServer) => {
      const register = toolServer.registerTool as unknown as (n: string, c: unknown, h: (...a: unknown[]) => unknown) => unknown;
      register(BOUND, { title: BOUND, description: BOUND, outward: { subject: SUBJECT, bind } },
        async () => ({ content: [{ type: "text", text: "sent" }] }));
    },
  });
  const registry = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
    ._registeredTools;
  return (frame: McpRequestContext, args: unknown) =>
    mcpRequestContextStorage.run(frame, () => registry[BOUND]!.handler(args, {})) as Promise<{ isError?: boolean }>;
}

describe("cinatra#5649 — a bound call is marked only when its text is read from the pinned revision", () => {
  beforeEach(() => {
    store.consume.mockReset().mockImplementation(async (input: { proof: { stepId: string }; action: unknown }) =>
      Object.freeze({ consumptionKey: `publish_decision:decision-1/item/["item-2","rev-2"]`, decisionId: "decision-1",
        decidedBy: "person-1", stepId: input.proof.stepId, decisionNodeId: input.proof.stepId, action: input.action }));
    store.readBound.mockReset().mockResolvedValue(Object.freeze({ heading: "A plain heading" }));
    const realLookup = augmentModule.lookupPrimitiveClassification;
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) =>
      name === BOUND ? { resourceType: "agent_run", action: "execute", status: "enforced" } : realLookup(name));
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks the read and the consumption of a call whose text is read from the pinned revision", async () => {
    const call = await buildServer({ fromRow: FROM_ROW, revisionText: "content" });
    expect((await call(runFrame(), { ...ITEM })).isError).toBeFalsy();
    expect(store.readBound.mock.calls[0]![1]).toEqual({ contentFromRevision: true, onContentRevision: expect.any(Function) });
    expect(store.consume.mock.calls[0]![0]).toMatchObject({ perItem: true, contentFromRevision: true });
  });

  it("reads the text of the revision the release names and keeps naming the recorded one (cinatra#7468)", async () => {
    store.readBound.mockReset().mockImplementation(async (_read: unknown, options?: { onContentRevision?: (id: string) => void }) => {
      options?.onContentRevision?.("rev-corrected");
      return Object.freeze({ heading: "A plain heading" });
    });
    const outward = readDeclaredOutward({ outward: { subject: SUBJECT, bind: { fromRow: FROM_ROW, revisionText: "content" } } });
    const filled = await mcpRequestContextStorage.run(runFrame(), () => prepareDeclaredRunToolArguments(BOUND, { ...ITEM },
      { outward } as Parameters<typeof prepareDeclaredRunToolArguments>[2]));
    expect(filled).toMatchObject({ itemId: "item-2", revisionId: "rev-2", content: "Text of rev-corrected." });
  });

  it("marks neither for a bound tool that takes no revision text", async () => {
    const outward = readDeclaredOutward({ outward: { subject: SUBJECT, bind: { fromRow: FROM_ROW } } });
    await mcpRequestContextStorage.run(runFrame(), () => prepareDeclaredRunToolArguments(BOUND, { ...ITEM },
      { outward } as Parameters<typeof prepareDeclaredRunToolArguments>[2]));
    expect(store.readBound).toHaveBeenCalledTimes(1);
    expect(store.readBound.mock.calls[0]).toHaveLength(1);
    const call = await buildServer({ fromRow: FROM_ROW });
    expect((await call(runFrame(), { ...ITEM })).isError).toBeFalsy();
    expect(store.consume.mock.calls[0]![0]).not.toHaveProperty("contentFromRevision");
  });
});
