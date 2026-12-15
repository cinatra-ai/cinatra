// @vitest-environment jsdom
// THE STEP CARD DRAWS A STEP'S SURFACE LIKE THE CHAT RUN CARD (cinatra#5649).
// When the card's state read carries the paused step's published choice
// surface, the card draws it through the shared surface mount, and the
// surface's button sends the answer through the card's one submit core, with
// the payload the chat run card sends. A step without one keeps today's
// drawing. The card reads its state again (a focus, a new wire ref, a send);
// a read of the same creation keeps the person's picks, a surface created
// again starts without them. Made-up steps only.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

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
import { buildChatGateSubmitPayload } from "../hitl-gate-submit";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import * as card from "../agent-hitl-screen-card";
import * as screen from "../agent-hitl-screen";

const RUN = "run-5649-card";
const FORM_SCHEMA = {
  type: "object",
  properties: { zorbel: { type: "string", title: "Zorbel name" } },
  required: ["zorbel"],
};
const surfaceId = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
/** The frames of a step's choice surface; each call gives new frame objects, as each read of the run's log does. */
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
const otherFrames = (reviewTaskId: string) => [
  readA2UiFrame({ version: "v0.9", createSurface: { surfaceId: surfaceId(reviewTaskId), catalogId: "cinatra-default" } }, RUN),
];

function asking(reviewTaskId: string, schema: unknown, frames?: unknown, creation = "1-0") {
  return {
    state: "asking" as const,
    runId: RUN,
    screenRef: null,
    gate: {
      reviewTaskId,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      inputSchema: schema as Record<string, unknown>,
      currentValues: {},
      fieldName: null,
      ...(frames === undefined
        ? {}
        : { a2uiSurfaces: { [surfaceId(reviewTaskId)]: frames }, a2uiSurfaceCreation: creation }),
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
  const button = Array.from(surfaceRegion()?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
    (b) => b.textContent === "Continue",
  );
  if (!button) throw new Error("no Continue on the surface");
  return button;
};
const boxOf = (title: string): HTMLElement => {
  const label = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => l.textContent === title)!;
  return document.getElementById(label.htmlFor)!;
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

describe("the step card draws a step's choice surface like the chat run card", () => {
  // red-first-expect: expected undefined to be 2
  it("draws a declared choice's surface, and answers with the chat run card's payload through its own submit", async () => {
    screenStateMock.mockResolvedValue(asking("card-choice-a", { type: "object", properties: {} }, choiceFrames("card-choice-a")));
    mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(2));
    fireEvent.click(boxOf("Quill two"));
    await waitFor(() => expect(surfaceContinue().disabled).toBe(false));
    fireEvent.click(surfaceContinue());
    await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload, fieldName] = approveMock.mock.calls[0]! as [string, Record<string, unknown>, unknown];
    expect(reviewTaskId).toBe("card-choice-a");
    expect(fieldName).toBeUndefined();
    expect(payload).toEqual(
      buildChatGateSubmitPayload({
        reviewTaskId: "card-choice-a",
        value: { selected: [{ id: "row-b", title: "Quill two" }] },
        buffered: {},
        pendingAttachments: [],
        now: payload.approvedAt as string,
      }).payload,
    );
  });

  // red-first-expect: expected undefined to be 2
  it("keeps the person's pick when a read of the same creation hands over the same frames again", async () => {
    screenStateMock.mockImplementation(async () =>
      asking("card-choice-b", { type: "object", properties: {} }, choiceFrames("card-choice-b"), "7-0"),
    );
    mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(2));
    fireEvent.click(boxOf("Quill two"));
    await waitFor(() => expect(boxOf("Quill two").getAttribute("aria-checked")).toBe("true"));
    await readAgain();
    await readAgain();
    expect(boxOf("Quill two").getAttribute("aria-checked")).toBe("true");
    expect(surfaceContinue().disabled).toBe(false);
  });

  // red-first-expect: expected undefined to be 2
  it("starts without the pick when a read hands over a surface created again", async () => {
    let creation = "7-0";
    screenStateMock.mockImplementation(async () =>
      asking("card-choice-c", { type: "object", properties: {} }, choiceFrames("card-choice-c"), creation),
    );
    mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(2));
    fireEvent.click(boxOf("Quill one"));
    await waitFor(() => expect(boxOf("Quill one").getAttribute("aria-checked")).toBe("true"));
    creation = "9-0";
    await readAgain();
    await waitFor(() => expect(boxOf("Quill one").getAttribute("aria-checked")).toBe("false"));
  });

  // red-first-pin: keeps today's drawing
  it("keeps today's drawing for a step whose state carries no surface, or a surface that is not a choice", async () => {
    screenStateMock.mockResolvedValue(asking("card-form-b", FORM_SCHEMA));
    mount();
    await waitFor(() => expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull());
    expect(surfaceRegion()).toBeNull();
    cleanup();
    screenStateMock.mockResolvedValue(asking("card-form-c", FORM_SCHEMA, otherFrames("card-form-c")));
    mount();
    await waitFor(() => expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull());
    expect(surfaceRegion()).toBeNull();
  });
});

describe("keepGateSurfaceFrames", () => {
  const keep = (previous: unknown, next: unknown) =>
    (screen as unknown as { keepGateSurfaceFrames: (a: unknown, b: unknown) => screen.AgentHitlScreenState })
      .keepGateSurfaceFrames(previous, next);
  const framesOf = (state: screen.AgentHitlScreenState) =>
    state.state === "asking" ? (state.gate.a2uiSurfaces?.[surfaceId("step-k")] as unknown[]) : undefined;

  // red-first-expect: is not a function
  it("keeps the earlier frames of the same creation, and takes the frames of another", () => {
    const first = asking("step-k", {}, choiceFrames("step-k"), "3-0");
    // The same frames, read again: the earlier list itself.
    expect(framesOf(keep(first, asking("step-k", {}, choiceFrames("step-k"), "3-0")))).toBe(framesOf(first));
    // The read only appends: the earlier frames, then the new one.
    const more = choiceFrames("step-k");
    const appended = framesOf(keep(first, asking("step-k", {}, [...more, more[1]], "3-0")))!;
    expect(appended.length).toBe(more.length + 1);
    expect(appended.slice(0, more.length).every((f, i) => f === framesOf(first)![i])).toBe(true);
    // Another creation, another step, or frames that do not continue the earlier ones: the new frames.
    const recreated = asking("step-k", {}, choiceFrames("step-k"), "5-0");
    expect(framesOf(keep(first, recreated))).toBe(framesOf(recreated));
    const shorter = asking("step-k", {}, choiceFrames("step-k").slice(0, 1), "3-0");
    expect(framesOf(keep(first, shorter))).toBe(framesOf(shorter));
    const otherStep = asking("step-j", {}, choiceFrames("step-j"), "3-0");
    expect(keep(first, otherStep)).toBe(otherStep);
    expect(keep(null, first)).toBe(first);
  });
});

// A STEP'S SURFACE IS NOT FINAL BEFORE IT IS COMPLETE (cinatra#5649). The adapter
// publishes a choice surface after the pause, one frame after another, so a read
// can find none yet or only its first frames. The card reads again on bounded
// waits until the surface is complete, refused, or the waits are spent.
/** A surface whose components are a form's input: no later frame makes it a choice. */
const formFrames = (reviewTaskId: string) => [
  ...otherFrames(reviewTaskId),
  readA2UiFrame(
    {
      version: "v0.9",
      updateComponents: { surfaceId: surfaceId(reviewTaskId), components: [{ id: "root", component: "TextField" }] },
    },
    RUN,
  ),
];

describe("the step card reads a step's surface again until it is complete", () => {
  const readGateSurface = (frames: unknown) =>
    (card as unknown as { readGateSurface: (a: unknown) => { reading: string } }).readGateSurface({
      runId: RUN,
      gate: { reviewTaskId: "step-m", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null },
      surfaces: frames === undefined ? undefined : { [surfaceId("step-m")]: frames },
    }).reading;

  // red-first-expect: is not a function
  it("reads frames published one by one as not yet, until the last one makes the surface", () => {
    const frames = choiceFrames("step-m");
    expect(frames.length).toBe(3);
    expect(readGateSurface(undefined)).toBe("none");
    expect(readGateSurface(frames.slice(0, 1))).toBe("not-yet");
    expect(readGateSurface(frames.slice(0, 2))).toBe("not-yet");
    expect(readGateSurface(frames)).toBe("drawn");
    expect(readGateSurface(formFrames("step-m"))).toBe("refused");
  });

  // red-first-expect: expected undefined to be 2
  it("ends on the surface whose frames arrive one by one, without any other read", async () => {
    const frames = choiceFrames("card-choice-d");
    const reads = [frames.slice(0, 1), frames.slice(0, 2), frames];
    let n = 0;
    screenStateMock.mockImplementation(async () => {
      const at = Math.min(n, reads.length - 1);
      n += 1;
      return asking("card-choice-d", { type: "object", properties: {} }, reads[at], "11-0");
    });
    mount();
    await waitFor(() => expect(surfaceRegion()?.querySelectorAll('[role="checkbox"]').length).toBe(2), {
      timeout: 4000,
    });
    expect(screenStateMock).toHaveBeenCalledTimes(3);
  });

  // red-first-expect: to be called 6 times
  it("keeps today's drawing for a step that never gets a surface, and stops reading again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      screenStateMock.mockResolvedValue(asking("card-form-d", FORM_SCHEMA));
      mount();
      for (let i = 0; i < 60; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
      }
      expect(screenStateMock).toHaveBeenCalledTimes(1 + 5);
      expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull();
      expect(surfaceRegion()).toBeNull();
      cleanup();
      // A surface no later frame can make a choice is not read again at all.
      screenStateMock.mockReset();
      screenStateMock.mockResolvedValue(asking("card-form-e", FORM_SCHEMA, formFrames("card-form-e")));
      mount();
      for (let i = 0; i < 20; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
      }
      expect(screenStateMock).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-conformance-id="hitl-screen-fields"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
