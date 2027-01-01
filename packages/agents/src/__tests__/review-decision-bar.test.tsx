// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

// The shipped bar calls `router.refresh()` after a landed decision; jsdom has
// no router mounted, so the seam is stubbed and the bar never navigates.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

import type { ReviewSubmitOutcome } from "@/lib/artifacts/review-surface-model";
import { ReviewDecisionBar } from "../review-decision-bar";
import { LifecycleCardSurfaceProvider, LifecycleComposerFocusProvider, createComposerFocusStore } from "../lifecycle-card-runtime";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOTE_FIELD = '[data-conformance-id="review-note-field-subordinate"]';

function renderBar(
  outcome: ReviewSubmitOutcome = { kind: "annotated" },
  permissions = { canDecide: true, canComment: true },
) {
  const submitAction = vi.fn(async () => outcome);
  const result = render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <LifecycleComposerFocusProvider store={createComposerFocusStore()}>
        <ReviewDecisionBar permissions={permissions} submitAction={submitAction} />
      </LifecycleComposerFocusProvider>
    </LifecycleCardSurfaceProvider>,
  );
  return { ...result, submitAction };
}

function expectSharedNote(field: HTMLElement) {
  const reference = render(<Textarea />, { container: document.createElement("div") });
  // red-first-expect: shared review textarea
  expect(field.className, "shared review textarea").toBe(reference.container.querySelector("textarea")!.className);
  expect(field.parentElement!.querySelector('button, [role="button"], input[type="submit"]')).toBeNull();
}

function noteField(): HTMLElement {
  return screen.getByTestId("review-rationale");
}

describe("§I — the note field uses the shared Textarea (#2865)", () => {
  it("uses normal-size review buttons", () => {
    renderBar();
    const sizes = ["Comment", "Regenerate", "Continue"].map((name) => screen.getByRole("button", { name }).dataset.size);
    // red-first-expect: normal-size review buttons
    expect(sizes, "normal-size review buttons").toEqual(["default", "default", "default"]);
  });

  // red-first-pin: draws Comment in the muted ink, live and disabled
  it("draws Comment in the muted ink, live and disabled", () => {
    for (const canComment of [true, false]) {
      renderBar({ kind: "annotated" }, { canDecide: true, canComment });
      const comment = screen.getByRole("button", { name: "Comment" }) as HTMLButtonElement;
      expect(comment.disabled).toBe(!canComment);
      expect(comment.classList.contains("text-muted-foreground")).toBe(true);
      cleanup();
    }
  });

  it("draws Regenerate and Continue as the shared buttons, each icon on its drawn side", () => {
    renderBar();
    for (const [name, variant, side] of [["Regenerate", "outline", "inline-start"], ["Continue", "default", "inline-end"]] as const) {
      const button = screen.getByRole("button", { name });
      const shared = render(<Button variant={variant} />, { container: document.createElement("div") }).container.querySelector("button")!;
      // red-first-expect: the shared button
      expect(button.className, "the shared button").toBe(shared.className);
      expect(button.querySelector("svg")!.getAttribute("data-icon")).toBe(side);
    }
  });

  it("has the drawn corner of a card", () => {
    const { container } = renderBar();
    const bar = container.querySelector('[data-conformance-id="review-decision-bar"]')!;
    // red-first-expect: the drawn corner
    expect(bar.classList.contains("rounded-2xl"), "the drawn corner").toBe(true);
  });

  it("names itself with the §I conformance id", () => {
    const { container } = renderBar();
    const wrapper = container.querySelector(NOTE_FIELD);
    expect(wrapper, "the §I subordinate note-field wrapper").not.toBeNull();
    // The field itself lives inside the region that claims the id.
    expect(wrapper!.contains(noteField())).toBe(true);
  });

  it("uses the shared Textarea without a send control", () => {
    const { container } = renderBar();
    expectSharedNote(noteField());
    expect(container.querySelector(NOTE_FIELD)!.querySelectorAll("textarea, input")).toHaveLength(1);
  });

  it("keeps the label and the placeholder byte-identical", () => {
    const { container } = renderBar();
    const label = container.querySelector("label[for='review-rationale']")!;
    expect(label.textContent).toBe(
      "Note (optional on Continue · the words a Regenerate works from)",
    );
    // red-first-expect: review note slot
    expect(label.getAttribute("data-slot"), "review note slot").toBe("field-label");
    const shared = render(<FieldLabel />, { container: document.createElement("div") });
    expect(label.className).toBe(shared.container.querySelector("label")!.className);
    expect(noteField().getAttribute("placeholder")).toBe(
      "Add a note, or say what to change before Regenerate…",
    );
  });

  it("DISABLED/SETTLED — keeps the shared Textarea at the platform's standard disabled opacity", async () => {
    renderBar({ kind: "decided", disposition: "approve", idempotent: false });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() =>
      expect((noteField() as HTMLTextAreaElement).disabled).toBe(true),
    );

    expectSharedNote(noteField());
  });
});

describe("§I — the rationale plumbing is untouched (#2865 acceptance 4)", () => {
  it("still carries the typed note into the decision it rides", async () => {
    const { submitAction } = renderBar();
    fireEvent.change(noteField(), { target: { value: "  reads fine  " } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(submitAction).toHaveBeenCalledTimes(1));
    expect(submitAction).toHaveBeenCalledWith({
      disposition: "comment",
      comment: "reads fine",
    });
  });

  it("still sends `null` for an empty note", async () => {
    const { submitAction } = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(submitAction).toHaveBeenCalledTimes(1));
    expect(submitAction).toHaveBeenCalledWith({ disposition: "comment", comment: null });
  });
});


describe("§VI authorized producer prefill is not a reader annotation", () => {
  for (const action of ["Comment", "Continue"] as const) {
    it(`does not sign untouched producer words as the reader's ${action}`, async () => {
      const submitAction = vi.fn(async (): Promise<ReviewSubmitOutcome> => ({ kind: "annotated" }));
      render(<ReviewDecisionBar permissions={{ canDecide: true, canComment: true }} submitAction={submitAction} recordedPrompt="a red fox in snow" />);
      expect((noteField() as HTMLTextAreaElement).value).toBe("a red fox in snow");
      fireEvent.click(screen.getByRole("button", { name: action }));
      await waitFor(() => expect(submitAction).toHaveBeenCalledWith({ disposition: action === "Continue" ? "continue" : "comment", comment: null }));
    });
  }
  it("preserves an explicitly edited reader note without changing the visible floor", async () => {
    const submitAction = vi.fn(async (): Promise<ReviewSubmitOutcome> => ({ kind: "annotated" }));
    render(<ReviewDecisionBar permissions={{ canDecide: true, canComment: true }} submitAction={submitAction} recordedPrompt="producer words" />);
    fireEvent.change(noteField(), { target: { value: "  actual reader words  " } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(submitAction).toHaveBeenCalledWith({ disposition: "comment", comment: "actual reader words" }));
    expect(screen.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(["Comment", "Regenerate", "Continue"]);
  });
});

describe("§I / §VI — Note hierarchy follows the actual surface (App654)", () => {
  for (const palette of ["light", "dark"] as const) {
    for (const host of ["run_card", "page_gate_region", "chat_thread", "site_widget"] as const) {
      it(`${palette} ${host} without focus provider: only conversation wrappers carry the subordinate id`, () => {
        const submitAction = vi.fn(async (): Promise<ReviewSubmitOutcome> => ({ kind: "annotated" }));
        const { container } = render(
          <div className={palette === "dark" ? "dark" : ""}>
            <LifecycleCardSurfaceProvider host={host} auth={host === "site_widget" ? { headers: () => ({}), credentials: "omit" } : undefined}>
              <ReviewDecisionBar permissions={{ canDecide: true, canComment: true }} submitAction={submitAction} />
            </LifecycleCardSurfaceProvider>
          </div>,
        );
        const field = noteField();
        expectSharedNote(field);
        if (host === "chat_thread" || host === "site_widget") {
          expect(container.querySelector(NOTE_FIELD)?.contains(field)).toBe(true);
        } else {
          expect(container.querySelector(NOTE_FIELD), "run/page without conversation has no subordinate claim").toBeNull();
        }
        expect(container.querySelectorAll("textarea")).toHaveLength(1);
        expect(field.getAttribute("placeholder")).toBe("Add a note, or say what to change before Regenerate…");
        expect(screen.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(["Comment", "Regenerate", "Continue"]);
      });
    }
    it(`${palette} refused widget declaration: no semantic conversation or chatbox is inferred`, () => {
      const { container } = render(
        <div className={palette === "dark" ? "dark" : ""}>
          <LifecycleCardSurfaceProvider host="site_widget">
            <ReviewDecisionBar permissions={{ canDecide: true, canComment: true }} submitAction={vi.fn(async (): Promise<ReviewSubmitOutcome> => ({ kind: "annotated" }))} />
          </LifecycleCardSurfaceProvider>
        </div>,
      );
      expect(container.querySelector(NOTE_FIELD)).toBeNull();
      expectSharedNote(noteField());
      expect(container.querySelectorAll("textarea")).toHaveLength(1);
    });
    for (const nested of [false, true]) {
      for (const focusBound of [false, true]) {
      it(`${palette} conversation${nested ? " nested run card" : ""}, focus provider ${focusBound ? "bound" : "absent"}: §I chatbox remains primary`, () => {
        const bar = <ReviewDecisionBar permissions={{ canDecide: true, canComment: true }} submitAction={vi.fn(async (): Promise<ReviewSubmitOutcome> => ({ kind: "annotated" }))} />;
        const { container } = render(
          <div className={palette === "dark" ? "dark" : ""}>
            <LifecycleCardSurfaceProvider host="chat_thread">
              {focusBound ? (
                <LifecycleComposerFocusProvider store={createComposerFocusStore()}>
                  {nested ? <LifecycleCardSurfaceProvider host="run_card">{bar}</LifecycleCardSurfaceProvider> : bar}
                </LifecycleComposerFocusProvider>
              ) : nested ? <LifecycleCardSurfaceProvider host="run_card">{bar}</LifecycleCardSurfaceProvider> : bar}
            </LifecycleCardSurfaceProvider>
          </div>,
        );
        expect(container.querySelector(NOTE_FIELD)?.contains(noteField())).toBe(true);
        expectSharedNote(noteField());
        expect(container.querySelectorAll("textarea")).toHaveLength(1);
      });
      }
    }
  }
});
