// @vitest-environment jsdom
/**
 * A REVIEW DECIDED BY A TYPED REQUEST KEEPS ITS EXCHANGE, READ-ONLY
 * (cinatra#2934, fix leg 14).
 *
 * The drawing, `specs/app-artifact-review.html` §VI: "On submit, the gate
 * resolves changes-requested and a repair goes in flight … The reviewer's
 * request and the returned revision stay in the run, in order".
 *
 * THE MEASUREMENT (the thirteenth proof round, CELL10): once the typed request
 * settled the gate, the review window was no longer drawn, so the request and
 * its reply left the screen although the run's store still held them.
 *
 * R1  — after the settle the card still shows the request and then the reply,
 *       after the Continued marker, and the settled gate holds no field and no
 *       send control: nothing can be typed into a decided gate.
 * R1b — what must not change: a gate settled with another outcome draws no
 *       exchange, and the pending reading still draws the window with its field
 *       and its send control.
 * R2c — the card's island address across the settle (kept from fix leg 13 as a
 *       pin): the SAME address on the cookie road, never a remount onto a spent
 *       credential on the credentialed road, and a FRESH credential remounts.
 *
 * Harness: review-card-in-the-thread-draws-no-prompt-window-3481 (the card
 * mounted on a host with a resolver answer and a run) and
 * review-gate-card.island-credential (the credentialed island address).
 *
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/review-gate-card.decided-keeps-window-and-target-2934.test.tsx
 */
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { LifecycleCardState } from "@cinatra-ai/agent-ui-protocol/renderable-views";

const navigation = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => navigation,
}));

const REQUEST = "Please tighten the opening paragraph.";
const REPLY = "Changes requested.";

// The window's field is the shared `PromptField`. It stands in as what the
// person sees of it — a field to type into and the send control under its own
// accessible name — and the send carries the reviewer's words.
vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: (props: {
    onSubmit: (s: string) => Promise<void>;
    submitAriaLabel?: string;
    placeholder?: string;
  }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement("textarea", {
        "data-testid": "review-prompt-field",
        placeholder: props.placeholder,
        readOnly: true,
      }),
      React.createElement("button", {
        type: "button",
        "data-testid": "review-prompt-send",
        "aria-label": props.submitAriaLabel,
        onClick: () => void props.onSubmit(REQUEST),
      }),
    ),
}));

/** The run's stored exchange, as the store holds it after the typed request. */
const EXCHANGE = [
  { id: 9, role: "user", content: REQUEST },
  { id: 10, role: "assistant", content: REPLY },
];

const windowStore = vi.hoisted(() => ({ rows: [] as unknown[] }));
const windowActions = vi.hoisted(() => ({
  loadRunWindowConversation: vi.fn(),
  sendRunWindowTurn: vi.fn(),
}));
vi.mock("../run-window-actions", () => ({
  loadRunWindowConversation: (...a: unknown[]) => windowActions.loadRunWindowConversation(...a),
  sendRunWindowTurn: (...a: unknown[]) => windowActions.sendRunWindowTurn(...a),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { REVIEW_TARGET_ISLAND_PATH, ReviewGateCard } from "../review-gate-card";
// THE PAGE OWNS THE WINDOW (cinatra#3487): the card registers its pending window
// with the run page's chrome, which draws it; the settled exchange stays the
// card's own, read-only.
import { RunPageChrome } from "../run-page-chrome";

const REF = "ref-2934-decided";
const VIEW = { viewType: "artifact_review_gate" as const, schemaVersion: 1, ref: REF };
const RUN = "run-2934-decided";
const PENDING: LifecycleCardState = { state: "pending", canDecide: true, canComment: true };
// The settled member's own shape: an outcome and NO `canComment`.
const SETTLED: LifecycleCardState = { state: "settled", outcome: "changes_requested" };
const SETTLED_APPROVED: LifecycleCardState = { state: "settled", outcome: "approved" };
const FRAME = { assistant: "wordpress", instanceId: "inst-2934" };
const WIDGET_AUTH = {
  headers: () => ({ "X-Cinatra-Widget-User-Token": "cwu_user" }),
  credentials: "omit" as const,
};
const SPENT = "AAAA-first_credential-BBBB";
const FRESH = "CCCC-fresh_credential-DDDD";
const SEND_LABEL = "Apply AI suggestion";

/** What the resolver answers now; the typed request moves it. */
const resolver = vi.hoisted(() => ({
  answer: null as null | { state: unknown; islandSrc: string | null },
}));

const realFetch = globalThis.fetch;

function installResolver(): void {
  globalThis.fetch = vi.fn(async () => {
    const current = resolver.answer!;
    return new Response(
      JSON.stringify({
        kind: "artifact_review_gate",
        state: current.state,
        body: null,
        ...(current.islandSrc ? { islandSrc: current.islandSrc } : {}),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
}

/** The typed request: the turn files the change request (acted), the store
 *  holds the exchange, and the resolver answers the gate settled. */
function armTypedRequest(settledIslandSrc: string | null): void {
  windowActions.sendRunWindowTurn.mockImplementation(async () => {
    windowStore.rows = EXCHANGE;
    resolver.answer = { state: SETTLED, islandSrc: settledIslandSrc };
    return { ok: true, entries: EXCHANGE, fills: [], acted: true };
  });
}

function renderRunPageCard() {
  return render(
    <RunPageChrome>
      <LifecycleCardSurfaceProvider host="run_card">
        <ReviewGateCard view={VIEW} runId={RUN} />
      </LifecycleCardSurfaceProvider>
    </RunPageChrome>,
  );
}

/** The widget host draws no window (cinatra#3487); the chrome here is only the
 *  TRIGGER of the typed settle. What R2c pins is the island address across that
 *  settle, and the trigger does not touch it. */
function renderWidgetCard() {
  return render(
    <RunPageChrome>
      <LifecycleCardSurfaceProvider host="site_widget" auth={WIDGET_AUTH} frame={FRAME}>
        <ReviewGateCard view={VIEW} runId={RUN} />
      </LifecycleCardSurfaceProvider>
    </RunPageChrome>,
  );
}

async function waitForPending(container: HTMLElement) {
  await waitFor(() =>
    expect(container.querySelector('[data-conformance-id="review-decision-bar"]')).not.toBeNull(),
  );
  await waitFor(() => expect(screen.queryByTestId("review-prompt-send")).not.toBeNull());
}

async function typeTheRequestAndSettle(container: HTMLElement) {
  await act(async () => {
    fireEvent.click(screen.getByTestId("review-prompt-send"));
  });
  await waitFor(() =>
    expect(container.querySelector('[data-conformance-id="review-gate-settled"]')).not.toBeNull(),
  );
  await act(async () => {});
}

/** Every element a person could type into, inside `root`. */
const editables = (root: ParentNode) =>
  root.querySelectorAll('input, textarea, [contenteditable=""], [contenteditable="true"], [role="textbox"]');
/** Every control named as the window's send, inside `root`. */
const sendControls = (root: ParentNode) => root.querySelectorAll(`[aria-label="${SEND_LABEL}"]`);

beforeEach(() => {
  windowStore.rows = [];
  windowActions.loadRunWindowConversation.mockImplementation(async () => windowStore.rows);
  resolver.answer = { state: PENDING, islandSrc: null };
  installResolver();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

afterAll(() => {
  vi.doUnmock("next/navigation");
  vi.doUnmock("@cinatra-ai/sdk-ui");
  vi.doUnmock("../run-window-actions");
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("R1 — the request and its reply stay, read-only, after the typed request settles the gate", () => {
  it("shows the request then the reply after the Continued marker, with no field and no send control", async () => {
    armTypedRequest(null);
    const { container } = renderRunPageCard();
    await waitForPending(container);

    await typeTheRequestAndSettle(container);

    const card = container.querySelector('[data-conformance-id="review-gate-card"]')!;
    expect(card).not.toBeNull();
    const marker = card.querySelector('[data-conformance-id="review-gate-settled"]')!;
    expect(marker.textContent).toContain("Continued");
    expect(marker.textContent).toContain("Decided on the revision above.");
    expect(marker.getAttribute("data-review-outcome")).toBe("changes_requested");

    await waitFor(() => expect(card.querySelectorAll("[data-run-window-entry]").length).toBe(2));
    const entries = Array.from(card.querySelectorAll("[data-run-window-entry]"));
    expect(entries.map((e) => e.getAttribute("data-run-window-entry"))).toEqual([
      "person",
      "assistant",
    ]);
    expect(entries[0]!.textContent).toContain(REQUEST);
    expect(entries[1]!.textContent).toContain(REPLY);
    // A long address in the reply wraps inside its bubble (cinatra#6942).
    expect(entries[1]!.classList.contains("break-words")).toBe(true);
    // In order, and after the marker.
    expect(marker.compareDocumentPosition(entries[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(entries[0]!.compareDocumentPosition(entries[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Nothing can be typed into a decided gate, and nothing sends.
    expect(editables(card)).toHaveLength(0);
    expect(sendControls(card)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: SEND_LABEL })).toBeNull();
    // The exchange is not the window: no window anchor, and the settle sent only the one request.
    expect(card.querySelector('[data-conformance-id="review-prompt-window"]')).toBeNull();
    expect(windowActions.sendRunWindowTurn).toHaveBeenCalledTimes(1);
    // The review draws no card that names who requested changes (§VI).
    expect(container.textContent).not.toContain("Changes requested by");
  });
});

describe("R1b — what the read-only exchange must not change", () => {
  it("a gate settled with another outcome draws no exchange", async () => {
    windowStore.rows = EXCHANGE;
    resolver.answer = { state: SETTLED_APPROVED, islandSrc: null };
    const { container } = renderRunPageCard();
    await waitFor(() =>
      expect(container.querySelector('[data-conformance-id="review-gate-settled"]')).not.toBeNull(),
    );
    await act(async () => {});

    const card = container.querySelector('[data-conformance-id="review-gate-card"]')!;
    expect(card.querySelector('[data-conformance-id="review-gate-settled"]')!.getAttribute("data-review-outcome")).toBe(
      "approved",
    );
    expect(card.querySelectorAll("[data-run-window-entry]")).toHaveLength(0);
    expect(card.querySelector('[data-conformance-id="review-prompt-window"]')).toBeNull();
    expect(editables(card)).toHaveLength(0);
    expect(sendControls(card)).toHaveLength(0);
  });

  it("the pending reading still draws the window with its field and its send control", async () => {
    const { container } = renderRunPageCard();
    await waitForPending(container);

    const card = container.querySelector('[data-conformance-id="review-gate-card"]')!;
    // In the page's chrome, never inside the card (cinatra#3487).
    expect(card.querySelector('[data-conformance-id="review-prompt-window"]')).toBeNull();
    const promptWindow = container.querySelector(
      '[data-run-window-host="page-chrome"] [data-conformance-id="review-prompt-window"]',
    );
    expect(promptWindow).not.toBeNull();
    expect(promptWindow!.querySelectorAll("textarea")).toHaveLength(1);
    expect(sendControls(promptWindow!)).toHaveLength(1);
    expect(windowActions.sendRunWindowTurn).not.toHaveBeenCalled();
  });
});

describe("R1c — the settled exchange stands at its newest turn", () => {
  // The drawing, §IX: "The panel scrolls at its own cap and holds itself at the
  // bottom, so the newest turn is the one in view." The settled exchange is that
  // panel drawn read-only, so its capped area holds the same way.
  //
  // The scroll-area stub of hitl-conversation-panel-holds-newest-turn-2934:
  // jsdom lays nothing out, so the settled exchange's capped area (the element
  // with overflow-y-auto inside [data-review-settled-exchange], read with
  // `closest`) gets a scroll height of 1000 and a writable position; every
  // other element reads jsdom's own.
  const SCROLL_HEIGHT = 1000;
  const positions = new WeakMap<Element, number>();
  const savedTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");
  const savedHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const baseTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  const baseHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
  const isSettledArea = (el: HTMLElement) =>
    el.classList.contains("overflow-y-auto") && el.closest("[data-review-settled-exchange]") !== null;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        if (isSettledArea(this)) return positions.get(this) ?? 0;
        return baseTop?.get ? baseTop.get.call(this) : 0;
      },
      set(this: HTMLElement, value: number) {
        if (isSettledArea(this)) {
          positions.set(this, value);
          return;
        }
        baseTop?.set?.call(this, value);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (isSettledArea(this)) return SCROLL_HEIGHT;
        return baseHeight?.get ? baseHeight.get.call(this) : 0;
      },
    });
  });

  afterEach(() => {
    if (savedTop) Object.defineProperty(HTMLElement.prototype, "scrollTop", savedTop);
    else delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
    if (savedHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", savedHeight);
    else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  });

  it("after the typed request settles the gate the area stands at its end, and a re-render that adds nothing keeps the reader's position", async () => {
    armTypedRequest(null);
    const view = renderRunPageCard();
    const { container } = view;
    await waitForPending(container);

    await typeTheRequestAndSettle(container);

    const card = container.querySelector('[data-conformance-id="review-gate-card"]')!;
    await waitFor(() => expect(card.querySelectorAll("[data-run-window-entry]").length).toBe(2));
    const area = card.querySelector<HTMLElement>("[data-review-settled-exchange] .overflow-y-auto")!;
    expect(area).not.toBeNull();
    // The newest turn — the reply that decided the gate — is the one in view.
    expect(area.scrollTop).toBe(SCROLL_HEIGHT);

    // The hold is keyed on the exchange, never on every render: a re-render
    // that adds nothing leaves the area where the reader put it.
    area.scrollTop = 0;
    fireEvent.scroll(area);
    view.rerender(
      <RunPageChrome>
        <LifecycleCardSurfaceProvider host="run_card">
          <ReviewGateCard view={VIEW} runId={RUN} />
        </LifecycleCardSurfaceProvider>
      </RunPageChrome>,
    );
    await act(async () => {});
    expect(card.querySelector("[data-review-settled-exchange] .overflow-y-auto")).toBe(area);
    expect(area.scrollTop).toBe(0);
  });
});

describe("R2c — the card frames the decided target at an address the island admits", () => {
  it("the cookie road: the SAME island address before and after the settle", async () => {
    armTypedRequest(null);
    const { container } = renderRunPageCard();
    await waitForPending(container);
    const framePending = container.querySelector("iframe");
    expect(framePending).not.toBeNull();
    const srcPending = framePending!.getAttribute("src");
    expect(srcPending).toBe(`${REVIEW_TARGET_ISLAND_PATH}?ref=${encodeURIComponent(REF)}`);

    await typeTheRequestAndSettle(container);

    const frameSettled = container.querySelector("iframe");
    expect(frameSettled).not.toBeNull();
    expect(frameSettled!.getAttribute("src")).toBe(srcPending);
  });

  it("the credentialed road, settled answer without a credential: no remount onto the spent one", async () => {
    resolver.answer = {
      state: PENDING,
      islandSrc: `${REVIEW_TARGET_ISLAND_PATH}?ref=${encodeURIComponent(REF)}&ic=${SPENT}`,
    };
    armTypedRequest(null);
    const { container } = renderWidgetCard();
    await waitForPending(container);
    const framePending = container.querySelector("iframe")!;
    expect(new URL(framePending.getAttribute("src")!, "https://app.example").searchParams.get("ic")).toBe(
      SPENT,
    );

    await typeTheRequestAndSettle(container);

    const frameSettled = container.querySelector("iframe");
    expect(frameSettled).not.toBeNull();
    // The frame that already painted from the credential is the one still on
    // screen: a NEW frame on the same address would present a spent bearer.
    expect(frameSettled).toBe(framePending);
  });

  it("the credentialed road, settled answer with a FRESH credential: framed on the fresh one", async () => {
    resolver.answer = {
      state: PENDING,
      islandSrc: `${REVIEW_TARGET_ISLAND_PATH}?ref=${encodeURIComponent(REF)}&ic=${SPENT}`,
    };
    armTypedRequest(`${REVIEW_TARGET_ISLAND_PATH}?ref=${encodeURIComponent(REF)}&ic=${FRESH}`);
    const { container } = renderWidgetCard();
    await waitForPending(container);

    await typeTheRequestAndSettle(container);

    const frameSettled = container.querySelector("iframe");
    expect(frameSettled).not.toBeNull();
    expect(
      new URL(frameSettled!.getAttribute("src")!, "https://app.example").searchParams.get("ic"),
    ).toBe(FRESH);
  });
});
