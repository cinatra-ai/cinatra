// @vitest-environment jsdom
/**
 * THE KIND'S CARD CARRIES THE ANCHOR THE DRAWING DECLARES (cinatra#3092).
 *
 * `app-lifecycle-cards.html` §XIII.7 draws the card of a staged change to a
 * page on a site outside Cinatra and anchors it `review-card-cms-page`, on the
 * element that holds the card. The card names no artifact kind: the anchor's
 * word is the pill's own text, which the host read from the pack's declared
 * display name ("CMS page"). Each test mounts the REAL `ReviewGateCard` under a
 * real host declaration, answers its resolve with a real header and display,
 * and counts the anchor.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/review-kind-anchor-3092.test.tsx
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

import type {
  LifecycleCardState,
  LifecycleTargetHeader,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: () => null,
}));

vi.mock("../run-window-actions", () => ({
  loadRunWindowConversation: vi.fn(async () => []),
  sendRunWindowTurn: vi.fn(async () => ({ ok: true, entries: [] })),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ReviewGateCard, reviewKindAnchor, reviewStateAnchor } from "../review-gate-card";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const VIEW = {
  viewType: "artifact_review_gate" as const,
  schemaVersion: 1,
  ref: "ref-3092",
};

const PENDING: LifecycleCardState = { state: "pending", canDecide: true, canComment: true };

/** The CMS page, as the resolve answer names it: its header, drawn by a pack. */
const CMS_PAGE: LifecycleTargetHeader = {
  title: "Pricing — 2026 plans",
  typeLabel: "CMS page",
  objectType: "@acme-example/sample-pages:page-snapshot",
  revisionId: "rev_c410",
  facts: ["WordPress", "Team: Growth", "Private", "acme.example/pricing"],
};

/** The renderer travels beside the headers, never inside one (the header
 *  schema is strict), in gate order. */
const CMS_PAGE_RENDERER = "@acme-example/sample-pages:page-diff";

function mockResolve(answer: {
  headers: LifecycleTargetHeader[];
  display?: string;
  recordedPrompt?: string;
  renderer?: boolean;
}): void {
  const body = {
    kind: "artifact_review_gate",
    state: PENDING,
    body: null,
    targetHeaders: answer.headers,
    targetHeadersComplete: true,
    // The renderer is named only by a pack display that was mounted and loaded
    // (`renderer: false` is a generic floor, an unavailable display or one that
    // needs a rebuild: the answer says `other` for those too).
    ...(answer.renderer === false
      ? {}
      : { targetHeaderRenderers: answer.headers.map((h) => (h === CMS_PAGE ? CMS_PAGE_RENDERER : null)) }),
    ...(answer.display === undefined ? {} : { targetDisplay: answer.display }),
    ...(answer.recordedPrompt === undefined ? {} : { recordedPrompt: answer.recordedPrompt }),
  };
  globalThis.fetch = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  ) as unknown as typeof fetch;
}

function thread(): React.ReactElement {
  return (
    <LifecycleCardSurfaceProvider host="chat_thread">
      <ReviewGateCard view={VIEW} />
    </LifecycleCardSurfaceProvider>
  );
}

function cardAnchors(root: ParentNode): string[] {
  return [...root.querySelectorAll('[data-conformance-id^="review-card-"]')].map(
    (el) => el.getAttribute("data-conformance-id")!,
  );
}

async function mountedFloor(container: HTMLElement): Promise<void> {
  await waitFor(() =>
    expect(container.querySelector('[data-conformance-id="review-decision-bar"]')).not.toBeNull(),
  );
}

describe("the CMS page's card in a conversation", () => {
  it("carries review-card-cms-page exactly once, around its header, its target and its floor", async () => {
    mockResolve({ headers: [CMS_PAGE], display: "other" });
    const { container } = render(thread());
    await mountedFloor(container);
    expect(cardAnchors(container)).toEqual(["review-card-cms-page"]);
    const anchor = container.querySelector('[data-conformance-id="review-card-cms-page"]')!;
    expect(anchor.querySelector('[data-conformance-id="review-target-header"]')).not.toBeNull();
    expect(anchor.querySelector("iframe")).not.toBeNull();
    expect(anchor.querySelector('[data-conformance-id="review-decision-bar"]')).not.toBeNull();
    // The header keeps its own anchor, which other readings still read.
    expect(container.querySelectorAll('[data-conformance-id="review-target-header"]')).toHaveLength(1);
  });

  it("claims none for a generic floor, an unavailable display or one that needs a rebuild, though the answer says `other`", async () => {
    mockResolve({ headers: [CMS_PAGE], display: "other", renderer: false });
    const { container } = render(thread());
    await mountedFloor(container);
    expect(cardAnchors(container)).toEqual([]);
    // The header and its identity line are still drawn; only the anchor is not.
    expect(container.querySelector('[data-conformance-id="review-target-header"]')).not.toBeNull();
    expect(container.querySelector("[data-review-target-drawn-by]")).toBeNull();
  });

  it("claims no kind card on the run page, whose drawing has none", async () => {
    mockResolve({ headers: [CMS_PAGE], display: "other" });
    const { container } = render(
      <LifecycleCardSurfaceProvider host="run_card">
        <ReviewGateCard view={VIEW} runId="run-3092" />
      </LifecycleCardSurfaceProvider>,
    );
    await mountedFloor(container);
    expect(cardAnchors(container)).toEqual([]);
  });

  it("claims none for a display that is the host's own, or when the answer names none", async () => {
    mockResolve({ headers: [CMS_PAGE], display: "markdown" });
    const markdown = render(thread());
    await mountedFloor(markdown.container);
    expect(cardAnchors(markdown.container)).toEqual([]);
    cleanup();

    mockResolve({ headers: [CMS_PAGE] });
    const none = render(thread());
    await mountedFloor(none.container);
    expect(cardAnchors(none.container)).toEqual([]);
  });

  it("claims none for a gate that pins several targets", async () => {
    mockResolve({ headers: [CMS_PAGE, { ...CMS_PAGE, revisionId: "rev_c411" }], display: "other" });
    const { container } = render(thread());
    await mountedFloor(container);
    expect(cardAnchors(container)).toEqual([]);
  });

  it("leaves the featured image's card its own anchor", async () => {
    mockResolve({
      headers: [
        {
          title: "Featured image",
          typeLabel: "Image",
          objectType: "@acme-example/sample-pictures:image",
          revisionId: "rev-picture-3092",
          facts: ["organization", "image/png", "updated 1 min ago"],
        },
      ],
      display: "image",
      recordedPrompt: "A long road over layered ground.",
    });
    const { container } = render(thread());
    await mountedFloor(container);
    expect(cardAnchors(container)).toEqual(["review-card-post-with-featured-image"]);
  });
});

describe("reviewKindAnchor — the kind's word as an anchor", () => {
  it("names the kind as the pill does", () => {
    expect(reviewKindAnchor("CMS page")).toBe("review-card-cms-page");
    expect(reviewKindAnchor("  Slide Deck ")).toBe("review-card-slide-deck");
    expect(reviewKindAnchor("Dashboard")).toBe("review-card-dashboard");
  });

  it("trims the leading and trailing separator and stays linear on a long run of them", () => {
    expect(reviewKindAnchor("--CMS  page!!")).toBe("review-card-cms-page");
    expect(reviewKindAnchor("-")).toBeNull();
    expect(reviewKindAnchor(`${"-".repeat(200000)}a${"-".repeat(200000)}`)).toBe("review-card-a");
  });

  it("makes no anchor of a word that leaves nothing or too much", () => {
    for (const label of [null, undefined, "", "   ", "—", "…!?"]) {
      expect(reviewKindAnchor(label)).toBeNull();
    }
    expect(reviewKindAnchor("x".repeat(49))).toBeNull();
    expect(reviewKindAnchor("x".repeat(48))).toBe(`review-card-${"x".repeat(48)}`);
  });

  it("only ever makes a plain id", () => {
    expect(reviewKindAnchor('"><script>alert(1)</script>')).toMatch(/^review-card-[a-z0-9-]+$/);
  });
});

describe("reviewStateAnchor — the kind's card in the rule", () => {
  const card = {
    host: "chat_thread" as const,
    insideConversation: true,
    state: "pending" as const,
    targetCount: 1,
    targetDisplay: "other" as const,
    recordedPrompt: null,
    targetKindLabel: "CMS page",
    targetDrawnBy: "@acme-example/sample-pages:page-diff",
  };

  it("takes a pack's own display, in a conversation, on one target, pending or restricted", () => {
    expect(reviewStateAnchor(card)).toBe("review-card-cms-page");
    expect(reviewStateAnchor({ ...card, state: "restricted" })).toBe("review-card-cms-page");
  });

  it("claims nothing else", () => {
    expect(reviewStateAnchor({ ...card, targetKindLabel: null })).toBeNull();
    // `other` without a renderer is a floor, a missing display or a rebuild.
    for (const targetDrawnBy of [null, undefined, "", "   "]) {
      expect(reviewStateAnchor({ ...card, targetDrawnBy })).toBeNull();
    }
    expect(reviewStateAnchor({ ...card, targetCount: 2 })).toBeNull();
    expect(reviewStateAnchor({ ...card, targetDisplay: null })).toBeNull();
    expect(reviewStateAnchor({ ...card, targetDisplay: "markdown" })).toBeNull();
    expect(reviewStateAnchor({ ...card, state: "settled" })).toBeNull();
    expect(reviewStateAnchor({ ...card, host: "run_card", insideConversation: false })).toBeNull();
    expect(reviewStateAnchor({ ...card, host: "page_gate_region", insideConversation: false })).toBeNull();
    expect(reviewStateAnchor({ ...card, host: "site_widget", insideConversation: false })).toBeNull();
  });
});
