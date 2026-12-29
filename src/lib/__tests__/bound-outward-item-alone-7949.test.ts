/**
 * An outward tool that takes every value from the reviewed item (cinatra#7949).
 *
 * Such a tool declares `outward.bind` with `revisionText` alone. The host then
 * fills the text of the item's released version and nothing else: a row of the
 * card, whatever it carries, gives the call no value.
 *
 * The cases drive the real runtime server, plan, preparation and boundary. The
 * run store is a double, but its bound-value read answers through the real row
 * reader (`boundRunActionRowValues`) over a decision whose card has a list row.
 */
import "server-only";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import { boundRunActionRowValues } from "../../../packages/agents/src/run-action-decision-consumption";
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
  RunStepToolPolicyRefusal: store.RunStepToolPolicyRefusal,
  consumeRunActionDecision: (...args: unknown[]) => store.consume(...args),
  readBoundRunActionValues: (...args: unknown[]) => store.readBound(...args),
}));
const texts = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: (...args: unknown[]) => texts.read(...args),
}));

type RowReader = Parameters<typeof boundRunActionRowValues>;
const TOOL = "example_record_update";
const ITEM = { artifactId: "item-1", representationRevisionId: "rev-1" };
const RECORD = JSON.stringify({ name: "Example", recordId: "record-of-the-item" });
/** The released card: the item, and a list row whose record names the item and carries another record's ID. */
const DECISION = {
  declaredRows: [
    { kind: "artifacts", label: "Item", input: "targets" },
    { kind: "list", label: "Records", input: "records", columns: [{ label: "ID", field: "recordId" }] },
  ],
  surfacedValues: {
    targets: [ITEM],
    records: [{ artifactId: ITEM.artifactId, recordId: "record-of-the-row" }],
  },
} as unknown as RowReader[0];
const FRAME = {
  orgId: "org-1", userId: "user-1", runId: "run-1", verifiedStepId: "step-1", verifiedPublishDecisionId: "decision-1",
  orgWriteAuthority: { orgId: "org-1", lease: "run-lease" },
  verifiedExecutedSource: { contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
    sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64) },
} as unknown as McpRequestContext;

/** What the tool's own code received, and the answer, of one call of the made-up tool in the run. */
async function callInRun(args: unknown) {
  const { createMcpRuntimeServer } = await import("../../../packages/mcp-server/src/runtime-server");
  const received: unknown[] = [];
  const runtime = await createMcpRuntimeServer({
    name: "item-alone-test",
    version: "0.0.0",
    registerCapabilities: (toolServer) => {
      const register = toolServer.registerTool as unknown as (n: string, c: unknown, h: (a: unknown) => unknown) => unknown;
      const outward = {
        subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
        bind: { revisionText: "recordJson" },
      };
      register(TOOL, { title: TOOL, description: TOOL, outward }, async (sent) => {
        received.push(sent);
        return { content: [{ type: "text", text: "updated" }] };
      });
    },
  });
  const tools = (runtime as unknown as {
    _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
  })._registeredTools;
  const result = (await mcpRequestContextStorage.run(FRAME, () => tools[TOOL]!.handler(args, {}))) as
    { content?: Array<{ text?: string }>; isError?: boolean };
  return { received, result };
}

beforeEach(() => {
  store.consume.mockReset().mockResolvedValue({ consumptionKey: "key", decisionId: "decision-1", decidedBy: "person-1",
    stepId: "step-1", decisionNodeId: "step-1", action: null });
  store.readBound.mockReset().mockImplementation(async (input: { subject: RowReader[1]; fromRow: RowReader[2] }) =>
    boundRunActionRowValues(DECISION, input.subject, input.fromRow));
  texts.read.mockReset().mockResolvedValue({ ...ITEM, mime: "application/json", text: RECORD, truncated: false,
    bytesRead: RECORD.length, totalBytes: RECORD.length });
  const realLookup = augmentModule.lookupPrimitiveClassification;
  vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
  vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) =>
    name === TOOL ? { resourceType: "agent_run", action: "execute", status: "enforced" } : realLookup(name));
  vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// red-first-pin: gives the tool the released version's text, and a card row with another ID changes nothing
it("gives the tool the released version's text, and a card row with another ID changes nothing", async () => {
  const { received, result } = await callInRun({ ...ITEM });
  expect(result.isError).toBeFalsy();
  expect(received).toEqual([{ ...ITEM, recordJson: RECORD }]);
  expect(JSON.stringify(received)).not.toContain("record-of-the-row");
  expect(texts.read).toHaveBeenCalledWith({ orgId: "org-1", ...ITEM });
});
