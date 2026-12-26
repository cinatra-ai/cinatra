// @vitest-environment jsdom
//
// /embed/assistant is the conversation that a customer's website shows in a
// frame. The application's command menu and the impersonation banner lead to app
// pages, so the providers do not mount them there (cinatra#6985).
//
// The REAL provider tree is mounted; only the pathname, the auth library and
// the session are stand-ins.
//
// red-first-pin: every other page keeps the command menu on Ctrl+K
// red-first-pin: every other page keeps the impersonation banner
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ pathname: "/embed/assistant", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@daveyplate/better-auth-ui", () => ({
  AuthUIProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      isPending: false,
      data: { session: { impersonatedBy: "admin-1" }, user: { id: "u1", name: "Ada" } },
    }),
  },
}));
vi.mock("../field-renderer-init", () => ({ FieldRendererInit: () => null }));
vi.mock("@/components/data-safety/undo-toast", () => ({ UndoToastHost: () => null }));

import { Providers } from "../providers";

beforeEach(() => {
  nav.push.mockClear();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountAt(pathname: string) {
  nav.pathname = pathname;
  render(
    <Providers googleEnabled={false}>
      <p>page body</p>
    </Providers>,
  );
  expect(screen.getByText("page body")).toBeTruthy();
}

/** Presses the shortcut; true when somebody listened and took the key. */
async function pressShortcut(modifier: "ctrlKey" | "metaKey"): Promise<boolean> {
  let notPrevented = true;
  await act(async () => {
    notPrevented = fireEvent.keyDown(document, { key: "k", [modifier]: true });
  });
  return !notPrevented;
}

describe("the providers around the embedded conversation (cinatra#6985)", () => {
  it.each(["ctrlKey", "metaKey"] as const)(
    "opens no command menu in the frame and leaves the key alone (%s)",
    async (modifier) => {
      mountAt("/embed/assistant");
      const taken = await pressShortcut(modifier);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(taken).toBe(false);
    },
  );

  it("draws no impersonation banner in the frame: it links to the account page", () => {
    mountAt("/embed/assistant");
    expect(document.querySelector('a[href="/accounts"]')).toBeNull();
  });

  it("every other page keeps the command menu on Ctrl+K", async () => {
    mountAt("/agents");
    expect(await pressShortcut("ctrlKey")).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByText("Connectors"));
    expect(nav.push).toHaveBeenCalledWith("/connectors");
  });

  it("every other page keeps the impersonation banner", () => {
    mountAt("/agents");
    expect(document.querySelector('a[href="/accounts"]')).not.toBeNull();
  });
});
