// extensions_uninstall and extensions_force_delete must trigger WayFlow reload
// and disk cleanup after the template is deleted (a force delete that finds no
// template does neither). The agent extension handler's
// `uninstall(ref, actor)` is the single point that does this;
// extensions_force_delete reaches it via extensionRegistry.forceDelete which
// calls handler.uninstall.

import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  rmDirForRolledBackInstall: vi.fn(),
  triggerReloadAfterRollback: vi.fn(),
  readAgentTemplateByPackageName: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  deleteAgentSkillsForSlugs: vi.fn(),
  cleanupForAgent: vi.fn(),
  deleteAssignedSkillsForAgentPackage: vi.fn(async () => ({ removed: [] })),
  deleteAssignedContextForAgentPackage: vi.fn(async () => ({ removed: [] })),
}));

vi.mock("../extension-handler-rollback", () => ({
  rmDirForRolledBackInstall: mocks.rmDirForRolledBackInstall,
  triggerReloadAfterRollback: mocks.triggerReloadAfterRollback,
}));
vi.mock("@cinatra-ai/skills", () => ({
  upsertSkill: vi.fn(),
  deleteAgentSkillsForSlugs: mocks.deleteAgentSkillsForSlugs,
  parseFrontmatter: vi.fn(),
  enqueueInlineForAgent: vi.fn(),
  cleanupForAgent: mocks.cleanupForAgent,
}));
vi.mock("@cinatra-ai/agents", () => ({
  installAgentPackageWithDependencies: vi.fn(),
  extractAgentPackage: vi.fn(),
  cleanupExtractedAgentPackage: vi.fn(),
  deleteAgentTemplate: mocks.deleteAgentTemplate,
  readAgentTemplateByPackageName: mocks.readAgentTemplateByPackageName,
  updateAgentTemplate: vi.fn(),
}));
vi.mock("@cinatra-ai/registries", () => {
  class PluginDependencyCycleError extends Error {}
  class InstanceNamespaceNotConfiguredError extends Error {}
  return { PluginDependencyCycleError, InstanceNamespaceNotConfiguredError };
});
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(),
}));
// cinatra#2350 (S5): uninstall now sweeps the agent's direct skill assignments
// before anything else. Double the store so this suite stays DB-free.
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  deleteAssignedSkillsForAgentPackage: mocks.deleteAssignedSkillsForAgentPackage,
}));
vi.mock("@/lib/agent-assigned-context-store", () => ({
  deleteAssignedContextForAgentPackage: mocks.deleteAssignedContextForAgentPackage,
}));

import { createAgentExtensionHandler } from "../extension-handler";

const mockActor = {
  userId: "user-1",
  organizationId: "org-1",
  source: "ui" as const,
  actorType: "human" as const,
};
const mockRef = {
  registryUrl: "https://registry.example.com",
  packageName: "@cinatra/test-agent",
  version: "1.0.0",
};

describe("agent extension handler — uninstall reload + disk cleanup", () => {
  beforeEach(() => {
    mocks.rmDirForRolledBackInstall.mockReset();
    mocks.triggerReloadAfterRollback.mockReset();
    mocks.readAgentTemplateByPackageName.mockReset();
    mocks.deleteAgentTemplate.mockReset();
    mocks.deleteAgentSkillsForSlugs.mockReset();
    mocks.cleanupForAgent.mockReset();
    mocks.deleteAssignedSkillsForAgentPackage.mockReset();
    mocks.deleteAssignedSkillsForAgentPackage.mockResolvedValue({ removed: [] });
    mocks.deleteAssignedContextForAgentPackage.mockClear();
  });

  it("uninstall deletes the template with its records and the folder, and reloads", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce({ id: "tpl-1" });
    mocks.deleteAgentTemplate.mockResolvedValueOnce(true);
    mocks.deleteAgentSkillsForSlugs.mockResolvedValueOnce(undefined);
    mocks.cleanupForAgent.mockResolvedValueOnce(undefined);
    mocks.rmDirForRolledBackInstall.mockResolvedValueOnce(undefined);
    mocks.triggerReloadAfterRollback.mockResolvedValueOnce(undefined);

    const handler = createAgentExtensionHandler();
    await handler.uninstall(mockRef, mockActor);

    expect(mocks.deleteAgentTemplate).toHaveBeenCalledWith("tpl-1", { withRecords: true });
    expect(mocks.rmDirForRolledBackInstall).toHaveBeenCalledWith(
      "@cinatra/test-agent",
    );
    expect(mocks.triggerReloadAfterRollback).toHaveBeenCalledTimes(1);
  });

  it("a force delete deletes the template without its records and the folder, and reloads", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce({ id: "tpl-1" });

    const handler = createAgentExtensionHandler();
    await handler.uninstall(mockRef, mockActor, { force: true });

    expect(mocks.deleteAgentTemplate).toHaveBeenCalledWith("tpl-1", { withRecords: false });
    expect(mocks.rmDirForRolledBackInstall).toHaveBeenCalledWith(mockRef.packageName);
    expect(mocks.triggerReloadAfterRollback).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAssignedContextForAgentPackage).not.toHaveBeenCalled();
  });

  it("uninstall without a template deletes the folder and reloads", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce(null);

    const handler = createAgentExtensionHandler();
    await handler.uninstall(mockRef, mockActor);

    expect(mocks.deleteAgentTemplate).not.toHaveBeenCalled();
    expect(mocks.rmDirForRolledBackInstall).toHaveBeenCalledWith(mockRef.packageName);
    expect(mocks.triggerReloadAfterRollback).toHaveBeenCalledTimes(1);
  });

  // red-first-pin: a force delete without a template deletes no agent skill
  it("a force delete without a template deletes no agent skill, skill match, folder or attached context, and does not reload", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce(null);

    const handler = createAgentExtensionHandler();
    await handler.uninstall(mockRef, mockActor, { force: true });

    expect(mocks.deleteAgentTemplate).not.toHaveBeenCalled();
    expect(mocks.deleteAgentSkillsForSlugs).not.toHaveBeenCalled();
    expect(mocks.cleanupForAgent).not.toHaveBeenCalled();
    expect(mocks.deleteAssignedContextForAgentPackage).not.toHaveBeenCalled();
    expect(mocks.rmDirForRolledBackInstall).not.toHaveBeenCalled();
    expect(mocks.triggerReloadAfterRollback).not.toHaveBeenCalled();
  });

  it("disk cleanup failure is non-fatal (DB delete already succeeded)", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce({ id: "tpl-1" });
    mocks.deleteAgentTemplate.mockResolvedValueOnce(true);
    mocks.deleteAgentSkillsForSlugs.mockResolvedValueOnce(undefined);
    mocks.cleanupForAgent.mockResolvedValueOnce(undefined);
    mocks.rmDirForRolledBackInstall.mockRejectedValueOnce(
      new Error("ENOENT: directory missing"),
    );

    const handler = createAgentExtensionHandler();
    // Critical: uninstall MUST NOT throw — DB delete is the durable signal.
    await expect(
      handler.uninstall(mockRef, mockActor),
    ).resolves.toBeUndefined();
    expect(mocks.deleteAgentTemplate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.rmDirForRolledBackInstall.mock.invocationCallOrder[0]!,
    );
  });

  it("reload failure is non-fatal", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce({ id: "tpl-1" });
    mocks.deleteAgentTemplate.mockResolvedValueOnce(true);
    mocks.deleteAgentSkillsForSlugs.mockResolvedValueOnce(undefined);
    mocks.cleanupForAgent.mockResolvedValueOnce(undefined);
    mocks.rmDirForRolledBackInstall.mockResolvedValueOnce(undefined);
    mocks.triggerReloadAfterRollback.mockRejectedValueOnce(
      new Error("wayflow unreachable"),
    );

    const handler = createAgentExtensionHandler();
    await expect(
      handler.uninstall(mockRef, mockActor),
    ).resolves.toBeUndefined();
  });

  it("archive does NOT trigger disk cleanup or reload (status-flag only)", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce({ id: "tpl-1" });

    const handler = createAgentExtensionHandler();
    await handler.archive(mockRef, mockActor);

    expect(mocks.rmDirForRolledBackInstall).not.toHaveBeenCalled();
    expect(mocks.triggerReloadAfterRollback).not.toHaveBeenCalled();
  });

  it("restore does NOT trigger disk cleanup or reload (status-flag only)", async () => {
    mocks.readAgentTemplateByPackageName.mockResolvedValueOnce({ id: "tpl-1" });

    const handler = createAgentExtensionHandler();
    await handler.restore(mockRef, mockActor);

    expect(mocks.rmDirForRolledBackInstall).not.toHaveBeenCalled();
    expect(mocks.triggerReloadAfterRollback).not.toHaveBeenCalled();
  });
});
