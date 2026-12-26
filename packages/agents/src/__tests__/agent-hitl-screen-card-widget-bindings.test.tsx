// @vitest-environment jsdom
//
// cinatra#5849: where the unknown-kind floor holds. The step card loads no
// runtime bindings itself; only the run panels do, through a session-guarded
// action. So in a widget session without a session cookie an installed
// package's binding, of a kind core knows or not, never reaches the registry,
// and such a step is drawn as before.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: vi.fn(async () => null),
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
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";

const MADE_UP_ID = "@example-org/made-up-agent:made-up-step";
const ASKING = {
  state: "asking" as const,
  runId: "run-5849-widget",
  screenRef: null,
  gate: {
    reviewTaskId: "task-5849-widget",
    xRenderer: MADE_UP_ID,
    inputSchema: { type: "object", properties: { answer: { type: "string" } } },
    currentValues: {},
    fieldName: undefined,
  },
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  fieldRendererRegistry.clear();
  cleanup();
});

describe("the step card in a widget session without a session cookie", () => {
  it("in a widget session without a session cookie no runtime binding is loaded: an installed package's step is as before", async () => {
    // red-first-pin: in a widget session without a session cookie no runtime binding is loaded
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(ASKING), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const mounted = render(
      <LifecycleCardSurfaceProvider
        host="site_widget"
        auth={{ headers: () => ({ Authorization: "Bearer cwu_site" }), credentials: "omit" }}
        frame={{ assistant: "a", instanceId: "i" }}
      >
        <AgentHitlScreenCard runId={ASKING.runId} wireRef={ASKING.gate.reviewTaskId} />
      </LifecycleCardSurfaceProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() =>
      expect(mounted.container.querySelector('[data-lifecycle-card="agent_hitl_screen"]')).not.toBeNull(),
    );
    expect(fieldRendererRegistry.list().some((e) => e.id === MADE_UP_ID)).toBe(false);
    expect(mounted.container.querySelector('[data-action="submit-hitl-screen"]')).toBeNull();
    expect(mounted.container.querySelector("#field-answer")).toBeNull();
  });
});
