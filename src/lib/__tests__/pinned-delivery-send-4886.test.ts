import "server-only";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getTableName, type Table } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";

import * as audit from "@/lib/authz/audit";
import * as inventory from "@/lib/authz/inventory-augment";
import * as registryModule from "@/lib/extension-mcp-registry";
import { collectPublishingSteps, collectPublishRows } from "../../../packages/agents/src/oas-compiler";
import { declaredPublishRowsFor } from "../../../packages/agents/src/publish-decision-card";
import { readRunDecisionItemsUsed } from "../../../packages/agents/src/run-action-decision-consumption";
import {
  agentRuns, agentRunOutwardActionPolicies, agentRunPublishDecisions, artifactReviewActionConsumptions,
} from "../../../packages/agents/src/schema";
import { mcpRequestContextStorage, type McpRequestContext } from "../../../packages/mcp-server/src/request-context";

// `execute` takes the revision writers' lock in the call's transaction.
const db = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), execute: vi.fn(async () => ({ rows: [] })) }));
vi.mock("../../../packages/agents/src/db", () => ({ db }));
vi.mock("../../../packages/agents/src/org-write-run-seam", () => ({
  guardedRunWrite: (_authority: unknown, _options: unknown, body: (tx: typeof db) => unknown) => body(db),
}));
// Expose the real implementations over the same transaction as the follow-up read.
vi.mock("@cinatra-ai/agents/store", async () => ({
  ...await import("../../../packages/agents/src/agent-run-serde"),
  ...await import("../../../packages/agents/src/run-action-decision-consumption"),
}));
const readText = vi.hoisted(() => vi.fn());
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({ readArtifactRepresentationText: readText }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const toolName = "example_publish_notice";
const orgId = "org-1", runId = "run-1", userId = "person-1", decisionId = "decision-1";
const approved = ["Ada", "Bo", "Cy"].map((name, i) => ({
  artifactId: `draft-${i}`, representationRevisionId: `revision-${9 - i}`,
  address: `${name.toLowerCase()}@example.test`, title: `Invitation for ${name}`,
  text: `Dear ${name},\nPlease join us on day ${i + 1}.`,
}));
const ids = approved.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId }));
const inputs = {
  author: "host@example.test",
  audience: approved.map(({ artifactId, address, title }) => ({ artifactId, address, title })),
  drafts: ids,
};

function publishingFixture() {
  const flow = JSON.parse(readFileSync("packages/agents/src/__tests__/fixtures/synthetic-gemini-agent.json", "utf8"));
  const step = flow.$referenced_components.call_llm_bridge;
  step.inputs = Object.keys(inputs).map((title) => ({ title }));
  step.metadata = { cinatra: { publishes: true, tools: [toolName], publishRows: [
    { label: "Author", input: "author" },
    { kind: "list", label: "Audience", input: "audience",
      columns: [{ label: "Address", field: "address" }, { label: "Title", field: "title" }] },
    { kind: "artifacts", label: "Drafts", input: "drafts" },
  ] } };
  return { flow, stepId: step.id as string, source: JSON.stringify(flow) };
}
const { flow, stepId, source } = publishingFixture();
const sha = createHash("sha256").update(source).digest("hex");
const proof = {
  contextId: "ctx", stepId, executionAttemptId: "attempt-1",
  sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha,
};

function release() {
  const publishing = collectPublishingSteps(flow);
  if (!publishing.ok) throw Error(publishing.error);
  expect(publishing.steps).toContain(stepId);
  const compiled = collectPublishRows(flow, publishing.steps);
  if (!compiled.ok) throw Error(compiled.error);
  const rows = declaredPublishRowsFor(compiled.rows, stepId);
  expect(rows.map((row) => row.input)).toEqual(Object.keys(inputs));
  const run = { id: runId, orgId, status: "running", executionAttemptId: proof.executionAttemptId,
    a2aContextId: proof.contextId, resetGeneration: 0 };
  const binding = { runId, orgId, executionAttemptId: run.executionAttemptId, policy: {
    version: 1, contextId: proof.contextId, sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha, source,
  } };
  const decision = { id: decisionId, orgId, runId, nodeId: stepId, gateTaskId: "gate-1", status: "released",
    decidedBy: userId, decidedAt: new Date(), runGeneration: 0, releaseBasis: "earlier_reviews",
    declaredRows: JSON.stringify(rows), surfacedValues: JSON.stringify(inputs) };

  // One run and one decision. The drafts were reviewed upstream, so no representation was made by this run.
  vi.stubGlobal("__cinatraArtifactReviewGateSeam", {
    listReviews: async () => [],
    hasPendingProducedReview: async () => false,
    listReviewsOfRevisions: async () => ids.map((item) => ({ ...item, reviews: [
      { runId: "run-earlier", status: "resolved", disposition: "approve", fingerprint: "a".repeat(64), resolvedBy: userId },
    ] })),
    releaserMayReadArtifacts: async () => true,
  });
  const used = new Map<string, { gateId: string; consumedAt: Date }>();
  db.select.mockImplementation((shape?: Record<string, unknown>) => ({
    from(table: Table) {
      if (table === agentRuns) return {
        innerJoin: () => ({ where: () => [{ run, binding }] }),
        where: () => ({ for: () => [run] }),
      };
      if (table === agentRunOutwardActionPolicies) return { where: () => ({ for: () => [binding] }) };
      if (table === agentRunPublishDecisions) return {
        where: () => ({ orderBy: () => ({ for: () => [decision], limit: () => [decision] }) }),
      };
      if (table === artifactReviewActionConsumptions) return { where: () => [...used.values()] };
      // This run made none of the revisions, and each is still its artifact's current one.
      if (getTableName(table) === "representation") return { where: () => shape && "currentId" in shape
        ? approved.map((item) => ({ currentId: item.representationRevisionId, artifactId: item.artifactId }))
        : [] };
      throw Error(`Unexpected table ${getTableName(table)}`);
    },
  }));
  db.insert.mockImplementation((table) => {
    expect(table).toBe(artifactReviewActionConsumptions);
    return {
      values: ({ gateId }: { gateId: string }) => ({
        onConflictDoNothing: () => ({
          returning() {
            if (used.has(gateId)) return [];
            used.set(gateId, { gateId, consumedAt: new Date() });
            return [{ gateId }];
          },
        }),
      }),
    };
  });
  readText.mockImplementation(async (request) => {
    const revision = approved.find((item) => item.artifactId === request.artifactId &&
      item.representationRevisionId === request.representationRevisionId && request.orgId === orgId);
    if (!revision) throw Error("Unknown revision");
    const bytes = Buffer.byteLength(revision.text);
    return { ...request, mime: "text/plain", text: revision.text, truncated: false, bytesRead: bytes, totalBytes: bytes };
  });
}

const outward = {
  subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
  bind: {
    fromRow: {
      author: { input: "author" },
      address: { input: "audience", field: "address", key: "artifactId" },
      title: { input: "audience", field: "title", key: "artifactId" },
    },
    revisionText: "text",
  },
};
type Result = { isError?: boolean; content: { text: string }[] };

// red-first-pin: publishes each approved notice once across two starts of one release (#4886)
it("publishes each approved notice once across two starts of one release (#4886)", async () => {
  release();
  vi.spyOn(audit, "logAuditEvent").mockResolvedValue(undefined);
  const lookup = inventory.lookupPrimitiveClassification;
  vi.spyOn(inventory, "lookupPrimitiveClassification").mockImplementation((name: string) =>
    name === toolName ? { resourceType: "agent_run", action: "execute", status: "enforced" } : lookup(name));
  vi.spyOn(registryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);

  const provider = { publish: vi.fn(async (_notice: unknown) => "published") };
  const { createMcpRuntimeServer } = await import("../../../packages/mcp-server/src/runtime-server");
  const runtime = await createMcpRuntimeServer({
    name: "notice-test", version: "1.0.0",
    registerCapabilities(server) {
      const mount = server.registerTool as unknown as (
        name: string, config: unknown, handler: (args: unknown) => Promise<Result>,
      ) => unknown;
      mount(toolName, { title: toolName, description: toolName, outward }, async (args) => ({
        content: [{ type: "text", text: await provider.publish(args) }],
      }));
    },
  });
  const registry = (runtime as unknown as {
    _registeredTools: Record<string, { handler(args: unknown, extra: object): Promise<Result> }>;
  })._registeredTools;
  async function start() {
    const frame = { orgId, userId, runId, verifiedStepId: stepId, verifiedExecutedSource: proof,
      verifiedPublishDecisionId: decisionId, orgWriteAuthority: { orgId, lease: "run-lease" } } as McpRequestContext;
    const results: Result[] = [];
    // Only the subject comes from the caller. The host supplies the rows and pinned text.
    for (const item of ids) {
      results.push(await mcpRequestContextStorage.run(frame, () => registry[toolName]!.handler({ ...item }, {})));
    }
    return results;
  }

  const first = await start();
  expect(first).toHaveLength(approved.length);
  for (const result of first) expect(result.isError, JSON.stringify(result)).toBeFalsy();
  expect(provider.publish.mock.calls).toEqual(approved.map((item) => [{ ...item, author: inputs.author }]));
  expect(await readRunDecisionItemsUsed({ orgId, runId, stepId })).toEqual({
    decisionUsedWhole: false, items: ids.map((item) => ({ ...item, used: true, usedAt: expect.any(String) })),
  });

  const replay = await start();
  expect(replay).toHaveLength(approved.length);
  for (const result of replay) {
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("outward_effect_requires_recorded_decision:action_bound_item_already_consumed");
  }
  expect(provider.publish).toHaveBeenCalledTimes(approved.length);
});
