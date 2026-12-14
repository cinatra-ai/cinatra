// @vitest-environment jsdom
//
// cinatra#5849: a runtime-installed package's bindings are registered after
// the first paint, by the run panel that fetched them. In a conversation the
// step card is drawn beside that panel, not inside it, so the card has to read
// the registry again when it changes; until then it shows "no renderer
// configured" for the step. Where no panel is drawn (the review page), the
// card loads the runtime bindings itself. Registering the same binding again
// changes nothing a reader can see.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { LifecycleCardHost } from "@cinatra-ai/agent-ui-protocol/renderable-views";

const LATE_ID = "@example-org/late-agent:late-step";

const { runtimeBindings } = vi.hoisted(() => ({
  runtimeBindings: vi.fn(async (): Promise<unknown[]> => []),
}));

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
  getRuntimeFieldRendererBindingsAction: () => runtimeBindings(),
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
  runtimeBindings.mockReset();
  runtimeBindings.mockImplementation(async () => []);
  cleanup();
});

function mountCard(host: LifecycleCardHost = "chat_thread") {
  return render(
    <LifecycleCardSurfaceProvider host={host}>
      <AgentHitlScreenCard runId="run-5849" wireRef="task-5849" />
    </LifecycleCardSurfaceProvider>,
  );
}

const cardContinue = () => document.querySelector('[data-action="submit-hitl-screen"]');

describe("the step card and a runtime binding that arrives after it is drawn", () => {
  it("a card drawn before a runtime binding of a known kind registers draws that binding's renderer after it", async () => {
    // red-first-expect: expected null not to be null
    mountCard();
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

  it("on the page gate region a mid-run binding that arrives later draws its renderer and the card's own Continue", async () => {
    mountCard("page_gate_region");
    await waitFor(() =>
      expect(document.body.textContent ?? "").toMatch(/no renderer configured/),
    );
    expect(cardContinue()).toBeNull();
    act(() => {
      registerFieldRendererBindings([
        { id: LATE_ID, kind: "test-delivery-input", priority: 90, midRunHitl: true },
      ]);
    });
    await waitFor(() => expect(document.getElementById("field-answer")).not.toBeNull());
    await waitFor(() => expect(cardContinue()).not.toBeNull());
  });

  it("on a cold visit to the review page the card loads the runtime bindings itself", async () => {
    runtimeBindings.mockImplementation(async () => [
      { id: LATE_ID, kind: "test-delivery-input", priority: 90 },
    ]);
    mountCard("page_gate_region");
    await waitFor(() => expect(document.getElementById("field-answer")).not.toBeNull());
    expect(runtimeBindings).toHaveBeenCalledTimes(1);
  });

  it("registering the same parameterized binding again keeps what a person typed into its renderer", async () => {
    // red-first-pin: registering the same parameterized binding again keeps what a person typed
    const binding = { id: LATE_ID, kind: "test-delivery-input", priority: 90, params: { hint: "a" } };
    registerFieldRendererBindings([binding]);
    mountCard();
    const field = await waitFor(() => {
      const el = document.getElementById("field-answer") as HTMLInputElement | null;
      if (!el) throw new Error("no field yet");
      return el;
    });
    fireEvent.change(field, { target: { value: "typed by a person" } });
    // A second panel loads the same runtime set: an equal declaration, new objects.
    act(() => {
      registerFieldRendererBindings([{ ...binding, params: { hint: "a" } }]);
    });
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect((document.getElementById("field-answer") as HTMLInputElement).value).toBe("typed by a person");
  });

  it("registering a changed binding for the same id replaces it, and the card draws the change", async () => {
    registerFieldRendererBindings([{ id: LATE_ID, kind: "test-delivery-input", priority: 90 }]);
    // A primary host: a step that is not mid-run draws no Continue of the card's.
    mountCard("page_gate_region");
    await waitFor(() => expect(document.getElementById("field-answer")).not.toBeNull());
    expect(cardContinue()).toBeNull();
    act(() => {
      registerFieldRendererBindings([
        { id: LATE_ID, kind: "test-delivery-input", priority: 90, midRunHitl: true },
      ]);
    });
    await waitFor(() => expect(cardContinue()).not.toBeNull());
  });

  // cinatra#5849: a kind core does not know is drawn by the plain schema form,
  // also when its binding arrives after the card is drawn.
  it("a card drawn before a runtime binding of a made-up kind registers draws the plain form with its Continue after it", async () => {
    // red-first-expect: expected null not to be null
    mountCard("page_gate_region");
    await waitFor(() =>
      expect(document.body.textContent ?? "").toMatch(/no renderer configured/),
    );
    act(() => {
      registerFieldRendererBindings([{ id: LATE_ID, kind: "made-up-kind", priority: 90, midRunHitl: true }]);
    });
    await waitFor(() => expect(document.getElementById("field-answer")).not.toBeNull());
    expect(document.body.textContent ?? "").not.toMatch(/no renderer configured/);
    await waitFor(() => expect(cardContinue()).not.toBeNull());
  });
});
