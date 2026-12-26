// @vitest-environment jsdom
/**
 * Where the trader question is drawn outside the vendor application dialog
 * (marketplace#354): the first-run name step with a marketplace token, and the
 * publish card's registration form while no declaration is recorded.
 */
import { act, createElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  managed: true,
  identity: null as Record<string, unknown> | null,
  status: null as Record<string, unknown> | null,
  save: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) =>
    createElement("a", { href }, children),
}));
vi.mock("@/app/setup/name/actions", () => ({ saveInstanceIdentityAction: mocks.save }));
vi.mock("@/lib/auth-session", () => ({ requireAuthSession: vi.fn(async () => ({})) }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => mocks.identity }));
vi.mock("@/lib/instance-namespace/approved-list", () => ({ getApprovedInstanceNamespaces: () => [] }));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: vi.fn(async () => []),
  getFirstIncompleteStep: () => ({ id: "name", href: "/setup/name" }),
}));
vi.mock("@/lib/setup-defaults", () => ({
  getSetupNameDefaults: () => ({ instanceDisplayName: "ACME Group", instanceNamespace: "acme-group" }),
}));
vi.mock("@/lib/instance-identity-copy", () => ({
  getNamespaceMutabilityCopy: () => "",
  getNetworkParticipationCopy: () => "",
  isMarketplaceManagedInstance: () => mocks.managed,
}));
vi.mock("@cinatra-ai/extensions/registry-policy", () => ({
  readRegistryPolicy: () => ({ temporary: false, notice: "" }),
}));
vi.mock("../marketplace-publish-actions", () => ({
  readMarketplaceVendorStatus: async () => mocks.status,
  requestMarketplacePublishAction: mocks.publish,
  rotateMarketplaceRegistryTokenAction: vi.fn(),
  setMarketplaceProfileVisibilityAction: vi.fn(),
}));

import SetupNamePage from "@/app/setup/name/page";
import { MarketplacePublishCard } from "../marketplace-publish-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const QUESTION = "Do you act as a trader?";
const STATUS = {
  namespace: null,
  state: "unregistered",
  tier: null,
  profileVisibility: "private",
  publishedCount: 0,
  hasRegistryToken: false,
  registryUrl: "",
  isTrader: null,
};

const roots: Root[] = [];

async function draw(element: Promise<ReactElement>): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const drawn = await element;
  await act(async () => root.render(drawn));
  return container;
}

async function submit(container: HTMLElement): Promise<void> {
  // A dispatched submit event skips the browser's own validation, which is not under test.
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  mocks.managed = true;
  mocks.identity = null;
  mocks.status = { ...STATUS };
  mocks.save.mockReset();
  mocks.publish.mockReset();
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

describe.each([
  ["first-run name step", () => SetupNamePage({}), mocks.save],
  ["publish card", () => MarketplacePublishCard(), mocks.publish],
])("trader question on the %s", (_name, element, action) => {
  it("starts unanswered and stops a submission without an answer", async () => {
    const container = await draw(element());
    expect(container.textContent).toContain(QUESTION);
    const answers = Array.from(container.querySelectorAll('[role="radio"]'));
    expect(answers.map((answer) => answer.getAttribute("aria-checked"))).toEqual(["false", "false"]);

    await submit(container);
    expect(action).not.toHaveBeenCalled();
    expect(container.querySelector('[data-slot="field-error"]')?.textContent).toBe(
      "Answer whether you act as a trader.",
    );
  });

  it("posts the picked answer", async () => {
    const container = await draw(element());
    act(() => container.querySelector<HTMLElement>("#vendor-trader-no")!.click());
    await submit(container);
    expect(action).toHaveBeenCalledTimes(1);
    expect((action.mock.calls[0][0] as FormData).get("is_trader")).toBe("no");
  });
});

describe("where the trader question is not asked", () => {
  it("is absent from the name step without a marketplace token, which submits as before", async () => {
    mocks.managed = false;
    const container = await draw(SetupNamePage({}));
    expect(container.textContent).not.toContain(QUESTION);
    await submit(container);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("is absent from the name step once an identity is saved", async () => {
    mocks.identity = { instanceNamespace: "acme-group", instanceDisplayName: "ACME Group" };
    expect((await draw(SetupNamePage({}))).textContent).not.toContain(QUESTION);
  });

  it.each([true, false])("is absent from the publish card while %s is recorded", async (isTrader) => {
    mocks.status = { ...STATUS, isTrader };
    const container = await draw(MarketplacePublishCard());
    expect(container.textContent).not.toContain(QUESTION);
    await submit(container);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect((mocks.publish.mock.calls[0][0] as FormData).has("is_trader")).toBe(false);
  });
});
