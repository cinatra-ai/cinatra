/**
 * @vitest-environment jsdom
 *
 * cinatra#6601: the Publish on marketplace button of an extension's Settings
 * page sends the version to the marketplace for review. It creates a pending
 * submission through `submitExtensionForReviewAction` and no longer runs the
 * direct public promotion (`promoteExtensionToPublicAction`), so nothing on
 * this instance publishes to the public registry or marks the extension public
 * before a reviewer approves the submission.
 *
 * The real settings loader (`ExtensionSettingsScreen`) is rendered over a
 * private extension row on a registered vendor instance.
 * Only the data seams and the two server actions are stubbed.
 */
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  readRows: vi.fn(),
  resolveIntegrity: vi.fn(),
  resolveDestination: vi.fn(),
  loadInstalledCardRows: vi.fn(),
  readMarketplaceVendorStatus: vi.fn(),
  submitExtensionForReviewAction: vi.fn(),
  promoteExtensionToPublicAction: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT ${path}`);
  }),
}));

vi.mock("@cinatra-ai/extensions/screens/installed-rows", () => ({
  KIND_LABEL: {
    agent: "Agent",
    connector: "Connector",
    skill: "Skill",
    artifact: "Artifact",
    workflow: "Workflow",
  },
  settingsHrefFor: (kind: string, packageName: string) =>
    `/configuration/extensions/settings/${kind}/${packageName}`,
  loadInstalledCardRows: (...args: unknown[]) => mocks.loadInstalledCardRows(...args),
}));
vi.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <span data-href={typeof href === "string" ? href : "#"}>{children}</span>
  ),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (path: string) => mocks.redirect(path),
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({
    user: { id: "admin-1", role: "admin" },
    session: { activeOrganizationId: null },
  }),
  isPlatformAdmin: () => true,
  buildCanDoOptsFromSession: async () => ({ orgRole: null }),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readOrgsWithTeamsForUserActiveOnly: async () => [],
  readProjectsForUser: async () => [],
}));
vi.mock("@/app/configuration/environment/marketplace-publish-actions", () => ({
  readMarketplaceVendorStatus: () => mocks.readMarketplaceVendorStatus(),
}));
vi.mock("@/lib/extension-update-read-model-store", () => ({
  readInstalledUpdateReadouts: async () => [],
}));
vi.mock("@/components/execution/agent-execution-config-section", () => ({
  AgentExecutionConfigSection: () => null,
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicy: async () => null,
}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  saveExtensionAccessPolicy: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({
  DEFAULT_EXTENSION_ACCESS_POLICY: {
    runListVisibility: ["workspace_all"],
    runDataVisibility: ["workspace_all"],
    runExecuteVisibility: ["workspace_all"],
    allowRunSharing: false,
  },
}));
vi.mock("@cinatra-ai/extensions/screens/extension-access-control", () => ({
  ExtensionAccessControl: () => null,
}));
// The loader imports both modules by their path inside the package, so they are
// replaced by that path.
vi.mock("../../../../../../packages/extensions/src/actions", () => ({
  archiveExtensionPackageFormAction: vi.fn(),
  forceDeleteExtensionPackageFormAction: vi.fn(),
  promoteExtensionToPublicAction: (...args: unknown[]) =>
    mocks.promoteExtensionToPublicAction(...args),
  reinstallLatestFormAction: vi.fn(),
  retryExtensionActivationFormAction: vi.fn(),
  rollBackExtensionToBundledFormAction: vi.fn(),
  restoreExtensionPackageFormAction: vi.fn(),
}));
vi.mock("../../../../../../packages/extensions/src/marketplace-submit-action", () => ({
  submitExtensionForReviewAction: (...args: unknown[]) =>
    mocks.submitExtensionForReviewAction(...args),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-target-resolver", () => {
  const allowed = (op: string) => ({ op, allowed: true, code: "ok", reason: null });
  return {
    describeLifecycleCapabilities: async (packageName: string) => ({
      resolution: { ok: false, code: "no_addressable_row", packageName, scope: "platform" },
      lockedRow: null,
      byOp: {
        archive: allowed("archive"),
        activate: allowed("activate"),
        uninstall: allowed("uninstall"),
        force_delete: allowed("force_delete"),
      },
    }),
    lifecycleRowSelectorFor: () => null,
  };
});
vi.mock("../../../../../../packages/extensions/src/destination-resolver", () => ({
  PublishDestinationNotConfiguredError: class extends Error {},
  resolvePublishDestination: mocks.resolveDestination,
}));
vi.mock("@/lib/deployment-registry-config", () => ({
  DeploymentRegistryConfigNotConfiguredError: class extends Error {},
}));
vi.mock("@cinatra-ai/registries", async (importOriginal) => ({
  ...await importOriginal<typeof import("@cinatra-ai/registries")>(),
  CATALOG_PACKUMENT_TIMEOUT_MS: 8000,
  resolveExtensionDistIntegrity: mocks.resolveIntegrity,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: mocks.readRows,
  listInstalledExtensions: async () => [],
}));
vi.mock("@cinatra-ai/extensions/dependency-closure", () => ({
  listArchiveClosureBlockers: () => [],
}));

import { ExtensionSettingsScreen } from "@cinatra-ai/extensions/screens/extension-settings-screen";
import type { InstalledCardRow } from "@cinatra-ai/extensions/screens/installed-rows";

const PACKAGE = "@acme/research-assistant-agent";
const DISPLAY_NAME = "Research Assistant";
const VERSION = "1.2.3";
const MATCH = "sha512-matching";
const OTHER = "sha512-other";
const config = { packageScope: "@acme", registryUrl: "https://private.example.test" };
const SUBMISSIONS_PATH = "/configuration/marketplace/submissions";

function privateRow(kind: InstalledCardRow["kind"]): InstalledCardRow {
  return {
    kind,
    packageName: PACKAGE,
    displayName: DISPLAY_NAME,
    description: null,
    versionLabel: `v${VERSION}`,
    rawVersion: VERSION,
    vendor: "Acme",
    canonical: null,
    status: "active",
    requiredInProd: false,
    settingsHref: `/configuration/extensions/settings/${kind}/${PACKAGE}`,
    visibility: "private",
  } as InstalledCardRow;
}

async function loadPage(
  kind: InstalledCardRow["kind"] = "agent",
  ownScope: string | null = "@acme",
  rawVersion = VERSION,
): Promise<ReactElement> {
  mocks.loadInstalledCardRows.mockResolvedValue({ active: [{ ...privateRow(kind), rawVersion }], archived: [], ownScope });
  mocks.readMarketplaceVendorStatus.mockResolvedValue({ state: "approved" });
  return ExtensionSettingsScreen({ kind, packageName: PACKAGE });
}

/** The bound publish server action the loader hands to the view. */
function publishActionOf(node: unknown): () => Promise<unknown> {
  const seen = new Set<unknown>();
  const walk = (value: unknown): (() => Promise<void>) | null => {
    if (!value || typeof value !== "object" || seen.has(value)) return null;
    seen.add(value);
    const props = (value as { props?: Record<string, unknown> }).props;
    const actions = props?.actions as { publish?: () => Promise<void> } | undefined;
    if (actions && typeof actions.publish === "function") return actions.publish;
    if (props && "children" in props) {
      const children = Array.isArray(props.children) ? props.children : [props.children];
      for (const child of children) {
        const found = walk(child);
        if (found) return found;
      }
    }
    return null;
  };
  const publish = walk(node);
  expect(publish, "the loader binds no publish action").toBeTypeOf("function");
  return publish!;
}

beforeEach(() => {
  mocks.resolveDestination.mockReset().mockResolvedValue(config);
  mocks.resolveIntegrity.mockReset().mockResolvedValue({ integrity: MATCH });
  mocks.readRows.mockReset().mockResolvedValue([
    { source: { type: "verdaccio", version: VERSION, integrity: MATCH } },
  ]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mocks.loadInstalledCardRows.mockReset();
  mocks.readMarketplaceVendorStatus.mockReset();
  mocks.submitExtensionForReviewAction.mockReset();
  mocks.promoteExtensionToPublicAction.mockReset();
  mocks.redirect.mockClear();
});

describe("Publish on marketplace goes through review (cinatra#6601)", () => {
  const registry = { type: "verdaccio", version: VERSION, integrity: MATCH };
  const matching = { kind: "agent", version: "0.0.1", source: registry };
  const local = (kind: string, integrity?: string) => ({
    kind, version: VERSION, source: { type: "local", integrity },
  });
  const other = local("agent", OTHER);
  const bundled = { version: "0.0.1", source: { type: "bundled", version: VERSION } };

  it.each([
    ["matching registry install", "agent", [matching], true],
    ["replaced registry copy", "agent", [{ source: { ...registry, integrity: OTHER } }], false],
    ["different artifact upload", "artifact", [local("artifact", OTHER)], false],
    ["identical artifact upload", "artifact", [local("artifact", MATCH)], true],
    ["different skill upload", "skill", [local("skill", OTHER)], false],
    ["identical skill upload", "skill", [local("skill", MATCH)], true],
    ["different git contents", "agent", [{ version: VERSION, source: { type: "git", integrity: OTHER } }], false],
    ["dev install", "artifact", [local("artifact")], false],
    ["imported agent", "agent", [local("agent")], false],
    ["missing install", "agent", [], false],
    ["bundled install", "agent", [bundled], false],
    ["placeholder", "agent", [{ source: { ...registry, integrity: "dispatcher-install" } }], false],
    ["conflicting install", "agent", [matching, { ...other, organizationId: "other", status: "archived" }], false],
    ["different version", "agent", [matching, { ...other, version: "2.0.0" }], true],
    ["bundled conflict", "agent", [matching, bundled], false],
    ["store failure", "agent", null, false],
  ] as const)("%s (%s)", async (_case, kind, rows, accepted) => {
    if (rows) mocks.readRows.mockResolvedValue(rows);
    else mocks.readRows.mockRejectedValue(new Error("store unavailable"));
    render(await loadPage(kind));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(!accepted);
    if (!accepted) {
      expect(mocks.resolveDestination).toHaveBeenCalledWith("private");
      expect(mocks.resolveIntegrity).toHaveBeenCalledWith({ packageName: PACKAGE, packageVersion: VERSION }, config);
      expect(mocks.readRows).toHaveBeenCalledWith(PACKAGE);
    }
  });

  it.each([
    ["connector", VERSION],
    ["agent", "latest"],
    ["agent", "=1.2.3"],
  ] as const)("mutes %s at %s before registry resolution", async (kind, version) => {
    render(await loadPage(kind, "@acme", version));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(true);
    expect(mocks.resolveDestination).not.toHaveBeenCalled();
  });

  it("mutes publish when the registry read fails", async () => {
    mocks.resolveIntegrity.mockRejectedValue(new Error("offline"));
    render(await loadPage());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(true);
  });

  it("mutes publish at the catalog timeout when the registry hangs", async () => {
    vi.useFakeTimers();
    try {
      mocks.resolveIntegrity.mockReturnValue(new Promise(() => {}));
      const page = loadPage();
      await vi.waitFor(() => expect(mocks.resolveIntegrity).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(8000);
      render(await page);
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // red-first-expect: expected true to be false
  it.each(["artifact", "skill"] as const)("submits a private own %s and opens submissions", async (kind) => {
    mocks.submitExtensionForReviewAction.mockResolvedValue({ ok: true, status: "pending" });
    const page = await loadPage(kind);
    render(page);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ });
    expect(button.disabled).toBe(false);

    await expect(publishActionOf(page)()).rejects.toThrow(`NEXT_REDIRECT ${SUBMISSIONS_PATH}`);
    expect(mocks.submitExtensionForReviewAction).toHaveBeenCalledTimes(1);
    expect(mocks.submitExtensionForReviewAction).toHaveBeenCalledWith({
      packageName: PACKAGE,
      packageVersion: VERSION,
    });
    expect(mocks.redirect).toHaveBeenCalledWith(SUBMISSIONS_PATH);
  });

  // red-first-expect: expected false to be true
  it("mutes a private agent whose scope only shares the instance prefix", async () => {
    render(await loadPage("agent", "@ac"));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(true);
  });

  it.each(["artifact", "skill"] as const)("mutes another vendor's %s", async (kind) => {
    render(await loadPage(kind, "@other"));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(true);
  });

  it("pending: creates a pending submission of the installed version and opens My extension submissions", async () => {
    mocks.submitExtensionForReviewAction.mockResolvedValue({
      ok: true,
      submissionId: "sub-1",
      status: "pending",
      targetFinalIdentity: `${PACKAGE}@1.2.3`,
      idempotentReplay: false,
    });
    const publish = publishActionOf(await loadPage());

    await expect(publish()).rejects.toThrow(`NEXT_REDIRECT ${SUBMISSIONS_PATH}`);

    expect(mocks.submitExtensionForReviewAction).toHaveBeenCalledTimes(1);
    expect(mocks.submitExtensionForReviewAction).toHaveBeenCalledWith({
      packageName: PACKAGE,
      packageVersion: "1.2.3",
    });
    // No direct public publish, and so no public visibility before approval.
    expect(mocks.promoteExtensionToPublicAction).not.toHaveBeenCalled();
    expect(mocks.redirect).toHaveBeenCalledWith(SUBMISSIONS_PATH);
  });

  it("a refused submission returns an error without redirecting or publishing directly", async () => {
    mocks.submitExtensionForReviewAction.mockResolvedValue({ ok: false, code: "credentials-missing" });
    const publish = publishActionOf(await loadPage());

    await expect(publish()).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("credentials-missing"),
    });

    expect(mocks.submitExtensionForReviewAction).toHaveBeenCalledTimes(1);
    expect(mocks.promoteExtensionToPublicAction).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("the confirm says the extension goes to review; title and buttons stay", async () => {
    render(await loadPage());
    fireEvent.click(screen.getByRole("button", { name: "Publish on marketplace" }));

    const dialog = await screen.findByRole("dialog");
    expect(screen.getByText("Publish on the marketplace?")).toBeTruthy();
    const body = dialog.querySelector('[data-slot="dialog-description"]') ?? dialog;
    expect(body.textContent?.replace(/\s+/g, " ").trim()).toContain(
      "Sends Research Assistant to the marketplace for review. After a reviewer approves it, " +
        "anyone can install it, and it cannot be demoted back to private. " +
        "You can follow the review on My extension submissions.",
    );
    expect(dialog.textContent).not.toContain("one-way");
    expect(dialog.querySelector("strong")?.textContent).toBe(DISPLAY_NAME);
    const buttons = [...dialog.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(buttons).toContain("Cancel");
    expect(buttons).toContain("Publish on marketplace");
  });
});
