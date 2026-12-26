// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../../../../packages/agents/src/hitl-actions", () => ({ approveReviewTask: vi.fn() }));
vi.mock("../../../../../packages/agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: vi.fn(),
}));
vi.mock("../../../../../packages/agents/src/server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(),
}));

afterEach(() => cleanup());

// red-first-expect: Cannot find module
it("shows the paused step's facts and waits for a decision", async () => {
  const { InputStepFormFixture, inputStepFacts } =
    await vi.importActual<typeof import("../input-step-form-fixture")>("../input-step-form-fixture");
  const { container } = render(<InputStepFormFixture />);
  const region = container.querySelector<HTMLElement>(
    '#input-step-form[data-surface-id="hitl-screen-fields"] [data-conformance-id="hitl-screen-fields"]',
  )!;
  expect(region.querySelector('[data-a2ui-surface="drawn"]')).not.toBeNull();
  const form = within(region);

  const paragraphs = Array.from(region.querySelectorAll("p"), (p) => p.textContent);
  for (const fact of Object.values(inputStepFacts)) {
    expect(paragraphs).toContain(fact);
  }
  const contacts = form.getByText(/ada@example\.com/, { selector: "p" });
  expect(contacts.textContent?.split("\n")).toEqual([
    "ada@example.com", "ben@example.com", "cam@example.com", "dee@example.com", "eli@example.com",
  ]);
  expect(contacts.classList.contains("whitespace-pre-line")).toBe(true);
  expect(form.getAllByRole("textbox")).toHaveLength(2);
  const name = form.getByRole("textbox", { name: "Name" });
  expect(name).toBeInstanceOf(HTMLInputElement);
  expect((name as HTMLInputElement).value).toBe("Robin Vale");
  expect(form.getByText("Use the name for the booking.")).toBeTruthy();
  expect(form.getByRole("textbox", { name: "Note" })).toBeInstanceOf(HTMLTextAreaElement);

  expect(form.getAllByRole("radio")).toHaveLength(3);
  for (const label of ["Approve", "Ask for changes", "Reject"]) {
    expect(form.getByRole("radio", { name: label, checked: false })).toBeTruthy();
  }
  const controls = region.querySelectorAll('[data-action="submit-hitl-screen"]');
  expect(controls).toHaveLength(1);
  const continueButton = form.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
  expect(continueButton).toBe(controls[0]);
  expect(continueButton.disabled).toBe(true);
  fireEvent.click(form.getByRole("radio", { name: "Approve" }));
  expect(continueButton.disabled).toBe(false);
});
