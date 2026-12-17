// @vitest-environment jsdom
/**
 * cinatra#5995 — once a repair has ended, the settled review card does not say that the agent is working on a revision.
 *
 * "Changes requested. The agent is working on a revision." is the one-line answer the card gives to the COMPOSER for a
 * comment that resolved the gate into a repair (review-gate-card.tsx `composerCommentResult`). It is the result of that
 * submit, said once. The settled card draws the recorded outcome (the "Continued" marker) and the settled exchange, and
 * never this line: its reading carries no state of the repair, so it cannot keep claiming the repair is in progress.
 * This test pins that by design: the gate settled as changes requested, read again after its repair has ended, draws
 * the marker and not the line.
 *
 * Harness: review-gate-card.decided-keeps-window-and-target-2934.test.tsx (the card on a run page with a resolver answer).
 */
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

import type { LifecycleCardState } from "@cinatra-ai/agent-ui-protocol/renderable-views";

const navigation = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => navigation,
}));
vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: () => null,
}));
const windowActions = vi.hoisted(() => ({
  loadRunWindowConversation: vi.fn(async () => [] as unknown[]),
  sendRunWindowTurn: vi.fn(),
}));
vi.mock("../run-window-actions", () => ({
  loadRunWindowConversation: (...a: unknown[]) => windowActions.loadRunWindowConversation(...(a as [])),
  sendRunWindowTurn: (...a: unknown[]) => windowActions.sendRunWindowTurn(...a),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ReviewGateCard } from "../review-gate-card";
import { RunPageChrome } from "../run-page-chrome";

const REF = "ref-5995-ended-repair";
const VIEW = { viewType: "artifact_review_gate" as const, schemaVersion: 1, ref: REF };
const RUN = "run-5995-reviewed";
// The gate a change request settled. The resolver answers the same after the repair has ended: the gate's reading
// names its recorded outcome and nothing about the repair.
const SETTLED: LifecycleCardState = { state: "settled", outcome: "changes_requested" };
const WORKING_LINE = "The agent is working on a revision.";

const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = vi.fn(async () =>
    new Response(JSON.stringify({ kind: "artifact_review_gate", state: SETTLED, body: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  globalThis.fetch = realFetch;
});

afterAll(() => {
  vi.doUnmock("next/navigation");
  vi.doUnmock("@cinatra-ai/sdk-ui");
  vi.doUnmock("../run-window-actions");
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("cinatra#5995 — the settled review card after its repair has ended", () => {
  // red-first-pin: the gate settled as changes requested draws the Continued marker and never says the agent is working on a revision
  it("the gate settled as changes requested draws the Continued marker and never says the agent is working on a revision", async () => {
    const { container } = render(
      <RunPageChrome>
        <LifecycleCardSurfaceProvider host="run_card">
          <ReviewGateCard view={VIEW} runId={RUN} />
        </LifecycleCardSurfaceProvider>
      </RunPageChrome>,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-conformance-id="review-gate-settled"]')).not.toBeNull(),
    );
    await act(async () => {});

    const marker = container.querySelector('[data-conformance-id="review-gate-settled"]')!;
    expect(marker.getAttribute("data-review-outcome")).toBe("changes_requested");
    expect(marker.textContent).toContain("Continued");
    expect(container.textContent).not.toContain(WORKING_LINE);
    expect(container.textContent).not.toContain("Changes requested. The agent");
  });
});
