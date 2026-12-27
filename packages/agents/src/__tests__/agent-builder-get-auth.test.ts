// Cross-org read gate on handleAgentBuilderGet (agent_get).
// Before this gate, agent_get performed NO authorization: any authenticated
// MCP caller who knew a template id could read ANY template (incl.
// agentAuthPolicy + schemas) across orgs. Covers:
//   1. Non-admin, no active org        -> "Active organization required." (before store read)
//   2. Non-admin, DIFFERENT org        -> "Template not found: ..." (404-hide, cross-org deny)
//   3. Non-admin, SAME org             -> template returned
//   4. Platform admin, different org   -> template returned (admin bypass)
//   5. templateId not found            -> "Template not found: ..." (org gate passed, row missing)

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import type { AgentAuthPolicy } from "../auth-policy-types";
import { readAgentTemplateAccess } from "../store-template-versions";

vi.mock("server-only", () => ({}));

// ---------------------------------------------------------------------------
// Module mocks — same heavy-dep recipe as agent-builder-delete-auth.test.ts so
// the full handlers module loads.
// ---------------------------------------------------------------------------

vi.mock("../store", () => ({
  readAgentTemplateById: vi.fn(),
  readAgentTemplateVersionById: vi.fn(),
  readAgentTemplateVersions: vi.fn().mockResolvedValue({ items: [], total: 0 }),
  diffSnapshots: vi.fn(),
  rollbackAgentTemplateToVersion: vi.fn().mockResolvedValue({
    template: { id: "tpl-victim" }, restoredVersionId: "version-1",
  }),
  deleteAgentTemplate: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentTemplates: vi.fn(),
  updateAgentTemplate: vi.fn(),
  createAgentTemplate: vi.fn(),
  readAgentRunMessages: vi.fn(),
  readRunCoOwners: vi.fn().mockResolvedValue([]),
  updateAgentRun: vi.fn(),
  createAgentRun: vi.fn(),
  deleteAgentRun: vi.fn(),
  readAgentTemplatesByOrg: vi.fn(),
}));

// The cross-org gate lives in ../auth-policy (authorizeAgentTemplateRead), so
// keep the REAL module and stub only the unrelated run-authz exports the
// handler module also pulls in.
vi.mock("../auth-policy", async (importOriginal) => {
  const original = await importOriginal<typeof import("../auth-policy")>();
  return { ...original, enforceRunAccess: vi.fn(), actorContextFromMcpRequest: vi.fn() };
});

vi.mock("@/lib/authz", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...original,
    can: vi.fn(),
    logAuditEvent: vi.fn(),
  };
});

// getAuthSession/isPlatformAdmin are the FALLBACK for resolveOrgIdFromSession /
// resolveIsPlatformAdminFromSession — here they resolve to "no session"/"not
// admin", so the transport-verified actor envelope (actor.orgId /
// actor.platformRole) is authoritative in these tests.
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ teamIds: [], projectGrants: [], orgRole: "member" }),
  getAuthSession: vi.fn().mockResolvedValue(null),
  isPlatformAdmin: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdmin: async () => false,
  listAccessibleOrgIdsForUser: vi.fn().mockResolvedValue(["org-victim"]),
  readTeamsForUser: vi.fn().mockResolvedValue([]),
  readProjectsForUser: vi.fn().mockResolvedValue([]),
}));

vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicy: vi.fn().mockResolvedValue(null),
  readStoredExtensionAccess: vi.fn().mockResolvedValue({ state: "none" }),
  readExtensionInstalledBy: async () => "owner",
  readExtensionCoOwners: async () => [],
}));
vi.mock("@cinatra-ai/extensions/permissions-kind-hooks", () => ({ canEditExtension: vi.fn().mockResolvedValue(false), getExtensionKindHooks: vi.fn() }));
vi.mock("../mcp/agent-creation-update", () => ({ mayEditInstalledAgent: vi.fn().mockResolvedValue(false) }));

vi.mock("../store-template-versions", () => ({ readAgentTemplateAccess: vi.fn() }));

// Stub all other heavy deps that get pulled in via the handler module.
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: vi.fn(() => 0), buildListPage: vi.fn((items: unknown) => items) }));
vi.mock("../trigger-service", () => ({ resolveTriggerConfig: vi.fn(), updateTriggerConfig: vi.fn(), deleteTriggerConfig: vi.fn(), triggerAgentManually: vi.fn() }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
}));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn() }));
vi.mock("../verdaccio/client", () => ({ deleteAgentPackageVersion: vi.fn(), deprecateAgentPackageVersion: vi.fn(), publishAgentPackage: vi.fn(), publishAgentPackageFromGitDir: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn(() => ({ frontmatter: {}, body: "" })) }));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const VICTIM_TEMPLATE = {
  id: "tpl-victim",
  orgId: "org-victim",
  name: "Test agent",
  ownerLevel: "user",
  ownerId: "owner",
  agentAuthPolicy: {
    runListVisibility: ["owner"],
    runDataVisibility: ["owner"],
    runExecuteVisibility: ["owner"],
    allowRunSharing: false,
  } satisfies AgentAuthPolicy,
  inputSchema: { type: "object" },
};

const access = {
  id: VICTIM_TEMPLATE.id,
  orgId: VICTIM_TEMPLATE.orgId,
  ownerLevel: VICTIM_TEMPLATE.ownerLevel,
  ownerId: VICTIM_TEMPLATE.ownerId,
  creatorId: null,
  agentAuthPolicy: VICTIM_TEMPLATE.agentAuthPolicy,
  hasPolicyText: true,
};
const unset = { ...access, agentAuthPolicy: null, hasPolicyText: false };

const version = {
  id: "version-1", templateId: VICTIM_TEMPLATE.id, createdAt: new Date(0), snapshot: { name: "first" },
};

const req = (
  input: Record<string, unknown>,
  actor: Record<string, unknown>,
  primitiveName = "agent_get",
) => ({
  primitiveName,
  input,
  actor: actor as unknown as PrimitiveActorContext,
  mode: "deterministic" as const,
});

describe("handleAgentBuilderGet cross-org read gate", () => {
  let handlers: ReturnType<typeof import("../mcp/handlers").createAgentBuilderPrimitiveHandlers>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(access);
    const { readAgentTemplateById } = await import("../store");
    vi.mocked(readAgentTemplateById).mockResolvedValue(VICTIM_TEMPLATE as never);
    const mod = await import("../mcp/handlers");
    handlers = mod.createAgentBuilderPrimitiveHandlers();
  });

  // red-first-pin: DENIES a non-admin caller with no active org (before any store read)
  it("DENIES a non-admin caller with no active org (before any store read)", async () => {
    const { readAgentTemplateById } = await import("../store");
    const result = await handlers["agent_get"](req({ templateId: "tpl-victim" }, { userId: "u1", source: "mcp" }));
    expect(result).toEqual({ error: "Active organization required." });
    // The store is never touched — the boundary denies first.
    expect(readAgentTemplateAccess).not.toHaveBeenCalled();
    expect(vi.mocked(readAgentTemplateById)).not.toHaveBeenCalled();
    const { logAuditEvent } = await import("@/lib/authz");
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  // red-first-pin: DENIES a cross-org caller as not-found (no existence disclosure)
  it("DENIES a cross-org caller as not-found (no existence disclosure)", async () => {
    const result = (await handlers["agent_get"](
      req({ templateId: "tpl-victim" }, { userId: "attacker", source: "mcp", orgId: "org-attacker" }),
    )) as { error?: string; id?: string; agentAuthPolicy?: unknown };
    expect(result.error).toBe("Template not found: tpl-victim");
    expect(result.id).toBeUndefined();
    // The full template (incl. agentAuthPolicy) is NOT leaked.
    expect(result.agentAuthPolicy).toBeUndefined();
    // Denial is audited.
    const { logAuditEvent } = await import("@/lib/authz");
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: "agent_template", resourceId: "tpl-victim", operation: "read", decision: "denied" }),
    );
  });

  it("records a refused read by another member under the owner-only policy", async () => {
    const { logAuditEvent } = await import("@/lib/authz");
    const result = await handlers.agent_get(req({ templateId: VICTIM_TEMPLATE.id }, {
      actorType: "model", source: "agent", userId: "member", orgId: VICTIM_TEMPLATE.orgId,
    }));
    expect(result).toEqual({ error: "Template not found: tpl-victim" });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      resourceType: "agent_template", resourceId: VICTIM_TEMPLATE.id, operation: "read", decision: "denied",
      deniedCooldown: "record_every",
    }));
  });

  it("applies the stored owner-only setting when the template copy is empty", async () => {
    const { readStoredExtensionAccess } = await import("@cinatra-ai/extensions/permissions-store");
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(unset);
    vi.mocked(readStoredExtensionAccess).mockResolvedValueOnce({ state: "set", policy: VICTIM_TEMPLATE.agentAuthPolicy });
    const result = await handlers.agent_get(req({ templateId: VICTIM_TEMPLATE.id }, {
      actorType: "model", source: "agent", userId: "member", orgId: VICTIM_TEMPLATE.orgId,
    }));
    expect(readStoredExtensionAccess).toHaveBeenCalledWith("agent_template", VICTIM_TEMPLATE.id);
    expect(result).toEqual({ error: "Template not found: tpl-victim" });
  });

  it("returns only an error when the stored setting cannot be read", async () => {
    const { readStoredExtensionAccess } = await import("@cinatra-ai/extensions/permissions-store");
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(unset);
    vi.mocked(readStoredExtensionAccess).mockRejectedValueOnce(new Error("Policy lookup failed"));
    const result = await handlers.agent_get(req({ templateId: VICTIM_TEMPLATE.id }, {
      actorType: "model", source: "agent", userId: "member", orgId: VICTIM_TEMPLATE.orgId,
    }));
    expect(result).toEqual({ error: "Get failed: Policy lookup failed" });
  });

  it("agent_version_get hides whether a version exists without an active organization", async () => {
    const { logAuditEvent } = await import("@/lib/authz");
    const { readAgentTemplateVersionById } = await import("../store");
    const request = req({ versionId: version.id }, { userId: "member", source: "mcp" }, "agent_version_get");
    const missing = new Error(`agent_version_get: version ${version.id} not found`);
    vi.mocked(readAgentTemplateVersionById).mockResolvedValueOnce(version as never).mockResolvedValueOnce(null);
    await expect(handlers.agent_version_get(request)).rejects.toThrow(missing);
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      resourceType: "agent_template", resourceId: version.templateId,
      operation: "read", decision: "denied", deniedCooldown: "record_every",
    }));
    await expect(handlers.agent_version_get(request)).rejects.toThrow(missing);
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect(readAgentTemplateVersionById).toHaveBeenCalledTimes(2);
  });

  const templateId = VICTIM_TEMPLATE.id;
  it.each([
    { tool: "agent_get", input: { templateId } },
    { tool: "agent_version_list", input: { templateId } },
    { tool: "agent_version_get", input: { versionId: version.id } },
    { tool: "agent_version_diff", input: { templateId, fromVersionId: version.id, toVersionId: "version-2" } },
    { tool: "agent_version_rollback", input: { templateId, targetVersionId: version.id } },
  ])("$tool reports an unreadable stored setting to a current member", async ({ tool, input }) => {
    const { readAgentTemplateVersionById } = await import("../store");
    const { readStoredExtensionAccess } = await import("@cinatra-ai/extensions/permissions-store");
    vi.mocked(readAgentTemplateVersionById).mockResolvedValue(version as never);
    vi.mocked(readStoredExtensionAccess).mockResolvedValueOnce({ state: "unreadable" });
    const result = handlers[tool](req(input, {
      actorType: "model", source: "agent", userId: "member", orgId: VICTIM_TEMPLATE.orgId,
    }, tool));
    const error = "The access setting of this agent cannot be read.";
    if (tool === "agent_version_get") await expect(result).rejects.toThrow(new Error(error));
    else await expect(result).resolves.toEqual({ error });
  });

  it.each([
    { source: "stored", member: false },
    { source: "copy", member: true },
  ])("refuses an unreadable $source setting (current member: $member)", async ({ source, member }) => {
    const { readStoredExtensionAccess } = await import("@cinatra-ai/extensions/permissions-store");
    const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
    const { logAuditEvent } = await import("@/lib/authz");
    const { canEditExtension } = await import("@cinatra-ai/extensions/permissions-kind-hooks");
    const { mayEditInstalledAgent } = await import("../mcp/agent-creation-update");
    vi.mocked(readAgentTemplateAccess).mockResolvedValue({ ...unset, hasPolicyText: source === "copy" });
    if (source === "stored") vi.mocked(readStoredExtensionAccess).mockResolvedValueOnce({ state: "unreadable" });
    if (!member) vi.mocked(listAccessibleOrgIdsForUser).mockResolvedValueOnce([]);

    expect(await handlers.agent_get(req({ templateId: VICTIM_TEMPLATE.id }, {
      actorType: "model", source: "agent", userId: "member", orgId: VICTIM_TEMPLATE.orgId,
    }))).toEqual({ error: member ? "The access setting of this agent cannot be read." : "Template not found: tpl-victim" });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: VICTIM_TEMPLATE.id, operation: "read", decision: "denied", deniedCooldown: "record_every",
    }));
    expect(canEditExtension).not.toHaveBeenCalled();
    expect(mayEditInstalledAgent).not.toHaveBeenCalled();
  });

  it("reports a failed membership read for a stored policy", async () => {
    const { listAccessibleOrgIdsForUser } = await import("@/lib/better-auth-db");
    const { readStoredExtensionAccess } = await import("@cinatra-ai/extensions/permissions-store");
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(unset);
    vi.mocked(readStoredExtensionAccess).mockResolvedValueOnce({ state: "set", policy: VICTIM_TEMPLATE.agentAuthPolicy });
    const failure = new Error("Membership lookup failed");
    vi.mocked(listAccessibleOrgIdsForUser).mockRejectedValueOnce(failure);
    await expect(handlers.agent_get(req({ templateId: VICTIM_TEMPLATE.id }, {
      actorType: "model", source: "agent", userId: "member", orgId: VICTIM_TEMPLATE.orgId,
    }))).resolves.toEqual({ error: "Get failed: Membership lookup failed" });
  });

  it("hides a broken template from another organization without reading its content", async () => {
    const { readAgentTemplateById } = await import("../store");
    vi.mocked(readAgentTemplateById).mockRejectedValue(new Error("Invalid JSON"));
    expect(await handlers.agent_get(req({ templateId }, {
      userId: "attacker", source: "mcp", orgId: "org-attacker",
    }))).toEqual({ error: "Template not found: tpl-victim" });
    expect(readAgentTemplateById).not.toHaveBeenCalled();
  });

  it("reports a template removed after authorization as missing", async () => {
    const { readAgentTemplateById } = await import("../store");
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(unset);
    vi.mocked(readAgentTemplateById).mockResolvedValue(null);
    expect(await handlers.agent_get(req({ templateId }, {
      userId: "member", source: "mcp", orgId: access.orgId,
    }))).toEqual({ error: "Template not found: tpl-victim" });
    expect(readAgentTemplateById).toHaveBeenCalledWith(templateId);
  });

  // red-first-pin: ALLOWS a same-org caller (returns the full template)
  it("ALLOWS a same-org caller (returns the full template)", async () => {
    const { readAgentTemplateById } = await import("../store");
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(unset);
    vi.mocked(readAgentTemplateById).mockResolvedValue({ ...VICTIM_TEMPLATE, agentAuthPolicy: null } as never);
    const result = (await handlers["agent_get"](
      req({ templateId: "tpl-victim" }, { userId: "member", source: "mcp", orgId: "org-victim" }),
    )) as { id?: string; error?: string };
    expect(result.error).toBeUndefined();
    expect(result.id).toBe("tpl-victim");
  });

  // red-first-pin: ALLOWS a platform admin from a different org (admin bypass)
  it("ALLOWS a platform admin from a different org (admin bypass)", async () => {
    const { readAgentTemplateById } = await import("../store");
    vi.mocked(readAgentTemplateById).mockResolvedValue(VICTIM_TEMPLATE as never);
    const result = (await handlers["agent_get"](
      req({ templateId: "tpl-victim" }, { userId: "root", source: "mcp", orgId: "org-other", platformRole: "platform_admin" }),
    )) as { id?: string; error?: string };
    expect(result.error).toBeUndefined();
    expect(result.id).toBe("tpl-victim");
  });

  // red-first-pin: returns 'Template not found' for a missing template (org gate passed)
  it("returns 'Template not found' for a missing template (org gate passed)", async () => {
    const { readAgentTemplateById } = await import("../store");
    vi.mocked(readAgentTemplateById).mockResolvedValue(null as never);
    vi.mocked(readAgentTemplateAccess).mockResolvedValue(null);
    const result = (await handlers["agent_get"](
      req({ templateId: "ghost" }, { userId: "member", source: "mcp", orgId: "org-victim" }),
    )) as { error?: string };
    expect(result.error).toBe("Template not found: ghost");
    const { logAuditEvent } = await import("@/lib/authz");
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});
