import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#5649 (owner decision of 2026-12-10): a review of the same items in an earlier run counts. For a run with NO
// review of its own, the items checks of the card (its island's subject read), of the release (Allow) and of the call
// accept exactly the targets on the card's artifacts rows that a person approved in an earlier run of the run's
// organization, read afresh at each point, and nothing else. An earlier run's approval cannot replace the run's own review.
// Made-up fixtures only: no extension is read.

const storeMock = vi.hoisted(() => ({ readAgentRunById: vi.fn(), readAgentTemplateById: vi.fn() }));
vi.mock("../store", () => storeMock);
const decisions = vi.hoisted(() => ({ readLatestDecisionForRun: vi.fn() }));
vi.mock("../publish-decision-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...decisions }));
/** The revision rows the run-made read finds (none: this run made no item). */
const dbState = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("../db", () => ({ db: { select: (columns: Record<string, unknown>) => ({ from: () => ({
  where: async () => columns.currentId
    ? [T1, T2].map(t => ({ currentId: t.representationRevisionId, artifactId: t.artifactId }))
    : dbState.rows,
}) }) } }));

import {
  CARD_NOT_ANSWERED,
  cardItemsAdmittedByEarlierReviews,
  type CardItems,
} from "../declared-review-pause";
import { decide, publishDecisionItemsShown, publishRowItemsShown } from "../publish-decision-store";
import { readPublishDecisionIslandSubject } from "../publish-decision-island-subject";

const PERSON = "e".repeat(64);
const ORG = "org-1";
const RUN = "run-test";
const T1 = { artifactId: "art-1", representationRevisionId: "rev-1" };
const T2 = { artifactId: "art-2", representationRevisionId: "rev-2" };
const ROWS = [{ label: "Title", input: "title" }, { kind: "artifacts" as const, label: "Messages", input: "messages" }];
const SURFACED = { title: "Hello", messages: [T1, T2] };

type ItemReview = { runId: string; orgId: string; artifactId: string; representationRevisionId: string; status: string;
  disposition: string | null; fingerprint: string | null; resolvedBy: string | null };
const seam = {
  own: [] as Array<Record<string, unknown>>,
  pending: false,
  items: [] as ItemReview[],
  readable: new Set<string>(),
  reads: 0,
};
const approve = (t: { artifactId: string; representationRevisionId: string }, over: Partial<ItemReview> = {}): ItemReview => ({
  runId: "run-earlier", orgId: ORG, ...t, status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  dbState.rows = [];
  seam.own = [];
  seam.pending = false;
  seam.items = [approve(T1), approve(T2)];
  seam.readable = new Set(["user-r/art-1", "user-r/art-2"]);
  seam.reads = 0;
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    listReviews: async () => seam.own,
    hasPendingProducedReview: async () => seam.pending,
    listReviewsOfRevisions: async (q: { orgId: string; targets: Array<{ artifactId: string; representationRevisionId: string }> }) => {
      seam.reads += 1;
      return q.targets.map((t) => ({ ...t, reviews: seam.items.filter((r) => r.orgId === q.orgId &&
        r.artifactId === t.artifactId && r.representationRevisionId === t.representationRevisionId) }));
    },
    releaserMayReadArtifacts: async (q: { orgId: string; userId: string; artifactIds: string[] }) =>
      q.orgId === ORG && q.artifactIds.every((id) => seam.readable.has(`${q.userId}/${id}`)),
  };
});

const items = (releaser: CardItems["releaser"], surfaced: Record<string, unknown> = SURFACED): CardItems =>
  ({ releaser, card: async () => ({ declared: ROWS, surfacedValues: surfaced }) });
const admitted = (releaser: CardItems["releaser"], over: { generation?: number | null; surfaced?: Record<string, unknown> } = {}) =>
  cardItemsAdmittedByEarlierReviews({ runId: RUN, orgId: ORG, generation: over.generation === undefined ? 0 : over.generation,
    items: items(releaser, over.surfaced) });

describe("cinatra#5649 — the items a run with no review of its own may show, release and send", () => {
  it("admits exactly the card's items when a person approved each in an earlier run and the releaser may read them", async () => {
    expect(await admitted(CARD_NOT_ANSWERED)).toEqual([T1, T2]);
    expect(await admitted("user-r")).toEqual([T1, T2]);
  });

  it("reads afresh each time: a review declined after the card opened admits nothing at the next point", async () => {
    expect(await admitted(CARD_NOT_ANSWERED)).toEqual([T1, T2]);
    seam.items.push(approve(T2, { disposition: "reject" }));
    expect(await admitted("user-r")).toBeNull();
    expect(seam.reads).toBe(2);
  });

  it("admits nothing for another organization's review, a review not a person's, an edited revision or a releaser who cannot read", async () => {
    seam.items = [approve(T1), approve(T2, { orgId: "org-2" })];
    expect(await admitted("user-r")).toBeNull();
    seam.items = [approve(T1), approve(T2, { resolvedBy: null })];
    expect(await admitted("user-r")).toBeNull();
    seam.items = [approve(T1), approve({ artifactId: "art-2", representationRevisionId: "rev-2-before-edit" })];
    expect(await admitted("user-r")).toBeNull();
    seam.items = [approve(T1), approve(T2)];
    seam.readable.delete("user-r/art-2");
    expect(await admitted("user-r")).toBeNull();
    expect(await admitted(null)).toBeNull();
  });

  it("admits nothing for a run with a review of its own, an output still waiting for review, or no known attempt", async () => {
    seam.own = [{ id: "g1", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON, resolvedBy: "user-a" }];
    expect(await admitted("user-r")).toBeNull();
    seam.own = [];
    seam.pending = true;
    expect(await admitted("user-r")).toBeNull();
    seam.pending = false;
    expect(await admitted("user-r", { generation: null })).toBeNull();
    expect(await admitted("user-r", { generation: -1 })).toBeNull();
  });
});

describe("cinatra#5649 — the items answer of a row accepts exactly the admitted targets", () => {
  const ask = (elsewhere?: () => Promise<readonly { artifactId: string; representationRevisionId: string }[] | null>) =>
    publishRowItemsShown({ run: { id: RUN, orgId: ORG }, decision: { orgId: ORG, surfacedValues: SURFACED }, declared: ROWS,
      input: "messages", ...(elsewhere ? { elsewhere } : {}) });

  it("shows the row's items from earlier reviews only when every one is admitted, artifact and revision alike", async () => {
    expect(await ask(async () => [T1, T2])).toEqual({ shown: true, targets: [T1, T2], from: "earlier-reviews" });
    expect(await ask(async () => [T1])).toEqual({ shown: false, reason: "revisions_not_made_by_run" });
    expect(await ask(async () => [T1, { ...T2, representationRevisionId: "rev-9" }]))
      .toEqual({ shown: false, reason: "revisions_not_made_by_run" });
    expect(await ask(async () => null)).toEqual({ shown: false, reason: "revisions_not_made_by_run" });
    expect(await ask(async () => { throw new Error("down"); })).toEqual({ shown: false, reason: "revisions_not_made_by_run" });
    expect(await ask()).toEqual({ shown: false, reason: "revisions_not_made_by_run" });
  });

  it("answers the release's question the same way (publishDecisionItemsShown)", async () => {
    const release = (elsewhere: () => Promise<readonly { artifactId: string; representationRevisionId: string }[] | null>) =>
      publishDecisionItemsShown({ run: { id: RUN, orgId: ORG }, decision: { orgId: ORG, surfacedValues: SURFACED },
        declared: ROWS, elsewhere });
    expect(await release(() => admitted("user-r"))).toEqual({ shown: true });
    seam.readable.clear();
    expect(await release(() => admitted("user-r"))).toEqual({ shown: false, input: "messages", reason: "revisions_not_made_by_run" });
  });
});

describe("cinatra#5649 — the card's island draws the admitted items", () => {
  const ASK = { runId: RUN, decisionId: "dec-1", input: "messages",
    who: { actor: { actorType: "human" as const, source: "ui" as const, userId: "user-r" } } };
  beforeEach(() => {
    storeMock.readAgentRunById.mockResolvedValue({ id: RUN, templateId: "tmpl-1", orgId: ORG, status: "pending_approval" });
    storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", publishRows: { send: ROWS } });
    decisions.readLatestDecisionForRun.mockResolvedValue({ id: "dec-1", runId: RUN, orgId: ORG, nodeId: "send",
      status: "parked", surfacedValues: SURFACED, declaredRows: ROWS, runGeneration: 0 });
  });

  it("draws items a person approved in an earlier run, marked as such, for a run with no review of its own", async () => {
    expect(await readPublishDecisionIslandSubject(ASK)).toEqual({ runId: RUN, orgId: ORG, decided: false,
      targets: [T1, T2], itemsFrom: "earlier-reviews" });
  });

  it("draws nothing the run did not make for a run with a review of its own, or for an item not approved", async () => {
    seam.own = [{ id: "g1", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON, resolvedBy: "user-a" }];
    expect(await readPublishDecisionIslandSubject(ASK)).toBeNull();
    seam.own = [];
    seam.items = [approve(T1)];
    expect(await readPublishDecisionIslandSubject(ASK)).toBeNull();
  });
});

describe("cinatra#5649 — the release stores its basis in the releasing write, once", () => {
  /** A transaction whose UPDATE records what it sets and wins with a released row. */
  const executor = () => {
    const sets: Array<Record<string, unknown>> = [];
    const tx = {
      update: () => ({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: async () => [{
        id: "dec-1", orgId: ORG, runId: RUN, nodeId: "send", gateTaskId: "t", a2aContextId: null, status: "released",
        surfacedValues: "{}", decidedBy: "user-r", decidedAt: new Date(), decisionNote: null, createdAt: new Date(),
        expiresAt: new Date(), declaredRows: null, runGeneration: 0, releasedPauseGeneration: 4, callsInFlight: null,
        releaseBasis: v.releaseBasis ?? null }] }) }; } }),
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    };
    return { sets, executor: { transaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) } as never };
  };

  it("writes earlier_reviews when the release passed on items approved elsewhere, own_review otherwise", async () => {
    const earlier = executor();
    const won = await decide("dec-1", { from: "parked", to: "released", actor: "user-r", pauseGeneration: 4, releaseBasis: "earlier_reviews" } as never, earlier.executor);
    expect(earlier.sets[0]).toMatchObject({ status: "released", releaseBasis: "earlier_reviews" });
    expect(won).toMatchObject({ outcome: "won", decision: { releaseBasis: "earlier_reviews" } });
    const own = executor();
    await decide("dec-1", { from: "parked", to: "released", actor: "user-r", pauseGeneration: 4 }, own.executor);
    expect(own.sets[0]).toMatchObject({ releaseBasis: "own_review" });
  });

  it("writes no basis for any other answer, and refuses one named outside a release", async () => {
    const declined = executor();
    await decide("dec-1", { from: "parked", to: "declined", actor: "user-r" }, declined.executor).catch(() => undefined);
    expect(declined.sets[0]).not.toHaveProperty("releaseBasis");
    await expect(decide("dec-1", { from: "parked", to: "declined", actor: "user-r", releaseBasis: "earlier_reviews" } as never,
      executor().executor)).rejects.toMatchObject({ code: "invalid-transition" });
    await expect(decide("dec-1", { from: "parked", to: "released", actor: "user-r", releaseBasis: "whatever" } as never,
      executor().executor)).rejects.toMatchObject({ code: "invalid-input" });
  });
});
