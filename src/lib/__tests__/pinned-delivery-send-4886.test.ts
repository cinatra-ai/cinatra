import "server-only";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableName, type Table } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";

import * as audit from "@/lib/authz/audit";
import { collectPublishingSteps, collectPublishRows } from "../../../packages/agents/src/oas-compiler";
import { declaredPublishRowsFor } from "../../../packages/agents/src/publish-decision-card";
import { readRunDecisionItemsUsed } from "../../../packages/agents/src/run-action-decision-consumption";
import {
  agentRuns, agentRunOutwardActionPolicies, agentRunPublishDecisions, artifactReviewActionConsumptions,
} from "../../../packages/agents/src/schema";
import { mcpRequestContextStorage, type McpRequestContext } from "../../../packages/mcp-server/src/request-context";

const db = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn() }));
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

const pins = join(process.cwd(), "extensions/cinatra-ai");
const orgId = "org-1", runId = "run-1", userId = "person-1", decisionId = "decision-1";
const approved = ["Ada", "Bo", "Cy"].map((name, i) => ({
  artifactId: `draft-${i}`, representationRevisionId: `revision-${9 - i}`,
  name, email: `${name.toLowerCase()}@example.test`, subject: `Invitation for ${name}`,
  text: `Dear ${name},\nPlease join us on day ${i + 1}.`,
}));
const ids = approved.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId }));
const outputs = {
  senderEmail: "host@example.test",
  recipients: approved.map(({ artifactId, name, email, subject }) => ({ artifactId, name, email, subject, company: "Example" })),
  emailBodies: approved.map(({ artifactId, representationRevisionId, email, subject, name }) =>
    ({ artifactId, representationRevisionId, recipientEmail: email, subject, contactId: `contact-${name}` })),
  callToAction: "Please join us",
};

// CI also runs the root suite after pruning ALL dev extensions. Keep exercising the required
// connector and host there. A missing agent in a tree with any dev pack is a hard failure.
const dev = JSON.parse(readFileSync("cinatra-dev-extensions.lock.json", "utf8")).packages;
const delivery = join(pins, "email-delivery-agent");
const requiredOnly = !existsSync(delivery) && !dev.some(({ packageName }: { packageName: string }) =>
  existsSync(join("extensions", packageName.slice(1), "package.json")));
function connectorFixture() {
  const graph = JSON.parse(readFileSync(join(process.cwd(),
    "packages/agents/src/__tests__/fixtures/synthetic-gemini-agent.json"), "utf8"));
  const step = graph.$referenced_components.call_llm_bridge;
  step.inputs = Object.keys(outputs).map((title) => ({ title }));
  step.metadata = { cinatra: { publishes: true, tools: ["email_send"], publishRows: [
    { label: "From", input: "senderEmail" },
    { kind: "list", label: "Recipients", input: "recipients",
      columns: [{ label: "Address", field: "email" }, { label: "Title", field: "subject" }] },
    { kind: "artifacts", label: "Drafts", input: "emailBodies" },
    { label: "CTA", input: "callToAction" },
  ] } };
  return JSON.stringify(graph);
}
const source = requiredOnly ? connectorFixture() : readFileSync(join(delivery, "cinatra/oas.json"), "utf8");
const flow = JSON.parse(source);
const nodes = flow.$referenced_components;
const send = requiredOnly ? nodes.call_llm_bridge : nodes.send;
const sha = createHash("sha256").update(source).digest("hex");
const proof = {
  contextId: "ctx", stepId: send.id, executionAttemptId: "attempt-1",
  sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha,
};

// WayFlow duplicates incoming data edges onto the publish gate (agent_loader.py, _insert_publish_gates).
type Edge = { destination_node: { $component_ref: string }; source_output: keyof typeof outputs; destination_input: string };
const inputs: typeof outputs = requiredOnly ? outputs : Object.fromEntries(flow.data_flow_connections
  .filter((edge: Edge) => edge.destination_node.$component_ref === send.id)
  .map((edge: Edge) => [edge.destination_input, outputs[edge.source_output]])) as typeof outputs;

// Only the Jinja subset in this pin. Reject unfamiliar control flow instead of silently skipping it.
function renderCalls(template: string) {
  const prompt = template.replace(/{#[\s\S]*?#}/g, "")
    .replace("{% if senderEmail is defined and recipients is defined and callToAction is defined %}{% endif %}", "")
    .replace(/{% for b in emailBodies %}{% if b is mapping %}([\s\S]*?){% endif %}{% endfor %}/g,
      (_, line: string) => inputs.emailBodies.map((body) =>
        line.replace(/{{ b\['(\w+)'\] \| tojson }}/g, (_, field: keyof typeof body) =>
          JSON.stringify(body[field]))).join(""));
  expect(prompt).not.toMatch(/\{[{%#]/);
  const [instruction, blank, heading, ...lines] = prompt.trimEnd().split("\n");
  expect([instruction, blank, heading]).toEqual(["Send each approved email once.", "", "Approved emails:"]);
  const calls = lines.map((line) => JSON.parse(line));
  expect(calls).toStrictEqual(ids);
  return calls;
}

function release() {
  const publishing = collectPublishingSteps(flow);
  if (!publishing.ok) throw Error(publishing.error);
  expect(publishing.steps).toContain(send.id);
  const compiled = collectPublishRows(flow, publishing.steps);
  if (!compiled.ok) throw Error(compiled.error);
  const rows = declaredPublishRowsFor(compiled.rows, send.id);
  expect(inputs).toStrictEqual(outputs);
  expect(rows.map((row) => row.input)).toEqual(Object.keys(outputs));
  const run = { id: runId, orgId, status: "running", executionAttemptId: proof.executionAttemptId,
    a2aContextId: proof.contextId, resetGeneration: 0 };
  const binding = { runId, orgId, executionAttemptId: run.executionAttemptId, policy: {
    version: 1, contextId: proof.contextId, sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha, source,
  } };
  const decision = { id: decisionId, orgId, runId, nodeId: send.id, gateTaskId: "gate-1", status: "released",
    decidedBy: userId, decidedAt: new Date(), runGeneration: 0, releaseBasis: "earlier_reviews",
    declaredRows: JSON.stringify(rows), surfacedValues: JSON.stringify(inputs) };

  // One run and one decision. The drafts were reviewed upstream, so no representation was made by this run.
  vi.stubGlobal("__cinatraArtifactReviewGateSeam", {
    listReviews: async () => [],
    hasPendingProducedReview: async () => false,
    listReviewsOfRevisions: async () => ids.map((item) => ({ ...item, reviews: [
      { status: "resolved", disposition: "approve", fingerprint: "a".repeat(64), resolvedBy: userId },
    ] })),
    releaserMayReadArtifacts: async () => true,
  });
  const used = new Map<string, { gateId: string; consumedAt: Date }>();
  db.select.mockImplementation(() => ({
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
      if (getTableName(table) === "representation") return { where: () => [] };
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

type Registration = {
  name: string;
  inputSchema: { parse(value: unknown): unknown };
  handler(input: unknown): Promise<unknown>;
};
type Result = { isError?: boolean; content: { text: string }[] };

it(`sends approved mail once across two starts of one release (${requiredOnly ? "connector fixture" : "pinned delivery step"}, #4886)`, async () => {
  release();
  vi.spyOn(audit, "logAuditEvent").mockResolvedValue(undefined);
  const provider = {
    definition: { connectorId: "recorder", name: "Recorder", supportsCustomFrom: true },
    send: vi.fn(async (_message: unknown) => ({ messageId: "recorded" })),
    findReply: vi.fn(), getStatus: vi.fn(),
  };
  const routing = { resolveConnectorId: async () => provider.definition.connectorId, applyDevModeOverride: (msg: unknown) => msg };
  const tools = new Map<string, Registration>();
  const { register } = await import(/* @vite-ignore */ join(pins, "email-connector/src/register.ts"));
  register({
    authSession: { getActor: async () => ({ userId, organizationId: orgId }) },
    capabilities: {
      registerProvider: vi.fn(),
      resolveProviders: (name: string) => {
        if (name === "email-send") return [{ impl: provider }];
        if (name === "@cinatra-ai/host:email-routing") return [{ impl: routing }];
        throw Error(`Unexpected capability ${name}`);
      },
    },
    mcp: { registerTool: (tool: Registration) => tools.set(tool.name, tool) },
  });
  const declared: string[] = send.metadata.cinatra.tools;
  for (const name of declared) expect(tools.get(name)?.handler, name).toBeTypeOf("function");
  expect(declared).toEqual(["email_send"]);
  const tool = tools.get(declared[0]!)!;
  const { createMcpRuntimeServer } = await import("../../../packages/mcp-server/src/runtime-server");
  const runtime = await createMcpRuntimeServer({
    name: "delivery-test", version: "1.0.0",
    registerCapabilities(server) {
      // Preserve the connector's complete config, including its outward declaration.
      const { name, handler, ...config } = tool;
      const mount = server.registerTool as unknown as (
        name: string, config: unknown, handler: (args: unknown) => Promise<Result>,
      ) => unknown;
      mount(name, config, async (args) => ({
        content: [{ type: "text" as const, text: JSON.stringify(await handler(args)) }],
      }));
    },
  });
  const registry = (runtime as unknown as {
    _registeredTools: Record<string, { handler(args: unknown, extra: object): Promise<Result> }>;
  })._registeredTools;
  async function start() {
    const frame = { orgId, userId, runId, verifiedStepId: send.id, verifiedExecutedSource: proof,
      verifiedPublishDecisionId: decisionId, orgWriteAuthority: { orgId, lease: "run-lease" } } as McpRequestContext;
    const results: Result[] = [];
    for (const call of requiredOnly ? ids : renderCalls(send.data.user)) {
      const args = tool.inputSchema.parse(call);
      results.push(await mcpRequestContextStorage.run(frame, () => registry[tool.name]!.handler(args, {})));
    }
    return results;
  }

  const first = await start();
  expect(first).toHaveLength(approved.length);
  for (const result of first) expect(result.isError, JSON.stringify(result)).toBeFalsy();
  expect(provider.send.mock.calls.map(([message]) => message)).toEqual(
    approved.map(({ email, subject, text }) => ({ to: [email], subject, textBody: text, fromEmail: inputs.senderEmail })),
  );
  const read = requiredOnly ? { stepId: send.id } : nodes.read_items_used.data.input;
  if (!requiredOnly) {
    expect(flow.control_flow_connections).toContainEqual(expect.objectContaining({
      from_node: { $component_ref: send.id }, to_node: { $component_ref: "read_items_used" },
    }));
    expect(nodes.read_items_used.data.tool).toBe("run_decision_items_used");
    expect(read).toEqual({ stepId: send.id });
  }
  expect(await readRunDecisionItemsUsed({ orgId, runId, ...read })).toEqual({
    decisionUsedWhole: false, items: ids.map((item) => ({ ...item, used: true, usedAt: expect.any(String) })),
  });

  const replay = await start();
  expect(replay).toHaveLength(approved.length);
  for (const result of replay) {
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("outward_effect_requires_recorded_decision:action_bound_item_already_consumed");
  }
  expect(provider.send).toHaveBeenCalledTimes(approved.length);
});
