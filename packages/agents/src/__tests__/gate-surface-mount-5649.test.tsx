// @vitest-environment jsdom
// ONE SHARED MOUNT FOR A PAUSED STEP'S SURFACE (cinatra#5649). A screen that
// shows a run's paused step picks the step's surface, reads the pressed action's
// answer and draws the surface through one copy: `selectGateSurface`,
// `gateSurfaceAnswer` and `GateSurfaceMount`, in the step card's module.
// A surface created again under the same id starts without the person's picks.
// Made-up steps only.
//
// The red-first claim of #5649 read "is not a function" and "Element type is invalid".
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui, type ChoiceGateInput } from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { buildChatGateSubmitPayload } from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";
import { HITL_FIELDS_REGION_CLASS, hitlFieldPresentationFor } from "../agent-hitl-screen-card";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const RUN = "run-5649-mount";
const id = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const ROWS = [
  { id: "row-a", title: "Quill one" },
  { id: "row-b", title: "Quill two" },
];
/** The frames of a step's choice surface, as the run stream hook keeps them: each read gives new frame objects. */
const choiceFrames = (reviewTaskId: string, over: Partial<ChoiceGateInput> = {}) =>
  translateChoiceGateToA2Ui({
    surfaceId: id(reviewTaskId),
    question: "Which quills?",
    rows: ROWS,
    selection: "several",
    minSelected: 1,
    emptyText: "Nothing to pick yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
    ...over,
  }).map((m) => readA2UiFrame(m, RUN));
const otherFrames = (reviewTaskId: string) => [
  readA2UiFrame({ version: "v0.9", createSurface: { surfaceId: id(reviewTaskId), catalogId: "cinatra-default" } }, RUN),
];
const gate = (reviewTaskId: string, xRenderer = "made-up:list-picker") => ({ reviewTaskId, xRenderer, fieldName: null });

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const continueOf = (): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("[data-a2ui-gate-surface] button")).find((b) => b.textContent === "Continue");
// A row's box, by the title element that names it (the row is the label that wraps it).
const boxOf = (title: string): HTMLElement | null =>
  Array.from(region()?.querySelectorAll<HTMLElement>('[role="checkbox"], [role="radio"]') ?? []).find(
    (c) => document.getElementById(c.getAttribute("aria-labelledby") ?? "")?.textContent === title,
  ) ?? null;

afterEach(() => cleanup());

describe("selectGateSurface", () => {
  it("picks the step's choice surface only", () => {
    const surfaces = { [id("step-c")]: choiceFrames("step-c"), [id("step-o")]: otherFrames("step-o") };
    const picked = shared.selectGateSurface({ runId: RUN, gate: gate("step-c"), surfaces });
    expect(picked?.kind).toBe("choice");
    expect(picked?.frames).toBe(surfaces[id("step-c")]);
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-o"), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-none"), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("step-c"), surfaces: undefined })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: null, surfaces })).toBeUndefined();
  });
});

describe("gateSurfaceAnswer", () => {
  it("sends files beside a selection and omits them on retry", () => {
    const file = {
      artifactId: "file", representationRevisionId: "rev", digest: "sha256:x", mime: "text/plain", originKind: "upload",
    } as const;
    const args = { surface: "choice", gate: gate("step-c"), pendingAttachments: [file] } as const;
    const selection = shared.gateSurfaceAnswer({
      ...args, action: { name: "submit", context: { selected: ["row-a"], rows: ROWS } },
    });
    expect(selection).toMatchObject({
      attachments: [file],
      payload: { userResponse: JSON.stringify({ selected: [ROWS[0]] }) },
    });
    const retry = shared.gateSurfaceAnswer({ ...args, action: { name: "retry", context: { retry: "again" } } });
    expect(retry).toMatchObject({ attachments: [], clearAttachmentsOnSuccess: false, payload: { userResponse: "again" } });
  });

  it("answers a choice with the picked rows as the run card's step approval", () => {
    const action = { name: "submit", context: { selected: ["row-a"], rows: ROWS } };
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
});

describe("GateSurfaceMount", () => {
  it("draws the surface in the run card's field region, disabled while sending, and hands the answer to the screen", async () => {
    const onSend = vi.fn();
    const surface = { kind: "choice" as const, frames: choiceFrames("step-c") };
    const view = render(<shared.GateSurfaceMount surface={surface} gate={gate("step-c")} submitting={true} onSend={onSend} />);
    const r = region()!;
    expect(r.getAttribute("data-conformance-id")).toBe("hitl-screen-fields");
    expect(r.getAttribute("data-field-presentation")).toBe(hitlFieldPresentationFor("run_card"));
    expect(r.className).toBe(HITL_FIELDS_REGION_CLASS[hitlFieldPresentationFor("run_card")]);
    expect(r.querySelector('[data-conformance-id="run-list-step-multi-pick"]')).toBeTruthy();
    await waitFor(() => expect(continueOf()).toBeTruthy());
    expect(continueOf()!.disabled).toBe(true);
    view.rerender(<shared.GateSurfaceMount surface={surface} gate={gate("step-c")} submitting={false} onSend={onSend} />);
    fireEvent.click(boxOf("Quill two")!);
    await waitFor(() => expect(continueOf()!.disabled).toBe(false));
    fireEvent.click(continueOf()!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const send = onSend.mock.calls[0]![0] as { payload: Record<string, unknown>; clearAttachmentsOnSuccess: boolean };
    expect(send.clearAttachmentsOnSuccess).toBe(true);
    expect(send.payload.selected).toEqual([{ id: "row-b", title: "Quill two" }]);
  });

  it("draws the blocked state in place of the surface when the step is gone", () => {
    const surface = { kind: "choice" as const, frames: choiceFrames("step-b") };
    render(<shared.GateSurfaceMount surface={surface} gate={gate("step-b")} submitting={false} blocked="no-longer-pending" onSend={vi.fn()} />);
    expect(document.querySelector('[data-a2ui-surface="drawn"]')).toBeNull();
    expect(region()?.textContent ?? "").not.toBe("");
  });

  it("starts a surface created again under the same id without the person's picks", async () => {
    const g = gate("step-again");
    const draw = (frames: unknown[]) => <shared.GateSurfaceMount surface={{ kind: "choice", frames }} gate={g} submitting={false} onSend={vi.fn()} />;
    // The frames arrive one per render, as the run stream hook hands them on.
    const first = choiceFrames("step-again");
    const view = render(draw(first.slice(0, 1)));
    for (let n = 2; n <= first.length; n += 1) view.rerender(draw(first.slice(0, n)));
    await waitFor(() => expect(boxOf("Quill one")).toBeTruthy());
    fireEvent.click(boxOf("Quill one")!);
    await waitFor(() => expect(boxOf("Quill one")!.getAttribute("aria-checked")).toBe("true"));
    // The surface is created again under the same id, with the same frames and
    // the same number of data model writes: the model's selection (none) shows.
    const again = choiceFrames("step-again");
    expect(again.length).toBe(first.length);
    for (let n = 1; n <= again.length; n += 1) view.rerender(draw(again.slice(0, n)));
    await waitFor(() => expect(boxOf("Quill one")).toBeTruthy());
    expect(boxOf("Quill one")!.getAttribute("aria-checked")).toBe("false");
    // The same frames drawn again keep the person's pick: only a new creation starts over.
    fireEvent.click(boxOf("Quill two")!);
    await waitFor(() => expect(boxOf("Quill two")!.getAttribute("aria-checked")).toBe("true"));
    view.rerender(draw([...again]));
    expect(boxOf("Quill two")!.getAttribute("aria-checked")).toBe("true");
  });
});
