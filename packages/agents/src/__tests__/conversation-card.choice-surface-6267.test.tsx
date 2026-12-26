// @vitest-environment jsdom
/**
 * cinatra#6267 - A FLOW AGENT'S CHOICE STEP IS DRAWN IN THE CHAT CARD.
 *
 * Inside a conversation the run's question is drawn by the conversation's own
 * HITL screen card, a sibling of the run panel, and the panel holds the run's
 * stream. A paused step that declares a choice publishes its A2UI choice
 * surface on that stream (cinatra#5666), and the card drew only its generic
 * fields: the person could not pick a row. Pinned here, with the card and the
 * panel mounted as the chat mounts them: the card draws the surface the run
 * published for the step the server says is asking, once, and the picked rows
 * reach the run through the card's own submit. A step with no surface keeps
 * the card's own fields.
 *
 * The flow, its step and its rows are made up.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { fieldRendererRegistry } from "../field-renderer-registry";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: ({ placeholder }: { placeholder?: string }) => <div>{placeholder}</div>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const run = vi.hoisted(() => ({
  stream: null as unknown,
  screen: null as unknown,
  approve: vi.fn<(...args: unknown[]) => Promise<{ ok: true }>>(async () => ({ ok: true })),
}));
vi.mock("../use-ag-ui-run-stream", () => ({ useAgUiRunStream: () => run.stream }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: async () => run.screen }));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...args: unknown[]) => run.approve(...args),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [] })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../use-runtime-field-renderer-bindings", () => ({ useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }) }));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));
vi.mock("../publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: async () => ({ state: "none" }),
  decidePublishDecisionCardAction: vi.fn(),
}));
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(),
}));

let runId = "";
let reviewTaskId = "";

function pausedStep() {
  return {
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    schema: { type: "object", properties: {} },
    values: { stepNumber: 1 },
    reviewTaskId,
  };
}

/** The choice surface the run published for the paused step, as the stream keeps it. */
function publishedChoiceSurface(): Record<string, unknown> {
  const surfaceId = a2uiGateSurfaceId(runId, reviewTaskId);
  const frames = translateChoiceGateToA2Ui({
    surfaceId,
    question: "Which quills?",
    rows: [
      { id: "row-a", title: "Quill one" },
      { id: "row-b", title: "Quill two" },
    ],
    selection: "one",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  }).map((m) => readA2UiFrame(m, runId));
  return { [surfaceId]: frames };
}

function streamWith(surfaces: Record<string, unknown> | undefined) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: pausedStep(),
    a2uiSurfaces: surfaces,
  };
}

async function mountConversation() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const { AgentHitlScreenCard } = await import("../agent-hitl-screen-card");
  const { LifecycleCardSurfaceProvider } = await import("../lifecycle-card-runtime");
  render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <AgentHitlScreenCard runId={runId} wireRef="wire-6267" />
      <AgenticRunPanel runId={runId} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />
    </LifecycleCardSurfaceProvider>,
  );
}

function card(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-lifecycle-card="agent_hitl_screen"]');
}

function surfaceRegions(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-a2ui-gate-surface]"));
}

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  runId = "run-6267-chat";
  reviewTaskId = "wayflow-task-quills";
  run.screen = {
    state: "asking",
    runId,
    screenRef: null,
    gate: {
      reviewTaskId,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: { type: "object", properties: {} },
      currentValues: { stepNumber: 1 },
      fieldName: null,
    },
  };
  run.stream = streamWith(undefined);
});

afterEach(() => {
  cleanup();
  run.stream = null;
  run.screen = null;
  vi.clearAllMocks();
  fieldRendererRegistry.clear();
});

describe("the chat card draws a paused step's choice surface (cinatra#6267)", () => {
  it("draws the published surface once, inside the card, and the pick reaches the run", async () => {
    run.stream = streamWith(publishedChoiceSurface());
    await mountConversation();
    await waitFor(() => expect(card()?.querySelectorAll('[role="radio"]').length).toBe(2));
    expect(surfaceRegions()).toHaveLength(1);
    expect(card()!.contains(surfaceRegions()[0]!)).toBe(true);
    expect(card()!.textContent).toContain("Which quills?");
    // The conversation's field treatment, as the card's other fields take it (cinatra#6267).
    expect(surfaceRegions()[0]!.getAttribute("data-field-presentation")).toBe("subordinate");
    expect(surfaceRegions()[0]!.className).toContain("lifecycle-fields-subordinate");
    expect(surfaceRegions()[0]!.className).not.toContain("soft-panel");
    const cardContinues = Array.from(card()!.querySelectorAll("button")).filter((b) => /^Continu/.test(b.textContent?.trim() ?? ""));
    expect(cardContinues).toHaveLength(1);
    const allContinues = Array.from(document.querySelectorAll("button")).filter((b) => /^Continu/.test(b.textContent?.trim() ?? ""));
    expect(allContinues).toHaveLength(1);

    // Each option row is the label that wraps its own control, so the
    // conversation's field-label rule (a label holding no radio, checkbox,
    // switch, input, textarea or select) does not draw its title as a field
    // label; the title is no label of its own, and it names the control.
    for (const radio of Array.from(card()!.querySelectorAll<HTMLElement>('[role="radio"]'))) {
      const title = document.getElementById(radio.getAttribute("aria-labelledby") ?? "");
      expect(title).toBeTruthy();
      expect(title!.closest("label")).toBe(radio.closest("label"));
      expect(title!.tagName).not.toBe("LABEL");
      expect(radio.closest("label")!.querySelector('[role="radio"]')).toBe(radio);
    }
    const control = Array.from(card()!.querySelectorAll<HTMLElement>("[aria-labelledby]")).find(
      (c) => document.getElementById(c.getAttribute("aria-labelledby")!)?.textContent === "Quill one",
    )!;
    fireEvent.click(control);
    await waitFor(() => expect(cardContinues[0]!.disabled).toBe(false));
    fireEvent.click(cardContinues[0]!);

    await waitFor(() => expect(run.approve).toHaveBeenCalledTimes(1));
    const [sentTaskId, payload] = run.approve.mock.calls[0]!;
    expect(sentTaskId).toBe(reviewTaskId);
    const sent = payload as Record<string, unknown>;
    expect(sent.approved).toBe(true);
    expect(sent.selected).toEqual([{ id: "row-a", title: "Quill one" }]);
  });

  it("a paused step with no published surface keeps the card's own fields", async () => {
    await mountConversation();
    await waitFor(() => expect(card()).toBeTruthy());
    expect(surfaceRegions()).toHaveLength(0);
  });
});
