import { openRunInputs, resolveTemplateInputSchema } from "../../../packages/agents/src/input-schema-resolver";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import { coreDelegatedChatAdmissionRecords } from "../../../packages/mcp-server/src/capability-plan";
import { createDelegatedChatAdmissionSnapshot } from "../../../packages/mcp-server/src/delegated-chat-admission";
import { mcpRequestContextStorage, selectDelegatedToolPolicy } from "../../../packages/mcp-server/src/request-context";
import {
  buildLlmMcpServerToolForChat, buildLlmMcpServerToolForWidget, buildLlmMcpServerToolForAgentRun,
} from "../../../packages/llm/src/mcp-access";
import { resolveOrgRoleForUser } from "@/lib/auth-session";
import * as audit from "@/lib/authz/audit";
import { lookupPrimitiveClassification } from "@/lib/authz/inventory-augment";
import { recognizeLifecycleViewEnvelope, LIFECYCLE_REFUSAL_RESULT } from "@/lib/assistant-runtime/lifecycle-view-envelope";
import {
  handleScheduleProposalRender, registerScheduleProposalPrimitive, SCHEDULE_PROPOSAL_TOOL_NAME as name,
} from "@/lib/lifecycle/schedule-proposal-mcp";

const { insert, consume, template } = vi.hoisted(() => ({
  insert: vi.fn(), consume: vi.fn(), template: vi.fn(),
}));
vi.mock("@/lib/auth-session", async (original) => ({
  ...await original<object>(),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateById: template,
  readCurrentRunStepToolPolicy: async () => ({ source: "fixture" }),
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  consumeRunActionDecision: consume,
}));
vi.mock("@cinatra-ai/agents/db", () => ({
  db: {
    insert: () => ({ values: insert }),
    delete: () => ({ where: async () => undefined }),
  },
}));
vi.mock("@cinatra-ai/mcp-server/credentials", async (original) => ({
  ...await original<object>(), getPublicMcpServerUrl: () => "https://example.test/api/mcp",
}));

const person = { userId: "reader", orgId: "org", platformRole: "member" } as const;
const args = { templateId: "template", schedule: { kind: "immediate" } };
function declare(field: Record<string, unknown>, required = ["topic"]) {
  template.mockResolvedValue({
    status: "published", id: args.templateId, orgId: person.orgId, inputSchema: { properties: { topic: field }, required },
  });
}
beforeEach(() => {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-schedule-inputs");
  vi.spyOn(audit, "logAuditEvent").mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  declare({ type: "string", title: "Topic", description: "What to cover" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it("keeps the same admission without an approval on chat, widget and agent run frames", async () => {
  template.mockResolvedValue({ status: "published", id: args.templateId, orgId: person.orgId, inputSchema: {} });
  const chat = { ...person, delegation: "chat" } as const;
  const widget = { ...person, delegation: "public_site_widget", kind: "wordpress", lifecycleRead: true,
    instanceId: "site", jti: "turn", parentJti: "parent", turnRunId: "turn-run" } as const;
  const run = { ...person, delegation: "agent_run" as const, runId: "run",
    oboCeiling: [{ tier: "organization" as const, id: person.orgId }], verifiedStepId: "step" };
  const issue = () => "fixture";
  const frames = [
    ["delegated-chat", { delegatedActor: chat, delegatedRestricted: true },
      await buildLlmMcpServerToolForChat("openai", chat, issue)],
    ["delegated-widget", { delegatedActor: widget },
      await buildLlmMcpServerToolForWidget("openai", widget, issue)],
    ["unrestricted", { ...run, delegatedActor: run, verifiedExecutedSource: {
      contextId: "context", stepId: "step", executionAttemptId: "attempt",
      sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
    } }, await buildLlmMcpServerToolForAgentRun("openai", run, issue)],
  ] as const;
  const snapshot = createDelegatedChatAdmissionSnapshot({
    rawRecords: [...coreDelegatedChatAdmissionRecords()], activationGeneration: 1, admissionGeneration: 1,
  });
  expect(lookupPrimitiveClassification(name)).toMatchObject({ resourceType: "agent_run", action: "read" });
  for (const [toolPolicyMode, frame, provider] of frames) {
    const policy = selectDelegatedToolPolicy(frame.delegatedActor);
    expect(policy.toolPolicyMode).toBe(toolPolicyMode);
    expect(provider?.approval).toBe("auto_execute");
    if (provider?.allowedTools) expect(provider.allowedTools).toContain(name);
    for (const previous of [true, false]) {
      const runtime = await createMcpRuntimeServer({
        name: "fixture", version: "1.0.0", ...policy,
        delegatedChatAdmissionSnapshot: snapshot,
        registerCapabilities(server) {
          if (!previous) return registerScheduleProposalPrimitive(server);
          registerScheduleProposalPrimitive({
            ...server,
            registerTool: ((tool: string, config: { annotations: object }, handler: unknown) =>
              Reflect.apply(server.registerTool, server, [tool, {
                ...config, annotations: { ...config.annotations, readOnlyHint: true, idempotentHint: true },
              }, handler])) as unknown as typeof server.registerTool,
          });
        },
        onCapabilityPlan(plan) {
          expect(plan.servable.find((p) => p.name === name)).toMatchObject({
            declaredClass: "read", declaredOutward: null,
          });
        },
      });
      const registry = (runtime as unknown as { _registeredTools: Record<string, {
        annotations: { readOnlyHint: boolean };
        handler: (input: unknown, extra: unknown) => ReturnType<typeof handleScheduleProposalRender>;
      }> })._registeredTools;
      expect(registry[name].annotations.readOnlyHint).toBe(previous);
      const result = await mcpRequestContextStorage.run({ ...person, ...frame },
        () => registry[name].handler(args, {}));
      expect(result.structuredContent).toMatchObject({ viewType: "trigger_schedule_proposal" });
    }
  }
  expect(insert).toHaveBeenCalledTimes(6);
  expect(insert).toHaveBeenLastCalledWith(expect.objectContaining({ inputParams: "{}" }));
  expect(consume).not.toHaveBeenCalled();
});

async function answer(inputParams?: string) {
  const result = await mcpRequestContextStorage.run(person,
    () => handleScheduleProposalRender({ ...args, inputParams }));
  expect(recognizeLifecycleViewEnvelope({
    serverLabel: "cinatra", toolName: name, result: result.content[0].text,
  })).toBeNull();
  expect(insert).not.toHaveBeenCalled();
  return result;
}

it("asks in conversation for absent and blank inputs and returns the declaration", async () => {
  for (const value of [undefined, '{"topic":"  "}']) {
    expect((await answer(value)).structuredContent).toEqual({
      result: expect.stringMatching(/ask.*call again/i),
      missing: [{ name: "topic", title: "Topic", type: "string", description: "What to cover" }],
    });
  }
  declare({ type: "integer", default: 0 });
  expect((await answer()).structuredContent.missing).toMatchObject([{ name: "topic", default: 0 }]);
});

it("asks about ordinary object inputs and built-in setup fields in chat", async () => {
  for (const field of [
    { type: "object" },
    { type: "object", properties: { type: { enum: ["artifact"] } } },
    { type: "string", "x-renderer": null },
    { type: "string", "x-renderer": "@cinatra-ai/agent-builder:grouped-setup-form" },
    { type: "string", "x-renderer": "@cinatra-ai/agent-builder:schema-field-fallback" },
  ]) {
    declare(field);
    expect((await answer()).structuredContent.missing).toMatchObject([{ name: "topic" }]);
  }
});

it.each([
  ["absent", {}, {}],
  ["blank", {}, { topic: "" }],
  ["null", {}, { topic: null }],
  ["empty array", { type: "array" }, { topic: [] }],
  ["empty object", { type: "object" }, { topic: {} }],
  ["blank with default", { default: "rain" }, { topic: "" }],
  ["valid", {}, { topic: "orchards" }],
  ["object", { type: "object" }, { topic: { items: [0, false, null] } }],
  ["number as text", { type: "number" }, { topic: "3" }],
  ["above maximum", { type: "number", maximum: 2 }, { topic: 3 }],
  ["long text", { maxLength: 2 }, { topic: "rain" }],
  ["unknown name", {}, { topic: "rain", extra: true }],
  ["object as text", { type: "object" }, { topic: "rain" }],
  ["object as blank", { type: "object" }, { topic: "" }],
  ["object as null", { type: "object" }, { topic: null }],
  ["own control", { "x-renderer": "example:picker" }, {}],
  ["blank title", { title: " " }, {}],
] as const)("proposal agrees with an immediate start for %s", async (kind, field, inputParams) => {
  const topic = { type: "string", title: "Topic", ...field };
  const inputSchema = { properties: { topic }, required: ["topic"] };
  const immediate = await openRunInputs({
    schema: await resolveTemplateInputSchema({ inputSchema }),
    inputParams, packageName: "<unknown agent>",
  }).catch((error: Error) => error.message);
  template.mockResolvedValue({ status: "published", id: args.templateId, orgId: person.orgId, inputSchema });
  const result = await mcpRequestContextStorage.run(person,
    () => handleScheduleProposalRender({ ...args, inputParams: JSON.stringify(inputParams) }));
  if (typeof immediate === "string") {
    expect(result.content[0].text).toBe(immediate);
    expect(console.warn).toHaveBeenLastCalledWith("[schedule-proposal] refused stage=cannot_start");
  } else if (immediate.length) {
    if (kind === "own control") {
      expect(result.content[0].text).toMatch(/run page.*form/i);
    } else {
      expect(result.structuredContent.missing).toEqual(immediate.map(name =>
        expect.objectContaining({ name, title: topic.title.trim() || name })));
    }
  } else {
    expect(result.structuredContent.viewType).toBe("trigger_schedule_proposal");
    expect(JSON.parse(insert.mock.calls[0][0].inputParams)).toEqual(inputParams);
    return;
  }
  expect(insert).not.toHaveBeenCalled();
  expect(result.structuredContent.viewType).toBeUndefined();
});

it("sends the whole request to the run page if one open field has its own control", async () => {
  template.mockResolvedValue({
    status: "published", id: args.templateId, orgId: person.orgId,
    inputSchema: { properties: { topic: {}, file: { "x-renderer": "example:picker" } }, required: ["topic", "file"] },
  });
  expect((await answer()).content[0].text).toMatch(/run page.*form/i);
});

it("keeps input guidance within the template's organization", async () => {
  template.mockResolvedValueOnce({
    status: "published", id: args.templateId, orgId: "other", inputSchema: { required: ["topic"], properties: { topic: { type: "string" } } },
  });
  expect((await answer()).content[0].text).toBe(LIFECYCLE_REFUSAL_RESULT);
  expect(console.warn).toHaveBeenLastCalledWith("[schedule-proposal] refused stage=cross_org");
});

it("keeps inputs for a hidden-only template", async () => {
  declare({ type: "string", "x-hidden": true, default: "hidden" });
  const result = await mcpRequestContextStorage.run(person, () => handleScheduleProposalRender(args));
  expect(result.structuredContent.viewType).toBe("trigger_schedule_proposal");
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ inputParams: "{}" }));
});

it("stores even an empty object for optional inputs and returns no token on insert failure", async () => {
  declare({ type: "string" }, []);
  insert.mockRejectedValueOnce(new Error("private"));
  const result = await mcpRequestContextStorage.run(person,
    () => handleScheduleProposalRender(args));
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ inputParams: "{}" }));
  expect(result.content[0].text).toBe(LIFECYCLE_REFUSAL_RESULT);
  expect(console.warn).toHaveBeenLastCalledWith("[schedule-proposal] refused stage=threw");
});

it.each([
  ["draft", "other", "member", "member", false],
  ["archived", "other", "member", "member", false],
  ["draft", person.userId, "member", "member", true],
  ["draft", "other", "org_admin", "member", true],
  ["archived", "other", "org_owner", "member", true],
  ["draft", "other", "member", "platform_admin", true],
  ["draft", null, "member", "member", true],
  ["published", "other", "member", "member", true],
] as const)("limits %s guidance for creator %s and roles %s/%s", async (status, creatorId, org, platformRole, allowed) => {
  vi.mocked(resolveOrgRoleForUser).mockResolvedValue(org);
  template.mockResolvedValueOnce({
    id: args.templateId, orgId: person.orgId, creatorId, status,
    inputSchema: { properties: { secret: { description: "private", default: "hidden" } }, required: ["secret"] },
  });
  const result = await mcpRequestContextStorage.run({ ...person, platformRole }, () => handleScheduleProposalRender(args));
  if (allowed) {
    expect(result.structuredContent.missing).toMatchObject([{ name: "secret", default: "hidden" }]);
  } else {
    expect(console.warn).toHaveBeenLastCalledWith("[schedule-proposal] refused stage=unknown_agent");
    template.mockResolvedValueOnce(null);
    expect(result).toEqual(await answer());
    expect(result.content[0].text).toBe(LIFECYCLE_REFUSAL_RESULT);
    expect(JSON.stringify(result)).not.toContain("secret");
  }
  expect(insert).not.toHaveBeenCalled();
});
