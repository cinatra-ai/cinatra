/**
 * cinatra#5941 — THE REVIEW PAGE RAISES CORE'S VERIFICATION CARD FROM THE AUDIT RECORD.
 *
 * The verification card carries no moment a run states: the review page reads
 * the gate's audit record (`readVerificationRecordForGate`) and mounts core's
 * `VerificationSummaryCard`, through the page's own `VerificationView`, with
 * the gate's card reference. This renders the real route (`../page`) and the
 * real `VerificationView` for a made-up run; the stores the page reads are
 * replaced, and the card itself is stubbed to the one root anchor it carries.
 * Removing the page's record read, or the mount, turns the proof red.
 *
 * This file is the proof unit `app:review-page`: its proof records at its end
 * that it ran, and the file's closing check fails the run when it did not.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ReactNode } from "react";

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  signInRedirectTarget: vi.fn(async () => "/sign-in"),
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`);
  }),
  resolveReviewActorContext: vi.fn(),
  loadReviewGateSurface: vi.fn(),
  readAgentRunById: vi.fn(async () => null),
  readAgentTemplateById: vi.fn(async () => null),
  buildRunStepperSteps: vi.fn(() => []),
  readReviewGate: vi.fn(async (): Promise<{ id: string } | null> => null),
  enforceReviewRunAccess: vi.fn(async () => ({ ok: true })),
  readVerificationRecordForGate: vi.fn(async (): Promise<unknown> => null),
  submitReviewDecisionAction: vi.fn(),
  encodeLifecycleGateRef: vi.fn(() => "ref-made-up-5941"),
  encodeScheduleRunRef: vi.fn(() => "sched-made-up-5941"),
  readRunTriggerByRunId: vi.fn(async (): Promise<{ id: string } | null> => null),
  readRecommendationParkForRun: vi.fn(async (): Promise<{ status: string } | null> => null),
  recommendationDecidedForRun: vi.fn((): boolean => false),
}));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: mocks.getAuthSession,
  signInRedirectTarget: mocks.signInRedirectTarget,
}));
vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  usePathname: () => "/agents/vendor/package/instance/review/task",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/artifacts/[id]/review-gate-ports", () => ({
  loadReviewGateSurface: mocks.loadReviewGateSurface,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: mocks.readAgentRunById,
  readAgentTemplateById: mocks.readAgentTemplateById,
}));
vi.mock("@cinatra-ai/agents/run-stepper-steps", () => ({
  buildRunStepperSteps: mocks.buildRunStepperSteps,
}));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({
  readReviewGate: mocks.readReviewGate,
  enforceReviewRunAccess: mocks.enforceReviewRunAccess,
}));
vi.mock("@cinatra-ai/agents/lifecycle-verification-store", () => ({
  readVerificationRecordForGate: mocks.readVerificationRecordForGate,
}));
vi.mock("@cinatra-ai/agents/trigger-store", () => ({
  readRunTriggerByRunId: mocks.readRunTriggerByRunId,
}));
vi.mock("@cinatra-ai/agents/recommendation-hold", () => ({
  readRecommendationParkForRun: mocks.readRecommendationParkForRun,
}));
vi.mock("@cinatra-ai/agents/run-recommendation-core", () => ({
  recommendationDecidedForRun: mocks.recommendationDecidedForRun,
}));
vi.mock("@/lib/lifecycle/lifecycle-card-ref", () => ({
  encodeLifecycleGateRef: mocks.encodeLifecycleGateRef,
  encodeScheduleRunRef: mocks.encodeScheduleRunRef,
}));
vi.mock("../actions", () => ({
  submitReviewDecisionAction: mocks.submitReviewDecisionAction,
}));
vi.mock("@cinatra-ai/agents/review-gate-card", () => ({
  ReviewGateCard: ({ view }: { view: { ref: string } }) => (
    <div data-lifecycle-card="artifact_review_gate" data-card-ref={view.ref} />
  ),
}));
vi.mock("@cinatra-ai/agents/run-recommendation-chip-row", () => ({
  RecommendationHoldCard: () => <div data-run-recommendation-chip-row="" />,
}));
vi.mock("@cinatra-ai/agents/agent-hitl-screen-card", () => ({
  AgentHitlScreenCard: () => <div data-lifecycle-card="agent_hitl_screen" />,
}));
vi.mock("../../../../../../../../../packages/agents/src/publish-decision-card-view", () => ({
  PublishDecisionCard: ({ runId }: { runId: string }) => <div data-lifecycle-card="publish_decision" data-publish-run={runId} />,
}));
vi.mock("@cinatra-ai/agents/lifecycle-card-runtime", () => ({
  LifecycleCardSurfaceProvider: ({ host, children }: { host: string; children: ReactNode }) => (
    <div data-lifecycle-card-host={host}>{children}</div>
  ),
}));
// Core's verification card, stubbed to its one root anchor and the reference it
// is handed. The page's own `VerificationView` is NOT replaced: it is the mount
// under proof.
vi.mock("@cinatra-ai/agents/verification-summary-card", () => ({
  VerificationSummaryCard: ({ view }: { view: { viewType: string; ref: string } }) => (
    <div data-lifecycle-card={view.viewType} data-card-ref={view.ref} />
  ),
}));
vi.mock("../review-gate-states", () => ({
  ReviewGateBlocked: ({ reason }: { reason: string }) => <div data-testid="page-gate-blocked" data-blocked-reason={reason} />,
}));
vi.mock("../review-prompt-window", () => ({
  ReviewPromptWindow: () => <div data-testid="review-prompt-window" />,
}));
vi.mock("@/components/layout/main", () => ({
  Main: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/page-content", () => ({
  PageContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/page-header", () => ({
  PageHeader: () => <header />,
}));
vi.mock("../review-actor", () => ({
  resolveReviewActorContext: () => mocks.resolveReviewActorContext(),
}));

import AgentRunReviewPage from "../page";
import {
  expectEveryLifecycleCardProved,
  provedLifecycleCard,
} from "../../../../../../../../../packages/agent-ui-protocol/src/__tests__/support/lifecycle-card-proofs";

const ACTOR = {
  actor: { actorType: "human", userId: "u-made-up", source: "route" },
  orgId: "org-made-up",
  roleHints: { actorOrganizationId: "org-made-up" },
};

async function renderVerification(): Promise<string> {
  const ui = (await AgentRunReviewPage({
    params: Promise.resolve({
      vendor: "example-org",
      packageName: "made-up-agent",
      instanceId: "run-made-up-5941",
      reviewTaskId: "task-made-up-5941",
    }),
    searchParams: Promise.resolve({ view: "verification" }),
  })) as ReactElement;
  return renderToStaticMarkup(ui);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthSession.mockResolvedValue({ user: { id: "u-made-up" } });
  mocks.signInRedirectTarget.mockResolvedValue("/sign-in");
  mocks.resolveReviewActorContext.mockResolvedValue(ACTOR);
  mocks.encodeLifecycleGateRef.mockReturnValue("ref-made-up-5941");
  mocks.encodeScheduleRunRef.mockReturnValue("sched-made-up-5941");
  mocks.buildRunStepperSteps.mockReturnValue([]);
  mocks.readRunTriggerByRunId.mockResolvedValue(null);
  mocks.recommendationDecidedForRun.mockReturnValue(false);
  mocks.readRecommendationParkForRun.mockResolvedValue(null);
  mocks.readReviewGate.mockResolvedValue({ id: "gate-made-up-5941" });
});

describe("the review page raises core's verification card (cinatra#5941)", () => {
  // red-first-pin: the review page reads the gate's audit record and mounts core's verification card with the gate's reference
  it("the review page reads the gate's audit record and mounts core's verification card with the gate's reference", async () => {
    mocks.readVerificationRecordForGate.mockResolvedValue({
      reviewedTarget: { artifactId: "art-made-up", representationRevisionId: "rev-made-up" },
      fieldDiff: [{ field: "subject", before: "a", after: "b", inScope: true }],
      scopeManifest: { paths: [] },
    });

    const html = await renderVerification();

    // The page read the audit record of THIS gate...
    expect(mocks.readVerificationRecordForGate).toHaveBeenCalledWith("gate-made-up-5941");
    // ...and mounted core's verification card, once, with the gate's own reference, on the page's host.
    expect(html.match(/data-lifecycle-card="verification_summary"/g) ?? []).toHaveLength(1);
    expect(html).toContain('data-card-ref="ref-made-up-5941"');
    expect(html).toContain('data-lifecycle-card-host="page_gate_region"');
    expect(html).not.toContain('data-testid="page-gate-blocked"');
    provedLifecycleCard("verification_summary", "the review page reads the audit record and mounts core's verification card");
  });

  // red-first-pin: a gate with no audit record shows the blocked panel and no verification card
  it("a gate with no audit record shows the blocked panel and no verification card", async () => {
    mocks.readVerificationRecordForGate.mockResolvedValue(null);

    const html = await renderVerification();

    expect(html).toContain('data-testid="page-gate-blocked"');
    expect(html).not.toContain('data-lifecycle-card="verification_summary"');
  });
});

// Proof unit app:review-page, closed at the END of the file: its closing test
// runs after the proofs and fails the run when one of them did not run
// (cinatra#5941).
// red-first-pin: every proof of this lifecycle proof unit ran in this run
expectEveryLifecycleCardProved("app:review-page");
