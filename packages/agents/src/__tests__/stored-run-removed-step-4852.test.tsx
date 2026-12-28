// @vitest-environment jsdom
//
// cinatra#4852: core keeps neither a screen nor a kind for five step names
// (email-drafts-review, follow-up-cadence, gmail-sender, send-confirmation,
// test-delivery-input). A run stored on a step of one of them still opens:
// where an older package's binding is installed the plain schema form draws the
// step with the stored value, and where no binding names the step the card says
// that no renderer is configured. Neither way throws.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

const { gate } = vi.hoisted(() => ({ gate: { xRenderer: "" } }));

vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: async () => ({
    state: "asking" as const,
    runId: "run-4852",
    screenRef: null,
    gate: {
      reviewTaskId: "task-4852",
      xRenderer: gate.xRenderer,
      inputSchema: { type: "object", properties: { answer: { type: "string", title: "Answer" } } },
      currentValues: { answer: "as stored" },
      fieldName: undefined,
    },
  }),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: async () => ({ connectedApps: [] }),
  getRuntimeFieldRendererBindingsAction: async () => [],
}));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
// The step actions some screens call on mount. No screen that calls them may
// draw these steps; the stub only keeps their module out of the test.
vi.mock("../email-outreach-stage-actions", () => ({
  fetchInitialDrafts: vi.fn(async () => ({ items: [], total: 0 })),
  fetchChildInterruptOutput: vi.fn(async () => null),
  updateInitialDraft: vi.fn(async () => undefined),
  checkEmailOutreachAsyncStatus: vi.fn(async () => ({ status: "idle" })),
  fetchCampaignRecipients: vi.fn(async () => ({ items: [], total: 0 })),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { registerFieldRendererBindings } from "../register-default-renderers";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";

const REMOVED_KINDS = [
  "email-drafts-review",
  "follow-up-cadence",
  "gmail-sender",
  "send-confirmation",
  "test-delivery-input",
] as const;

const stepId = (kind: string) => `@example-org/older-email-pack:${kind}`;

afterEach(() => {
  fieldRendererRegistry.clear();
  cleanup();
});

function mountCard() {
  return render(
    <LifecycleCardSurfaceProvider host="page_gate_region">
      <AgentHitlScreenCard runId="run-4852" wireRef="task-4852" />
    </LifecycleCardSurfaceProvider>,
  );
}

const cardContinue = () => document.querySelector('[data-action="submit-hitl-screen"]');
const storedField = () => document.getElementById("field-answer") as HTMLInputElement | null;

describe("a stored run on a step of a kind core no longer keeps", () => {
  it.each(REMOVED_KINDS)(
    "a %s step of an installed older package is drawn by the plain form with its stored value",
    async (kind) => {
      gate.xRenderer = stepId(kind);
      registerFieldRendererBindings([{ id: gate.xRenderer, kind, priority: 80, midRunHitl: true }]);
      mountCard();
      await waitFor(() => expect(storedField()?.value).toBe("as stored"));
      expect(document.body.textContent ?? "").not.toMatch(/no renderer configured/);
      await waitFor(() => expect(cardContinue()).not.toBeNull());
    },
  );

  it.each(REMOVED_KINDS)(
    "a %s step that no installed binding names says so, with nothing to submit",
    async (kind) => {
      gate.xRenderer = stepId(kind);
      mountCard();
      await waitFor(() => expect(document.body.textContent ?? "").toMatch(/no renderer configured/));
      expect(storedField()).toBeNull();
      expect(cardContinue()).toBeNull();
    },
  );
});
