// @vitest-environment jsdom
//
// cinatra#3092 — THE OPEN-IN-THE-CMS ROAD, CARD HALF. The island names an item;
// the card opens the address the SERVER gave it on that item's header, only for
// a message from its OWN frame at the app's own origin, or it opens nothing.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { LifecycleCardState, LifecycleTargetHeader } from "@cinatra-ai/agent-ui-protocol/renderable-views";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ReviewGateCard } from "../review-gate-card";

/** The island half of this literal is `src/app/lifecycle/review-island/island-open-link.tsx`. */
const MESSAGE_TYPE = "cinatra.review-island.open-in-cms";
const A = "https://acme.example/wp-admin/post.php?post=42&action=edit";
const B = "http://cms.lan:8080/node/7/edit";

const VIEW = { viewType: "artifact_review_gate" as const, schemaVersion: 1, ref: "ref-open-in-cms" };
const PENDING: LifecycleCardState = { state: "pending", canDecide: true, canComment: true };

const header = (revisionId: string, recordAddress?: string): LifecycleTargetHeader =>
  ({
    title: `Page ${revisionId}`,
    typeLabel: "Page",
    objectType: "@fixture-scope/notice-artifact:notice",
    revisionId,
    facts: ["Team"],
    ...(recordAddress === undefined ? {} : { recordAddress }),
  }) as LifecycleTargetHeader;

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** Mounts the card on the server's answer. A gate whose headers are complete
 *  draws one frame per target; otherwise one frame stands under all of them. */
async function mountCard(targetHeaders: LifecycleTargetHeader[], complete = true): Promise<HTMLIFrameElement[]> {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          kind: "artifact_review_gate",
          state: PENDING,
          body: null,
          targetHeaders,
          targetHeadersComplete: complete,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  ) as unknown as typeof fetch;
  const { container } = render(
    <LifecycleCardSurfaceProvider host="page_gate_region">
      <ReviewGateCard view={VIEW} />
    </LifecycleCardSurfaceProvider>,
  );
  await settle();
  return Array.from(container.querySelectorAll("iframe"));
}

async function post(data: unknown, source: MessageEventSource | null, origin = window.location.origin): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
    await Promise.resolve();
  });
}

let open: ReturnType<typeof vi.fn>;
beforeEach(() => {
  open = vi.fn(() => null);
  vi.spyOn(window, "open").mockImplementation(open as unknown as typeof window.open);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the card opens the address the server gave for the named item", () => {
  it("each frame opens its own item's address, without opener or referrer", async () => {
    const frames = await mountCard([header("rev-a", A), header("rev-b", B)]);
    // red-first-expect: to have a length of 2
    expect(frames).toHaveLength(2);
    await post({ type: MESSAGE_TYPE, item: "rev-a" }, frames[0].contentWindow);
    await post({ type: MESSAGE_TYPE, item: "rev-b" }, frames[1].contentWindow);
    expect(open.mock.calls).toEqual([
      [A, "_blank", "noopener,noreferrer"],
      [B, "_blank", "noopener,noreferrer"],
    ]);
  });

  it("one frame that draws several items opens the named one's address", async () => {
    const [frame, ...rest] = await mountCard([header("rev-a", A), header("rev-b", B)], false);
    // red-first-expect: Cannot read properties of undefined
    const source = frame.contentWindow;
    expect(rest).toHaveLength(0);
    await post({ type: MESSAGE_TYPE, item: "rev-b" }, source);
    expect(open.mock.calls).toEqual([[B, "_blank", "noopener,noreferrer"]]);
  });
});

describe("the card opens nothing", () => {
  /** Whatever was refused, the same card still opens its own item's address. */
  async function thenStillOpens(frame: HTMLIFrameElement): Promise<void> {
    expect(open).not.toHaveBeenCalled();
    await post({ type: MESSAGE_TYPE, item: "rev-a" }, frame.contentWindow);
    expect(open.mock.calls).toEqual([[A, "_blank", "noopener,noreferrer"]]);
  }

  it("for an item without an address, an item of another frame, and an unknown item", async () => {
    const frames = await mountCard([header("rev-a", A), header("rev-b")]);
    // red-first-expect: to have a length of 2
    expect(frames).toHaveLength(2);
    await post({ type: MESSAGE_TYPE, item: "rev-b" }, frames[1].contentWindow);
    await post({ type: MESSAGE_TYPE, item: "rev-a" }, frames[1].contentWindow);
    await post({ type: MESSAGE_TYPE, item: "rev-z" }, frames[0].contentWindow);
    await thenStillOpens(frames[0]);
  });

  it("for a message from another window or another origin", async () => {
    const [frame] = await mountCard([header("rev-a", A)]);
    // red-first-expect: Cannot read properties of undefined
    const source = frame.contentWindow;
    const stranger = document.createElement("iframe");
    document.body.appendChild(stranger);
    const message = { type: MESSAGE_TYPE, item: "rev-a" };
    await post(message, stranger.contentWindow);
    await post(message, window);
    await post(message, null);
    await post(message, source, "https://evil.example");
    await thenStillOpens(frame);
    stranger.remove();
  });

  it("for a payload that is not exactly the two fields, an address in the message included", async () => {
    const [frame] = await mountCard([header("rev-a", A)]);
    // red-first-expect: Cannot read properties of undefined
    const source = frame.contentWindow;
    for (const data of [
      { type: MESSAGE_TYPE, item: "rev-a", url: B },
      { type: MESSAGE_TYPE, url: A },
      { type: MESSAGE_TYPE, item: 1 },
      { type: MESSAGE_TYPE },
      { type: "cinatra.review-island.height", item: "rev-a" },
      [MESSAGE_TYPE, "rev-a"],
      "rev-a",
      null,
    ]) {
      await post(data, source);
    }
    await thenStillOpens(frame);
  });

  it("for a served address that is not a parsed http or https address without credentials", async () => {
    const refused = [
      `https://${["editor", "pw"].join(":")}@acme.example/edit`,
      "javascript:alert(1)",
      "https://ACME.example",
      "/wp-admin/post.php",
    ];
    const frames = await mountCard([header("rev-a", A), ...refused.map((url, i) => header(`rev-${i}`, url))]);
    // red-first-expect: to have a length of 5
    expect(frames).toHaveLength(5);
    for (const [i] of refused.entries()) {
      await post({ type: MESSAGE_TYPE, item: `rev-${i}` }, frames[i + 1].contentWindow);
    }
    await thenStillOpens(frames[0]);
  });
});

// True before the change too: it holds the sandbox where it was.
it("the frame keeps withholding popups and top navigation", async () => {
  const [frame] = await mountCard([header("rev-a")]);
  const tokens = (frame.getAttribute("sandbox") ?? "").split(/\s+/).filter(Boolean);
  expect(tokens).toContain("allow-scripts");
  expect(tokens.some((token) => /^allow-(popups|top-navigation)/.test(token))).toBe(false);
});
