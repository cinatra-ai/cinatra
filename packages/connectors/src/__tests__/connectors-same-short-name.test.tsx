// @vitest-environment jsdom
//
// /connectors: connectors of two vendors may have the same short name (cinatra#5317).

import "@/components/__tests__/access-picker-jsdom-shims";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: () => {} }),
  usePathname: () => "/connectors",
  useSearchParams: () => new URLSearchParams(""),
}));

import { ConnectorsClient, type ConnectorCardData } from "../connectors-client";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const card = (vendor: string): ConnectorCardData => ({
  slug: "mail", name: "Mail", logo: null, connected: false, href: `/connectors/${vendor}/mail/setup`,
});

it("draws one card for each of two connectors with the same short name, and takes one away again", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const view = (cards: ConnectorCardData[]) => (
    <ConnectorsClient cards={cards} scopeValue={[]} scopes={{ orgs: [], projects: [], canGrantWorkspace: false }} canReachMarketplace />
  );
  const { container, rerender } = render(view([card("one"), card("two")]));
  // They may have the same name too: only the address tells them apart.
  const cards = () => [...container.querySelectorAll('[data-testid="connector-card"]')].map((li) => {
    push.mockClear();
    fireEvent.click(li);
    return [li.querySelector('[data-slot="connector-card-name"]')!.textContent, ...push.mock.calls.flat()];
  });
  const [one, two] = [["Mail", "/connectors/one/mail/setup"], ["Mail", "/connectors/two/mail/setup"]];
  expect(cards()).toEqual([one, two]);
  rerender(view([card("two")]));
  expect(cards()).toEqual([two]);
  expect(errors.mock.calls.filter(([text]) => String(text).includes("same key"))).toEqual([]);
});
