// @vitest-environment jsdom
//
// cinatra#7947 — THE TICKED ROWS, CARD HALF. The view of an item says which rows are
// ticked; the card keeps the keys and sends them with Continue. Only a message from
// its OWN frame, for an item drawn in it, counts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { LifecycleCardState, LifecycleTargetHeader } from "@cinatra-ai/agent-ui-protocol/renderable-views";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ReviewGateCard } from "../review-gate-card";

/** The island half of this literal is `src/app/lifecycle/review-island/island-ticked-rows.tsx`. */
const MESSAGE_TYPE = "cinatra.review-island.ticked-rows";
const PENDING: LifecycleCardState = { state: "pending", canDecide: true, canComment: true };
const HOSTS = ["chat_thread", "run_card", "page_gate_region"] as const;

const header = (revisionId: string) =>
  ({ title: "List", typeLabel: "List", objectType: "@fixture-scope/list-artifact:list", revisionId, facts: [] }) as LifecycleTargetHeader;
const viewOf = (ref: string) => ({ viewType: "artifact_review_gate" as const, schemaVersion: 1, ref });

let posted: Array<Record<string, unknown>>;
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await act(async () => void (await Promise.resolve()));
}

/** The server answers each ref with the version it holds, and refuses every decision. */
async function mountCard(host: (typeof HOSTS)[number], versions: Record<string, string[]>, complete = true) {
  posted = [];
  globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { ref: string };
    if (String(url).endsWith("/decide")) {
      posted.push(body);
      return new Response(JSON.stringify({ outcome: { kind: "error", message: "refused by the test." } }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        kind: "artifact_review_gate",
        state: PENDING,
        body: null,
        targetHeaders: (versions[body.ref] ?? []).map(header),
        targetHeadersComplete: complete,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const card = (ref: string) => (
    <LifecycleCardSurfaceProvider host={host}>
      <ReviewGateCard view={viewOf(ref)} />
    </LifecycleCardSurfaceProvider>
  );
  const { container, rerender } = render(card(Object.keys(versions)[0]));
  await settle();
  return {
    frames: () => Array.from(container.querySelectorAll("iframe")),
    show: async (ref: string) => {
      rerender(card(ref));
      await settle();
    },
  };
}

async function post(data: unknown, source: MessageEventSource | null, origin = window.location.origin): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
    await Promise.resolve();
  });
}
const ticked = (item: string, rows: unknown) => ({ type: MESSAGE_TYPE, item, rows });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
async function press(name: string): Promise<void> {
  fireEvent.click(button(name));
  await settle();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(HOSTS)("on %s", (host) => {
  it("Continue sends the last ticks with the version, and Comment sends none", async () => {
    const { frames } = await mountCard(host, { gate: ["rev-1"] });
    const source = frames()[0].contentWindow;
    await post(ticked("rev-1", ["r1", "r2", "r3"]), source);
    await post(ticked("rev-1", ["r1", "r3"]), source);
    await press("Comment");
    await press("Continue");
    expect(posted[0]).not.toHaveProperty("tickedRows");
    // red-first-expect: to match object
    expect(posted[1]).toMatchObject({
      disposition: "continue",
      tickedRows: [{ representationRevisionId: "rev-1", rows: ["r1", "r3"] }],
    });
  });

  it("Continue cannot be pressed with no ticked row, and can again with one; the other buttons stay", async () => {
    const { frames } = await mountCard(host, { gate: ["rev-1"] });
    const source = frames()[0].contentWindow;
    await post(ticked("rev-1", []), source);
    // red-first-expect: expected false to be true
    expect(button("Continue").disabled).toBe(true);
    expect(button("Regenerate").disabled).toBe(false);
    expect(button("Comment").disabled).toBe(false);
    await post(ticked("rev-1", ["r2"]), source);
    expect(button("Continue").disabled).toBe(false);
  });

  // True before the change too.
  // red-first-pin: on chat_thread an item whose view sends no ticks is continued as ever
  // red-first-pin: on run_card an item whose view sends no ticks is continued as ever
  // red-first-pin: on page_gate_region an item whose view sends no ticks is continued as ever
  it("an item whose view sends no ticks is continued as ever", async () => {
    await mountCard(host, { gate: ["rev-1"] });
    await press("Continue");
    expect(posted).toEqual([{ ref: "gate", disposition: "continue", comment: null }]);
  });
});

it("a message from another frame, for another version or in another form changes nothing", async () => {
  const { frames } = await mountCard("page_gate_region", { gate: ["rev-1", "rev-2"] });
  const [first, second] = frames().map((frame) => frame.contentWindow);
  await post(ticked("rev-1", ["r1"]), first);
  await post(ticked("rev-1", ["r9"]), second);
  await post(ticked("rev-1", ["r9"]), window);
  await post(ticked("rev-1", ["r9"]), first, "https://evil.example");
  await post(ticked("rev-0", ["r9"]), first);
  await post(ticked("rev-1", [{ key: "r9" }]), first);
  await post({ ...ticked("rev-1", ["r9"]), values: ["a value"] }, first);
  await press("Continue");
  // red-first-expect: to deeply equal
  expect(posted[0].tickedRows).toEqual([{ representationRevisionId: "rev-1", rows: ["r1"] }]);
});

it("keeps the ticks of an item that has no header, when the headers do not name every item", async () => {
  // A review can hold 50 items; an answer names at most twelve, and one frame draws them all.
  const named = Array.from({ length: 12 }, (_, i) => `rev-${i + 1}`);
  const { frames } = await mountCard("page_gate_region", { gate: named }, false);
  expect(frames()).toHaveLength(1);
  const source = frames()[0].contentWindow;
  await post(ticked("rev-13", []), source);
  // red-first-expect: expected false to be true
  expect(button("Continue").disabled).toBe(true);
  await post(ticked("rev-13", ["r2"]), source);
  await press("Continue");
  expect(posted[0].tickedRows).toEqual([{ representationRevisionId: "rev-13", rows: ["r2"] }]);
});

it("the review of a new version starts without the ticks of the earlier one", async () => {
  const { frames, show } = await mountCard("page_gate_region", { gate: ["rev-1"], successor: ["rev-2"] });
  await post(ticked("rev-1", []), frames()[0].contentWindow);
  // red-first-expect: expected false to be true
  expect(button("Continue").disabled).toBe(true);
  await show("successor");
  expect(button("Continue").disabled).toBe(false);
  await post(ticked("rev-2", ["r1", "r2"]), frames()[0].contentWindow);
  await press("Continue");
  expect(posted[0].tickedRows).toEqual([{ representationRevisionId: "rev-2", rows: ["r1", "r2"] }]);
});
