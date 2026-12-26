// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, within } from "@testing-library/react";
import { InputStepFormFixture, inputStepFacts } from "../input-step-form-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../../../../packages/agents/src/hitl-actions", () => ({ approveReviewTask: vi.fn() }));
vi.mock("../../../../../packages/agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: vi.fn(),
}));
vi.mock("../../../../../packages/agents/src/server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(),
}));

afterEach(() => cleanup());

it("shows the paused step's facts and waits for a decision", () => {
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
  expect(form.getByRole("button", { name: "Continue" })).toBe(controls[0]);
});
