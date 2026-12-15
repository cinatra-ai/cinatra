// @vitest-environment jsdom
//
// The review page's VERIFICATION region (cinatra#2789, epic #2784 S9e).
//
// The slice's claim is that the page and the transcript now draw ONE core, and
// that the page kept only the adjuncts that are genuinely its own. Both halves
// are checked here against a real render:
//
//   · the page's region draws the SAME §VII core the card suite pins — same
//     component, same anchors, same authorized reading — rather than a second
//     composition that happens to look alike;
//   · it declares `page_gate_region` as its host, so the fail-closed surface
//     gate applies to this mount exactly as it does to a turn's;
//   · the page draws no picture pair beside the core any more (cinatra#3862
//     leg 8 removed the pinned visual pair; the retirement test pins that);
//   · the "Back to the review gate" link is GONE (plan §8.3(5), §8.4 — the link
//     exists only because the reading lived on its own page, so it goes when
//     the card lands, and this slice is named as what resolves it);
//   · a page that cannot mint a ref draws no core rather than falling back to
//     a second composition.

import { readFileSync } from "node:fs";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

import type {
  LifecycleCardState,
  VerificationSummaryBody,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";

import { VerificationView } from "../verification-view";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const BODY: VerificationSummaryBody = {
  version: 1,
  outcome: "drifted",
  reviewedRevisionId: "rev-base",
  repairedRevisionId: "rev-repaired",
  fieldDiff: [
    { field: "bcc", before: null, after: "legal@evil.test", inScope: false },
    {
      field: "subject",
      before: "Reengage Q3 churned cohort",
      after: "Win back your Q3 favourites",
      inScope: true,
    },
  ],
  advisoryComments: [
    { authorKind: "service", body: "Audit of 3 disclosed field(s)." },
  ],
};

function mockResolve(state: LifecycleCardState, body: VerificationSummaryBody | null = BODY) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ kind: "verification_summary", state, body }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("the review page reuses the ONE §VII core", () => {
  // lifecycle-card-raised: verification_summary by read author none (cinatra#5941: the page's read of the audit row yields core's VerificationSummaryCard; the run states no audit moment today)
  it("draws the same card, with the same anchors, on the page's own host", async () => {
    mockResolve({ state: "advisory" });
    const { container } = render(
      <VerificationView cardRef="ref-verification-1" />,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-conformance-id="verification-card"]')).not.toBeNull(),
    );
    const card = container.querySelector<HTMLElement>(
      '[data-conformance-id="verification-card"]',
    )!;
    // The card resolved on the PAGE host — the same fail-closed declaration a
    // transcript mount goes through.
    expect(card.dataset.lifecycleCard).toBe("verification_summary");
    expect(card.dataset.lifecycleCardHost).toBe("page_gate_region");
    expect(card.dataset.lifecycleCardState).toBe("advisory");
    // Every §VII anchor, drawn by the card rather than by the page.
    // Kept in step with `VERIFICATION_CORE_ANCHORS` in the one-card gate —
    // mirrored rather than imported because that module is a Node audit script.
    for (const anchor of ["chrome", "outcome", "revisions", "field-diff", "advisory"]) {
      expect(card.querySelector(`[data-verification-${anchor}]`), anchor).not.toBeNull();
    }
    // …and no region §VII does not draw (cinatra#2861).
    expect(card.querySelector("[data-verification-authorized-scope]")).toBeNull();
    // …and the reading itself is the card's, not the page's: the pinned
    // revisions and the out-of-scope mark both come through.
    expect(card.textContent).toContain("rev-base");
    expect(card.textContent).toContain("rev-repaired");
    expect(card.textContent).toContain("out of scope");
    const drifted = card.querySelector<HTMLElement>('[data-diff-field="bcc"]')!;
    expect(drifted.dataset.diffInScope).toBe("false");
  });

  it("keeps its PAGE-ONLY adjunct composed around the core, and NO back link", async () => {
    mockResolve({ state: "advisory" });
    const { container } = render(
      <VerificationView cardRef="ref-verification-1" />,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-conformance-id="verification-card"]')).not.toBeNull(),
    );
    // Plan §8.3(5) and §8.4: the "Back to the review gate" link exists only
    // because the reading lived on its own page, so it goes when the card
    // lands. §VII's no-floor rule points the same way — the reading "asks
    // nothing, so it draws nothing to press", and this was the last pressable
    // thing on the surface. Nothing anywhere in the region, by anchor, by role
    // or by copy.
    expect(container.querySelector("[data-verification-back-to-gate]")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).not.toContain("Back to the review gate");
    // The region still identifies itself as the run surface's verification view.
    const region = container.querySelector<HTMLElement>('[data-surface="verification"]')!;
    expect(region).not.toBeNull();
    expect(region.dataset.conformanceId).toBe("run-surface");
  });

  it("draws NO core at all when the page could not mint a ref — never a second composition", () => {
    const fetchMock = mockResolve({ state: "advisory" });
    const { container } = render(<VerificationView cardRef={null} />);
    expect(container.querySelector('[data-conformance-id="verification-card"]')).toBeNull();
    expect(container.querySelector("[data-verification-chrome]")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    // The region is still drawn — it just has no reading in it.
    expect(container.querySelector('[data-surface="verification"]')).not.toBeNull();
    expect(container.querySelector("[data-verification-back-to-gate]")).toBeNull();
  });

  it("draws no core when the resolve answers `absent`, on this host as on any other", async () => {
    const fetchMock = mockResolve({ state: "absent" }, null);
    const { container } = render(
      <VerificationView cardRef="ref-verification-1" />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(container.querySelector('[data-conformance-id="verification-card"]')).toBeNull(),
    );
    expect(container.querySelector("[data-lifecycle-card]")).toBeNull();
    // …and the retired back link did not come back on this path either.
    expect(container.querySelector("[data-verification-back-to-gate]")).toBeNull();
  });
});

describe("the review page draws the ONE core and nothing beside it", () => {
  // cinatra#3862 leg 8: the page no longer draws the reviewed and applied
  // pictures under the card, so the view composes the card in its host and no
  // other component. A render cannot show the absence (the old adjunct drew
  // nothing without its input), so the view's own source is read.
  // red-first-expect: expected [ Array(3) ] to deeply equal [ Array(2) ]
  it("composes only the card's host and the card", () => {
    const source = readFileSync(path.resolve(__dirname, "..", "verification-view.tsx"), "utf8");
    const drawn = [...new Set([...source.matchAll(/<([A-Z][A-Za-z0-9]*)\b/g)].map((m) => m[1]))].sort();
    expect(drawn).toEqual(["LifecycleCardSurfaceProvider", "VerificationSummaryCard"]);
  });
});
