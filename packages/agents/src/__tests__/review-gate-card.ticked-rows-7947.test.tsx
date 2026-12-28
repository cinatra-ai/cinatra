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

import { LifecycleCardSurfaceProvider, type LifecycleCardAuth } from "../lifecycle-card-runtime";
import { REVIEW_ISLAND_EMPTY_MARKER, REVIEW_TARGET_ISLAND_PATH, ReviewGateCard } from "../review-gate-card";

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
async function mountCard(host: (typeof HOSTS)[number] | "site_widget", versions: Record<string, string[]>) {
  posted = [];
  globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { ref: string };
    if (String(url).endsWith("/decide")) {
      posted.push(body);
      return new Response(JSON.stringify({ outcome: { kind: "error", message: "refused by the test." } }), { status: 200 });
    }
    // In the site widget each person gets a frame address of their own.
    const person = new Headers(init?.headers).get("X-Cinatra-Widget-User-Token");
    return new Response(
      JSON.stringify({
        kind: "artifact_review_gate",
        ...(person ? { islandSrc: `${REVIEW_TARGET_ISLAND_PATH}?ref=${body.ref}&ic=AAAA-${person}_credential-BBBB` } : {}),
        state: PENDING,
        body: null,
        targetHeaders: (versions[body.ref] ?? []).map(header),
        targetHeadersComplete: true,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const card = (ref: string, auth?: LifecycleCardAuth) => (
    <LifecycleCardSurfaceProvider host={host} auth={auth} frame={auth && { assistant: "wordpress", instanceId: "site-1" }}>
      <ReviewGateCard view={viewOf(ref)} />
    </LifecycleCardSurfaceProvider>
  );
  const { container, rerender } = render(card(Object.keys(versions)[0]));
  await settle();
  return {
    frames: () => Array.from(container.querySelectorAll("iframe")),
    show: async (ref: string, auth?: LifecycleCardAuth) => {
      rerender(card(ref, auth));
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
/** One document's report of all its ticks, from the address the frame has now unless another is named. */
const reported = (items: unknown, address = document.querySelector("iframe")!.src) => ({ type: MESSAGE_TYPE, address, items, reader: "mark-1" });
const ticked = (item: string, rows: unknown, address?: string) => reported([{ item, rows }], address);
/** The document of the frame's address has loaded. This environment loads none itself. */
const loaded = (frame: HTMLIFrameElement) =>
  Object.defineProperty(frame, "contentDocument", { configurable: true, value: document.implementation.createHTMLDocument() });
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
      tickedRows: { representationRevisionId: "rev-1", rows: ["r1", "r3"], reader: "mark-1" },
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

it("a report is the whole state: a list that is gone from it has no ticked row", async () => {
  const { frames } = await mountCard("page_gate_region", { gate: ["rev-1"] });
  const source = frames()[0].contentWindow;
  await post(ticked("rev-1", ["r1"]), source);
  expect(button("Continue").disabled).toBe(false);
  await post(reported([]), source);
  // red-first-expect: expected false to be true
  expect(button("Continue").disabled).toBe(true);
  await post(ticked("rev-1", ["r2"]), source);
  await press("Continue");
  expect(posted.map((body) => body.tickedRows)).toEqual([{ representationRevisionId: "rev-1", rows: ["r2"], reader: "mark-1" }]);
});

it("a message from another frame or in another form changes nothing", async () => {
  const { frames } = await mountCard("page_gate_region", { gate: ["rev-1"] });
  const first = frames()[0].contentWindow;
  const foreign = document.body.appendChild(document.createElement("iframe"));
  await post(ticked("rev-1", ["r1"]), first);
  await post(ticked("rev-1", ["r9"]), foreign.contentWindow);
  foreign.remove();
  await post(ticked("rev-1", ["r9"]), window);
  await post(ticked("rev-1", ["r9"]), first, "https://evil.example");
  await post(ticked("rev-1", [{ key: "r9" }]), first);
  await post({ ...ticked("rev-1", ["r9"]), values: ["a value"] }, first);
  await post(reported([{ item: "rev-1", rows: ["r9"], values: ["a value"] }]), first);
  await post({ type: MESSAGE_TYPE, address: frames()[0].src, items: [{ item: "rev-1", rows: ["r9"] }] }, first);
  await press("Continue");
  // red-first-expect: to deeply equal
  expect(posted[0].tickedRows).toEqual({ representationRevisionId: "rev-1", rows: ["r1"], reader: "mark-1" });
});

it("the review of a new version starts without the ticks of the earlier one", async () => {
  const { frames, show } = await mountCard("page_gate_region", { gate: ["rev-1"], successor: ["rev-2"] });
  await post(ticked("rev-1", []), frames()[0].contentWindow);
  // red-first-expect: expected false to be true
  expect(button("Continue").disabled).toBe(true);
  await show("successor");
  expect(button("Continue").disabled).toBe(false);
  loaded(frames()[0]);
  await post(ticked("rev-2", ["r1", "r2"]), frames()[0].contentWindow);
  await press("Continue");
  expect(posted[0].tickedRows).toEqual({ representationRevisionId: "rev-2", rows: ["r1", "r2"], reader: "mark-1" });
});

it("another person on the same open review does not send the ticks of the one before", async () => {
  const person = (name: string): LifecycleCardAuth => ({ headers: () => ({ "X-Cinatra-Widget-User-Token": name }), credentials: "omit" });
  const { frames, show } = await mountCard("site_widget", { gate: ["rev-1"] });
  await show("gate", person("first"));
  loaded(frames()[0]);
  await post(ticked("rev-1", ["r1"]), frames()[0].contentWindow);
  expect(button("Continue").disabled).toBe(false);
  await show("gate", person("second"));
  // Not "no ticks": that would let every row go on under boxes that say otherwise.
  // red-first-expect: expected false to be true
  expect(button("Continue").disabled).toBe(true);
  loaded(frames()[0]);
  await post(ticked("rev-1", ["r1", "r2"]), frames()[0].contentWindow);
  await press("Continue");
  expect(posted).toHaveLength(1);
  expect(posted[0].tickedRows).toEqual({ representationRevisionId: "rev-1", rows: ["r1", "r2"], reader: "mark-1" });
});

describe.each(HOSTS)("the ticks go with the document that reported them, on %s", (host) => {
  // Continue waits for the document on screen; the other two carry no ticks and stay.
  async function waitsForAReport(frames: () => HTMLIFrameElement[]): Promise<void> {
    expect(button("Comment").disabled).toBe(false);
    expect(button("Regenerate").disabled).toBe(false);
    loaded(frames()[0]);
    await post(ticked("rev-1", ["r1", "r2"]), frames()[0].contentWindow);
    await press("Continue");
    expect(posted.map((body) => body.tickedRows)).toEqual([
      { representationRevisionId: "rev-1", rows: ["r1", "r2"], reader: "mark-1" },
    ]);
  }

  it("a new address in the same frame", async () => {
    const { frames } = await mountCard(host, { gate: ["rev-1"] });
    const before = frames()[0];
    const address = before.src;
    await post(ticked("rev-1", ["r1"]), before.contentWindow);
    try {
      document.documentElement.classList.add("dark");
      await settle();
      expect(frames()[0]).toBe(before);
      expect(before.src).not.toBe(address);
      // red-first-expect: expected false to be true
      expect(button("Continue").disabled).toBe(true);
      // The earlier document still stands in the frame and speaks late, then so does
      // what it had sent before the next one stood there.
      await post(ticked("rev-1", ["r1"], address), before.contentWindow);
      expect(button("Continue").disabled).toBe(true);
      loaded(before);
      await post(ticked("rev-1", ["r1"], address), before.contentWindow);
      expect(button("Continue").disabled).toBe(true);
      await waitsForAReport(frames);
    } finally {
      document.documentElement.classList.remove("dark");
    }
  });

  it("the address before, while the document that had it still stands", async () => {
    const { frames } = await mountCard(host, { gate: ["rev-1"] });
    const frame = frames()[0];
    const address = frame.src;
    await post(ticked("rev-1", ["r1"]), frame.contentWindow);
    try {
      document.documentElement.classList.add("dark");
      await settle();
      expect(frame.src).not.toBe(address);
    } finally {
      document.documentElement.classList.remove("dark");
    }
    await settle();
    expect(frame.src).toBe(address);
    await post(ticked("rev-1", ["r1"], address), frame.contentWindow);
    // red-first-expect: expected false to be true
    expect(button("Continue").disabled).toBe(true);
    await waitsForAReport(frames);
  });

  it("a late report before any other: Continue waits, and does not let every row go on", async () => {
    const { frames } = await mountCard(host, { gate: ["rev-1"] });
    const address = frames()[0].src;
    try {
      document.documentElement.classList.add("dark");
      await settle();
      await post(ticked("rev-1", ["r1"], address), frames()[0].contentWindow);
      // red-first-expect: expected false to be true
      expect(button("Continue").disabled).toBe(true);
      await waitsForAReport(frames);
    } finally {
      document.documentElement.classList.remove("dark");
    }
  });

  it("a new frame at the same address", async () => {
    const { frames } = await mountCard(host, { gate: ["rev-1"] });
    const before = frames()[0];
    const old = before.contentWindow;
    await post(ticked("rev-1", ["r1"]), old);
    // The frame loads the document that says the item cannot be shown; the card then offers a retry.
    const denial = document.implementation.createHTMLDocument();
    denial.body.setAttribute("data-conformance-id", REVIEW_ISLAND_EMPTY_MARKER);
    Object.defineProperty(before, "contentDocument", { configurable: true, value: denial });
    await act(async () => void before.dispatchEvent(new Event("load")));
    fireEvent.click(document.querySelector('[data-action="retry-review-target-island -> reload"]')!);
    await settle();
    expect(frames()[0]).not.toBe(before);
    expect(frames()[0].src).toBe(before.src);
    await post(ticked("rev-1", ["r1"]), old);
    // red-first-expect: expected false to be true
    expect(button("Continue").disabled).toBe(true);
    await waitsForAReport(frames);
  });
});
