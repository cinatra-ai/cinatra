/**
 * cinatra#7947 — the ticked rows on the review PAGE's road: the server action the page
 * hands to the review card is taken off the rendered page and run. It goes through the
 * real decision helper and the one decision core; only the stores at the ends are doubled.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";

type SubmitAction = (input: Record<string, unknown>) => Promise<{ kind: string }>;
const p = vi.hoisted(() => ({
  submitAction: null as unknown,
  commit: vi.fn(),
  targets: [{ artifactId: "list", representationRevisionId: "rev-2" }],
  actor: {
    actor: { actorType: "human", userId: "u1", source: "route" },
    orgId: "org-1",
    roleHints: { actorOrganizationId: "org-1" },
  },
}));

vi.mock("@cinatra-ai/agents/review-gate-card", () => ({
  ReviewGateCard: ({ submitAction }: { submitAction: unknown }) => {
    p.submitAction = submitAction;
    return null;
  },
}));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  enforceReviewRunAccess: async () => ({ ok: true }),
  readReviewGate: async () => ({ status: "pending", pinnedTargets: p.targets }),
  readReviewGateState: async () => ({ status: "pending", targets: p.targets }),
  commitReviewDecision: p.commit,
}));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: async () => ({
    text: JSON.stringify({ rows: [{ key: "a" }, { key: "b" }, { key: "c" }] }),
    truncated: false,
  }),
}));
vi.mock("@/app/artifacts/[id]/review-target-prepare", () => ({
  beginArtifactReviewTargets: vi.fn(),
  bindArtifactReviewPorts: () => ({
    revisionMember: () => ({ mime: "application/json" }),
    readArtifact: () => ({ kind: "absent" }),
  }),
}));
vi.mock("@/app/artifacts/[id]/review-gate-ports", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadReviewGateSurface: async () => ({
    kind: "ready",
    runId: "run-1",
    reviewTaskId: "task-1",
    targets: [],
    agentSummary: null,
    pinnedCapturePairs: {},
    permissions: { canDecide: true, canComment: true },
  }),
}));
vi.mock("../[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-actor", () => ({ resolveReviewActorContext: async () => p.actor }));

// What the page draws around the card is not read here.
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u1" } }),
  signInRedirectTarget: async () => "/sign-in",
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
  usePathname: () => "/agents/vendor/package/instance/review/task",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async () => null,
  readAgentTemplateById: async () => null,
}));
vi.mock("@cinatra-ai/agents/run-stepper-steps", () => ({ buildRunStepperSteps: () => [] }));
vi.mock("@cinatra-ai/agents/lifecycle-verification-store", () => ({ readVerificationRecordForGate: async () => null }));
vi.mock("@cinatra-ai/agents/trigger-store", () => ({ readRunTriggerByRunId: async () => null }));
vi.mock("@cinatra-ai/agents/recommendation-hold", () => ({ readRecommendationParkForRun: async () => null }));
vi.mock("@cinatra-ai/agents/run-recommendation-core", () => ({ recommendationDecidedForRun: () => false }));
vi.mock("@cinatra-ai/agents/run-recommendation-chip-row", () => ({ RecommendationHoldCard: () => null }));
vi.mock("@cinatra-ai/agents/agent-hitl-screen-card", () => ({ AgentHitlScreenCard: () => null }));
vi.mock("@cinatra-ai/agents/publish-decision-card-view", () => ({ PublishDecisionCard: () => null }));
vi.mock("@cinatra-ai/agents/publish-decision-card-actions", () => ({ decidePublishDecisionCardAction: vi.fn() }));
vi.mock("@cinatra-ai/agents/run-page-chrome", () => ({
  RunPageChrome: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@cinatra-ai/agents/lifecycle-card-runtime", () => ({
  LifecycleCardSurfaceProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("../[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/verification-view", () => ({ VerificationView: () => null }));
vi.mock("@/components/layout/main", () => ({ Main: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/page-content", () => ({
  PageContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import AgentRunReviewPage from "../[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/page";

async function actionOfThePage(): Promise<SubmitAction> {
  p.submitAction = null;
  const page = (await AgentRunReviewPage({
    params: Promise.resolve({ vendor: "acme", packageName: "list-agent", instanceId: "run-1", reviewTaskId: "task-1" }),
    searchParams: Promise.resolve({}),
  })) as ReactElement;
  renderToStaticMarkup(page);
  expect(p.submitAction, "the page hands the card its action").toBeTypeOf("function");
  return p.submitAction as SubmitAction;
}

// New with cinatra#7947, so loaded here: before the change the case fails for its own reason.
const MARK = "@/lib/lifecycle/review-reader-mark";
async function readerOf(userId: string): Promise<string> {
  const mod = await import(/* @vite-ignore */ MARK).catch(() => null);
  return mod?.reviewReaderMark({ runId: "run-1", reviewTaskId: "task-1", orgId: "org-1", userId }) ?? "no mark";
}

beforeEach(() => {
  p.commit.mockReset();
  p.commit.mockResolvedValue({ status: "committed" });
});

describe("the review page's own action", () => {
  it("brings the ticked rows of a Continue to the store, with the item and the version", async () => {
    const submit = await actionOfThePage();
    const tickedRows = { representationRevisionId: "rev-2", rows: ["c", "a"], reader: await readerOf("u1") };
    // red-first-expect: to be 'decided'
    expect((await submit({ disposition: "continue", comment: null, tickedRows })).kind).toBe("decided");
    expect(p.commit).toHaveBeenCalledTimes(1);
    expect(p.commit.mock.calls[0][0].auditRows).toMatchObject([
      { artifactId: "list", representationRevisionId: "rev-2", tickedRows: ["a", "c"] },
    ]);
  });

  it("brings the mark of the frame with them: ticks of another person's frame store nothing", async () => {
    const submit = await actionOfThePage();
    const tickedRows = { representationRevisionId: "rev-2", rows: ["a"], reader: await readerOf("u2") };
    // red-first-expect: to deeply equal
    expect(await submit({ disposition: "continue", comment: null, tickedRows })).toEqual({
      kind: "blocked",
      reason: "targets-mismatch",
    });
    expect(p.commit).not.toHaveBeenCalled();
  });

  // True before the change too: before it the field was unknown to the validator.
  // red-first-pin: refuses a Continue with every row taken out, and stores nothing
  it("refuses a Continue with every row taken out, and stores nothing", async () => {
    const submit = await actionOfThePage();
    const tickedRows = { representationRevisionId: "rev-2", rows: [], reader: await readerOf("u1") };
    expect((await submit({ disposition: "continue", comment: null, tickedRows })).kind).toBe("not-permitted");
    expect(p.commit).not.toHaveBeenCalled();
  });
});
