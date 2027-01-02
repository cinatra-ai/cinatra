import { describe, it, expect, vi, beforeEach } from "vitest";

// Generic interrupt-value pass-through: when the gate's
// upstream emitted a flat JSON object as the last agent message, execution.ts
// must spread its keys into the renderer values generically (NOT special-cased
// to the context selector). These tests drive the real handleWayflowTaskState.

const { enrichSpy, onInterruptSpy } = vi.hoisted(() => {
  const enrichSpy = vi.fn(async (schema: unknown) => ({ ...(schema as object) }));
  const onInterruptSpy = vi.fn();
  return { enrichSpy, onInterruptSpy };
});

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    enrichSchemaWithResolvedData: enrichSpy,
    // The park seam reads the emitted gate back through this reader before a run
    // may enter `pending_approval`. Serve it from the adapter spy: the suite
    // stays hermetic (no Redis) and still drives the real verification.
    readLatestAgUiInterrupt: async () => {
      const last = onInterruptSpy.mock.calls.at(-1) as
        | [Record<string, unknown>, string, Record<string, unknown>, string, string?]
        | undefined;
      if (!last) return null;
      const [schema, xRenderer, values, reviewTaskId, fieldName] = last;
      return { schema, xRenderer, values, reviewTaskId, fieldName };
    },
    DualAdapterDispatch: class MockDualAdapterDispatch {
      onInterrupt = onInterruptSpy;
      onText = vi.fn();
      onTextChunk = vi.fn();
      onToolCall = vi.fn();
      onState = vi.fn();
      onError = vi.fn();
      onFinish = vi.fn();
      onResume = vi.fn();
    },
  };
});

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  // cinatra#3089: a pause reads the steps its dispatch compiled from the mounted source; none until the test binds them.
  readRunPauseSteps: vi.fn(async (): Promise<unknown> => { throw new Error("no pause steps were compiled from the source bound to the run"); }),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(code: string, msg: string) {
      super(msg);
      this.code = code;
    }
  },
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
// cinatra#3089: the steps the dispatch compiled from the mounted source and bound with it: here the template's policy as
// it was when the test bound it (a copy), never a later template read; with no policy, none compiled (the reader refuses).
function bindTemplate(t: unknown): void {
  storeMock.readAgentTemplateById.mockResolvedValue(t as never);
  const read = t as { approvalPolicy?: unknown } | null | undefined;
  if (read?.approvalPolicy === undefined || read.approvalPolicy === null) storeMock.readRunPauseSteps.mockRejectedValue(new Error("no pause steps were compiled from the source bound to the run"));
  else storeMock.readRunPauseSteps.mockResolvedValue({ approvalPolicy: structuredClone(read.approvalPolicy) });
}
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));

// Hermetic: the F1 latest-task write (execution.ts) is fail-closed real Redis
// at every interrupt-emit — stub it so this unit test never opens a real
// connection. All other a2a exports keep their real behavior.
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, rememberLatestWayflowGateTask: vi.fn(async () => undefined) };
});

import { handleWayflowTaskState } from "../execution";
// cinatra#1939 wave 2: handleWayflowTaskState now requires an org-write authority
// (§2d). transitionRunStatus is mocked here (no-op), so an inert member-shaped
// authority satisfies the type without affecting behavior.
const TEST_AUTHORITY = { orgId: "org-1", can: () => true };
import type { AgentRunRecord } from "../store";

function makeRun(inputParams: Record<string, unknown> = {}): AgentRunRecord {
  return {
    id: "run-ctx-1",
    templateId: "tmpl-1",
    versionId: null,
    runBy: "user-a",
    status: "running",
    inputParams,
    stepResults: null,
    startedAt: null,
    completedAt: null,
    error: null,
    title: null,
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: null,
    a2aTaskId: null,
    a2aContextId: null,
    parentRunId: null,
    agUiEnabled: null,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: null,
    producedReviewPark: null,
    authPolicy: null,
    orgId: "org-test",
    projectId: null,
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
    humanPresent: null, // cinatra#2067 presence discriminator (headless fixture)
    // cinatra#2928 lifecycle moment triple — a fixture run is at no moment.
    lifecycleMoment: null,
    lifecycleCardKind: null,
    lifecycleCardRef: null,
    executionAttemptId: null,
  };
}

function makeTemplate() {
  return {
    id: "tmpl-1",
    orgId: null,
    creatorId: null,
    name: "Context Agent",
    description: "",
    sourceNl: "",
    compiledPlan: [],
    inputSchema: { properties: {}, required: [] },
    outputSchema: null,
    taskSpec: null,
    status: "published",
    packageName: null,
    packageVersion: null,
    gatedSteps: [],
    triggerMode: "none",
    approvalPolicy: { steps: [] },
    agentDependencies: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  };
}

function taskWithAgentJson(json: unknown) {
  return {
    id: "task-ctx-1",
    contextId: "ctx-1",
    status: { state: "input-required", message: { parts: [] } },
    metadata: {},
    history: [
      {
        role: "agent",
        parts: [{ kind: "text", text: JSON.stringify(json) }],
      },
    ],
  };
}

describe("execution.ts — generic interrupt-output spread", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    bindTemplate(makeTemplate());
    storeMock.updateAgentRunA2ATaskId.mockResolvedValue(undefined);
    storeMock.updateAgentRunA2AContextId.mockResolvedValue(undefined);
  });

  it("spreads a context-selector JSON output → renderer receives candidates/selectedRefs/slotMeta", async () => {
    const run = makeRun();
    const payload = {
      candidates: [{ artifactId: "a1", representationRevisionId: "r1", semanticAssertionId: "s1" }],
      selectedRefs: [],
      slotMeta: { slotId: "offeringContext", resolutionMode: "accumulate", selectionMode: "interactive" },
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: taskWithAgentJson(payload),
    });

    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.candidates).toEqual(payload.candidates);
    expect(values.selectedRefs).toEqual([]);
    expect(values.slotMeta).toEqual(payload.slotMeta);
    // reserved `output` carries the raw JSON string (never clobbered).
    expect(typeof values.output).toBe("string");
  });

  it("is generic: an arbitrary JSON object's keys are spread (not context-specific)", async () => {
    const run = makeRun();
    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: taskWithAgentJson({ widgets: [1, 2, 3], note: "hello" }),
    });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.widgets).toEqual([1, 2, 3]);
    expect(values.note).toBe("hello");
  });

  it("does NOT spread when output is prose+JSON (existing data-review gates unaffected)", async () => {
    const run = makeRun();
    const task = {
      id: "task-ctx-2",
      contextId: "ctx-2",
      status: { state: "input-required", message: { parts: [] } },
      metadata: {},
      history: [
        {
          role: "agent",
          parts: [{ kind: "text", text: 'Here are recipients: {"confirmedRecipients":[]}' }],
        },
      ],
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    // No top-level confirmedRecipients spread — only `output` carries the prose.
    expect(values.confirmedRecipients).toBeUndefined();
    expect(typeof values.output).toBe("string");
  });

  it("parsed output does NOT clobber reserved `output`/`stepNumber`", async () => {
    const run = makeRun();
    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: taskWithAgentJson({ output: "INJECTED", stepNumber: 999, candidates: [] }),
    });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    // reserved output is the raw JSON string, not the injected "INJECTED".
    expect(values.output).not.toBe("INJECTED");
    expect(typeof values.output).toBe("string");
  });

  // #839: an InputMessageNode gate's declared DFE inputs (e.g. idea_selection_gate's
  // `ideas[]`) arrive via task.metadata.pendingApproval and must reach the renderer
  // EVEN WHEN history text is present (which otherwise wins the `output` slot).
  it("#839: surfaces a gate's pendingApproval inputs (ideas) alongside prose history", async () => {
    const run = makeRun();
    const ideas = [{ title: "Alpha" }, { title: "Beta" }];
    const task = {
      id: "task-idea-1",
      contextId: "ctx-idea-1",
      status: { state: "input-required", message: { parts: [] } },
      metadata: { pendingApproval: { ideas, agent_run_id: "run-ctx-1" } },
      // Non-JSON history: interruptOutput = this prose, spreadFromOutput = {},
      // so `ideas` is reachable ONLY via the pendingApproval gate-input merge.
      history: [
        { role: "agent", parts: [{ kind: "text", text: "Ideas are ready for review." }] },
      ],
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.ideas).toEqual(ideas);
    expect(values.agent_run_id).toBe("run-ctx-1");
    // history-derived output is preserved (not clobbered by the gate inputs).
    expect(values.output).toBe("Ideas are ready for review.");
  });

  it("#839/#1796: strips host TRANSPORT keys from surfaced gate inputs, and only those", async () => {
    const run = makeRun();
    const task = {
      id: "task-idea-2",
      contextId: "ctx-idea-2",
      status: { state: "input-required", message: { parts: [] } },
      metadata: {
        pendingApproval: {
          ideas: [{ title: "Alpha" }],
          output: "evil",
          stepNumber: 999,
          contentType: "extension-owned",
        },
      },
      history: [
        { role: "agent", parts: [{ kind: "text", text: "prose only" }] },
      ],
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.ideas).toBeDefined();
    // `output` and `stepNumber` are HOST transport: the host sets them from the
    // history-derived output and the WayFlow step number, so a gate input of the
    // same name must never shadow them.
    expect(values.output).not.toBe("evil");
    expect(values.stepNumber).not.toBe(999);
    // cinatra#1796: `contentType`/`contentBundle`/`summary` are NO LONGER
    // reserved. The host synthesized the reviewer envelope those names protected;
    // that synthesis is deleted, so there is nothing left for a gate input to
    // disable or shadow, and a gate that genuinely declares one of those names as
    // a render input now reaches its renderer.
    expect(values.contentType).toBe("extension-owned");
  });

  // #839: the strip must ALSO cover the history-EMPTY fallback, where
  // interruptOutput = JSON.stringify(pendingApproval) and spreadFromOutput
  // re-parses the whole (unfiltered) pendingApproval.
  it("#839/#1796: strips transport keys even when history is empty (pendingApproval fallback)", async () => {
    const run = makeRun();
    const task = {
      id: "task-idea-3",
      contextId: "ctx-idea-3",
      status: { state: "input-required", message: { parts: [] } },
      metadata: {
        pendingApproval: {
          ideas: [{ title: "Alpha" }],
          stepNumber: 999,
          contentType: "extension-owned",
        },
      },
      history: [], // EMPTY → spreadFromOutput = parsed pendingApproval (unfiltered)
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.ideas).toEqual([{ title: "Alpha" }]);
    expect(values.stepNumber).not.toBe(999);
    // Envelope names pass through on this path too (see the note above).
    expect(values.contentType).toBe("extension-owned");
  });

  // #1625 (D2): on the pinned runtime the a2a worker never writes
  // task.metadata (pendingApproval is empty {}), so the test-delivery gate
  // surfaces its DFE input VALUES to the renderer ONLY as a whole-object JSON
  // agent message (the opt-in `surfaceGateInputs` template). This host-side
  // regression proves that exact shape — task.metadata={} + JSON history — flows
  // through the generic spreadFromOutput path so the renderer receives
  // lastSendResult/gateCycle/defaults and the banner can render. execution.ts is
  // UNCHANGED; this locks the contract the D2 loader template depends on.
  it("D2: surfaces test-delivery gate values (lastSendResult/gateCycle/defaults) from a JSON agent message with empty metadata", async () => {
    const run = makeRun({ campaignId: "camp-1625" });
    const envelope = {
      lastSendResult: { ok: false, message: "Google OAuth is not connected." },
      gateCycle: 1,
      defaultRecipientEmail: "owner@example.com",
      defaultSelectionMode: "random_initial",
      defaultSpecificInitialDraftIds: ["d1"],
      defaultSpecificFollowUpDraftIds: [],
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: taskWithAgentJson(envelope), // metadata:{} (pin reality)
    });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.lastSendResult).toEqual({ ok: false, message: "Google OAuth is not connected." });
    expect(values.gateCycle).toBe(1);
    expect(values.defaultRecipientEmail).toBe("owner@example.com");
    expect(values.defaultSpecificInitialDraftIds).toEqual(["d1"]);
    // run.inputParams still merges underneath the spread gate values.
    expect(values.campaignId).toBe("camp-1625");
  });

  it("D2: first-entry all-null envelope surfaces lastSendResult=null (renderer shows no banner)", async () => {
    const run = makeRun({ campaignId: "camp-1625" });
    const firstVisit = {
      lastSendResult: null,
      gateCycle: null,
      defaultRecipientEmail: null,
      defaultSelectionMode: null,
      defaultSpecificInitialDraftIds: null,
      defaultSpecificFollowUpDraftIds: null,
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: taskWithAgentJson(firstVisit),
    });
    const values = onInterruptSpy.mock.calls[0]![2] as Record<string, unknown>;
    expect(values.lastSendResult).toBeNull();
    expect(values.gateCycle).toBeNull();
    expect(values.campaignId).toBe("camp-1625");
  });
});

// cinatra#5951: A DRAWING HINT IS NEVER READ FROM A RUN INPUT. The pause the
// host emits is handed to the real A2UI adapter: a run input named like the hint
// draws nothing of it, and a step whose own message carries one still draws it.
describe("execution.ts — a step's drawing hint comes from its own message, never a run input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    bindTemplate(makeTemplate());
    storeMock.updateAgentRunA2ATaskId.mockResolvedValue(undefined);
    storeMock.updateAgentRunA2AContextId.mockResolvedValue(undefined);
  });

  /** What the real A2UI adapter publishes for the pause the host emitted. */
  async function publishedFor(run: AgentRunRecord, task: Parameters<typeof handleWayflowTaskState>[0]["task"]) {
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task });
    expect(onInterruptSpy).toHaveBeenCalledTimes(1);
    const [schema, xRenderer, values, reviewTaskId] = onInterruptSpy.mock.calls[0]! as [
      Record<string, unknown>,
      string,
      Record<string, unknown>,
      string,
    ];
    const actual = (await vi.importActual("@cinatra-ai/agent-ui-protocol/server")) as {
      A2UiAdapter: new (runId: string, threadId: string, publish: (m: unknown) => Promise<void>) => {
        onInterrupt: (s: unknown, x: string, v: unknown, r: string) => void;
      };
    };
    const messages: unknown[] = [];
    new actual.A2UiAdapter(run.id, run.id, async (m) => void messages.push(m)).onInterrupt(schema, xRenderer, values, reviewTaskId);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return JSON.stringify(messages);
  }

  it("a run input named like the hint is no drawing hint of the step", async () => {
    const run = makeRun({ presentation: { type: "card_list", title: "A run input", items: [{ title: "Not a card" }] } });
    const published = await publishedFor(run, taskWithAgentJson({ note: "the step's own message" }));
    expect(published).not.toContain("Not a card");
  });

  // cinatra#5971: a hint is read only from the place the step declares
  // (`drawingHintFrom`); a step that declares none draws no hint from its own
  // message, whatever its keys are named. The declared place is proven in
  // drawing-hint-declared-place-5971.test.ts.
  // red-first-expect: expected '[{"version":"1.0","createSurface":{"s…' not to contain 'Idea one'
  it("a step that declares no place for a hint draws none from a message key named like the hint", async () => {
    const run = makeRun();
    const published = await publishedFor(
      run,
      taskWithAgentJson({ presentation: { type: "card_list", title: "Step ideas", items: [{ title: "Idea one" }] } }),
    );
    expect(published).not.toContain("Idea one");
  });

  // cinatra#5951: every step pause the host writes carries the key, null when
  // the step has no hint, so it is never read the way a pause from before the
  // key is read: a run input named like the hint stays data.
  // It failed first with cinatra#5951: the schema had no such key.
  it("a step pause without a hint carries the key as null and reads no hint from its values", async () => {
    const run = makeRun({ presentation: { type: "card_list", title: "A run input", items: [{ title: "Not a card" }] } });
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: taskWithAgentJson({ note: "the step's own message" }) });
    const [schema, , values, reviewTaskId] = onInterruptSpy.mock.calls[0]! as [Record<string, unknown>, string, Record<string, unknown>, string];
    expect(Object.prototype.hasOwnProperty.call(schema, "x-gate-drawing-hint")).toBe(true);
    expect(schema["x-gate-drawing-hint"]).toBeNull();
    const { gateDrawingHint } = await import("../hitl-gate-submit");
    expect(gateDrawingHint({ inputSchema: schema, reviewTaskId, currentValues: { ...run.inputParams, ...values } })).toBeNull();
  });

  // cinatra#5951: the null key does not cost a step its form surface. The form
  // reading admits the key only when null; the real A2UI adapter, given the
  // host's real form reading, still publishes the step's form.
  // It failed first with cinatra#5951: the schema had no such key.
  it("a step that gets a form surface still publishes it when its schema carries the null key", async () => {
    const run = makeRun();
    const task = {
      id: "task-form-5951",
      contextId: "ctx-form-5951",
      status: { state: "input-required", message: { parts: [] } },
      metadata: {
        pendingApproval: { type: "object", properties: { plinthNote: { type: "string", title: "Plinth note" } } },
      },
      history: [],
    };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY, runId: run.id, run, fromStatus: "running", task: task as never });
    const [schema, xRenderer, values, reviewTaskId] = onInterruptSpy.mock.calls[0]! as [Record<string, unknown>, string, Record<string, unknown>, string];
    expect(Object.prototype.hasOwnProperty.call(schema, "x-gate-drawing-hint")).toBe(true);
    const { readSchemaFieldGateForm } = await import("../hitl-gate-submit");
    const actual = (await vi.importActual("@cinatra-ai/agent-ui-protocol/server")) as {
      A2UiAdapter: new (
        runId: string,
        threadId: string,
        publish: (m: unknown) => Promise<void>,
        resolve?: unknown,
        readForm?: unknown,
      ) => { onInterrupt: (s: unknown, x: string, v: unknown, r: string) => void };
    };
    const messages: unknown[] = [];
    new actual.A2UiAdapter(run.id, run.id, async (m) => void messages.push(m), undefined, readSchemaFieldGateForm).onInterrupt(
      schema,
      xRenderer,
      values,
      reviewTaskId,
    );
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.stringify(messages)).toContain("Plinth note");
  });
});

describe("execution.ts: the ticks of a context card after a choice at the start (cinatra#7756)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichSpy.mockImplementation(async (schema: unknown) => ({ ...(schema as object) }));
    bindTemplate(makeTemplate());
    storeMock.updateAgentRunA2ATaskId.mockResolvedValue(undefined);
    storeMock.updateAgentRunA2AContextId.mockResolvedValue(undefined);
  });
  const ref = (id: string, revision = `${id}-rev`) => ({ artifactId: id, representationRevisionId: revision, semanticAssertionId: `${id}-sem` });
  /** The card of a flow that ticks everything it offers, for a run with this choice. */
  async function card(contextPicks: string | null, mark: object = { chosenAtStart: true }) {
    const offered = [ref("x"), ref("y"), ref("z")];
    const run = { ...makeRun(), contextPicks };
    await handleWayflowTaskState({ authority: TEST_AUTHORITY,
      runId: run.id,
      run,
      fromStatus: "running",
      task: taskWithAgentJson({
        candidates: offered,
        selectedRefs: offered,
        slotMeta: { slotId: "ideas", resolutionMode: "accumulate", selectionMode: "interactive", ...mark },
      }),
    });
    return onInterruptSpy.mock.calls[0]![2] as { candidates: unknown; selectedRefs: unknown };
  }

  it("ticks only the chosen one of three offered items, and offers all three", async () => {
    const values = await card(JSON.stringify({ ideas: [ref("y")] }));
    expect(values.selectedRefs).toEqual([ref("y")]);
    expect(values.candidates).toEqual([ref("x"), ref("y"), ref("z")]);
  });

  it("ticks nothing when the chosen item is gone", async () => {
    expect((await card(JSON.stringify({ ideas: [ref("gone")] }))).selectedRefs).toEqual([]);
  });

  it("ticks nothing when the chosen item has another revision", async () => {
    expect((await card(JSON.stringify({ ideas: [ref("y", "y-older")] }))).selectedRefs).toEqual([]);
  });

  it("keeps the ticks of the card of an agent inside the flow whose slot has the same name", async () => {
    expect((await card(JSON.stringify({ ideas: [ref("y")] }), {})).selectedRefs).toEqual([ref("x"), ref("y"), ref("z")]);
  });

  it("keeps the ticks of the flow without a choice for the slot", async () => {
    for (const contextPicks of [null, "not json", JSON.stringify({ other: [ref("y")] })]) {
      onInterruptSpy.mockClear();
      expect((await card(contextPicks)).selectedRefs).toEqual([ref("x"), ref("y"), ref("z")]);
    }
  });
});
