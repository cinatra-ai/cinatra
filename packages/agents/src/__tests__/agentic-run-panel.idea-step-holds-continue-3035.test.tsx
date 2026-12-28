// @vitest-environment jsdom
// THE IDEA STEP WAITS FOR A PICK IN THE CONVERSATION TOO (cinatra#3035): the conversation hosts the
// run page's card (`specs/app-artifact-review.html` I.3), so its Continue holds as on the run page.
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  translateChoiceStepToA2Ui,
  type ChoiceStepDeclaration,
} from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";

import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { KNOWN_FIELD_RENDERER_KINDS } from "../../../../scripts/extensions/agent-binding-kinds.mjs";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  // The real PromptField pulls in browser-only deps jsdom can't load.
  PromptField: ({ placeholder }: { placeholder?: string }) => (
    <div data-testid="field-assist-prompt-stub">{placeholder}</div>
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
// Every named icon import resolves to a null-render stub (the sibling panel tests' Proxy).
vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

const gateSend = vi.hoisted(() => ({ approveReviewTask: vi.fn(async (..._args: unknown[]) => ({ ok: true })) }));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...args: unknown[]) => gateSend.approveReviewTask(...args),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-1" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

const IDEAS = [
  { artifactId: "idea-a", representationRevisionId: "rev-a", title: "Build an Audit Trail for Every AI Agent Run", text: "Build an Audit Trail for Every AI Agent Run\n\nWhat a run should keep." },
  { artifactId: "idea-b", representationRevisionId: "rev-b", title: "Why Reviews Belong Inside the Run", text: "Why Reviews Belong Inside the Run\n\nOne page per gate." },
];

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => stream.current,
}));

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  stream.current = null;
});

afterEach(() => {
  cleanup();
  stream.current = null;
  vi.clearAllMocks();
});
// New test files restore what they mock.
afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

/*
 * A ONE-PICK CHOICE STEP IS DRAWN BY CINATRA (cinatra#3035). The conversation card draws the
 * surface the run published for the paused step, with core's one Continue: unavailable with zero
 * picks, available after one. The step here is made up; that a pack's own step asks for one pick is
 * proved in that pack.
 */
describe("the conversation card's idea step, declared as a one-pick choice", () => {
  /** A made-up step: one row, at least one. */
  const declaration: ChoiceStepDeclaration = {
    rowsFrom: "ideas", selection: "one", minSelected: 1, question: "Which one?", submitLabel: "Continue",
    emptyText: "There is nothing to pick.", errorText: "The rows could not be read.",
  };
  const RUN = "run-idea-3035";
  const TASK = "wayflow-task-idea-3035";
  const SURFACE_ID = a2uiGateSurfaceId(RUN, TASK);
  const ROWS = [
    { id: "idea-0", title: IDEAS[0]!.title, detail: "What a run should keep." },
    { id: "idea-1", title: IDEAS[1]!.title, detail: "One page per gate." },
  ];

  it("zero picks: the one Continue is disabled; one press on a row makes it available", async () => {
    // The idea step is a declared choice; core keeps no renderer kind of its own for it (cinatra#7331).
    expect(KNOWN_FIELD_RENDERER_KINDS).not.toContain("blog-idea-selection");
    const frames = translateChoiceStepToA2Ui(SURFACE_ID, { declaration, rows: ROWS }).map((m) => readA2UiFrame(m, RUN));
    stream.current = {
      status: "pending_approval", error: null, presentationHint: null, isLive: true, streamedText: "", dataPartFrames: [],
      interruptContext: { reviewTaskId: TASK, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, schema: { type: "object" }, values: { stepNumber: 1 } },
      a2uiSurfaces: { [SURFACE_ID]: frames },
    };
    const { AgenticRunPanel } = await import("../agentic-run-panel");
    render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
    const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
    await waitFor(() => expect(region()?.querySelectorAll('[role="radio"]').length ?? 0).toBe(2));
    const continues = () => Array.from(region()!.querySelectorAll<HTMLButtonElement>('[data-action="submit-hitl-screen"]'));
    expect(region()!.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(0);
    expect(continues()).toHaveLength(1);
    expect(continues()[0]!.disabled).toBe(true);

    const label = Array.from(region()!.querySelectorAll("label")).find((l) => l.textContent?.includes(IDEAS[1]!.title))!;
    expect(label).toBeDefined();
    fireEvent.click(document.getElementById(label.htmlFor) ?? label.querySelector("[role='radio']")!);
    await waitFor(() => expect(continues()[0]!.disabled).toBe(false));
    expect(region()!.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(1);
  });
});
