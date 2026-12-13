// @vitest-environment jsdom
// ONE SHARED MOUNT FOR A PAUSED STEP'S SURFACE (cinatra#5649). A screen that
// shows a run's paused step picks the step's surface, reads the pressed action's
// answer and draws the surface through one copy: `selectGateSurface`,
// `gateSurfaceAnswer` and `GateSurfaceMount`, next to the surface renderer.
// Made-up steps only.
//
// red-first-expect: is not a function
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import {
  FORM_NAMES_KEY,
  formValuePath,
  translateChoiceGateToA2Ui,
  translateFormStepToA2Ui,
} from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildChatGateSubmitPayload, buildFormSurfaceGatePayload } from "../hitl-gate-submit";
import * as shared from "../a2ui-surface-renderer";
import { HITL_FIELDS_REGION_CLASS, hitlFieldPresentationFor } from "../agent-hitl-screen-card";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const RUN = "run-5649-mount";
const id = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const SCHEMA = { type: "object", properties: { zorbel: { type: "string", title: "Zorbel name" } } };
const formFrames = (reviewTaskId: string) =>
  (translateFormStepToA2Ui(id(reviewTaskId), SCHEMA) ?? []).map((m) => readA2UiFrame(m, RUN));
const choiceFrames = (reviewTaskId: string) =>
  translateChoiceGateToA2Ui({
    surfaceId: id(reviewTaskId),
    question: "Which quill?",
    rows: [{ id: "row-a", title: "Quill one" }],
    selection: "one",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  }).map((m) => readA2UiFrame(m, RUN));
const gate = (reviewTaskId: string, xRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID) => ({
  reviewTaskId,
  xRenderer,
  schema: SCHEMA,
});

afterEach(() => cleanup());

describe("selectGateSurface", () => {
  it("picks a choice surface, and a form surface only for a plain input step of the run", () => {
    const surfaces = {
      [id("step-c")]: choiceFrames("step-c"),
      [id("step-f")]: formFrames("step-f"),
      [id("setup-run")]: formFrames("setup-run"),
      [id("step-o")]: formFrames("step-o"),
    };
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-c", "made-up:own-renderer"), surfaces })?.kind).toBe("choice");
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-f"), surfaces })?.kind).toBe("form");
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("setup-run"), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-o", "made-up:own-renderer"), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-none"), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-f"), surfaces: undefined })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: null, surfaces })).toBeUndefined();
  });
});

describe("gateSurfaceAnswer", () => {
  it("answers a choice with the picked rows as the run card's step approval", () => {
    const action = { name: "submit", context: { selected: ["row-a"], rows: [{ id: "row-a", title: "Quill one" }] } };
    const sent = shared.gateSurfaceAnswer({ surface: "choice", gate: gate("step-c"), action, pendingAttachments: [] });
    if (sent === null || sent === "refused") throw new Error("no answer");
    expect(sent.clearAttachmentsOnSuccess).toBe(true);
    const expected = buildChatGateSubmitPayload({
      reviewTaskId: "step-c",
      value: { selected: [{ id: "row-a", title: "Quill one" }] },
      buffered: {},
      pendingAttachments: [],
      now: sent.payload.approvedAt as string,
    }).payload;
    expect(sent.payload).toEqual(expected);
  });

  it("sends nothing for an action with no selection, and refuses a selection it cannot read", () => {
    const g = gate("step-c");
    expect(shared.gateSurfaceAnswer({ surface: "choice", gate: g, action: { name: "retry", context: {} }, pendingAttachments: [] })).toBeNull();
    expect(
      shared.gateSurfaceAnswer({ surface: "choice", gate: g, action: { name: "submit", context: { selected: ["row-z"], rows: [] } }, pendingAttachments: [] }),
    ).toBe("refused");
  });

  it("answers a form as the schema form, and refuses an action that is not its submit", () => {
    const action = { name: "submit", context: { [FORM_NAMES_KEY]: ["zorbel"] }, fields: { [formValuePath(0)]: "plinth" } };
    const sent = shared.gateSurfaceAnswer({ surface: "form", gate: gate("step-f"), action, pendingAttachments: [] });
    if (sent === null || sent === "refused") throw new Error("no answer");
    expect(sent.clearAttachmentsOnSuccess).toBe(false);
    expect(sent.payload).toEqual(
      buildFormSurfaceGatePayload({ schema: SCHEMA, action, now: sent.payload.approvedAt as string }),
    );
    expect(shared.gateSurfaceAnswer({ surface: "form", gate: gate("step-f"), action: { name: "other", context: {} }, pendingAttachments: [] })).toBe(
      "refused",
    );
  });
});

describe("GateSurfaceMount", () => {
  const continueOf = (): HTMLButtonElement =>
    Array.from(document.querySelectorAll<HTMLButtonElement>("[data-a2ui-gate-surface] button")).find((b) => b.textContent === "Continue")!;

  it("draws the surface in the run card's field region, disabled while sending, and hands the answer to the screen", async () => {
    const onSend = vi.fn();
    const surface = { kind: "form" as const, frames: formFrames("step-f") };
    const view = render(<shared.GateSurfaceMount surface={surface} gate={gate("step-f")} submitting={true} onSend={onSend} />);
    const region = document.querySelector<HTMLElement>("[data-a2ui-gate-surface]")!;
    expect(region.getAttribute("data-conformance-id")).toBe("hitl-screen-fields");
    expect(region.className).toBe(HITL_FIELDS_REGION_CLASS[hitlFieldPresentationFor("run_card")]);
    await waitFor(() => expect(continueOf()).toBeTruthy());
    expect(continueOf().disabled).toBe(true);
    view.rerender(<shared.GateSurfaceMount surface={surface} gate={gate("step-f")} submitting={false} onSend={onSend} />);
    await waitFor(() => expect(continueOf().disabled).toBe(false));
    fireEvent.click(continueOf());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toEqual(expect.objectContaining({ clearAttachmentsOnSuccess: false }));
  });

  it("draws the blocked state in place of the surface when the step is gone", () => {
    const surface = { kind: "form" as const, frames: formFrames("step-f") };
    render(<shared.GateSurfaceMount surface={surface} gate={gate("step-f")} submitting={false} blocked="no-longer-pending" onSend={vi.fn()} />);
    expect(document.querySelector('[data-a2ui-surface="drawn"]')).toBeNull();
    expect(document.querySelector("[data-a2ui-gate-surface]")?.textContent ?? "").not.toBe("");
  });
});
