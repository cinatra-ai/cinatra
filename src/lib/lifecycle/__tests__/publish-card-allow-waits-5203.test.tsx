// @vitest-environment jsdom
//
// The publish card's Allow waits until the items are shown (cinatra#5203). Design spec: specs/app-lifecycle-cards.html
// XV.1 "Allow waits for the items" and its three drawings (the panel that did not load, the row whose items could not be
// shown, the panel that stays empty). On a card with an items row, Allow is disabled until every item is drawn; when the
// row has no address, the panel stays empty or the panel did not load, the line "Allow waits until the items are shown."
// stands under the controls; while the panel loads, the same sentence is the button's description and is not drawn.
// Do not allow is live in every one of these states.
//
// cinatra#7468: an Allow names the refs of the items rows the card showed; an answer "reread" reads the card again, and
// a new ref is unread until its own frame reports.
//
// The tests that hold on the card before the change (a card with every item shown, and Do not allow) are declared for the
// red-first check:
// red-first-pin: Do not allow stays live in every state
// red-first-pin: with every item shown Allow is live and no line is drawn
// red-first-pin: a new ref is unread until its own frame reports

import { act } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stateMock = vi.fn();
vi.mock("../../../../packages/agents/src/publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: (input: { runId: string }) => stateMock(input),
  decidePublishDecisionCardAction: vi.fn(async () => {
    throw new Error("the card sends through the decide door a host passes");
  }),
}));

import { LifecycleCardSurfaceProvider } from "../../../../packages/agents/src/lifecycle-card-runtime";
import { REVIEW_ISLAND_EMPTY_MARKER } from "../../../../packages/agents/src/review-gate-card";
import {
  PublishDecisionCard,
  type PublishDecisionDecide,
} from "../../../../packages/agents/src/publish-decision-card-view";

const RUN_ID = "run-5203";
const REF = "Abc_123-xyz";
const NEXT_REF = "Def_456-uvw";
const TEXT_ROW = { label: "Title", value: "Spring launch" };
const ITEMS_ROW = { kind: "artifacts", label: "Proposed page", ref: REF, islandSrc: null, headers: null };
const pending = (rows: unknown[]) => ({
  state: "pending",
  runId: RUN_ID,
  agentName: "Blog publisher",
  rows,
  decisionId: "d1",
  mayDecide: true,
});

const ROOT = '[data-lifecycle-card="publish_decision"]';
const APPROVE = '[data-action="approve-publish -> released"]';
const DECLINE = '[data-action="decline-publish -> declined"]';
const LINE = "Allow waits until the items are shown.";
const WIDGET_AUTH = { headers: () => ({ Authorization: "Bearer cwu_site" }), credentials: "omit" as const };

let brokerBody: unknown;
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  stateMock.mockReset();
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(brokerBody), { status: 200, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  vi.useRealTimers();
});

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

const okDoor = (): PublishDecisionDecide => vi.fn(async () => "decided" as const);

async function mountCookie(rows: unknown[], decide: PublishDecisionDecide) {
  stateMock.mockImplementation(async () => pending(rows));
  const mounted = render(
    <LifecycleCardSurfaceProvider host="chat_thread">
      <PublishDecisionCard runId={RUN_ID} decide={decide} />
    </LifecycleCardSurfaceProvider>,
  );
  const root = await waitFor(() => {
    const found = mounted.container.querySelector<HTMLElement>(ROOT);
    expect(found, "no card root").not.toBeNull();
    return found!;
  });
  await settle();
  return root;
}

async function mountWidget(rows: unknown[], decide: PublishDecisionDecide, assistant = "a") {
  brokerBody = pending(rows);
  const mounted = render(
    <LifecycleCardSurfaceProvider host="site_widget" auth={WIDGET_AUTH} frame={{ assistant, instanceId: "i" }}>
      <PublishDecisionCard runId={RUN_ID} decide={decide} />
    </LifecycleCardSurfaceProvider>,
  );
  const root = await waitFor(() => {
    const found = mounted.container.querySelector<HTMLElement>(ROOT);
    expect(found, "no card root").not.toBeNull();
    return found!;
  });
  await settle();
  return root;
}

const approve = (root: HTMLElement) => root.querySelector<HTMLButtonElement>(APPROVE)!;
const decline = (root: HTMLElement) => root.querySelector<HTMLButtonElement>(DECLINE)!;
const lineOf = (root: HTMLElement) => Array.from(root.querySelectorAll("p")).find((p) => p.textContent === LINE) ?? null;

async function frameOf(root: HTMLElement): Promise<HTMLIFrameElement> {
  await waitFor(() => expect(root.querySelector("iframe")).not.toBeNull());
  return root.querySelector("iframe") as HTMLIFrameElement;
}

/** The island's one empty document, as the served denial draws it, for a frame jsdom does not fetch. */
function serveEmpty(frame: HTMLIFrameElement) {
  Object.defineProperty(frame, "contentDocument", {
    configurable: true,
    get: () => ({
      querySelector: (selector: string) => (selector.includes(REVIEW_ISLAND_EMPTY_MARKER) ? ({} as Element) : null),
    }),
  });
}

describe("the publish card's Allow waits until the items are shown", () => {
  it("a row with no reference disables Allow and shows the line under the controls", async () => {
    const root = await mountCookie([TEXT_ROW, { ...ITEMS_ROW, ref: null }], okDoor());
    expect(approve(root).disabled).toBe(true);
    const line = lineOf(root);
    expect(line).not.toBeNull();
    expect(line!.getAttribute("data-conformance-id")).toBe("publish-allow-waits-refused");
    expect(approve(root).getAttribute("aria-describedby")).toBe(line!.id);
    // The line stands after the controls, never inside the rows.
    expect(root.querySelector("dl")!.contains(line)).toBe(false);
    expect(decline(root).disabled).toBe(false);
  });

  it("a row whose address cannot be composed (no source) disables Allow and shows the line", async () => {
    // The host frame's selectors push the address over the island's length bound: the card refuses it, no source, no frame.
    const root = await mountWidget([ITEMS_ROW], okDoor(), "x".repeat(5000));
    expect(root.querySelector("iframe")).toBeNull();
    expect(approve(root).disabled).toBe(true);
    expect(lineOf(root)?.getAttribute("data-conformance-id")).toBe("publish-allow-waits-refused");
    expect(decline(root).disabled).toBe(false);
  });

  it("a widget row that lends the frame no credential says the items could not be shown, so Allow waits with the line", async () => {
    const islandSrc = "/lifecycle/review-island?ref=OtherRef&ic=sealed-credential";
    const root = await mountWidget([{ ...ITEMS_ROW, islandSrc }], okDoor());
    expect(root.querySelector("iframe")).toBeNull();
    expect(approve(root).disabled).toBe(true);
    // red-first-expect: the refused row
    expect(lineOf(root)?.getAttribute("data-conformance-id"), "the refused row").toBe("publish-allow-waits-refused");
    expect(decline(root).disabled).toBe(false);
  });

  it("a panel that settled empty disables Allow and shows the line", async () => {
    const root = await mountCookie([ITEMS_ROW], okDoor());
    const frame = await frameOf(root);
    serveEmpty(frame);
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    await settle();
    expect(root.querySelector('[data-conformance-id="publish-row-items-empty"]')).not.toBeNull();
    expect(approve(root).disabled).toBe(true);
    const line = lineOf(root);
    expect(line?.getAttribute("data-conformance-id")).toBe("publish-allow-waits-empty");
    expect(approve(root).getAttribute("aria-describedby")).toBe(line!.id);
    expect(decline(root).disabled).toBe(false);
  });

  it("a panel that did not load disables Allow and shows the line beside its own Try again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const root = await mountCookie([ITEMS_ROW], okDoor());
    await frameOf(root);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(13_000);
    });
    expect(root.textContent).toContain("The preview did not load");
    expect(approve(root).disabled).toBe(true);
    expect(lineOf(root)?.getAttribute("data-conformance-id")).toBe("publish-allow-waits-failed");
    // The card adds no control of its own: the panel's Try again is the only retry.
    expect(root.querySelectorAll("button")).toHaveLength(3);
    expect(decline(root).disabled).toBe(false);
  });

  it("while the panel loads Allow is disabled with no line drawn, and the sentence is the button's description", async () => {
    const root = await mountCookie([ITEMS_ROW], okDoor());
    await frameOf(root);
    expect(approve(root).disabled).toBe(true);
    expect(lineOf(root)).toBeNull();
    const described = approve(root).getAttribute("aria-describedby");
    expect(described).not.toBeNull();
    expect(root.querySelector(`[id="${described}"]`)?.textContent).toBe(LINE);
    expect(decline(root).disabled).toBe(false);
  });

  it("once every item is drawn the line leaves and Allow is live", async () => {
    const root = await mountCookie([ITEMS_ROW], okDoor());
    const frame = await frameOf(root);
    expect(approve(root).disabled).toBe(true);
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    await settle();
    expect(approve(root).disabled).toBe(false);
    expect(approve(root).hasAttribute("aria-describedby")).toBe(false);
    expect(root.textContent).not.toContain(LINE);
  });

  it("with every item shown Allow is live and no line is drawn", async () => {
    // A card with no items row is unchanged.
    const root = await mountCookie([TEXT_ROW], okDoor());
    expect(approve(root).disabled).toBe(false);
    expect(approve(root).hasAttribute("aria-describedby")).toBe(false);
    expect(root.textContent).not.toContain(LINE);
  });

  it("an Allow names the refs of the items rows the card showed", async () => {
    const decide = okDoor();
    const root = await mountCookie([TEXT_ROW, ITEMS_ROW], decide);
    const frame = await frameOf(root);
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    await settle();
    await act(async () => {
      fireEvent.click(approve(root));
    });
    await settle();
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ answer: "approve", shown: [REF] }));
  });

  it("an answer that the items changed reads the card again, and Allow waits for the new ref's frame", async () => {
    const decide: PublishDecisionDecide = vi.fn(async () => "reread" as const);
    const root = await mountCookie([ITEMS_ROW], decide);
    const first = await frameOf(root);
    await act(async () => {
      first.dispatchEvent(new Event("load"));
    });
    await settle();
    stateMock.mockImplementation(async () => pending([{ ...ITEMS_ROW, ref: NEXT_REF }]));
    await act(async () => {
      fireEvent.click(approve(root));
    });
    await settle();
    await waitFor(() => expect(root.querySelector("iframe")?.getAttribute("src")).toContain(NEXT_REF));
    expect(approve(root).disabled).toBe(true);
    const next = await frameOf(root);
    await act(async () => {
      next.dispatchEvent(new Event("load"));
    });
    await settle();
    expect(approve(root).disabled).toBe(false);
  });

  it("a new ref is unread until its own frame reports", async () => {
    const root = await mountCookie([ITEMS_ROW], okDoor());
    const first = await frameOf(root);
    await act(async () => {
      first.dispatchEvent(new Event("load"));
    });
    await settle();
    expect(approve(root).disabled).toBe(false);
    stateMock.mockImplementation(async () => pending([{ ...ITEMS_ROW, ref: NEXT_REF }]));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
    await waitFor(() => expect(root.querySelector("iframe")?.getAttribute("src")).toContain(NEXT_REF));
    expect(approve(root).disabled).toBe(true);
  });

  it("Do not allow stays live in every state and sends its answer", async () => {
    const decide = okDoor();
    const root = await mountCookie([{ ...ITEMS_ROW, ref: null }], decide);
    expect(decline(root).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(decline(root));
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ answer: "decline", decisionId: "d1" }));
  });

  it("the disabled Allow cannot submit: the decide door is not called", async () => {
    const decide = okDoor();
    const root = await mountCookie([{ ...ITEMS_ROW, ref: null }], decide);
    expect(approve(root).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(approve(root));
    });
    await settle();
    expect(decide).not.toHaveBeenCalled();
  });
});
