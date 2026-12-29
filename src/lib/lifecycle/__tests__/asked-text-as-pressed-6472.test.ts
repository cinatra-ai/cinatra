import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { GATE_DRAWING_HINT } from "@cinatra-ai/agent-ui-protocol";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "@cinatra-ai/agents/agent-builder-ids";
import { buildChatGateSubmitPayload, buildSchemaFieldGatePayload, carryGateAnswer } from "@cinatra-ai/agents/hitl-gate-submit";
import { approveReviewTaskInternal } from "@cinatra-ai/agents/review-task-actions";
import { registerBoundScreenFillPrimitive } from "../bound-screen-fill-mcp";
import { buildScreenSubmitValues, registerLentActionPrimitive } from "../lent-action-mcp";
import { mintLentActionGrant } from "../lent-action-grant";
import { encodeLifecycleGateRef } from "../lifecycle-card-ref";

const person = { userId: "user-1", orgId: "org-1" };
const frame = { ...person, lentActionGrant: "" };
const run = {
  id: "run-1", templateId: "tpl-1", status: "pending_approval", pauseGeneration: 1,
  runBy: person.userId, orgId: person.orgId, a2aContextId: "ctx-1",
};
const file = {
  artifactId: "a", representationRevisionId: "r", digest: "d", mime: "text/plain", originKind: "upload" as const,
};
const { readScreen, readGate, capture, send, setup, append, attachments, template } = vi.hoisted(() => ({
  readScreen: vi.fn(),
  readGate: vi.fn(),
  capture: vi.fn(async (_input: { submittedValues: unknown }) => null),
  send: vi.fn(async (_input: { message: { parts: { text: string }[] } }) => ({
    id: "next", contextId: "ctx-1", status: { state: "completed" },
  })),
  setup: vi.fn(async (_id: string, _merge: SQL) => undefined),
  append: vi.fn(async (_row: { fill: { ref: string; values: Record<string, unknown> } }) => undefined),
  attachments: vi.fn(),
  template: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: { getStore: () => frame } }));
vi.mock("../bound-turn-actor", () => ({
  resolveBoundTurnActor: async () => ({ actor: { ...person, actorType: "human" }, orgId: person.orgId, roleHints: {} }),
}));
vi.mock("../lent-action-grant-store", () => ({
  lentActionGrantIsSpendable: async () => true,
  consumeLentActionGrant: async () => ({ outcome: "consumed", messageText: "send it" }),
}));
vi.mock("../run-window-turn", () => ({ canActorRespondToRun: async () => true }));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({
  enforceReviewRunAccess: async () => ({ ok: true }),
  readGatePinnedTargets: async () => ({ status: "absent" }),
}));
vi.mock("@cinatra-ai/agents/trigger-store", () => ({ readRunTriggerByRunId: vi.fn() }));
vi.mock("@cinatra-ai/agents/recommendation-hold", () => ({ decodeRecommendationHoldRef: () => null }));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  appendRunWindowMessage: append,
  readRunWindowMessages: async () => [],
  readRunWindowFillsForMessage: async () => append.mock.calls.map(([row]) => row.fill),
  readRunWindowAttachmentsForMessage: attachments,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readLatestDurableHitlGateArtifact: readScreen,
  readAgentRunByTaskId: async () => run,
  readAgentRunById: async () => run,
  readAgentTemplateById: template,
  readRunCoOwners: async () => [],
  readRunPauseSteps: async () => null,
  transitionRunStatus: async () => undefined,
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ readLatestAgUiInterrupt: async () => null }));
vi.mock("../../../../packages/agents/src/agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: readGate,
  captureHitlPromptForContinue: capture,
}));
vi.mock("../../../../packages/agents/src/auth-policy", () => ({
  resolveEffectivePolicy: () => ({}), enforceRunAccess: async () => undefined,
}));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));
vi.mock("../../../../packages/agents/src/agent-run-serde", () => ({
  assertAgentRunDispatchAuthorized: async () => undefined,
}));
vi.mock("../../../../packages/agents/src/publish-decision-actions", () => ({
  assertNoOpenPublishDecision: async () => undefined,
}));
vi.mock("../../../../packages/agents/src/run-pause-claim", async () =>
  (await import("../../../../packages/agents/src/__tests__/pause-claim-test-fake")).pauseClaimFake);
vi.mock("../../../../packages/agents/src/wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: async () => ({}),
}));
vi.mock("../../../../packages/agents/src/wayflow-url", () => ({
  resolveWayflowUrl: () => "http://wayflow.test", WAYFLOW_A2A_TIMEOUT_MS: 60000, createWayflowFetch: () => fetch,
}));
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: async () => ({ sendTask: send }),
  resolveLatestWayflowGateTaskId: async () => null,
  rememberLatestWayflowGateTask: async () => undefined,
}));
vi.mock("../../../../packages/agents/src/execution", () => ({ handleResumedLegTaskState: vi.fn() }));
vi.mock("../../../../packages/agents/src/input-schema-resolver", () => ({
  resolveTemplateInputSchema: async (t: { inputSchema: unknown }) => t.inputSchema,
  assertValuesMatchDeclaredObjectTypes: vi.fn(),
}));
vi.mock("../../../../packages/agents/src/resume-run-from-setup-approval", () => ({
  resumeRunFromSetupApproval: setup,
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "execute" },
}));

type Tool = (input: Record<string, unknown>) => Promise<{ structuredContent: unknown }>;
const tools = new Map<string, Tool>();
const server = {
  registerTool(name: string, _config: unknown, handler: Tool) { tools.set(name, handler); },
} as unknown as McpRuntimeToolServer;
registerBoundScreenFillPrimitive(server);
registerLentActionPrimitive(server);

const textField = { type: "string" };
function question(properties: Record<string, unknown> = { address: textField }, required = Object.keys(properties)) {
  return { type: "object", properties, required };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-asked-text-6472");
});
afterEach(() => { vi.unstubAllEnvs(); });

function park(inputSchema: Record<string, unknown> = question(), xRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID, reviewTaskId = "wayflow-task-1", values = {}) {
  const gate = { runId: run.id, reviewTaskId, inputSchema, xRenderer, values };
  readScreen.mockResolvedValue(gate);
  readGate.mockResolvedValue(gate);
  template.mockResolvedValue({
    id: run.templateId, packageName: "@cinatra-ai/example", sourceType: "internal", inputSchema,
    approvalPolicy: { steps: [{ nodeType: "input_message", inputMessageSchema: inputSchema }] },
  });
  return gate;
}

function result() {
  expect(send).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledTimes(1);
  return {
    text: send.mock.calls[0]![0].message.parts[0]!.text,
    submittedValues: capture.mock.calls[0]![0].submittedValues,
  };
}

async function ask(gate: ReturnType<typeof park>, values: Record<string, unknown>, files: typeof file[] = []) {
  const ref = encodeLifecycleGateRef({ runId: gate.runId, reviewTaskId: gate.reviewTaskId })!;
  frame.lentActionGrant = mintLentActionGrant({ ...person, messageId: "msg-1", cardRef: ref, control: "submit" })!.grant;
  attachments.mockResolvedValue(files);
  const fill = await tools.get("lifecycle_bound_screen_fill")!({ ref, values });
  expect(fill.structuredContent).toMatchObject({ ok: true });

  // Submit gets one fresh resolution after the fill.
  readScreen.mockReset().mockResolvedValueOnce(gate).mockRejectedValue(new Error("second read"));
  const decision = await tools.get("lifecycle_bound_card_decide")!({ ref, control: "submit" });
  expect(decision.structuredContent).toMatchObject({ ok: true, outcome: { kind: "submitted" } });
  expect(readScreen).toHaveBeenCalledTimes(1);
}

const plain: { name: string; text: string; optional?: boolean; field?: string; stored?: Record<string, unknown>; hint?: null }[] = [
  { name: "word", text: "hello" },
  { name: "lines", text: "one\ntwo\nthree" },
  { name: "quotes", text: 'say "hello"' },
  { name: "spaces", text: "  hello  " },
  { name: "optional", text: "hello", optional: true },
  { name: "another field name", text: "hello", field: "stepNumber" },
  { name: "a numbered step", text: "hello", stored: { stepNumber: 1 } },
  { name: "values of the run beside the question", text: "hello", stored: { stepNumber: 1, city: "Paris", output: { a: 1 } } },
  { name: "a stored answer that is changed", text: "hello", stored: { stepNumber: 1, address: "old" } },
  // The host writes the key on every step pause, with null for a step without a hint.
  { name: "a step without a drawing hint", text: "hello", hint: null },
];

it("Continue: a question with userResponse and a city keeps the city", async () => {
  const schema = question({ userResponse: textField, city: textField });
  const { reviewTaskId } = park(schema);
  const next = { userResponse: "hello", city: "Paris" };
  const payload = carryGateAnswer({ reviewTaskId, schema, payload: buildSchemaFieldGatePayload({ schema, next }) });
  await approveReviewTaskInternal(reviewTaskId, person.userId, payload);
  expect(result()).toEqual({
    text: "hello",
    submittedValues: { approved: true, approvedAt: expect.any(String), city: "Paris" },
  });
});

// red-first-expect: asking should match Continue
it.each(plain)("$name", async ({ text, optional, field = "address", stored = {}, hint }) => {
  const schema = {
    ...question({ [field]: textField }, optional ? [] : [field]),
    ...(hint === null ? { [GATE_DRAWING_HINT]: null } : {}),
  };
  const gate = park(schema, undefined, undefined, stored);
  const values = { [field]: text };
  const { reviewTaskId, xRenderer } = gate;
  const payload = carryGateAnswer({ reviewTaskId, schema, payload: buildSchemaFieldGatePayload({ schema, next: values }) });
  await approveReviewTaskInternal(reviewTaskId, person.userId, payload);
  const pressed = result();
  expect(pressed).toEqual({ text, submittedValues: values });
  vi.clearAllMocks();
  await ask(gate, values);
  expect(result(), "asking should match Continue").toEqual(pressed);
  const asked = await buildScreenSubmitValues({
    reviewTaskId, schema, xRenderer, fieldName: undefined, current: stored, fills: [values], attachments: [],
  });
  expect(asked).toEqual({ ...(payload as Record<string, unknown>), approvedAt: expect.any(String) });
});

const withFile = { text: '{"address":"x"}', attachments: [file] };
const envelope = JSON.stringify({ text: "x", attachments: [file] });
const address = (extra: Record<string, unknown>) => question({ address: { ...textField, ...extra } });

type MainCase = {
  name: string;
  values: Record<string, string>;
  current?: Record<string, string>;
  schema?: Record<string, unknown>;
  renderer?: string;
  files?: typeof file[];
  sent: string | null;
  merge?: string;
};

const withCity = question({ address: textField, city: { ...textField, readOnly: true } }, ["address"]);

const unchanged: MainCase[] = [
  { name: "read-only city", schema: withCity, values: { address: "x" }, sent: '{"address":"x"}' },
  {
    name: "current city", schema: withCity, current: { city: "Paris" }, values: { address: "x" },
    sent: '{"city":"Paris","address":"x"}',
  },
  {
    name: "hidden city", schema: question({ address: textField, city: { ...textField, "x-hidden": true } }, ["address"]),
    values: { address: "x" }, sent: '{"address":"x"}',
  },
  {
    name: "declared approvedAt", schema: question({ address: textField, approvedAt: textField }, ["address"]),
    values: { address: "x" }, sent: '{"address":"x"}',
  },
  ...["userResponse", "userResponseFieldName", "approvalNote"].map((name) => ({
    name, schema: question({ [name]: textField }), values: { [name]: "  hello  " }, sent: `{"${name}":"  hello  "}`,
  })),
  {
    name: "userResponse and a city", schema: question({ userResponse: textField, city: textField }),
    values: { userResponse: "hello", city: "Paris" }, sent: '{"userResponse":"hello","city":"Paris"}',
  },
  { name: "marker", values: { address: "[Approved by operator]" }, sent: '{"address":"[Approved by operator]"}' },
  { name: "envelope", values: { address: '{"text":"x"}' }, sent: '{"address":"{\\"text\\":\\"x\\"}"}' },
  { name: "envelope with file", values: { address: envelope }, sent: JSON.stringify({ address: envelope }) },
  { name: "empty", values: { address: "" }, sent: '{"address":""}' },
  { name: "blanks", values: { address: "   " }, sent: '{"address":"   "}' },
  { name: "number", values: { address: "42" }, sent: '{"address":"42"}' },
  { name: "object", values: { address: '{"tone":"warm"}' }, sent: '{"address":"{\\"tone\\":\\"warm\\"}"}' },
  { name: "boolean", values: { address: "true" }, sent: '{"address":"true"}' },
  { name: "quoted boolean", values: { address: '"true"' }, sent: '{"address":"\\"true\\""}' },
  { name: "enum", values: { address: "x" }, schema: address({ enum: ["x", "y"] }), sent: '{"address":"x"}' },
  {
    name: "oneOf", values: { address: "x" }, schema: address({ oneOf: [{ const: "x", title: "X" }] }),
    sent: '{"address":"x"}',
  },
  { name: "fact", values: { address: "x" }, schema: address({ readOnly: true }), sent: '{"address":"x"}' },
  {
    name: "two fields", values: { address: "x", city: "y" }, schema: question({ address: textField, city: textField }),
    sent: '{"address":"x","city":"y"}',
  },
  {
    name: "one of two filled", values: { address: "x" }, schema: question({ address: textField, city: textField }, ["address"]),
    sent: '{"address":"x"}',
  },
  {
    name: "approvedAt", values: { approvedAt: "x" }, schema: question({ approvedAt: textField }),
    sent: '{"approvedAt":"x"}',
  },
  {
    name: "choiceRetryRecord", values: { choiceRetryRecord: "x" }, schema: question({ choiceRetryRecord: textField }),
    sent: '{"choiceRetryRecord":"x"}',
  },
  { name: "file", values: { address: "x" }, files: [file], sent: JSON.stringify(withFile) },
  {
    name: "drawing hint", values: { address: "x" },
    schema: { ...question(), [GATE_DRAWING_HINT]: { type: "card_list", title: "Streets", items: [{ title: "Main Street" }] } },
    sent: '{"address":"x"}',
  },
  { name: "component", values: { address: "x" }, renderer: "custom", sent: '{"address":"x"}' },
  { name: "setup", values: { address: "x" }, sent: null, merge: '{"address":"x"}' },
];

it.each(unchanged)("unchanged: $name", async ({ schema, renderer, current, values, files, sent, merge }) => {
  await ask(park(schema, renderer, merge ? "setup-" + run.id : undefined, current), values, files);
  if (sent === null) {
    expect(setup).toHaveBeenCalledTimes(1);
    expect(setup.mock.calls[0]![1].queryChunks).toContain(merge);
    expect(send).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    return;
  }
  expect(result()).toEqual({ text: sent, submittedValues: JSON.parse(sent) });
});

it.each(unchanged)("same payload: $name", async ({
  schema = question(), renderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID, current = {}, values, files = [], merge,
}) => {
  const reviewTaskId = merge ? "setup-" + run.id : "wayflow-task-1";
  const fieldName = undefined;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const asked = await buildScreenSubmitValues({
      reviewTaskId, schema, xRenderer: renderer, fieldName, current, fills: [values], attachments: files,
    });
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId, fieldName, value: { ...current, ...values }, buffered: {}, pendingAttachments: files,
    });
    expect(asked).toStrictEqual(payload);
  } finally {
    vi.useRealTimers();
  }
});

// red-first-expect: asking should survive a failed gate read
it("sends text after a failed read", async () => {
  const gate = park();
  readGate.mockRejectedValue(new Error("unavailable"));
  await ask(gate, { address: "hello" });
  expect(readGate).toHaveBeenCalled();
  expect(result(), "asking should survive a failed gate read").toEqual({
    text: "hello", submittedValues: { address: "hello" },
  });
});
