/**
 * @vitest-environment jsdom
 *
 * cinatra#9267: "Update" in the settings of an extension updates it right there,
 * by the form and the action of "Update now" on the Marketplace card.
 *
 * The real settings screen renders over seeded rows, so the words and the live
 * or greyed button come from the code that the page runs. The card is the real
 * card. Only the data, the action and the message surface are stand-ins.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  requireAdminSession: vi.fn(),
  loadInstalledCardRows: vi.fn(),
  readInstalledExtensionsByPackageName: vi.fn(),
  readInstalledUpdateReadouts: vi.fn(),
  update: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/cinatra-toast", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock("@/lib/marketplace-detail-actions", () => ({ getPublicMarketplaceDetailAction: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: mocks.requireAdminSession,
  isPlatformAdmin: () => true,
  buildCanDoOptsFromSession: async () => ({}),
}));
vi.mock("@/lib/better-auth-db", () => ({}));
vi.mock("@/lib/generated/extensions.server", () => ({ STATIC_EXTENSION_MANIFEST: {} }));
vi.mock("@/app/configuration/environment/marketplace-publish-actions", () => ({
  readMarketplaceVendorStatus: async () => null,
}));
vi.mock("@/lib/extension-update-read-model-store", () => ({
  readInstalledUpdateReadouts: mocks.readInstalledUpdateReadouts,
}));
vi.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <span data-href={href}>{children}</span>
  ),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/screens/installed-rows", () => ({
  KIND_LABEL: { connector: "Connector" },
  loadInstalledCardRows: mocks.loadInstalledCardRows,
}));
vi.mock("@cinatra-ai/extensions/screens/extension-access-control", () => ({
  ExtensionAccessControl: () => null,
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({}));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({}));
vi.mock("@cinatra-ai/extensions/actions", () => ({
  archiveExtensionPackageFormAction: vi.fn(),
  forceDeleteExtensionPackageFormAction: vi.fn(),
  reinstallLatestFormAction: vi.fn(),
  retryExtensionActivationFormAction: vi.fn(),
  rollBackExtensionToBundledFormAction: vi.fn(),
  restoreExtensionPackageFormAction: vi.fn(),
  updateExtensionPackageFormAction: mocks.update,
}));
vi.mock("@cinatra-ai/extensions/lifecycle-target-resolver", async (original) => {
  const allowed = { allowed: true, code: "ok", reason: null };
  return {
    ...(await original<object>()),
    describeLifecycleCapabilities: async () => ({
      resolution: { ok: false },
      lockedRow: null,
      byOp: { archive: allowed, activate: allowed, uninstall: allowed, force_delete: allowed },
    }),
    lifecycleRowSelectorFor: () => null,
  };
});
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => [],
  readInstalledExtensionsByPackageName: mocks.readInstalledExtensionsByPackageName,
}));
vi.mock("@cinatra-ai/extensions/dependency-closure", () => ({
  listArchiveClosureBlockers: () => [],
}));

import { ExtensionSettingsScreen } from "@cinatra-ai/extensions/screens/extension-settings-screen";
import { buildMarketplaceCardNodes } from "../../../../../../packages/extensions/src/screens/marketplace-card-nodes";
import type { MarketplaceCardData } from "../../../../../../packages/extensions/src/screens/marketplace-card-model";

const PACKAGE = "@acme/crm-sync";
const AVAILABLE = "Currently on version 0.4.2 — version 0.5.0 is available.";

type Seed = {
  installed?: string | null;
  latest?: string;
  range?: string | null;
  stale?: boolean;
  status?: "active" | "locked" | "archived";
};

/** What the page reads from the store: the installed row and the newest version known. */
function seed({
  installed = "0.4.2",
  latest = "0.5.0",
  range = null,
  stale = false,
  status = "active",
}: Seed = {}) {
  const row = {
    kind: "connector",
    packageName: PACKAGE,
    displayName: "CRM Sync",
    rawVersion: installed,
    vendor: "Acme",
    canonical: null,
    status,
    visibility: "private",
  };
  mocks.loadInstalledCardRows.mockResolvedValue(
    status === "archived" ? { active: [], archived: [row] } : { active: [row], archived: [] },
  );
  mocks.readInstalledExtensionsByPackageName.mockResolvedValue([
    { packageName: PACKAGE, status, ownerLevel: "workspace", organizationId: null, source: { type: "verdaccio" } },
  ]);
  mocks.readInstalledUpdateReadouts.mockResolvedValue([
    { packageName: PACKAGE, stale, entry: { latestVersion: latest, latestSdkAbiRange: range } },
  ]);
}

const page = () => ExtensionSettingsScreen({ kind: "connector", packageName: PACKAGE });

/** The row "Update" as a person sees it: its words and its button. */
function updateRow(container: HTMLElement) {
  const title = [...container.querySelectorAll<HTMLElement>('[data-slot="settings-maintenance"] div')]
    .find((el) => el.children.length === 0 && el.textContent === "Update")!;
  const row = title.parentElement!.parentElement!;
  const button = row.querySelector("button");
  // red-first-expect: the row Update has a button
  expect(button, "the row Update has a button").not.toBeNull();
  return {
    words: title.nextElementSibling!.textContent,
    button: button!,
    links: row.querySelectorAll("a, [data-href]").length,
  };
}

const CARD = {
  packageName: PACKAGE,
  packageVersion: "0.5.0",
  displayName: "CRM Sync",
  kindSlug: "connector",
  kindLabel: "Connector",
  sdkAbiRange: null,
} as MarketplaceCardData;

/** The button "Update now" of the real Marketplace card of the same extension. */
function cardButton(): HTMLButtonElement {
  const [card] = buildMarketplaceCardNodes({
    cards: [CARD],
    installedVersionByName: new Map([[PACKAGE, { version: "0.4.2", isArchived: false }]]),
    registryConnected: true,
    installAction: vi.fn(),
    updateAction: mocks.update,
    restoreAction: vi.fn(),
  });
  const { container } = render(<>{card!.node}</>);
  return container.querySelector<HTMLButtonElement>('[data-testid="extension-card-cta-submit"]')!;
}

beforeEach(() => {
  mocks.requireAdminSession.mockResolvedValue({ user: { id: "admin-1" }, session: null });
  mocks.update.mockResolvedValue(undefined);
  seed();
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("the row Update in the settings of an extension, state by state", () => {
  // `words` is what the row says to a person: it holds the reason of a greyed
  // button, because a greyed button shows its `title` to nobody.
  const STATES: Array<{ name: string; seed: Seed; words: string; live: boolean }> = [
    { name: "a newer version is there", seed: {}, words: AVAILABLE, live: true },
    { name: "a locked extension", seed: { status: "locked" }, words: AVAILABLE, live: true },
    {
      name: "an archived extension",
      seed: { status: "archived" },
      words: "Version 0.5.0 is available. Activate the extension to update it.",
      live: false,
    },
    {
      name: "nothing newer is there",
      seed: { latest: "0.4.2" },
      words: "Currently on version 0.4.2 — up to date.",
      live: false,
    },
    {
      name: "the newest version is not known",
      seed: { stale: true },
      words: "Currently on version 0.4.2 — up to date.",
      live: false,
    },
    {
      name: "the newer version needs a newer Cinatra",
      seed: { range: ">=99.0.0" },
      words: "Newer version needs a newer Cinatra.",
      live: false,
    },
    {
      name: "the extension is not from a registry",
      seed: { installed: null },
      words: "No registry version to compare.",
      live: false,
    },
  ];

  it.each(STATES)("$name", async ({ seed: state, words, live }) => {
    seed(state);
    const row = updateRow(render(await page()).container);
    expect(row.words).toBe(words);
    expect(row.button.textContent).toBe("Update");
    expect(row.button.disabled).toBe(!live);
    expect(row.links).toBe(0);
  });

  it("a person without the right gets no page", async () => {
    mocks.requireAdminSession.mockRejectedValue(new Error("NEXT_REDIRECT:/not-authorized"));
    await expect(page()).rejects.toThrow("/not-authorized");
    expect(mocks.loadInstalledCardRows).not.toHaveBeenCalled();
  });
});

describe("one press on Update", () => {
  it("runs the update of the card, with the version that the row names", async () => {
    fireEvent.click(cardButton());
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    cleanup();
    fireEvent.click(updateRow(render(await page()).container).button);
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));

    const [fromCard, fromRow] = mocks.update.mock.calls.map(([input]) => input);
    expect(fromCard).toEqual({ packageName: PACKAGE, packageVersion: "0.5.0" });
    expect(fromRow).toEqual({ ...fromCard, returnTo: "settings" });
  });

  it("shows Updating… and takes no second press while the update runs, then the new version", async () => {
    let finish = () => {};
    mocks.update.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { container, rerender } = render(await page());
    fireEvent.click(updateRow(container).button);
    await waitFor(() => expect(updateRow(container).button.textContent).toBe("Updating…"));
    expect(updateRow(container).button.disabled).toBe(true);
    fireEvent.click(updateRow(container).button);
    expect(mocks.update).toHaveBeenCalledTimes(1);

    // The store now holds the new version; the page is read again in place.
    seed({ installed: "0.5.0" });
    finish();
    rerender(await page());
    await waitFor(() => expect(updateRow(container).button.textContent).toBe("Update"));
    expect(updateRow(container).words).toBe("Currently on version 0.5.0 — up to date.");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  const FAILURES: Array<[string, () => Promise<unknown>]> = [
    ...["retryable", "missing-creds", "denied-entitlement", "unavailable-version", "unrecoverable"].map(
      (category): [string, () => Promise<unknown>] => [
        category,
        async () => ({ ok: false, category, reference: "REF-1A2B3C4D" }),
      ],
    ),
    ["an error without a category", async () => { throw new Error("masked"); }],
  ];

  it.each(FAILURES)("fails (%s) with the message of the card, and the page stays", async (_name, fail) => {
    mocks.update.mockImplementation(fail);
    fireEvent.click(cardButton());
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    cleanup();
    const { container } = render(await page());
    fireEvent.click(updateRow(container).button);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2));

    const [[onCard], [onSettings]] = mocks.toastError.mock.calls;
    expect(onSettings).toMatch(/CRM Sync/);
    expect(onSettings).toBe(onCard);
    await waitFor(() => expect(updateRow(container).button.disabled).toBe(false));
    expect(updateRow(container).words).toBe(AVAILABLE);
  });
});
