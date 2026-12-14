// @vitest-environment jsdom
// THE STEP CARD DRAWS A PLAIN INPUT STEP'S FORM SURFACE (cinatra#5649), as the
// chat run card does. When the card's state read carries the step's published
// form surface and the step's schema takes it, the card draws it through the
// shared surface mount, and the surface's Continue sends the approval the
// generic schema form sends for the same answer, through the card's one submit
// core. A setup question keeps today's drawing. The card reads its state again
// (a focus, a new wire ref, a send): a read of the same creation keeps the
// typed text, a surface created again starts without it. Made-up steps only.
//
// red-first-expect: expected false to be true
// red-first-pin: keeps today's drawing for a setup question
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

const screenStateMock = vi.fn();
vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: (input: { runId: string }) => screenStateMock(input),
}));
const approveMock = vi.fn<(...a: unknown[]) => Promise<{ ok: true }>>(async () => ({ ok: true as const }));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...a: unknown[]) => approveMock(...a),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [] })),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";

const RUN = "run-5649-form-card";
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", maxLength: 12 },
    keep: { type: "boolean", title: "Keep the plinth" },
  },
  required: ["zorbel"],
};
const surfaceId = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
/** The frames of a step's form surface; each call gives new frame objects, as each read of the run's log does. */
const formFrames = (reviewTaskId: string) => translateFormStepToA2Ui(surfaceId(reviewTaskId), SCHEMA)!.map((m) => readA2UiFrame(m, RUN));

function asking(reviewTaskId: string, creation = "1-0") {
  return {
    state: "asking" as const,
    runId: RUN,
    screenRef: null,
    gate: {
      reviewTaskId,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: SCHEMA as Record<string, unknown>,
      currentValues: {},
      fieldName: null,
      a2uiSurfaces: { [surfaceId(reviewTaskId)]: formFrames(reviewTaskId) },
      a2uiSurfaceCreation: creation,
    },
  };
}

function mount() {
  return render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <AgentHitlScreenCard runId={RUN} wireRef="wire-5649-form" />
    </LifecycleCardSurfaceProvider>,
  );
}

const surfaceRegion = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const drawsTheForm = () => surfaceRegion()?.querySelector('[data-a2ui-surface="drawn"] input') != null;
const zorbelInput = (): HTMLInputElement => {
  const label = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => l.textContent?.startsWith("Zorbel name"))!;
  return document.getElementById(label.htmlFor) as HTMLInputElement;
};
const surfaceContinue = (): HTMLButtonElement => {
  const button = Array.from(surfaceRegion()?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent === "Continue");
  if (!button) throw new Error("no Continue on the surface");
  return button;
};

/** The card reads its state again (a focus), and the read lands. */
async function readAgain() {
  const before = screenStateMock.mock.calls.length;
  fireEvent.focus(window);
  await waitFor(() => expect(screenStateMock).toHaveBeenCalledTimes(before + 1));
  await act(async () => {
    await screenStateMock.mock.results[before]!.value;
  });
}

beforeEach(() => {
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  screenStateMock.mockReset();
  approveMock.mockImplementation(async () => ({ ok: true as const }));
  fieldRendererRegistry.clear();
});

describe("the step card draws a plain input step's form surface", () => {
  it("draws the form, and answers with the generic schema form's approval through its own submit", async () => {
    screenStateMock.mockResolvedValue(asking("wayflow-card-a"));
    mount();
    await waitFor(() => expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull());
    await waitFor(() => expect(drawsTheForm(), "the card draws the step's form surface").toBe(true));
    fireEvent.change(zorbelInput(), { target: { value: "plinth" } });
    await waitFor(() => expect(surfaceContinue().disabled).toBe(false));
    fireEvent.click(surfaceContinue());
    await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload, fieldName] = approveMock.mock.calls[0]! as [string, Record<string, unknown>, unknown];
    expect(reviewTaskId).toBe("wayflow-card-a");
    expect(fieldName).toBeUndefined();
    expect(payload).toEqual(
      buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", keep: false }, now: payload.approvedAt as string }),
    );
  });

  it("keeps the typed text when a read of the same creation hands over the same frames again", async () => {
    screenStateMock.mockImplementation(async () => asking("wayflow-card-b", "7-0"));
    mount();
    await waitFor(() => expect(drawsTheForm(), "the card draws the step's form surface").toBe(true));
    fireEvent.change(zorbelInput(), { target: { value: "plinth" } });
    await waitFor(() => expect(zorbelInput().value).toBe("plinth"));
    await readAgain();
    await readAgain();
    expect(zorbelInput().value).toBe("plinth");
  });

  it("starts without the typed text when a read hands over a surface created again", async () => {
    let creation = "7-0";
    screenStateMock.mockImplementation(async () => asking("wayflow-card-c", creation));
    mount();
    await waitFor(() => expect(drawsTheForm(), "the card draws the step's form surface").toBe(true));
    fireEvent.change(zorbelInput(), { target: { value: "plinth" } });
    await waitFor(() => expect(zorbelInput().value).toBe("plinth"));
    creation = "9-0";
    await readAgain();
    await waitFor(() => expect(zorbelInput().value).toBe(""));
  });

  it("keeps today's drawing for a setup question", async () => {
    screenStateMock.mockResolvedValue(asking(`setup-${RUN}`));
    mount();
    await waitFor(() => expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull());
    expect(surfaceRegion()).toBeNull();
  });
});
