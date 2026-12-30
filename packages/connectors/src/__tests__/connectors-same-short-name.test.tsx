// @vitest-environment jsdom
//
// /connectors: connectors of two vendors may have the same short name (cinatra#5317).

import "@/components/__tests__/access-picker-jsdom-shims";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  usePathname: () => "/connectors",
  useSearchParams: () => new URLSearchParams(""),
}));

import { ConnectorsClient, type ConnectorCardData } from "../connectors-client";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const card = (vendor: string): ConnectorCardData => ({
  slug: "mail", name: `Mail of ${vendor}`, logo: null, connected: false, href: `/connectors/${vendor}/mail/setup`,
});

it("draws one card for each of two connectors with the same short name, and takes one away again", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const view = (cards: ConnectorCardData[]) => (
    <ConnectorsClient cards={cards} scopeValue={[]} scopes={{ orgs: [], projects: [], canGrantWorkspace: false }} canReachMarketplace />
  );
  const { container, rerender } = render(view([card("one"), card("two")]));
  const names = () => [...container.querySelectorAll('[data-slot="connector-card-name"]')].map((e) => e.textContent);
  expect(names()).toEqual(["Mail of one", "Mail of two"]);
  rerender(view([card("two")]));
  expect(names()).toEqual(["Mail of two"]);
  expect(errors.mock.calls.filter(([text]) => String(text).includes("same key"))).toEqual([]);
});
