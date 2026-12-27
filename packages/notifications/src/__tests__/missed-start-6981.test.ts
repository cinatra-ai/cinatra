// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "@/lib/cinatra-toast";
import { NotificationsProvider } from "../notifications-provider";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { warning: vi.fn() } }));

const row = {
  id: "notice-1", title: "A run did not start", body: "The setup is not finished.",
  kind: "warning", metadata: { missedStart: { runId: "run-1" } },
};
let source: EventTarget;
const missed = vi.fn();

beforeEach(() => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ notifications: [row] })));
  vi.stubGlobal("EventSource", class {
    constructor() {
      return (source = Object.assign(new EventTarget(), { close() {} }));
    }
  });
  window.addEventListener("cinatra:missed-start", missed);
});

afterEach(() => {
  cleanup();
  window.removeEventListener("cinatra:missed-start", missed);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mount() {
  await act(async () => {
    render(createElement(NotificationsProvider, null, null));
  });
  return source;
}

function push(tab: EventTarget, data: unknown = row) {
  act(() => {
    tab.dispatchEvent(new MessageEvent("notification", { data: JSON.stringify(data) }));
  });
}

it("a poll and focus stay silent and a later push of the same row counts once (#6981)", async () => {
  const tab = await mount();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(missed).not.toHaveBeenCalled();
  expect(toast.warning).not.toHaveBeenCalled();
  push(tab);
  push(tab);
  expect(missed).toHaveBeenCalledTimes(1);
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(row.title, { description: row.body });
});

it("other rows, invalid markers and read rows leave the toast quiet (#6981)", async () => {
  const tab = await mount();
  push(tab, { ...row, metadata: { runFailed: { runId: "run-1" } } });
  push(tab, { ...row, id: "blank", metadata: { missedStart: { runId: " " } } });
  expect(missed).not.toHaveBeenCalled();
  push(tab, { ...row, id: "read", readAt: "2027-01-12T10:00Z" });
  expect(toast.warning).not.toHaveBeenCalled();
});

it("a hidden tab refreshes immediately and waits for visibility to toast (#6981)", async () => {
  const tab = await mount();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  push(tab);
  expect(missed.mock.calls[0][0].detail).toEqual({ runId: "run-1" });
  expect(toast.warning).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(toast.warning).toHaveBeenCalledTimes(1);
});

it("unmount cancels a hidden tab's pending toast (#6981)", async () => {
  const tab = await mount();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  push(tab);
  cleanup();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(toast.warning).not.toHaveBeenCalled();
});

it("both tabs refresh but only one shows the toast (#6981)", async () => {
  const first = await mount();
  const second = await mount();
  push(first);
  push(second);
  expect(missed).toHaveBeenCalledTimes(2);
  expect(toast.warning).toHaveBeenCalledTimes(1);
});

it("storage failure still shows one toast (#6981)", async () => {
  const tab = await mount();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disabled"); });
  push(tab);
  push(tab);
  expect(toast.warning).toHaveBeenCalledTimes(1);
});
