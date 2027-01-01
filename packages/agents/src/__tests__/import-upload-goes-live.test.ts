/**
 * cinatra#2653 (owner ruling on PR #2658, revised) — an admin UPLOAD goes
 * LIVE: the archive import is followed by the ONE transactional
 * publish-and-bind (`publishAgentTemplateAndBindVersion`), so the agent
 * surfaces on /agents immediately in the scope assigned at upload.
 *
 * What is pinned here:
 *
 *   1. `publishAndBind: true` (the UI upload form's contract) publishes
 *      through the ONE atomic store op, AFTER the scope policy is saved —
 *      the agent goes live already scoped;
 *   2. the flag is an UPLOAD-PATH contract: without it (the MCP ZIP import
 *      handler, programmatic callers) nothing publishes — those paths keep
 *      today's explicit-status behavior;
 *   3. the flag never reaches `importAgentTemplateCore` — the core's own
 *      status contract stays untouched;
 *   4. a refusal (null — the assistant guard's zero-row outcome) and a
 *      thrown publish failure both surface as a WARNING and leave the
 *      import result intact (the template stays a draft; re-upload is the
 *      retry, and the atomic op's dedup path is the repair);
 *   5. the success audit record carries the draft→published transition and
 *      the bound version id.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const requireAdminSession = vi.fn();
const importAgentTemplateCore = vi.fn();
const publishAgentTemplateAndBindVersion = vi.fn();
const logAuditEvent = vi.fn();
const setExtensionInstaller = vi.fn();
const saveExtensionAccessPolicy = vi.fn();
const addExtensionCoOwner = vi.fn();
const readAgentTemplateById = vi.fn();
const readInstalledExtensionsByPackageName = vi.fn();
const installExtensionManifest = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: (...a: unknown[]) => requireAdminSession(...a),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
}));
vi.mock("@/lib/authz/actor-context", () => ({
  POLICY_VERSION: "test-policy",
}));
vi.mock("../store", () => ({
  createAgentTemplate: vi.fn(),
  createAgentVersion: vi.fn(),
  readAgentTemplateById: (...a: unknown[]) => readAgentTemplateById(...a),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: (...a: unknown[]) =>
    readInstalledExtensionsByPackageName(...a),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  installExtensionManifest: (...a: unknown[]) => installExtensionManifest(...a),
}));
vi.mock("../import-agent-core", () => ({
  importAgentTemplateCore: (...a: unknown[]) => importAgentTemplateCore(...a),
}));
vi.mock("../publish-template", () => ({
  publishAgentTemplateAndBindVersion: (...a: unknown[]) =>
    publishAgentTemplateAndBindVersion(...a),
}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  setExtensionInstaller: (...a: unknown[]) => setExtensionInstaller(...a),
  saveExtensionAccessPolicy: (...a: unknown[]) => saveExtensionAccessPolicy(...a),
  addExtensionCoOwner: (...a: unknown[]) => addExtensionCoOwner(...a),
}));

import { importAgentTemplate } from "../import-export-actions";
import type { AgentAuthPolicy } from "../auth-policy-types";

const importResult = { templateId: "tpl-1", upserted: false };

const publishedResult = {
  record: {
    id: "tpl-1",
    orgId: "org-1",
    creatorId: "admin-1",
    status: "published",
    currentVersionId: "ver-1",
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  version: { id: "ver-1", semver: "1.0.0" },
};

const uploadPolicy: AgentAuthPolicy = {
  runListVisibility: ["org"],
  runDataVisibility: ["org"],
  runExecuteVisibility: ["org"],
  allowRunSharing: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  requireAdminSession.mockResolvedValue({
    user: { id: "admin-1" },
    session: { activeOrganizationId: "org-1" },
  });
  importAgentTemplateCore.mockResolvedValue({ ...importResult });
  publishAgentTemplateAndBindVersion.mockResolvedValue(publishedResult);
  logAuditEvent.mockResolvedValue(undefined);
  setExtensionInstaller.mockResolvedValue({ ok: true });
  saveExtensionAccessPolicy.mockResolvedValue({ ok: true });
  addExtensionCoOwner.mockResolvedValue({ ok: true });
  readAgentTemplateById.mockResolvedValue({
    id: "tpl-1",
    status: "draft",
    packageName: "@e2e/blog-drafter-agent",
    packageVersion: "0.3.1",
  });
  readInstalledExtensionsByPackageName.mockResolvedValue([]);
  installExtensionManifest.mockResolvedValue({ id: "iext-row-1", status: "active" });
});

describe("importAgentTemplate upload path goes live (cinatra#2653)", () => {
  it("keeps the creator without assigning an owner or warning when access is omitted", async () => {
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      requireRuntimeMount: false,
    });
    expect(importAgentTemplateCore.mock.calls[0][2]).toMatchObject({ creatorId: "admin-1" });
    expect(saveExtensionAccessPolicy).not.toHaveBeenCalled();
    expect(setExtensionInstaller).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([]);
  });

  it.each(["refused", "thrown"])("skips the owner after a %s access save", async (failure) => {
    if (failure === "refused") saveExtensionAccessPolicy.mockResolvedValueOnce({ ok: false });
    else saveExtensionAccessPolicy.mockRejectedValueOnce(new Error("save failed"));
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      permissions: { policy: uploadPolicy },
    });
    expect(setExtensionInstaller).not.toHaveBeenCalled();
    expect(result.warnings).toEqual(["Could not save access policy — re-save from the agent template detail page."]);
  });

  it("publishes through the ONE atomic op, AFTER the scope policy is saved", async () => {
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      permissions: { policy: uploadPolicy },
      publishAndBind: true,
    });
    expect(publishAgentTemplateAndBindVersion).toHaveBeenCalledTimes(1);
    // The session's identity claim rides the flip (org session → org claim).
    expect(publishAgentTemplateAndBindVersion).toHaveBeenCalledWith("tpl-1", {
      createdBy: "admin-1",
      claim: { kind: "organization", orgId: "org-1" },
    });
    expect(setExtensionInstaller).toHaveBeenCalledWith("agent_template", "tpl-1", "admin-1");
    expect(saveExtensionAccessPolicy.mock.invocationCallOrder[0]).toBeLessThan(
      setExtensionInstaller.mock.invocationCallOrder[0],
    );
    expect(saveExtensionAccessPolicy.mock.invocationCallOrder[0]).toBeLessThan(
      publishAgentTemplateAndBindVersion.mock.invocationCallOrder[0],
    );
    expect(result.warnings).toEqual([]);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: "agent_template",
        resourceId: "tpl-1",
        operation: "update",
        decision: "allowed",
        metadata: expect.objectContaining({
          statusTransition: { from: "draft", to: "published" },
          boundVersionId: "ver-1",
          via: "upload-import",
        }),
      }),
    );
  });

  it("registers the upload in the canonical installed-extensions store BEFORE going live", async () => {
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
    const [row, opts] = installExtensionManifest.mock.calls[0] as [
      Record<string, unknown>,
      { actor: { source: string; userId?: string }; reason: string },
    ];
    expect(row).toMatchObject({
      packageName: "@e2e/blog-drafter-agent",
      kind: "agent",
      ownerLevel: "organization",
      ownerId: "org-1",
      organizationId: "org-1",
      requiredInProd: false,
      dependencies: [],
    });
    expect(row.source).toMatchObject({ type: "local" });
    expect(opts.actor).toMatchObject({ source: "ui", userId: "admin-1" });
    // Registration lands before the go-live flip.
    expect(installExtensionManifest.mock.invocationCallOrder[0]).toBeLessThan(
      publishAgentTemplateAndBindVersion.mock.invocationCallOrder[0],
    );
    expect(result.warnings).toEqual([]);
  });

  it("does not insert a second row when the package is already registered live", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ status: "active" }]);
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([]);
    // The go-live flip still runs (re-upload is the repair path).
    expect(publishAgentTemplateAndBindVersion).toHaveBeenCalledTimes(1);
  });

  it("never auto-resurrects an archived row — it warns and points at the Archived tab", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ status: "archived" }]);
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([expect.stringContaining("Archived tab")]);
  });

  it("surfaces a registration failure as a warning and still goes live", async () => {
    installExtensionManifest.mockRejectedValue(new Error("insert refused"));
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(result.warnings).toEqual([
      expect.stringContaining("could not be registered in the installed-extensions list"),
    ]);
    expect(publishAgentTemplateAndBindVersion).toHaveBeenCalledTimes(1);
  });

  it("classifies the lost check-then-insert race as success (a live row appeared)", async () => {
    // First probe: zero rows (both racers see this). Insert then fails on the
    // store's partial-unique default index; the re-probe finds the winner's
    // live row and the upload reports NO warning.
    installExtensionManifest.mockRejectedValue(new Error("duplicate key value"));
    readInstalledExtensionsByPackageName
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ status: "active" }]);
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(result.warnings).toEqual([]);
    expect(publishAgentTemplateAndBindVersion).toHaveBeenCalledTimes(1);
  });

  it("audits the REAL prior status on the repair path (published stays published)", async () => {
    readAgentTemplateById.mockResolvedValue({
      id: "tpl-1",
      status: "published",
      packageName: "@e2e/blog-drafter-agent",
      packageVersion: "0.3.1",
    });
    readInstalledExtensionsByPackageName.mockResolvedValue([{ status: "active" }]);
    await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          statusTransition: { from: "published", to: "published" },
        }),
      }),
    );
  });

  it("does NOT publish or register without the flag (the MCP ZIP import path keeps landing drafts)", async () => {
    await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, { redirect: false });
    expect(publishAgentTemplateAndBindVersion).not.toHaveBeenCalled();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("marks the import as a SUPPLIED INSTALL so an unmountable upload fails before it can be registered or flipped live (cinatra#3493)", async () => {
    await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, { redirect: false });
    const coreOptions = importAgentTemplateCore.mock.calls[0][2] as Record<string, unknown>;
    expect(coreOptions.requireRuntimeMount).toBe(true);
  });

  it("lets the core's unmounted-install failure reach the person instead of registering and publishing (cinatra#3493)", async () => {
    importAgentTemplateCore.mockRejectedValue(
      new Error("the runtime did not mount it (the runtime reports 0 mounted agents)"),
    );
    await expect(
      importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
        redirect: false,
        publishAndBind: true,
      }),
    ).rejects.toThrow(/did not mount it/);
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(publishAgentTemplateAndBindVersion).not.toHaveBeenCalled();
  });

  it("lets a caller that only restores a DRAFT opt out of the runtime-mount requirement (cinatra#3493)", async () => {
    await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      requireRuntimeMount: false,
    });
    const coreOptions = importAgentTemplateCore.mock.calls[0][2] as Record<string, unknown>;
    expect(coreOptions.requireRuntimeMount).toBe(false);
  });

  it("never forwards the flag into importAgentTemplateCore (the core's status contract is untouched)", async () => {
    await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    const coreOptions = importAgentTemplateCore.mock.calls[0][2] as Record<string, unknown>;
    expect(coreOptions).not.toHaveProperty("publishAndBind");
    expect(coreOptions).not.toHaveProperty("status");
  });

  it("surfaces a refusal (assistant guard / concurrent delete) as a warning, keeping the import", async () => {
    publishAgentTemplateAndBindVersion.mockResolvedValue(null);
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(result.templateId).toBe("tpl-1");
    expect(result.warnings).toEqual([
      expect.stringContaining("could not go live (publish refused)"),
    ]);
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("surfaces a thrown publish failure as a warning, keeping the import (re-upload is the retry)", async () => {
    publishAgentTemplateAndBindVersion.mockRejectedValue(new Error("db down"));
    const result = await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(result.templateId).toBe("tpl-1");
    expect(result.warnings).toEqual([expect.stringContaining("could not go live")]);
  });
});
