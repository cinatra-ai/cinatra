// @vitest-environment jsdom
// THE AGENT INPUT CARD KEEPS CORE'S CONTINUE FLOOR (cinatra#5943). When the
// card's body is a step's surface, the surface draws no send control of its
// own: the card's Continue (the control every agent step of the card draws)
// sends the surface's answer once, reads "Continue" whatever the flow's
// submitLabel says, and stands unavailable while the answer is held, on an
// empty list and on a failed read too. A row shows its title over its detail.
// Made-up steps only.
//
// red-first-expect: expected 'Use it' to be 'Continue'
// red-first-expect: expected null not to be null
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceStepToA2Ui, type ChoiceStepDeclaration } from "@cinatra-ai/agent-ui-protocol/choice-translator";

import * as shared from "../agent-hitl-screen-card";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const RUN = "run-5943-floor";
const declaration: ChoiceStepDeclaration = {
  rowsFrom: "candidates",
  selection: "one",
  minSelected: 1,
  question: "Which one?",
  submitLabel: "Use it",
  emptyText: "Nothing to pick yet.",
  errorText: "This list could not be read.",
};
const ROWS = [
  { id: "row-a", title: "First entry", detail: "A detail line" },
  { id: "row-b", title: "Second entry", detail: "Another detail line" },
];
const framesOf = (reviewTaskId: string, rows: unknown) =>
  translateChoiceStepToA2Ui(`${RUN}:hitl:${reviewTaskId}`, { declaration, rows }).map((m) => readA2UiFrame(m, RUN));
const gate = (reviewTaskId: string) => ({ reviewTaskId, xRenderer: "made-up:list-step", fieldName: null });
const mount = (reviewTaskId: string, rows: unknown, onSend = vi.fn()) =>
  render(<shared.GateSurfaceMount surface={{ kind: "choice", frames: framesOf(reviewTaskId, rows) }} gate={gate(reviewTaskId)} pause={gate(reviewTaskId)} submitting={false} onSend={onSend} />);
// The region's buttons that are controls (a radio row of the list is a button with a role).
const regionButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-a2ui-gate-surface] button:not([role])"));
const floorButton = () => document.querySelector<HTMLButtonElement>('[data-a2ui-gate-surface] [data-action="submit-hitl-screen"]');

afterEach(() => cleanup());

describe("a step surface in the agent input card", () => {
  it("draws one control, the card's Continue, not the flow's own label", async () => {
    mount("step-pick", ROWS);
    await waitFor(() => expect(regionButtons().length).toBeGreaterThan(0));
    expect(regionButtons()).toHaveLength(1);
    expect(regionButtons()[0]!.textContent).toBe("Continue");
  });

  it("holds Continue until a row is picked, then sends the answer once", async () => {
    const onSend = vi.fn();
    mount("step-send", ROWS, onSend);
    await waitFor(() => expect(floorButton()).not.toBeNull());
    expect(floorButton()!.disabled).toBe(true);
    const label = Array.from(document.querySelectorAll("label")).find((l) => l.textContent === "Second entry")!;
    fireEvent.click(document.getElementById(label.htmlFor)!);
    await waitFor(() => expect(floorButton()!.disabled).toBe(false));
    fireEvent.click(floorButton()!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const send = onSend.mock.calls[0]![0] as { payload: Record<string, unknown> };
    expect(send.payload.selected).toEqual([{ id: "row-b", title: "Second entry" }]);
  });

  it("keeps Continue, unavailable, under an empty list", async () => {
    mount("step-empty", []);
    await waitFor(() => expect(document.body.textContent).toContain("Nothing to pick yet."));
    expect(floorButton()).not.toBeNull();
    expect(floorButton()!.disabled).toBe(true);
  });

  it("draws one Continue, unavailable, under a failed read", async () => {
    mount("step-failed", "not a list");
    await waitFor(() => expect(document.body.textContent).toContain("This list could not be read."));
    expect(floorButton()).not.toBeNull();
    expect(floorButton()!.disabled).toBe(true);
    expect(regionButtons().filter((b) => b.textContent === "Continue")).toHaveLength(1);
  });

  it("shows each row's title over its detail line", async () => {
    // red-first-pin: shows each row's title over its detail line
    mount("step-detail", ROWS);
    await waitFor(() => expect(document.body.textContent).toContain("First entry"));
    expect(document.body.textContent).toContain("A detail line");
    expect(document.body.textContent).toContain("Another detail line");
  });
});
