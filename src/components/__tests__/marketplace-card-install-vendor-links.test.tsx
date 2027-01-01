// @vitest-environment jsdom
//
// cinatra#7026: the vendor's terms of service and privacy policy in the install
// window of a marketplace card, and none on the Upload screen's panel, which
// shows a supplied package and has no marketplace data.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UploadInstallScopePanel } from "../../../packages/agents/src/upload-install-scope-panel";
import { InstallPanelScopeProvider } from "../../../packages/extensions/src/screens/extension-install-scope-panel";
import type { InstallPanelScopeContextValue } from "../../../packages/extensions/src/screens/extension-install-scope-panel";
import { buildMarketplaceCardNodes } from "../../../packages/extensions/src/screens/marketplace-card-nodes";
import type { MarketplaceCardData } from "../../../packages/extensions/src/screens/marketplace-card-model";

vi.mock("@/lib/marketplace-detail-actions", () => ({
  getPublicMarketplaceDetailAction: vi.fn(async () => ({ ok: false, reason: "not_found" })),
}));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const TERMS = "https://vendor.example/terms";
const PRIVACY = "https://vendor.example/privacy";

const CARD: MarketplaceCardData = {
  packageName: "@example-vendor/sample-ideas-artifact",
  packageVersion: "0.1.0",
  displayName: "Sample Ideas",
  description: null,
  kindSlug: "artifact",
  kindLabel: "Artifact",
  badge: null,
  freshnessAt: null,
  rating: null,
  detailHref: "/configuration/marketplace/example-vendor/sample-ideas-artifact",
  installCount: null,
  manifestLogoUrl: null,
  iconSlug: null,
  iconUrl: null,
  vendorLogoUrl: null,
  sdkAbiRange: null,
  vendor: null,
};

const SCOPE: Omit<InstallPanelScopeContextValue, "installAction"> = {
  installTargets: [{ value: "workspace", label: "Workspace: All", level: "workspace", id: "org-1", disabled: false }],
  ownerEntityNames: {},
  activeOrgId: "org-1",
  availability: { state: "ready", defaultValue: "workspace" },
};

type Loader = NonNullable<InstallPanelScopeContextValue["loadDetail"]>;

const loaded = (termsUrl: string | null, privacyUrl: string | null) =>
  vi.fn(async () => ({ ok: true, detail: { termsUrl, privacyUrl } }) as never) as unknown as Loader;

async function openWindow(loadDetail?: Loader) {
  const action = vi.fn(async () => undefined);
  const [node] = buildMarketplaceCardNodes({
    cards: [CARD],
    installedVersionByName: new Map(),
    registryConnected: true,
    installAction: action as never,
    updateAction: action,
    restoreAction: action,
  });
  render(
    <InstallPanelScopeProvider value={{ ...SCOPE, installAction: action, loadDetail }}>
      {node.node}
    </InstallPanelScopeProvider>,
  );
  await act(async () => {
    fireEvent.click(screen.getByTestId("extension-install-panel-open"));
  });
  return screen.getByTestId("extension-install-panel-body");
}

const links = (root: ParentNode) =>
  Array.from(root.querySelectorAll("a"), (a) => [
    a.textContent,
    a.getAttribute("href"),
    a.getAttribute("target"),
    a.getAttribute("rel"),
    a.getAttribute("aria-label"),
    a.getAttribute("class"),
  ]);

const outside = (words: string, href: string) => [
  words,
  href,
  "_blank",
  "noopener noreferrer",
  null,
  "text-primary underline-offset-4 hover:underline",
];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// The states without a line pass before the change too: they pin that nothing is
// drawn and nothing is read where there is no address or no marketplace data.
// red-first-pin: the vendor gave neither address
// red-first-pin: the listing is not found
// red-first-pin: the read fails
// red-first-pin: the mounting has no reader
// red-first-pin: reads nothing before the window is opened
// red-first-pin: shows no vendor line and reads no listing
describe("the vendor line of the install window", () => {
  it.each([
    ["both", TERMS, PRIVACY, "Terms of service · Privacy policy", [outside("Terms of service", TERMS), outside("Privacy policy", PRIVACY)]],
    ["the terms alone", TERMS, null, "Terms of service", [outside("Terms of service", TERMS)]],
    ["the privacy policy alone", null, PRIVACY, "Privacy policy", [outside("Privacy policy", PRIVACY)]],
  ])("shows %s, above Install for", async (_case, termsUrl, privacyUrl, words, expected) => {
    const loadDetail = loaded(termsUrl, privacyUrl);
    const body = await openWindow(loadDetail);

    expect(links(body)).toEqual(expected);
    const line = screen.getByTestId("extension-install-panel-vendor-links");
    expect(line.textContent).toBe(words);
    expect(body.firstElementChild).toBe(line);
    expect(line.nextElementSibling?.textContent).toBe("Install for");
    expect(line.className.split(" ")).toEqual(["flex-none", "text-xs", "leading-4", "text-muted-foreground"]);
    expect(loadDetail).toHaveBeenCalledExactlyOnceWith(CARD.packageName);
  });

  it.each<[string, Loader | undefined]>([
    ["the vendor gave neither address", loaded(null, null)],
    ["the listing is not found", vi.fn(async () => ({ ok: false, reason: "not_found" }) as const)],
    ["the read fails", vi.fn(async () => Promise.reject(new Error("unreachable")))],
    ["the mounting has no reader", undefined],
  ])("shows no line when %s", async (_case, loadDetail) => {
    const body = await openWindow(loadDetail);

    expect(screen.queryByTestId("extension-install-panel-vendor-links")).toBeNull();
    expect(links(body)).toEqual([]);
    expect(body.firstElementChild?.textContent).toBe("Install for");
  });

  it("reads once for an open window, whatever reader a new render of the screen hands it", async () => {
    const first = loaded(TERMS, PRIVACY);
    const next = loaded(null, null);
    const action = vi.fn(async () => undefined);
    const [node] = buildMarketplaceCardNodes({
      cards: [CARD],
      installedVersionByName: new Map(),
      registryConnected: true,
      installAction: action as never,
      updateAction: action,
      restoreAction: action,
    });
    const screenWith = (loadDetail: Loader) => (
      <InstallPanelScopeProvider value={{ ...SCOPE, installAction: action, loadDetail }}>
        {node.node}
      </InstallPanelScopeProvider>
    );
    const view = render(screenWith(first));
    await act(async () => {
      fireEvent.click(screen.getByTestId("extension-install-panel-open"));
    });

    await act(async () => {
      view.rerender(screenWith(next));
    });

    expect(first).toHaveBeenCalledExactlyOnceWith(CARD.packageName);
    expect(next).not.toHaveBeenCalled();
    expect(screen.getByTestId("extension-install-panel-vendor-links").textContent).toBe("Terms of service · Privacy policy");
  });

  it("reads nothing before the window is opened", () => {
    const loadDetail = loaded(TERMS, PRIVACY);
    const action = vi.fn(async () => undefined);
    const [node] = buildMarketplaceCardNodes({
      cards: [CARD],
      installedVersionByName: new Map(),
      registryConnected: true,
      installAction: action as never,
      updateAction: action,
      restoreAction: action,
    });
    render(
      <InstallPanelScopeProvider value={{ ...SCOPE, installAction: action, loadDetail }}>
        {node.node}
      </InstallPanelScopeProvider>,
    );
    expect(loadDetail).not.toHaveBeenCalled();
  });
});

describe("the resolved panel of a supplied package (file upload and repository link)", () => {
  it("shows no vendor line and reads no listing", async () => {
    const loadDetail = loaded(TERMS, PRIVACY);
    await act(async () => {
      render(
        <UploadInstallScopePanel
          scope={{ ...SCOPE, loadDetail }}
          installAction={vi.fn(async () => undefined)}
          packageName={CARD.packageName}
          packageVersion={CARD.packageVersion}
          displayName={CARD.displayName}
          onCancel={() => {}}
        />,
      );
    });

    expect(screen.queryByTestId("extension-install-panel-vendor-links")).toBeNull();
    expect(links(screen.getByTestId("upload-install-scope"))).toEqual([]);
    expect(loadDetail).not.toHaveBeenCalled();
  });
});
