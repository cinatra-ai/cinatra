// System-extension removal protection at the user-facing server-action layer
// (cinatra#1036).
//
// The action layer is the clean FRONT DOOR: a delete-intent action refuses a
// host-declared system extension up front, before any registry round-trip, with
// the stable typed error — while UPDATE and REINSTALL stay fully functional
// (reinstall re-lays a system extension down IN PLACE via update, never
// uninstall, so it is never stranded). The dispatcher primitive is the
// membership backstop (proven in registry.test.ts); here we pin the action
// contract against a fully mocked registry.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";

vi.mock("server-only", () => ({}));
// actions.ts does a side-effect `import "./handler-bootstrap"` (pulls heavy,
// unresolvable-in-vitest handler barrels). Stub it — the registry is mocked.
vi.mock("../handler-bootstrap", () => ({}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: vi.fn(async () => null),
  comparePluginVersions: vi.fn(() => "current"),
  listAgentPackages: vi.fn(async () => []),
  ensureConfig: vi.fn((cfg: unknown) => cfg),
}));

// The registry primitive is fully mocked so each test asserts EXACTLY which
// primitive was (or was not) dispatched. `vi.hoisted` so the object exists when
// the hoisted `vi.mock` factory runs.
const registry = vi.hoisted(() => ({
  install: vi.fn(async () => {}),
  update: vi.fn(async () => {}),
  uninstall: vi.fn(async () => {}),
  archive: vi.fn(async () => {}),
  restore: vi.fn(async () => {}),
  forceDelete: vi.fn(async () => ({ danglingReferences: {} })),
}));
vi.mock("../index", () => ({ extensionRegistry: registry }));
vi.mock("@cinatra-ai/agents", () => ({
  withInstallLock: async (_packageName: string, fn: () => Promise<unknown>) => fn(),
}));

// #1039 Option B (update-time): updateExtensionPackage routes through the
// planner/batch on the dev/non-gatekept path (the `@/lib/gatekept-install`
// stub reports isGatekeptInstallEnabled()===false here). Mock the batch entry
// so this suite asserts the update is PERMITTED (routes through) without pulling
// the real batch's heavy module graph.
const installBatchMock = vi.hoisted(() =>
  vi.fn(async () => ({
    rootPackage: "",
    rootVersion: "",
    installed: [],
    updated: [],
    alreadyInstalled: [],
    batchId: null,
  })),
);
vi.mock("@/lib/extension-install-batch", () => ({
  installExtensionWithDependencies: installBatchMock,
}));

// Deterministic lifecycle resolvers (no marketplace round-trip).
vi.mock("../utils", () => ({
  deriveTypeId: vi.fn(() => "connector"),
  resolveExtensionTypeId: vi.fn(async () => "connector"),
  resolveExtensionPackageForLifecycle: vi.fn(async () => ({
    resolvedVersion: "0.1.7",
    typeId: "connector",
  })),
}));

// Always an authenticated admin.
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" }, session: {} })),
}));

// Keep the REAL system-extension inventory (real host-membership check against
// the root package.json) but mock its DB-side imports so the module graph stays
// light in vitest. `readSystemExtensions`/`isSystemExtension`/
// `assertCanRemoveExtension` are self-contained (fs read + frozen set) and are
// unaffected by these mocks.
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => []),
}));
vi.mock("../lifecycle-primitive", () => ({
  transitionExtensionLifecycle: vi.fn(async () => null),
}));
vi.mock("../required-in-prod", () => ({
  readRequiredInProdPackages: vi.fn(() => []),
}));

import {
  uninstallExtensionPackage,
  archiveExtensionPackage,
  forceDeleteExtensionPackage,
  updateExtensionPackage,
  reinstallLatestExtensionPackage,
} from "../actions";

const SYSTEM_PKG = "@cinatra-ai/nango-connector"; // real member of cinatra.systemExtensions
const NORMAL_PKG = "@acme/not-a-system-ext";
const MSG = "System extension — can be updated but not deleted.";
const actor: Actor = { actorType: "human", userId: "admin-1", source: "ui" };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("delete-intent actions refuse a system extension (front door)", () => {
  it("uninstallExtensionPackage returns the exact refusal and never touches the registry", async () => {
    const res = await uninstallExtensionPackage(SYSTEM_PKG, "0.1.7", actor);
    // cinatra#1061: the operator `error` message is unchanged; the core action
    // now ALSO classifies the refusal into `failure` so the form action can
    // RETURN a structured value the production client renders (a system
    // extension → reason "system").
    // cinatra#2416: plus `errorCode` — the guard's own STABLE code, captured
    // where the thrown error object still exists. Operator-side only; the
    // user-facing `failure` contract is unchanged.
    expect(res).toEqual({
      success: false,
      error: MSG,
      errorCode: "SYSTEM_EXTENSION_PROTECTED",
      failure: { ok: false, reason: "system" },
    });
    expect(registry.uninstall).not.toHaveBeenCalled();
  });

  it("archiveExtensionPackage returns the exact refusal and never touches the registry", async () => {
    const res = await archiveExtensionPackage(SYSTEM_PKG, "0.1.7", actor);
    expect(res).toEqual({
      success: false,
      error: MSG,
      errorCode: "SYSTEM_EXTENSION_PROTECTED",
      failure: { ok: false, reason: "system" },
    });
    expect(registry.archive).not.toHaveBeenCalled();
  });

  it("forceDeleteExtensionPackage returns the exact refusal and never touches the registry", async () => {
    const res = await forceDeleteExtensionPackage(SYSTEM_PKG, "0.1.7", actor, "cleanup");
    expect(res).toEqual({ success: false, error: MSG });
    expect(registry.forceDelete).not.toHaveBeenCalled();
  });

  it("does NOT block a non-system extension (normal uninstall proceeds)", async () => {
    const res = await uninstallExtensionPackage(NORMAL_PKG, "1.0.0", actor);
    expect(res).toEqual({ success: true });
    expect(registry.uninstall).toHaveBeenCalledTimes(1);
  });
});

describe("update / reinstall stay functional for a system extension", () => {
  it("updateExtensionPackage upgrades a system extension in place — permitted, routed through the batch (#1039 dev path)", async () => {
    const res = await updateExtensionPackage(SYSTEM_PKG, "0.1.7", actor);
    expect(res.success).toBe(true);
    // Update is NOT blocked for a system extension; on the dev path it now
    // routes through the planner/batch as a committed in-place root update
    // (rootAction:'update'), never an uninstall.
    expect(installBatchMock).toHaveBeenCalledWith({
      packageName: SYSTEM_PKG,
      version: "0.1.7",
      actor,
      rootAction: "update",
    });
    expect(registry.uninstall).not.toHaveBeenCalled();
  });

  it("an update plans its dependencies for the owner of the default row, also with an archived version beside it", async () => {
    const { readInstalledExtensionsByPackageName } = await import("../canonical-store");
    const row = { packageName: NORMAL_PKG, organizationId: null, ownerId: "__platform__", kind: "agent", source: { type: "verdaccio" } };
    vi.mocked(readInstalledExtensionsByPackageName).mockResolvedValueOnce([
      { ...row, id: "default", ownerLevel: "workspace", version: "0.1.0", status: "active", isDefault: true },
      { ...row, id: "beside", ownerLevel: "platform", version: "0.1.5", status: "archived", isDefault: false },
    ] as never);
    await updateExtensionPackage(NORMAL_PKG, "0.1.7", { ...actor, orgId: null } as never);
    expect(installBatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ rootAction: "update", rowOwnership: expect.objectContaining({ ownerLevel: "workspace" }) }),
    );
  });

  it("reinstallLatestExtensionPackage re-lays a system extension down via update — NEVER uninstall/install", async () => {
    const res = await reinstallLatestExtensionPackage(SYSTEM_PKG, actor);
    expect(res).toEqual({ success: true });
    expect(registry.update).toHaveBeenCalledTimes(1);
    expect(registry.uninstall).not.toHaveBeenCalled();
    expect(registry.install).not.toHaveBeenCalled();
  });

  it("a FAILED system reinstall leaves it live — the uninstall phase is never attempted (no stranding)", async () => {
    registry.update.mockRejectedValueOnce(new Error("registry unreachable"));
    const res = await reinstallLatestExtensionPackage(SYSTEM_PKG, actor);
    expect(res.success).toBe(false);
    expect(registry.uninstall).not.toHaveBeenCalled();
    expect(registry.install).not.toHaveBeenCalled();
  });

  it("reinstall at a version that stands beside the default one is refused before the uninstall", async () => {
    const { readInstalledExtensionsByPackageName } = await import("../canonical-store");
    // The owner as the store writes it; the person who reinstalls has no organization.
    const owner = { packageName: NORMAL_PKG, organizationId: null, ownerLevel: "platform", ownerId: "__platform__", kind: "connector", status: "active" };
    vi.mocked(readInstalledExtensionsByPackageName).mockResolvedValue([
      { ...owner, id: "default", version: "0.1.0", isDefault: true },
      { ...owner, id: "beside", version: "0.1.7", isDefault: false },
    ] as never);
    const res = await reinstallLatestExtensionPackage(NORMAL_PKG, actor);
    vi.mocked(readInstalledExtensionsByPackageName).mockResolvedValue([]);
    expect(registry.uninstall).not.toHaveBeenCalled();
    expect(registry.install).not.toHaveBeenCalled();
    expect(res).toEqual({ success: false, error: expect.stringContaining("0.1.7 is already installed beside it") });
  });

  it("reinstall of a NON-system extension keeps the uninstall-then-install path", async () => {
    const res = await reinstallLatestExtensionPackage(NORMAL_PKG, actor);
    expect(res).toEqual({ success: true });
    expect(registry.uninstall).toHaveBeenCalledTimes(1);
    expect(registry.install).toHaveBeenCalledTimes(1);
    expect(registry.update).not.toHaveBeenCalled();
  });
});
