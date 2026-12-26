// @vitest-environment jsdom
/**
 * cinatra#6168 - A GATE'S DECLARED FIELDS ON THE CONVERSATION CARD AND THE RUN
 * CARD, AS ON THE STEPPER (design app-lifecycle-cards.html V.1).
 *
 * A paused gate (not a setup gate) that reaches a surface on the schema-field
 * fallback and declares fields of its own is drawn by the fallback. The stepper
 * drew it inside `GateContinueHoldContext`; the conversation card and the run
 * card did not, so there the fallback drew a second bordered group, labelled
 * "Your response (optional)", around the declared fields, and the Continue was
 * not held while a declared required field was empty.
 *
 * Pinned here, on the conversation card (a conversation host, where the card
 * draws the Continue, and a primary host, where the field draws it) and on the
 * run card:
 *   - the declared fields sit in one frame: no "Your response" label and no
 *     second bordered box around them;
 *   - the gate's one Continue is unavailable while the declared required field
 *     is empty, and available once it is written.
 *
 * Harness mirrors agent-hitl-screen-card-boolean-4310.test.tsx and
 * agentic-run-panel-boolean-setup-continue-4310.test.tsx.
 *
 *   pnpm --filter @cinatra-ai/agents exec vitest run \
 *     src/__tests__/hitl-fallback-gate-fields-frame-6168.test.tsx
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import type { LifecycleCardHost } from "@cinatra-ai/agent-ui-protocol/renderable-views";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: () => null,
}));

vi.mock("@/lib/cinatra-toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckIcon", "Loader2", "default"],
    getOwnPropertyDescriptor: () => ({
      enumerable: true,
      configurable: true,
      value: StubIcon,
    }),
  });
});

const hitlActions = vi.hoisted(() => ({
  approveReviewTask: vi.fn(async () => ({ ok: true as const })),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../hitl-actions", () => hitlActions);

vi.mock("../a2a-actions", () => ({
  getAgentBuilderTask: vi.fn(async () => null),
}));

vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({
    connectedApps: [],
    gmailAliases: [],
  })),
  getAuditAvailabilityAction: vi.fn(async () => ({
    visible: false,
    promptCount: 0,
    skillCount: 0,
  })),
  getSkillsForAgentAction: vi.fn(async () => []),
}));

vi.mock("../agent-ui-override-registry", () => ({
  agentUIOverrideRegistry: { resolve: () => null },
}));

const RUN_ID = "run-6168";
const TASK_ID = "wayflow-task-6168";
/** A paused gate that declares two fields, one of them required. */
const SCHEMA = {
  type: "object",
  properties: {
    topic: { type: "string", title: "Topic" },
    note: { type: "string", title: "Note" },
  },
  required: ["topic"],
};

const screenState = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: async () => screenState.current,
}));

vi.mock("../use-ag-ui-run-stream", async () => {
  const { SCHEMA_FIELD_FALLBACK_RENDERER_ID: id } = await import("../agent-builder-ids");
  return {
    useAgUiRunStream: vi.fn(() => ({
      status: "pending_approval",
      error: null,
      presentationHint: null,
      isLive: true,
      interruptContext: {
        schema: SCHEMA,
        xRenderer: id,
        values: {},
        reviewTaskId: TASK_ID,
        fieldName: undefined,
      },
      streamedText: "",
      dataPartFrames: [],
    })),
  };
});

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
  screenState.current = {
    state: "asking",
    runId: RUN_ID,
    screenRef: "hitl-screen-ref-6168",
    gate: {
      reviewTaskId: TASK_ID,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: SCHEMA,
      currentValues: {},
      fieldName: undefined,
    },
  };
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(screenState.current), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
  vi.clearAllMocks();
});

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));
    await Promise.resolve();
  });
}

/** Every button that reads as a Continue. */
function continues(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter((b) =>
    /Continue|Submitting|Continuing/.test(b.textContent ?? ""),
  );
}

/** The declared fields sit in one frame: no neutral label, no second box. */
function expectOneFrame() {
  const labels = Array.from(document.querySelectorAll("label")).map((l) => l.textContent ?? "");
  expect(labels.some((t) => /Your response/.test(t))).toBe(false);
  expect(document.body.textContent ?? "").not.toMatch(/Your response/);
  const form = document.querySelector<HTMLElement>('[data-testid="object-field-hitl-field"]');
  expect(form).not.toBeNull();
  const boxed = Array.from(form!.querySelectorAll<HTMLElement>("div")).filter(
    (d) => d.classList.contains("border") && d.contains(document.getElementById("field-topic")),
  );
  expect(boxed).toHaveLength(0);
}

/** The one Continue is held while `topic` is empty, and released once it is written. */
async function expectHeldUntilWritten() {
  await waitFor(() => expect(continues()).toHaveLength(1));
  await waitFor(() => expect(continues()[0]!.disabled).toBe(true));
  // The optional field alone does not release it.
  fireEvent.change(document.getElementById("field-note")!, { target: { value: "a note" } });
  await settle();
  expect(continues()[0]!.disabled).toBe(true);
  // Blank once trimmed is not written.
  fireEvent.change(document.getElementById("field-topic")!, { target: { value: "   " } });
  await settle();
  expect(continues()[0]!.disabled).toBe(true);
  fireEvent.change(document.getElementById("field-topic")!, { target: { value: "Spring launch" } });
  await waitFor(() => expect(continues()[0]!.disabled).toBe(false));
  expect(hitlActions.approveReviewTask).not.toHaveBeenCalled();
}

describe("AgentHitlScreenCard - a paused gate's declared fields (cinatra#6168)", () => {
  const HOSTS: LifecycleCardHost[] = ["chat_thread", "run_card"];
  for (const host of HOSTS) {
    function mount() {
      return render(
        <LifecycleCardSurfaceProvider host={host}>
          <AgentHitlScreenCard runId={RUN_ID} wireRef="wire-6168" />
        </LifecycleCardSurfaceProvider>,
      );
    }

    it(`${host}: draws the declared fields in one frame, no "Your response" label and no second box`, async () => {
      mount();
      await settle();
      await waitFor(() => expect(document.getElementById("field-topic")).not.toBeNull());
      expectOneFrame();
    });

    it(`${host}: holds the Continue while the declared required field is empty, releases it once written`, async () => {
      mount();
      await settle();
      await waitFor(() => expect(document.getElementById("field-topic")).not.toBeNull());
      await expectHeldUntilWritten();
    });
  }
});

describe("AgenticRunPanel - a paused gate's declared fields (cinatra#6168)", () => {
  async function mount() {
    const { AgenticRunPanel } = await import("../agentic-run-panel");
    return render(
      <AgenticRunPanel
        runId={RUN_ID}
        initialStatus="pending_approval"
        initialError={null}
        initialMessages={[]}
        agUiEnabled
        templateId="tmpl-6168"
      />,
    );
  }

  it('draws the declared fields in one frame, no "Your response" label and no second box', async () => {
    await mount();
    await settle();
    await waitFor(() => expect(document.getElementById("field-topic")).not.toBeNull());
    expectOneFrame();
  });

  it("holds the Continue while the declared required field is empty, releases it once written", async () => {
    await mount();
    await settle();
    await waitFor(() => expect(document.getElementById("field-topic")).not.toBeNull());
    await expectHeldUntilWritten();
  });
});
