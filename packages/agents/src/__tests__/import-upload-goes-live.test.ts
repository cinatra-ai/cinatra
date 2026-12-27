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
import { AsyncLocalStorage } from "node:async_hooks";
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
const sourceSwitchExtension = vi.fn();
const transitionExtensionLifecycle = vi.fn();
const installed = { id: "agent-1", kind: "agent", status: "active", version: "0.3.1" };
const registrationWarning =
  "The agent was imported but could not be registered in the installed-extensions list — re-upload the archive to retry.";

const held = new AsyncLocalStorage<boolean>();
vi.mock("../materialize-agent-package", () => {
  let tail = Promise.resolve();
  return {
    withGlobalExtensionLifecycleLock<T>(fn: () => Promise<T>) {
      if (held.getStore()) return fn();
      const result = tail.then(() => held.run(true, fn));
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
});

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
  sourceSwitchExtension: (...a: unknown[]) => sourceSwitchExtension(...a),
  transitionExtensionLifecycle: (...a: unknown[]) => transitionExtensionLifecycle(...a),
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
  sourceSwitchExtension.mockResolvedValue(installed);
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

  it("replaces registry checksums even when different archive contents have the same version", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{
      ...installed,
      source: { type: "verdaccio", integrity: "sha512-old", contentHash: "old" },
    }]);
    const result = await importAgentTemplate("bmV3IGNvbnRlbnRz", undefined, {
      redirect: false,
      publishAndBind: true,
    });
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    const [id, source, options] = sourceSwitchExtension.mock.calls[0];
    expect(id).toBe(installed.id);
    expect(source).toEqual({
      type: "local",
      path: "agent-template:tpl-1",
      resolvedCommitOrTreeHash: "upload@0.3.1",
    });
    expect(options).toMatchObject({ version: installed.version, actor: { source: "ui", userId: "admin-1" } });
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([]);
    expect(publishAgentTemplateAndBindVersion).toHaveBeenCalledTimes(1);
  });

  it("refreshes the version and upload marker on a second import", async () => {
    const options = { redirect: false, publishAndBind: true };
    await importAgentTemplate("first", undefined, options);
    readInstalledExtensionsByPackageName.mockResolvedValue([installed]);
    readAgentTemplateById.mockResolvedValue({ packageName: "@e2e/blog-drafter-agent", packageVersion: "2.0.0" });
    await importAgentTemplate("second", undefined, options);
    expect(installExtensionManifest).toHaveBeenCalledTimes(1);
    expect(sourceSwitchExtension).toHaveBeenCalledWith(
      installed.id,
      { type: "local", path: "agent-template:tpl-1", resolvedCommitOrTreeHash: "upload@2.0.0" },
      expect.objectContaining({ version: "2.0.0" }),
    );
  });

  it("refreshes archived provenance without reactivating the install", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ ...installed, status: "archived" }]);
    const result = await importAgentTemplate("archive", undefined, { redirect: false, publishAndBind: true });
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    expect(transitionExtensionLifecycle).not.toHaveBeenCalled();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([
      "This package is archived in the installed-extensions store — restore it from the Archived tab on /configuration/extensions to relist it.",
    ]);
  });

  it("refreshes only default agents across scopes, including locked installs", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([
      { ...installed, organizationId: null, isDefault: true, status: "archived" },
      { ...installed, organizationId: "org-2", id: "locked", status: "locked" },
      { ...installed, id: "connector", kind: "connector", status: "archived" },
      { ...installed, id: "side", isDefault: false, status: "archived" },
    ]);
    const result = await importAgentTemplate("archive", undefined, { redirect: false, publishAndBind: true });
    expect(sourceSwitchExtension.mock.calls.map(([id]) => id)).toEqual([installed.id, "locked"]);
    expect(transitionExtensionLifecycle).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([]);
  });

  it("reports a failed switch even with an active row", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([installed]);
    sourceSwitchExtension.mockRejectedValueOnce(new Error("switch failed"));
    const result = await importAgentTemplate("archive", undefined, { redirect: false, publishAndBind: true });
    expect(result.warnings).toEqual([registrationWarning]);
    expect(readInstalledExtensionsByPackageName).toHaveBeenCalledTimes(1);
  });

  it("warns when the imported template cannot be read", async () => {
    readAgentTemplateById.mockRejectedValueOnce(new Error("read failed"));
    const result = await importAgentTemplate("archive", undefined, { redirect: false, publishAndBind: true });
    expect(result.warnings).toEqual([registrationWarning]);
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
  });

  it("refreshes an archived install silently on draft restore", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([{ ...installed, status: "archived" }]);
    const result = await importAgentTemplate("archive", undefined, { redirect: false });
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(publishAgentTemplateAndBindVersion).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([]);
  });

  it("serializes concurrent imports and records the version still on the template", async () => {
    const lockHeld = () => held.getStore() === true;
    let templateVersion = "";
    let recordedVersion = "";
    const locked: boolean[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    importAgentTemplateCore.mockImplementation(async (version: string) => {
      templateVersion = version;
      if (version === "1.0.0") await gate;
      return importResult;
    });
    readAgentTemplateById.mockImplementation(async () => {
      locked.push(lockHeld());
      return { packageName: "@e2e/blog-drafter-agent", packageVersion: templateVersion };
    });
    readInstalledExtensionsByPackageName.mockImplementation(async () => {
      locked.push(lockHeld());
      return [installed];
    });
    sourceSwitchExtension.mockImplementation(async (_id, _source, options) => {
      locked.push(lockHeld());
      recordedVersion = options.version;
    });
    const run = (version: string) =>
      importAgentTemplate(version, undefined, { redirect: false, publishAndBind: true });
    // Start the second import while the first holds the lock. (Two first-time
    // dynamic imports of a mocked module in one tick can yield the real one.)
    const first = run("1.0.0");
    await vi.waitFor(() => expect(importAgentTemplateCore).toHaveBeenCalledTimes(1));
    const second = run("2.0.0");
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.warnings)).toEqual([[], []]);
    expect(locked).toEqual([true, true, true, true, true, true]);
    expect(templateVersion).toBe("2.0.0");
    expect(recordedVersion).toBe(templateVersion);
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
    readInstalledExtensionsByPackageName.mockResolvedValue([installed]);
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

  it("does not create an install or publish on a first draft restore", async () => {
    await importAgentTemplate("emlwLXBheWxvYWQ=", undefined, { redirect: false });
    expect(publishAgentTemplateAndBindVersion).not.toHaveBeenCalled();
    expect(installExtensionManifest).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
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
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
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
