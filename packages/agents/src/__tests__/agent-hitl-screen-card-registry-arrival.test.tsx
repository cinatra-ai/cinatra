// @vitest-environment jsdom
//
// cinatra#5849: a runtime-installed package's bindings are registered after
// the first paint, by the run panel that fetched them. In a conversation the
// step card is drawn beside that panel, not inside it, so the card has to read
// the registry again when it changes; until then it shows "no renderer
// configured" for the step.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

const LATE_ID = "@example-org/late-agent:late-step";

vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: async () => ({
    state: "asking" as const,
    runId: "run-5849",
    screenRef: null,
    gate: {
      reviewTaskId: "task-5849",
      xRenderer: LATE_ID,
      inputSchema: { type: "object", properties: { answer: { type: "string", title: "Answer" } } },
      currentValues: {},
      fieldName: undefined,
    },
  }),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: async () => ({ connectedApps: [] }),
}));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { registerFieldRendererBindings } from "../register-default-renderers";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";

afterEach(() => {
  fieldRendererRegistry.clear();
  cleanup();
});

describe("the step card and a runtime binding that arrives after it is drawn", () => {
  it("a card drawn before a runtime binding of a known kind registers draws that binding's renderer after it", async () => {
    // red-first-expect: expected null not to be null
    render(
      <LifecycleCardSurfaceProvider host="chat_thread">
        <AgentHitlScreenCard runId="run-5849" wireRef="task-5849" />
      </LifecycleCardSurfaceProvider>,
    );
    await waitFor(() =>
      expect(document.body.textContent ?? "").toMatch(/no renderer configured/),
    );
    // What the panel's loader does once the runtime bindings arrive.
    act(() => {
      registerFieldRendererBindings([{ id: LATE_ID, kind: "test-delivery-input", priority: 90 }]);
    });
    await waitFor(() => expect(document.getElementById("field-answer")).not.toBeNull());
    expect(document.body.textContent ?? "").not.toMatch(/no renderer configured/);
  });

  // cinatra#5849: a kind core does not know is drawn by the plain schema form,
  // also when its binding arrives after the card is drawn.
  it("a card drawn before a runtime binding of a made-up kind registers draws the plain form with its Continue after it", async () => {
    // red-first-expect: expected null not to be null
    render(
      <LifecycleCardSurfaceProvider host="chat_thread">
        <AgentHitlScreenCard runId="run-5849" wireRef="task-5849" />
      </LifecycleCardSurfaceProvider>,
    );
    await waitFor(() =>
      expect(document.body.textContent ?? "").toMatch(/no renderer configured/),
    );
    act(() => {
      registerFieldRendererBindings([{ id: LATE_ID, kind: "made-up-kind", priority: 90, midRunHitl: true }]);
    });
    await waitFor(() => expect(document.getElementById("field-answer")).not.toBeNull());
    expect(document.body.textContent ?? "").not.toMatch(/no renderer configured/);
    const continues = Array.from(document.querySelectorAll("button")).filter((b) =>
      /Continue/.test(b.textContent ?? ""),
    );
    expect(continues.length).toBeGreaterThan(0);
  });
});
