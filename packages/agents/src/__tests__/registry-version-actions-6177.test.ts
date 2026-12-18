/**
 * cinatra#6177: a change to the registry (here the `latest` dist-tag) loads the
 * registry config as a WRITE, so it gets the credential that setup stored for
 * the registry address. A read of the registry keeps the read loader.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminSession: vi.fn(async () => undefined),
  loadVerdaccioConfigForServer: vi.fn(async (_options?: unknown) => ({
    registryUrl: "http://registry.test",
  })),
  loadVerdaccioConfigForReads: vi.fn(async () => ({ registryUrl: "http://registry.test" })),
  setRegistryDistTag: vi.fn(async () => undefined),
  getAgentPackage: vi.fn(),
}));

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: mocks.requireAdminSession }));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: mocks.loadVerdaccioConfigForServer,
  loadVerdaccioConfigForReads: mocks.loadVerdaccioConfigForReads,
}));
vi.mock("../verdaccio/client", () => ({ setRegistryDistTag: mocks.setRegistryDistTag }));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: mocks.getAgentPackage,
  InstanceNamespaceNotConfiguredError: class InstanceNamespaceNotConfiguredError extends Error {},
}));
vi.mock("../store", () => ({ diffSnapshots: vi.fn(() => "diff") }));

import { getRegistryVersionDiff, setRegistryLatestVersion } from "../registry-version-actions";

describe("registry version actions load the registry config for their kind (cinatra#6177)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("setRegistryLatestVersion loads the config as a write", async () => {
    const result = await setRegistryLatestVersion({ packageName: "@acme/x", version: "1.2.3" });
    expect(result).toEqual({ ok: true });
    expect(mocks.loadVerdaccioConfigForServer).toHaveBeenCalledTimes(1);
    expect(mocks.loadVerdaccioConfigForServer).toHaveBeenCalledWith({ write: true });
    expect(mocks.setRegistryDistTag).toHaveBeenCalledTimes(1);
  });

  it("getRegistryVersionDiff keeps the read loader and never asks for the write credential", async () => {
    mocks.getAgentPackage.mockResolvedValue({ payload: {} });
    const result = await getRegistryVersionDiff({
      packageName: "@acme/x",
      version: "1.2.3",
      orderedVersions: ["1.2.3", "1.2.2"],
    });
    expect(result).toEqual({ ok: true, diff: "diff" });
    expect(mocks.loadVerdaccioConfigForReads).toHaveBeenCalledTimes(1);
    expect(mocks.loadVerdaccioConfigForServer).not.toHaveBeenCalled();
  });
});
