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
import { createHash } from "node:crypto";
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
const ARCHIVE = "test archive";
const MATCH = "sha512-" + createHash("sha512").update(ARCHIVE).digest("base64");
const CURRENT = createHash("sha512").update(ARCHIVE).digest("hex");
const OTHER_DIGEST = createHash("sha512").update("other").digest("hex");
const OTHER = "sha512-" + createHash("sha512").update("other").digest("base64");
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
  rawVersion = VERSION,
  canonical: object | null = null,
): Promise<ReactElement> {
  mocks.loadInstalledCardRows.mockResolvedValue({ active: [{ ...privateRow(kind), rawVersion, canonical }], archived: [] });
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
  mocks.readRows.mockReset();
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
  const query = vi.fn();
  beforeEach(() => {
    query.mockReset().mockImplementation((_sql: string, values: string[]) => {
      const [name, version, org] = values;
      if (name !== PACKAGE || version !== "0.0.0" || !["org", "second"].includes(org)) return { rows: [] };
      return { rows: [{ phase: "finalized", digest: CURRENT }] };
    });
    vi.stubGlobal("__cinatraInstallOpsPool", { query });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function record(kind: string, integrity: string | undefined, activeDigest: string | null = CURRENT) {
    return {
      packageName: PACKAGE, kind, status: "active", organizationId: "org",
      source: { type: "verdaccio", version: VERSION, integrity, ...(activeDigest === null ? {} : { activeDigest }) },
    };
  }

  async function live(kind: InstalledCardRow["kind"], rows: unknown[], version = VERSION) {
    mocks.readRows.mockResolvedValue(rows);
    render(await loadPage(kind, version));
    return !screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled;
  }

  // red-first-pin: enables an imported agent without a checksum
  it("enables an imported agent without a checksum", async () => {
    // The page reads an agent's install record from the card's canonical row.
    const imported = {
      id: "imported-agent-row", packageName: PACKAGE, kind: "agent", status: "active",
      organizationId: "org", version: VERSION, source: { type: "local" },
    };
    render(await loadPage("agent", VERSION, imported));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Publish on marketplace/ }).disabled).toBe(false);
    expect(mocks.resolveIntegrity).not.toHaveBeenCalled();
  });

  it.each(["artifact", "skill"] as const)("%s with matching bytes", async (kind) => {
    const matching = record(kind, MATCH);
    expect(await live(kind, [matching])).toBe(true);
    expect(mocks.resolveDestination).toHaveBeenCalledWith("private");
    expect(mocks.resolveIntegrity).toHaveBeenCalledWith({ packageName: PACKAGE, packageVersion: VERSION }, config);
  });

  // red-first-pin: artifact with different bytes
  // red-first-pin: skill with different bytes
  it.each(["artifact", "skill"] as const)("%s with different bytes", async (kind) => {
    const other = record(kind, OTHER);
    expect(await live(kind, [other])).toBe(false);
  });

  // red-first-pin: artifact with unfinished first install
  // red-first-pin: skill with unfinished first install
  it.each(["artifact", "skill"] as const)("%s with unfinished first install", async (kind) => {
    query.mockResolvedValue({ rows: [{ phase: "writing", digest: CURRENT }] });
    const matching = record(kind, MATCH);
    expect(await live(kind, [matching])).toBe(false);
  });

  // red-first-pin: artifact without an active digest while an older install is finalized
  // red-first-pin: skill without an active digest while an older install is finalized
  it.each(["artifact", "skill"] as const)("%s without an active digest while an older install is finalized", async (kind) => {
    // Default installs share 0.0.0: the finalized entry belongs to an older install
    // of the same archive, so the journal alone would accept it.
    query.mockResolvedValue({ rows: [{ phase: "finalized", digest: CURRENT }] });
    const pending = record(kind, MATCH, null);
    expect(await live(kind, [pending])).toBe(false);
  });

  // red-first-pin: artifact with missing checksum
  // red-first-pin: skill with missing checksum
  it.each(["artifact", "skill"] as const)("%s with missing checksum", async (kind) => {
    expect(await live(kind, [record(kind, undefined)])).toBe(false);
  });

  // red-first-pin: artifact with conflicting records
  // red-first-pin: skill with conflicting records
  it.each(["artifact", "skill"] as const)("%s with conflicting records", async (kind) => {
    const matching = record(kind, MATCH);
    const other = record(kind, OTHER);
    expect(await live(kind, [matching, { ...other, organizationId: "second" }])).toBe(false);
  });

  // red-first-pin: artifact with archived record
  // red-first-pin: skill with archived record
  it.each(["artifact", "skill"] as const)("%s with archived record", async (kind) => {
    const matching = record(kind, MATCH);
    expect(await live(kind, [{ ...matching, status: "archived" }])).toBe(false);
  });

  // red-first-pin: artifact with crashed update
  // red-first-pin: skill with crashed update
  it.each(["artifact", "skill"] as const)("%s with crashed update", async (kind) => {
    query.mockResolvedValue({ rows: [{ phase: "finalized", digest: "older" }] });
    expect(await live(kind, [record(kind, MATCH, CURRENT)])).toBe(false);
  });

  // red-first-pin: artifact with an active digest of other bytes
  // red-first-pin: skill with an active digest of other bytes
  it.each(["artifact", "skill"] as const)("%s with an active digest of other bytes", async (kind) => {
    query.mockResolvedValue({ rows: [{ phase: "finalized", digest: OTHER_DIGEST }] });
    expect(await live(kind, [record(kind, MATCH, OTHER_DIGEST)])).toBe(false);
  });

  it.each(["artifact", "skill"] as const)("%s with a finalized journal entry of the same digest", async (kind) => {
    expect(await live(kind, [record(kind, MATCH, CURRENT)])).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("version = $2"), [PACKAGE, "0.0.0", "org"]);
  });

  // red-first-pin: artifact with unreadable journal
  // red-first-pin: skill with unreadable journal
  it.each(["artifact", "skill"] as const)("%s with unreadable journal", async (kind) => {
    query.mockRejectedValue(new Error("offline"));
    const matching = record(kind, MATCH);
    expect(await live(kind, [matching])).toBe(false);
  });

  // red-first-pin: artifact with wrong scope
  // red-first-pin: skill with wrong scope
  it.each(["artifact", "skill"] as const)("%s with wrong scope", async (kind) => {
    const matching = record(kind, MATCH);
    mocks.resolveDestination.mockResolvedValue({ ...config, packageScope: "@other" });
    expect(await live(kind, [matching])).toBe(false);
  });

  // red-first-pin: artifact with invalid version
  // red-first-pin: skill with invalid version
  it.each(["artifact", "skill"] as const)("%s with invalid version", async (kind) => {
    // The record names the same text, so only the version rule can mute.
    const matching = record(kind, MATCH);
    matching.source.version = "=1.2.3";
    expect(await live(kind, [matching], "=1.2.3")).toBe(false);
  });

  // red-first-pin: mutes publish on a artifact version without a matching install record
  // red-first-pin: mutes publish on a skill version without a matching install record
  it.each(["artifact", "skill"] as const)("mutes publish on a %s version without a matching install record", async (kind) => {
    // Updated or removed between loading the row and the check.
    const moved = { ...record(kind, MATCH), source: { type: "verdaccio", version: "9.9.9", integrity: MATCH, activeDigest: CURRENT } };
    expect(await live(kind, [record("connector", undefined), moved])).toBe(false);
    cleanup();
    expect(await live(kind, [])).toBe(false);
  });

  // red-first-pin: mutes publish on a failed install store read
  it("mutes publish on a failed install store read", async () => {
    mocks.readRows.mockRejectedValueOnce(new Error("offline"));
    expect(await live("artifact", [record("artifact", MATCH)])).toBe(false);
  });

  // red-first-pin: mutes publish on a failed registry read
  it("mutes publish on a failed registry read", async () => {
    mocks.resolveIntegrity.mockRejectedValue(new Error("offline"));
    expect(await live("artifact", [record("artifact", MATCH)])).toBe(false);
  });

  // red-first-pin: mutes publish when the registry never answers
  it("mutes publish when the registry never answers", async () => {
    vi.useFakeTimers();
    try {
      mocks.resolveIntegrity.mockImplementation(() => {
        vi.advanceTimersByTime(8000);
        return new Promise(() => {});
      });
      expect(await live("skill", [record("skill", MATCH)])).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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
