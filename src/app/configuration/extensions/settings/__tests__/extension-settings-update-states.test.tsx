/**
 * @vitest-environment jsdom
 *
 * cinatra#9267: every combination of the rows that an extension can have. The real
 * settings screen draws the button over them, and the real action of "Update" and
 * "Update now" answers over the same rows. Where the button is live, the action
 * updates; where it is greyed, the action refuses.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

const PACKAGE = "@acme/crm-sync";
const ORG = "org-x";
const store = vi.hoisted(() => ({ rows: [] as unknown[], update: vi.fn<(...call: unknown[]) => Promise<void>>(async () => {}) }));

vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({ user: { id: "admin-1", role: "admin" }, session: { activeOrganizationId: "org-x" } }),
  isPlatformAdmin: () => true,
  buildCanDoOptsFromSession: async () => ({ orgRole: "org_owner" }),
}));
vi.mock("@/lib/better-auth-db", () => ({}));
vi.mock("@/lib/generated/extensions.server", () => ({ STATIC_EXTENSION_MANIFEST: {} }));
vi.mock("@/lib/gatekept-install", () => ({ isGatekeptInstallEnabled: () => true }));
vi.mock("@/app/configuration/environment/marketplace-publish-actions", () => ({ readMarketplaceVendorStatus: async () => null }));
vi.mock("@/lib/extension-update-read-model-store", () => ({
  readInstalledUpdateReadouts: async () => [
    { packageName: "@acme/crm-sync", stale: false, entry: { latestVersion: "0.5.0", latestSdkAbiRange: null } },
  ],
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: (to: string) => { throw new Error(`to ${to}`); },
}));
vi.mock("../../../../../../packages/extensions/src/handler-bootstrap", () => ({}));
vi.mock("../../../../../../packages/extensions/src/index", () => ({ extensionRegistry: { update: store.update } }));
vi.mock("../../../../../../packages/extensions/src/utils", () => ({ resolveExtensionTypeId: async () => "connector", deriveTypeId: () => "connector" }));
vi.mock("@cinatra-ai/extensions/screens/installed-rows", () => ({
  KIND_LABEL: { connector: "Connector" },
  loadInstalledCardRows: async () => ({
    active: [{ kind: "connector", packageName: "@acme/crm-sync", displayName: "CRM Sync", rawVersion: "0.4.2",
      vendor: "Acme", canonical: null, status: "active", visibility: "private" }],
    archived: [],
  }),
}));
vi.mock("@cinatra-ai/extensions/screens/extension-access-control", () => ({ ExtensionAccessControl: () => null }));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({}));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({}));
vi.mock("@cinatra-ai/extensions/dependency-closure", () => ({ listArchiveClosureBlockers: () => [] }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => store.rows,
  readInstalledExtensionsByPackageName: async () => store.rows,
}));

import { ExtensionSettingsScreen } from "@cinatra-ai/extensions/screens/extension-settings-screen";
import { updateExtensionPackageFormAction } from "@cinatra-ai/extensions/actions";

const PLACES = {
  bundled: { ownerLevel: "platform", ownerId: "__platform__", organizationId: null },
  workspace: { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null },
  organization: { ownerLevel: "organization", ownerId: ORG, organizationId: ORG },
  other: { ownerLevel: "organization", ownerId: "org-y", organizationId: "org-y" },
};
type Place = keyof typeof PLACES;
const row = (place: Place, status: string) => ({
  id: `iext_${place}`, packageName: PACKAGE, kind: "connector", status, isDefault: true, ...PLACES[place],
  source: { type: place === "bundled" ? "bundled" : "verdaccio", packageName: PACKAGE, version: "0.4.2" },
});

/** What the page shows and what one press does, over the rows in the store. */
async function outcome(returnTo?: "settings") {
  const { container } = render(await ExtensionSettingsScreen({ kind: "connector", packageName: PACKAGE }));
  const title = [...container.querySelectorAll<HTMLElement>('[data-slot="settings-maintenance"] div')]
    .find((el) => el.children.length === 0 && el.textContent === "Update")!;
  const button = title.parentElement!.parentElement!.querySelector("button");
  // red-first-expect: the row Update has a button
  expect(button, "the row Update has a button").not.toBeNull();
  const answer = await updateExtensionPackageFormAction({
    packageName: PACKAGE, packageVersion: "0.5.0", ...(returnTo ? { returnTo } : {}),
  }).catch((error: Error) => error.message);
  const [call] = store.update.mock.calls;
  return {
    words: title.nextElementSibling!.textContent,
    live: !button!.disabled,
    refused: typeof answer === "object" && answer?.ok === false,
    calls: store.update.mock.calls.length,
    actor: call?.[2],
    place: (call?.[3] as { rowOwnership?: unknown } | undefined)?.rowOwnership,
  };
}

// The actor is the administrator with the own organization and no role, whatever row is updated.
const ACTOR = { actorType: "human", userId: "admin-1", source: "ui", orgId: ORG };
const updated = (place?: Place) => ({
  words: "Currently on version 0.4.2 — version 0.5.0 is available.",
  live: true, refused: false, calls: 1, actor: ACTOR, place: place && PLACES[place],
});
const refused = (reason: string) => ({
  words: `Version 0.5.0 is available. ${reason}`,
  live: false, refused: true, calls: 0, actor: undefined, place: undefined,
});
const ARCHIVED = refused("Activate the extension to update it.");
/** An install at the administrator's own place: beside the bundled row, or the first one. */
const INSTALLED = updated();

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  store.update.mockClear();
});

// `bundled workspace organization`: L is live, A archived, - not there.
const STATES: Record<string, ReturnType<typeof updated> | ReturnType<typeof refused>> = {
  "L L L": updated("workspace"), "L L A": updated("workspace"), "L L -": updated("workspace"),
  "A L L": updated("workspace"), "A L A": updated("workspace"), "A L -": updated("workspace"),
  "- L L": updated("workspace"), "- L A": updated("workspace"), "- L -": updated("workspace"),
  "L A L": updated("organization"), "L - L": updated("organization"), "A A L": updated("organization"),
  "A - L": updated("organization"), "- A L": updated("organization"), "- - L": updated("organization"),
  "L A A": INSTALLED, "L A -": INSTALLED, "L - A": INSTALLED, "L - -": INSTALLED,
  "A A A": ARCHIVED, "A A -": ARCHIVED, "A - A": ARCHIVED, "A - -": ARCHIVED,
  "- A A": ARCHIVED, "- A -": ARCHIVED, "- - A": ARCHIVED,
  "- - -": INSTALLED,
};

describe("the button and the action agree for every state (bundled, workspace, organization)", () => {
  const cases = Object.entries(STATES).flatMap(([state, expected]) =>
    ([["the settings", "settings"], ["the card", undefined]] as const).map(([from, returnTo]) => ({ state, from, returnTo, expected })));
  it("knows all of them", () => expect(Object.keys(STATES)).toHaveLength(3 ** 3));

  it.each(cases)("$state, from $from", async ({ state, returnTo, expected }) => {
    const status = state.split(" ");
    store.rows = (["bundled", "workspace", "organization"] as const).flatMap((place, i) =>
      status[i] === "-" ? [] : [row(place, status[i] === "L" ? "active" : "archived")]);
    expect(await outcome(returnTo)).toEqual(expected);
  });

  // A second version for other extensions (`isDefault: false`) is not the extension.
  it.each(Object.entries(STATES))("%s, and live second versions beside it change nothing", async (state, expected) => {
    const status = state.split(" ");
    const second = { ...row("organization", "active"), isDefault: false };
    store.rows = [
      { ...second, ...PLACES.bundled, id: "iext_second_platform" }, { ...second, id: "iext_second_organization" },
      ...(["bundled", "workspace", "organization"] as const).flatMap((place, i) =>
        status[i] === "-" ? [] : [row(place, status[i] === "L" ? "active" : "archived")]),
    ];
    expect(await outcome("settings")).toEqual(expected);
  });

  it.each([
    ["only another organization has it", [row("other", "active")], "Not installed in your current scope."],
    ["another organization has it and the own one is archived", [row("other", "active"), row("organization", "archived")], "Activate the extension to update it."],
    ["two live rows cannot be told apart", [row("workspace", "active"), { ...row("workspace", "active"), id: "iext_second" }],
      "More than one install matches your scope — contact an administrator."],
  ])("%s", async (_state, rows, reason) => {
    store.rows = rows;
    expect(await outcome("settings")).toEqual(refused(reason));
  });
});
