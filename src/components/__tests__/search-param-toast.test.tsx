// @vitest-environment jsdom
// SearchParamToast, the one-shot URL flash-message island of
// @cinatra-ai/sdk-ui: its behaviour, and source checks of its guards. The
// import goes through the host path, which re-exports it.
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import * as SearchParamToastMod from "@/components/search-param-toast";

const mocks = vi.hoisted(() => ({ query: "", replace: vi.fn(), success: vi.fn() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.query),
  usePathname: () => "/items",
  useRouter: () => ({ replace: mocks.replace }),
}));
vi.mock("@cinatra-ai/sdk-ui/toast", () => ({ toast: { success: mocks.success } }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const SOURCE = readFileSync("packages/sdk-ui/src/search-param-toast.tsx", "utf-8");

describe("SearchParamToast", () => {
  it("module loads and exports the SearchParamToast component", () => {
    expect(typeof SearchParamToastMod.SearchParamToast).toBe("function");
  });

  it("is a client component", () => {
    expect(SOURCE).toMatch(/^"use client";/m);
  });

  const toasts = [
    { param: "notice", value: "a", message: "First" },
    { param: "notice", value: "b", message: "Second" },
  ];

  it("shows each matching toast once and keeps unrelated params", () => {
    mocks.query = "notice=a&notice=b&notice=a&page=2";
    render(<SearchParamToastMod.SearchParamToast toasts={toasts} />);
    expect(mocks.success.mock.calls).toEqual([
      ["First", { id: "search-param-toast:notice:a" }],
      ["Second", { id: "search-param-toast:notice:b" }],
    ]);
    expect(mocks.replace).toHaveBeenCalledWith("/items?page=2", { scroll: false });
  });

  // red-first-pin: ignores an unknown value
  it("ignores an unknown value", () => {
    mocks.query = "notice=unknown";
    render(<SearchParamToastMod.SearchParamToast toasts={toasts} />);
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("matches a later non-empty value when no specific value is required", () => {
    mocks.query = "saved=&saved=1";
    render(<SearchParamToastMod.SearchParamToast toasts={[{ param: "saved", message: "Saved" }]} />);
    expect(mocks.success).toHaveBeenCalledTimes(1);
  });

  it("guards StrictMode's double effect invocation with a handledKey ref keyed on the param snapshot", () => {
    expect(SOURCE).toMatch(/const handledKey = useRef<string \| null>\(null\)/);
    expect(SOURCE).toMatch(/if \(handledKey\.current === key\) return/);
    expect(SOURCE).toMatch(/handledKey\.current = key/);
    // resets so the same outcome can fire again on a later navigation
    expect(SOURCE).toMatch(/handledKey\.current = null/);
  });

  it("uses a stable toast id so a remount before the URL is cleaned does not double-fire", () => {
    expect(SOURCE).toMatch(/id: `search-param-toast:/);
  });

  it("toasts the server-trusted static message, never the raw URL value (no reflection)", () => {
    expect(SOURCE).toMatch(/toast\[variant\]\(entry\.message,/);
    // The raw param value must not be passed to the toast.
    expect(SOURCE).not.toMatch(/toast\[variant\]\(raw\b/);
  });

  it("strips ONLY the consumed params and preserves the rest, without scrolling", () => {
    expect(SOURCE).toMatch(/for \(const entry of matched\) next\.delete\(entry\.param\)/);
    expect(SOURCE).toMatch(/router\.replace\([\s\S]*?\{ scroll: false \}\)/);
  });
});
