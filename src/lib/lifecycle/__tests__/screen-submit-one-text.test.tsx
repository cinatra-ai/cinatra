import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "@cinatra-ai/agents/agent-builder-ids";
import { carryGateAnswer } from "@cinatra-ai/agents/hitl-gate-submit";
import { approveReviewTaskInternal } from "@cinatra-ai/agents/review-task-actions";
import { registerBoundScreenFillPrimitive } from "../bound-screen-fill-mcp";
import { registerLentActionPrimitive } from "../lent-action-mcp";
import { encodeLifecycleGateRef } from "../lifecycle-card-ref";
import { mintLentActionGrant } from "../lent-action-grant";

const world = vi.hoisted(() => ({
  RUN: "run-1",
  STEP: "wayflow-step-1",
  schema: {} as Record<string, unknown>,
  values: {} as Record<string, unknown>,
  xRenderer: "",
  frame: undefined as Record<string, unknown> | undefined,
  rows: [] as { runId: string; messageId: string; fill: { ref: string; values: Record<string, unknown> } }[],
  files: [] as Record<string, unknown>[],
}));

const flow = vi.hoisted(() => ({
  send: vi.fn(async (_input: { message: { parts: { text: string }[] } }) =>
    ({ id: "step-1", contextId: "ctx", status: { state: "completed" } })),
  record: vi.fn(async (_input: { submittedValues: unknown }) => "prompt"),
}));
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: { getStore: () => world.frame } }));
vi.mock("../lent-action-grant-store", () => ({
  lentActionGrantIsSpendable: async () => true,
  consumeLentActionGrant: async () => ({ outcome: "consumed", messageText: "send it" }),
}));
vi.mock("../bound-turn-actor", () => ({
  resolveBoundTurnActor: async () => ({ actor: { userId: PERSON.userId }, orgId: PERSON.orgId, roleHints: {} }),
}));
vi.mock("../run-window-turn", () => ({ canActorRespondToRun: async () => true }));
vi.mock("../bound-reference-resolver", () => ({
  controlsLentBy: () => ["fill", "submit"],
  resolveBoundReference: async () => ({
    kind: "hitl_screen", runId: world.RUN, screenRef: world.STEP, xRenderer: world.xRenderer,
    form: { schema: world.schema, values: world.values },
  }),
}));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  appendRunWindowMessage: async (row: typeof world.rows[number]) => world.rows.push(row),
  readRunWindowMessages: async (runId: string) => world.rows.filter((row) => row.runId === runId),
  readRunWindowFillsForMessage: async (runId: string, ref: string, messageId: string) =>
    world.rows.filter((row) => row.runId === runId && row.messageId === messageId && row.fill.ref === ref)
      .map((row) => row.fill),
  readRunWindowAttachmentsForMessage: async () => world.files,
}));

vi.mock("../../../../packages/agents/src/store", () => ({
  readAgentRunByTaskId: async () => ({
    id: world.RUN, templateId: "tpl", status: "pending_approval", a2aContextId: "ctx", orgId: PERSON.orgId,
  }),
  readAgentRunById: async () => null,
  readAgentTemplateById: async () => ({
    packageName: "@example/agent", sourceType: "internal",
    approvalPolicy: { steps: [{ stepNumber: 1, inputMessageSchema: world.schema }] },
  }),
  readRunCoOwners: async () => [],
  readRunPauseSteps: async () => null,
  setAgentRunTokenHash: vi.fn(),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../../../../packages/agents/src/agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: async () => ({
    runId: world.RUN, reviewTaskId: world.STEP, inputSchema: world.schema,
    xRenderer: world.xRenderer, values: world.values, materializedAt: "2026-12-19T00:00:00.000Z",
  }),
  captureHitlPromptForContinue: flow.record,
  recordSuccessfulContinue: vi.fn(async () => undefined),
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../../../../packages/agents/src/run-pause-claim", async (orig) => ({
  ...(await orig<object>()),
  ...(await import("../../../../packages/agents/src/__tests__/pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../../../../packages/agents/src/publish-decision-store", () => ({
  readLatestDecisionForRun: async () => null,
  readUnusedReleasedDecisionId: async () => null,
}));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("../../../../packages/agents/src/db", () => ({ db: {}, agentBuilderPool: { on() {}, listenerCount: () => 1 } }));
vi.mock("../../../../packages/agents/src/auth-policy", () => ({ resolveEffectivePolicy: vi.fn(), enforceRunAccess: vi.fn() }));
vi.mock("../../../../packages/agents/src/agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: async () => ({ sendTask: flow.send }),
  rememberLatestWayflowGateTask: vi.fn(),
  resolveLatestWayflowGateTaskId: async () => null,
}));
vi.mock("../../../../packages/agents/src/execution", () => ({ handleResumedLegTaskState: vi.fn() }));

const FILE = { artifactId: "file", representationRevisionId: "revision", digest: "sha256:x", mime: "text/plain", originKind: "upload" as const };
const text = { type: "string" };
const PERSON = { userId: "user-1", orgId: "org-1" };
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-screen-submit-parity");
  vi.stubEnv("WAYFLOW_BASE_URL", "http://flow.test");
  world.rows = [];
  world.files = [];
  world.xRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
});
afterEach(() => { vi.unstubAllEnvs(); });

async function ask(values: Record<string, unknown>) {
  type Handler = (input: unknown) => Promise<{ structuredContent: Record<string, unknown> }>;
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _options: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  };
  registerBoundScreenFillPrimitive(server as never);
  registerLentActionPrimitive(server as never);
  const ref = encodeLifecycleGateRef({ runId: world.RUN, reviewTaskId: world.STEP })!;
  const minted = mintLentActionGrant({ ...PERSON, messageId: "message-1", cardRef: ref, control: "submit" })!;
  world.frame = { ...PERSON, lentActionGrant: minted.grant };
  const fill = await handlers.get("lifecycle_bound_screen_fill")!({ ref, values });
  expect(fill.structuredContent).toMatchObject({ ok: true, placed: Object.keys(values) });
  expect(world.rows).toHaveLength(1);
  const submit = await handlers.get("lifecycle_bound_card_decide")!({ ref, control: "submit" });
  expect(submit.structuredContent).toMatchObject({ ok: true, outcome: { kind: "submitted" } });
}

function result() {
  expect(flow.send).toHaveBeenCalledTimes(1);
  expect(flow.record).toHaveBeenCalledTimes(1);
  return [flow.send.mock.calls[0]![0].message.parts[0]!.text, flow.record.mock.calls[0]![0].submittedValues];
}

const object = '{"a":1}';
const literal = '{"text":""}';
const choice = { ...text, oneOf: ["send", "wait", object].map((value) => ({ const: value, title: value })) };
const file = (words: string) => ({ text: words, attachments: [FILE] });
const json = JSON.stringify;
const rows = ["address", "userResponse"].flatMap((name) => {
  const given = (words: string) => ({ [name]: words });
  const wire = name === "userResponse";
  const history = (words: string) => wire ? null : given(words);
  const label = (title: string) => wire ? "button differs: " + title : title;
  const attached = file(json(given("x")));
  return [
    { title: label("text"), words: "x", button: ["x", history("x")], ask: "x" },
    { title: "button differs: optional empty", words: "", button: ["{}", {}], ask: json(given("")) },
    { title: "button differs: white space", words: "  ", button: ["{}", {}], ask: json(given("  ")) },
    { title: label("enum"), field: { ...text, enum: ["send", "wait"] }, words: "send", button: ["send", history("send")], ask: "send" },
    { title: label("generic oneOf"), field: choice, words: "send", button: ["send", history("send")], ask: "send" },
    { title: "button differs: object choice", field: choice, words: object, refused: /Decision answer rejected/, ask: object },
    { title: label("literal number"), words: "42", button: ["42", history("42")], ask: "42" },
    { title: label("literal object"), words: '{"tone":"warm"}', button: ['{"tone":"warm"}', wire ? { tone: "warm" } : given('{"tone":"warm"}')], ask: '{"tone":"warm"}' },
    { title: "button differs: literal envelope", words: literal, refused: /no answer arrived/, ask: json(given(literal)) },
    { title: "button differs: file", words: "x", files: [FILE], button: wire ? ["x", null] : [json(file("x")), file("x")], ask: json(file("x")) },
  ].map((row) => ({ ...row, name, values: given(row.words), recorded: row.files ? attached : given(row.words) }));
});

it.each(rows)("$name $title", async (row) => {
  const schema = { type: "object", properties: { [row.name]: row.field ?? text }, required: row.words.trim() ? [row.name] : [] };
  world.schema = schema;
  world.files = row.files ?? [];
  const payload = carryGateAnswer({
    schema, reviewTaskId: world.STEP, xRenderer: world.xRenderer, payload: row.values, attachments: row.files,
  });
  const press = approveReviewTaskInternal(world.STEP, PERSON.userId, payload);
  if (row.refused) {
    await expect(press).rejects.toThrow(row.refused);
    expect(flow.send).not.toHaveBeenCalled();
    expect(flow.record).not.toHaveBeenCalled();
  } else {
    await press;
    expect(result()).toEqual(row.button);
  }
  vi.clearAllMocks();
  await ask(row.values);
  expect(result()).toEqual([row.ask, row.recorded]);
});

it.each([
  { title: "several fields", fields: { address: text, note: text }, values: { address: "x", note: "y" } },
  { title: "decision", fields: { address: { ...choice, "x-required": true } }, values: { address: "send" } },
  { title: "read-only", fields: { address: { ...text, readOnly: true } }, values: { address: "x" } },
  { title: "own component", fields: { address: text }, values: { address: "x" }, renderer: "custom" },
])("asking keeps the fields for $title", async ({ fields, values, renderer }) => {
  world.schema = { type: "object", properties: fields };
  if (renderer) world.xRenderer = renderer;
  await ask(values);
  expect(result()).toEqual([json(values), values]);
});
