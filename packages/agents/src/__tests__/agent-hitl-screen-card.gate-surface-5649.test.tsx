// @vitest-environment jsdom
// THE STEP CARD DRAWS A STEP'S SURFACE LIKE THE CHAT RUN CARD (cinatra#5649).
// When the card's state read carries the paused step's published surface (a
// plain input step's form, a declared choice), the card draws it through the
// shared surface mount, and the surface's button sends the answer through the
// card's one submit core. A step without a surface keeps today's drawing.
// Made-up steps only.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui, translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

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

const RUN = "run-5649-card";
const FORM_SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name" },
    count: { type: "integer", title: "Quill count", minimum: 1, maximum: 9 },
  },
  required: ["zorbel"],
};
const surfaceId = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const formFrames = (reviewTaskId: string) =>
  (translateFormStepToA2Ui(surfaceId(reviewTaskId), FORM_SCHEMA) ?? []).map((m) => readA2UiFrame(m, RUN));
const choiceFrames = (reviewTaskId: string) =>
  translateChoiceGateToA2Ui({
    surfaceId: surfaceId(reviewTaskId),
    question: "Which quills?",
    rows: [
      { id: "row-a", title: "Quill one" },
      { id: "row-b", title: "Quill two" },
    ],
    selection: "several",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  }).map((m) => readA2UiFrame(m, RUN));

function asking(reviewTaskId: string, schema: unknown, frames?: unknown) {
  return {
    state: "asking" as const,
    runId: RUN,
    screenRef: null,
    gate: {
      reviewTaskId,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: schema,
      currentValues: {},
      fieldName: null,
      ...(frames === undefined ? {} : { a2uiSurfaces: { [surfaceId(reviewTaskId)]: frames } }),
    },
  };
}

function mount() {
  return render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <AgentHitlScreenCard runId={RUN} wireRef="wire-5649" />
    </LifecycleCardSurfaceProvider>,
  );
}

const surfaceRegion = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const surfaceContinue = (): HTMLButtonElement => {
  const button = Array.from(surfaceRegion()?.querySelectorAll<HTMLButtonElement>("button:not([role])") ?? []).find(
    (b) => b.textContent === "Continue",
  );
  if (!button) throw new Error("no Continue on the surface");
  return button;
};
const surfaceInput = (label: string): HTMLInputElement => {
  const node = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => (l.textContent ?? "").startsWith(label))!;
  return document.getElementById(node.htmlFor) as HTMLInputElement;
};

beforeEach(() => {
  fieldRendererRegistry.clear();
  ensureDefaultFieldRenderersRegistered();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  approveMock.mockImplementation(async () => ({ ok: true as const }));
  fieldRendererRegistry.clear();
});

describe("the step card draws a step's surface like the chat run card", () => {
  // red-first-expect: expected null not to be null
  it("draws a plain input step's form surface, and answers it as the schema form", async () => {
    screenStateMock.mockResolvedValue(asking("card-form-a", FORM_SCHEMA, formFrames("card-form-a")));
    mount();
    await waitFor(() => expect(surfaceRegion()).not.toBeNull());
    expect(surfaceRegion()!.querySelector('[data-a2ui-surface="drawn"]')).not.toBeNull();
    expect(surfaceContinue().disabled).toBe(true);
    fireEvent.change(surfaceInput("Zorbel name"), { target: { value: "plinth" } });
    fireEvent.change(surfaceInput("Quill count"), { target: { value: "3" } });
    await waitFor(() => expect(surfaceContinue().disabled).toBe(false));
    fireEvent.click(surfaceContinue());
    await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload, fieldName] = approveMock.mock.calls[0]! as [string, Record<string, unknown>, unknown];
    expect(reviewTaskId).toBe("card-form-a");
    expect(payload).toEqual(
      buildSchemaFieldGatePayload({ schema: FORM_SCHEMA, next: { zorbel: "plinth", count: 3 }, now: payload.approvedAt as string }),
    );
    expect(fieldName).toBeUndefined();
  });

  // red-first-expect: expected undefined to be 2
  it("draws a declared choice's surface, and answers with the picked ids and titles", async () => {
    screenStateMock.mockResolvedValue(asking("card-choice-a", { type: "object", properties: {} }, choiceFrames("card-choice-a")));
    mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(2));
    const label = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => l.textContent === "Quill two")!;
    fireEvent.click(document.getElementById(label.htmlFor)!);
    await waitFor(() => expect(surfaceContinue().disabled).toBe(false));
    fireEvent.click(surfaceContinue());
    await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = approveMock.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe("card-choice-a");
    expect(payload).toEqual(expect.objectContaining({ selected: [{ id: "row-b", title: "Quill two" }], approved: true }));
  });

  it("keeps today's drawing for a step whose state carries no surface", async () => {
    screenStateMock.mockResolvedValue(asking("card-form-b", FORM_SCHEMA));
    mount();
    await waitFor(() => expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull());
    expect(surfaceRegion()).toBeNull();
  });
});
