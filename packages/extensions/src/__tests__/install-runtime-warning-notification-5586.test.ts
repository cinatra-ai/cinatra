// cinatra#5586 — the Marketplace install tells the person when the flow runtime
// has not loaded an agent the install brought in.
//
// The dependency batch reads the runtime's report for each agent it installed
// and returns one warning per agent the runtime could not mount. The install
// form action redirects on success, so a returned value never reaches the
// screen: each warning goes to the installing person's notifications (the bell
// and the notifications page) with the runtime's reason. The install stands, a
// refused install warns nothing, and a failed notification write never fails
// the install.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../handler-bootstrap", () => ({}));

const redirectMock = vi.fn();
vi.mock("next/navigation", () => ({
  redirect: (...a: unknown[]) => redirectMock(...a),
}));

vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: vi.fn(async () => null),
}));

const uninstallMock = vi.fn(async () => undefined);
vi.mock("../index", () => ({
  extensionRegistry: {
    install: vi.fn(),
    update: vi.fn(),
    uninstall: (...a: unknown[]) => uninstallMock(...(a as [])),
    archive: vi.fn(),
    restore: vi.fn(),
    forceDelete: vi.fn(),
  },
}));

vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock("../utils", () => ({
  deriveTypeId: vi.fn((k: string | null | undefined) => k ?? "agent"),
  resolveExtensionTypeId: vi.fn(async () => "connector"),
  resolveExtensionPackageForLifecycle: vi.fn(async () => ({
    typeId: "connector",
    resolvedVersion: "1.0.0",
  })),
}));

const SESSION = {
  user: { id: "admin-1", role: "admin" },
  session: { activeOrganizationId: "org-1" },
};
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => SESSION),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_owner" })),
  isPlatformAdmin: (s: { user?: { role?: string | null } | null } | null | undefined) =>
    String(s?.user?.role ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean)
      .includes("admin"),
}));

const installBatchMock = vi.fn(async (): Promise<Record<string, unknown>> => ({
  rootPackage: "@example-org/demo-pack",
  rootVersion: "1.0.0",
  installed: [],
  alreadyInstalled: [],
  batchId: null,
}));
vi.mock("@/lib/extension-install-batch", () => ({
  installExtensionWithDependencies: (...a: unknown[]) => installBatchMock(...(a as [])),
}));

vi.mock("@cinatra-ai/agents/install-target-authz", () => ({
  readActorRolesForInstall: vi.fn(() => ({
    principalId: "admin-1",
    organizationId: "org-1",
    platformRole: "platform_admin",
    orgRole: "org_owner",
  })),
  assertTargetBelongsToActiveOrg: vi.fn(async () => ({})),
  assertCanInstallAtTarget: vi.fn(async () => undefined),
}));

const CONNECTOR_ROW = {
  id: "iext_abc123",
  kind: "connector",
  status: "active",
  packageName: "@example-org/demo-pack",
  organizationId: "org-1",
  ownerLevel: "organization",
  ownerId: "org-1",
};
const AGENT_ROW = { ...CONNECTOR_ROW, kind: "agent" };
const readRowMock = vi.fn(async () => null as typeof CONNECTOR_ROW | null);
const readRowsByNameMock = vi.fn(async () => [AGENT_ROW] as Array<typeof CONNECTOR_ROW>);
vi.mock("../canonical-store", () => ({
  readInstalledExtensionByIdentity: (...a: unknown[]) => readRowMock(...(a as [])),
  readInstalledExtensionsByPackageName: (...a: unknown[]) =>
    readRowsByNameMock(...(a as [])),
}));

vi.mock("../install-access-contract", () => ({
  setExtensionInstallAccess: vi.fn(async () => undefined),
}));

const createNotificationMock = vi.fn(async (_input: Record<string, unknown>) => undefined);
vi.mock("@/lib/notifications", () => ({
  createNotification: (input: Record<string, unknown>) => createNotificationMock(input),
}));

const WARNING =
  "The agent is installed, but the flow runtime has not loaded it (the runtime refused to mount example-org/demo-agent: missing tool), so it may not run until the runtime reloads or restarts.";
const INPUT = { packageName: "@example-org/demo-pack", packageVersion: "1.0.0" };

async function runAction(input: Record<string, unknown>) {
  const { installExtensionPackageFormAction } = await import("../actions");
  return installExtensionPackageFormAction(
    input as Parameters<typeof installExtensionPackageFormAction>[0],
  );
}

function batchWith(warnings?: string[]) {
  return {
    rootPackage: "@example-org/demo-pack",
    rootVersion: "1.0.0",
    installed: [],
    alreadyInstalled: [],
    batchId: null,
    ...(warnings ? { warnings } : {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  readRowMock.mockResolvedValue(null);
  readRowsByNameMock.mockResolvedValue([AGENT_ROW]);
  installBatchMock.mockResolvedValue(batchWith());
  createNotificationMock.mockResolvedValue(undefined);
  uninstallMock.mockResolvedValue(undefined);
});

describe("cinatra#5586 — a runtime warning from the install batch reaches the person", () => {
  it("an install with no target sends each warning as a warning notification, then redirects", async () => {
    installBatchMock.mockResolvedValue(batchWith([WARNING]));

    await runAction(INPUT);

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    expect(createNotificationMock.mock.calls[0]?.[0]).toMatchObject({
      kind: "warning",
      body: WARNING,
      href: "/configuration/extensions",
    });
    expect(String(createNotificationMock.mock.calls[0]?.[0]?.title)).toContain(
      "@example-org/demo-pack",
    );
    expect(redirectMock).toHaveBeenCalledWith("/configuration/extensions");
  });

  it("an install at a team target sends the warnings too", async () => {
    // The access branch reads the fresh row after the install to write access.
    readRowMock.mockResolvedValueOnce(null).mockResolvedValue(CONNECTOR_ROW);
    installBatchMock.mockResolvedValue(batchWith([WARNING, `${WARNING} (second)`]));

    await runAction({
      ...INPUT,
      accessTarget: { level: "team", id: "11111111-2222-4333-8444-555555555555" },
    });

    expect(createNotificationMock.mock.calls.map((c) => c[0]?.body)).toEqual([
      WARNING,
      `${WARNING} (second)`,
    ]);
    expect(redirectMock).toHaveBeenCalledWith("/configuration/extensions");
  });

  // This case passes before cinatra#5586 too (no warning was ever sent), so it
  // is declared for the red-first check.
  // red-first-pin: an install whose agents are all loaded sends no notification
  it("an install whose agents are all loaded sends no notification", async () => {
    await runAction(INPUT);

    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(redirectMock).toHaveBeenCalledWith("/configuration/extensions");
  });

  // This case passes before cinatra#5586 too (no warning was ever sent), so it
  // is declared for the red-first check.
  // red-first-pin: a refused install (rolled back) sends no warning
  it("a refused install (rolled back) sends no warning", async () => {
    // No target and an access-target kind: the action refuses and rolls back.
    readRowsByNameMock.mockResolvedValue([CONNECTOR_ROW]);
    installBatchMock.mockResolvedValue(batchWith([WARNING]));

    const result = await runAction(INPUT);

    expect(result).toMatchObject({ ok: false });
    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it("a failed notification write never fails the install", async () => {
    installBatchMock.mockResolvedValue(batchWith([WARNING]));
    createNotificationMock.mockRejectedValue(new Error("notifications store down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await runAction(INPUT);

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith("/configuration/extensions");
    warn.mockRestore();
  });
});
