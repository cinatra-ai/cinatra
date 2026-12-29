/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  loadInstalledCardRows: vi.fn(),
  readExtensionAccessPolicy: vi.fn(),
  connectorCatalogDefaultVisibility: vi.fn(),
  initialValue: vi.fn(),
}));

vi.mock("@cinatra-ai/extensions/screens/installed-rows", () => ({
  KIND_LABEL: { connector: "Connector", artifact: "Artifact" },
  loadInstalledCardRows: mocks.loadInstalledCardRows,
}));
vi.mock("next/link", () => ({
  default: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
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
  readMarketplaceVendorStatus: async () => null,
}));
vi.mock("@/lib/extension-update-read-model-store", () => ({
  readInstalledUpdateReadouts: async () => [],
}));
vi.mock("@/lib/connector-access-config-host", () => ({
  connectorCatalogDefaultVisibility: mocks.connectorCatalogDefaultVisibility,
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicy: mocks.readExtensionAccessPolicy,
}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  saveExtensionAccessPolicy: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({
  DEFAULT_EXTENSION_ACCESS_POLICY: {
    runListVisibility: ["workspace"],
    allowRunSharing: false,
  },
}));
vi.mock("@cinatra-ai/extensions/screens/extension-access-control", () => ({
  ExtensionAccessControl: ({ initialValue }: { initialValue: string[] }) => {
    mocks.initialValue(initialValue);
    return null;
  },
}));
vi.mock("../../../../../../packages/extensions/src/marketplace-submit-action", () => ({
  submitExtensionForReviewAction: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/actions", () => ({
  archiveExtensionPackageFormAction: vi.fn(),
  forceDeleteExtensionPackageFormAction: vi.fn(),
  reinstallLatestFormAction: vi.fn(),
  retryExtensionActivationFormAction: vi.fn(),
  rollBackExtensionToBundledFormAction: vi.fn(),
  restoreExtensionPackageFormAction: vi.fn(),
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
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => [],
}));
vi.mock("@cinatra-ai/extensions/dependency-closure", () => ({
  listArchiveClosureBlockers: () => [],
}));

import { ExtensionSettingsScreen } from "@cinatra-ai/extensions/screens/extension-settings-screen";

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function renderSettings(
  kind: "connector" | "artifact",
  scope: "admin" | "workspace" | "team" | "unknown" | null,
  stored: string[] | null = null,
  mode: "default" | "only" = "default",
) {
  const packageName = `@example/sample-${kind}`;
  const row = {
    kind,
    packageName,
    displayName: "Sample",
    vendor: null,
    rawVersion: "1.0.0",
    status: "active",
    requiredInProd: false,
    visibility: "private",
    canonical: {
      id: "sample-id",
      kind,
      packageName,
      status: "active",
      version: "1.0.0",
      source: { type: "local" },
      accessDeclaration: scope && { formatVersion: 1, mode, scope, source: "declared" },
    },
  };
  mocks.loadInstalledCardRows.mockResolvedValue({ active: [row], archived: [] });
  mocks.readExtensionAccessPolicy.mockResolvedValue(
    stored && { runListVisibility: stored, allowRunSharing: false },
  );
  render(await ExtensionSettingsScreen({ kind, packageName }));
}

describe("Permissions initial value", () => {
  it("shows a declared admin default without a stored rule", async () => {
    await renderSettings("connector", "admin");
    expect(mocks.initialValue).toHaveBeenCalledWith(["admin"]);
  });

  it("shows a declared workspace default without a stored rule", async () => {
    await renderSettings("connector", "workspace");
    expect(mocks.initialValue).toHaveBeenCalledWith(["workspace"]);
  });

  it("shows workspace for a declared team scope without a stored rule", async () => {
    await renderSettings("connector", "team");
    expect(mocks.initialValue).toHaveBeenCalledWith(["workspace"]);
  });

  it("uses the shipped admin tier without a declaration or stored rule", async () => {
    mocks.connectorCatalogDefaultVisibility.mockReturnValue("admin");
    await renderSettings("connector", null);
    expect(mocks.initialValue).toHaveBeenCalledWith(["admin"]);
    expect(mocks.connectorCatalogDefaultVisibility).toHaveBeenCalledWith("@example/sample-connector");
  });

  it("uses the shipped workspace tier without a declaration or stored rule", async () => {
    mocks.connectorCatalogDefaultVisibility.mockReturnValue("workspace");
    await renderSettings("connector", null);
    expect(mocks.initialValue).toHaveBeenCalledWith(["workspace"]);
    expect(mocks.connectorCatalogDefaultVisibility).toHaveBeenCalledWith("@example/sample-connector");
  });

  it("uses the stored rule without consulting the shipped tier when no declaration exists", async () => {
    await renderSettings("connector", null, ["team:one", "project:two"]);
    expect(mocks.initialValue).toHaveBeenCalledWith(["team:one", "project:two"]);
    expect(mocks.connectorCatalogDefaultVisibility).not.toHaveBeenCalled();
  });

  it("shows the stored selection over a declared default", async () => {
    await renderSettings("connector", "admin", ["workspace"]);
    expect(mocks.initialValue).toHaveBeenCalledWith(["workspace"]);
  });

  it("shows admin for an admin-only declaration despite an older workspace rule", async () => {
    await renderSettings("connector", "admin", ["workspace"], "only");
    expect(mocks.initialValue).toHaveBeenCalledWith(["admin"]);
  });

  it("keeps the stored selection for a workspace-only declaration", async () => {
    await renderSettings("connector", "workspace", ["team:one", "project:two"], "only");
    expect(mocks.initialValue).toHaveBeenCalledWith(["team:one", "project:two"]);
  });

  it("shows the stored selection for an unknown declared scope", async () => {
    await renderSettings("connector", "unknown", ["team:one", "project:two"]);
    expect(mocks.initialValue).toHaveBeenCalledWith(["team:one", "project:two"]);
  });

  it("shows the general default for an unknown declared scope without a stored rule", async () => {
    await renderSettings("connector", "unknown");
    expect(mocks.initialValue).toHaveBeenCalledWith(["workspace"]);
  });

  it("shows the stored selection for an artifact", async () => {
    await renderSettings("artifact", null, ["project:two"]);
    expect(mocks.initialValue).toHaveBeenCalledWith(["project:two"]);
  });

  it("keeps the workspace default for an artifact without a stored rule", async () => {
    await renderSettings("artifact", null);
    expect(mocks.initialValue).toHaveBeenCalledWith(["workspace"]);
  });
});
