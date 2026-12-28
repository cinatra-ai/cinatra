import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6310 — the private test install of an agent proposal, as the
// proposal handlers drive it (maintainer decision of 2026-12-18): a proposal
// published to the local registry is installed for its creator and the
// administrators; an edit installs its new version in its place; a rejection
// removes it; an approval removes it before it installs the approved version
// through the install pipeline, and the test install does not count as a taken
// package name. The install itself is read in
// src/lib/__tests__/agent-proposal-test-install-6310.test.ts.
//
// The stand-ins are those of agent-creation-request-handlers.test.ts.


const storeMock = vi.hoisted(() => ({
  createAgentCreationRequest: vi.fn(),
  readAgentCreationRequestById: vi.fn(),
  listAgentCreationRequests: vi.fn(() => []),
  editRejectedRequest: vi.fn(),
  decideAgentCreationRequestCas: vi.fn(),
  markAgentCreationRequestPublished: vi.fn(),
  markAgentCreationRequestNotificationSent: vi.fn(),
  recordAgentCreationRequestProposalPackage: vi.fn(() => true),
  computeSnapshotHash: vi.fn(() => "fakehash"),
  AgentCreationRequestNotFoundError: class extends Error {},
  StaleProposalError: class extends Error {
    constructor() {
      super("stale");
    }
  },
  InvalidStateTransitionError: class extends Error {},
}));
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);

const auditMock = vi.hoisted(() => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit-1" })) }));
vi.mock("@/lib/authz/audit", () => auditMock);

const dbMock = vi.hoisted(() => ({
  readConnectorConfigFromDatabase: vi.fn(() => ({ allowSelfApproval: false })),
  writeConnectorConfigToDatabase: vi.fn(),
  readMetadataValueFromDatabase: vi.fn((_k: string, d: unknown) => d),
  writeMetadataValueToDatabase: vi.fn(),
  getPostgresConnectionString: vi.fn(() => "postgres://test"),
  ensurePostgresSchema: vi.fn(),
  postgresSchema: "cinatra_test",
  isAgentCreationPinActive: vi.fn(() => false),
  runPostgresQueriesSync: vi.fn(() => [{ rows: [] }]),
}));
vi.mock("@/lib/database", () => dbMock);

// Better-auth-db: the decide path counts OTHER platform admins (issue #392)
// to decide whether the self-approval SoD guard applies. Default to 1 (another
// admin exists → guard stays on / SoD preserved); single-admin tests override
// to 0.
//
// `readUserIsPlatformAdmin` answers the RECIPIENT question added by
// cinatra#2701 (epic #2699 S2): the decision notification's deep link addresses
// `/configuration/agents/approvals/<id>`, which is admin-only, so a NEW row
// carries the href only when the author who receives it is themselves an admin.
// Default false — the ordinary author is a member.
const betterAuthDbMock = vi.hoisted(() => ({
  countOtherPlatformAdmins: vi.fn(async () => 1),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));
vi.mock("@/lib/better-auth-db", () => betterAuthDbMock);

// The source tools the APPROVAL calls to write the approved source (cinatra#6332:
// the proposal build never calls them).
const innerHandlersMock = vi.hoisted(() => ({
  createAgentBuilderPrimitiveHandlers: vi.fn(() => ({
    agent_source_write: vi.fn(async () => ({ written: true })),
    agent_source_write_files: vi.fn(async () => ({ written: true })),
  })),
}));
vi.mock("../mcp/handlers", () => innerHandlersMock);

// cinatra#6332 — the proposal build publishes with the publisher directly, from
// a private temporary folder; the stand-in reads the package.json written there
// and answers the integrity of a fixed tarball.
const publisherMock = vi.hoisted(() => ({
  publishAgentPackageFromGitDir: vi.fn(
    async (input: {
      agentDir: string;
      distTag?: string;
      beforeRegistryWrite?: (p: { packageName: string; packageVersion: string; integrity: string }) => Promise<void>;
    }): Promise<Record<string, unknown>> => {
      const { readFile } = await import("node:fs/promises");
      const pkg = JSON.parse(await readFile(`${input.agentDir}/package.json`, "utf8")) as { name: string; version: string };
      const integrity = "sha512-Zml4dHVyZS1ieXRlcw==";
      await input.beforeRegistryWrite?.({ packageName: pkg.name, packageVersion: pkg.version, integrity });
      return { packageName: pkg.name, packageVersion: pkg.version, registryUrl: "http://registry.fixture.test", published: true, alreadyPublished: false, integrity };
    },
  ),
  isVersionPublished: vi.fn(async () => true),
  setRegistryDistTag: vi.fn(async () => undefined),
}));
vi.mock("../verdaccio/client", () => publisherMock);
// The build's rules, stood in for the fixture flow (the 6332 test runs them for real).
vi.mock("../validate-agent-json", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../validate-agent-json")>()),
  validateOasAgentJson: vi.fn(() => []),
}));
vi.mock("../mcp/agent-source-review-checks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp/agent-source-review-checks")>()),
  runDeterministicReview: vi.fn(() => ({ blockers: [], warnings: [], suggestions: [], findings: [] })),
}));
vi.mock("@cinatra-ai/extensions/license-detection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/license-detection")>()),
  detectSpdxLicense: vi.fn(async () => ({ tier: "permissive", spdxId: "MIT" })),
}));
vi.mock("../agent-creation-review", () => ({
  handleAgentCreationReview: vi.fn(async () => ({ ok: true, blockers: [], warnings: [], suggestions: [], findings: [] })),
}));

// Mock the store import for the slug-collision check AND the post-publish
// template-id lookup (cinatra#1327 — approveAndPublishCreationRequest resolves
// the published template's id so the app layer can persist the access scope).
//
// cinatra#2597 — `readAgentTemplateByPackageName` used to resolve `{ id:
// "tmpl-1" }` for ANY key, so a lookup on the WRONG key still "found" a
// template and the mis-keying was invisible. The real store fn is an
// exact-match query with no alias resolution (store.ts), so the mock is now
// backed by a Map: only a row that was actually registered under that exact
// packageName resolves, and everything else is null.
// `orgId` is carried because the approve path refuses to scope a template that
// belongs to a DIFFERENT organization (package_name is globally unique, so a
// collision would otherwise hand back a foreign row's id).
const storeReadMock = vi.hoisted(() => {
  const templateRowsByPackageName = new Map<string, { id: string; orgId?: string | null }>();
  return {
    templateRowsByPackageName,
    readAgentTemplates: vi.fn(async () => ({ items: [], total: 0 })),
    readAgentTemplateByPackageName: vi.fn(
      async (packageName: string) => templateRowsByPackageName.get(packageName) ?? null,
    ),
    updateAgentTemplate: vi.fn(async () => undefined),
    updateAgentTemplateOrigin: vi.fn(async () => undefined),
  };
});
vi.mock("../store", () => storeReadMock);

// cinatra#6332 — the approval installs the published version through the
// install pipeline; its entry and the trust check's publish record stand in.
const pipelineMock = vi.hoisted(() => ({ installExtensionWithDependencies: vi.fn(async () => ({})) }));
// cinatra#6310 — the private test install's entries on the install road, read by these tests.
const testInstallMock = vi.hoisted(() => ({
  installProposalTestCopy: vi.fn(async (): Promise<{ ok: true; templateId: string; packageVersion: string } | { ok: false; error: string; recorded?: true }> =>
    ({ ok: true, templateId: "tmpl-test", packageVersion: "0.1.0" })),
  removeProposalTestCopy: vi.fn(async (): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> => ({ ok: true, removed: true })),
  proposalTestCopyHoldsName: vi.fn(async () => false),
}));
vi.mock("@/lib/extension-install-batch", () => ({ ...pipelineMock, ...testInstallMock }));
// cinatra#6400: the build asks whether the registry is on the marketplace host; here it is not.
const trustMock = vi.hoisted(() => ({ recordInstanceLocalPublish: vi.fn(async () => undefined), isMarketplaceRegistryHost: vi.fn(() => false) }));
vi.mock("@/lib/extension-trust-config", () => trustMock);
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageName: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
vi.mock("../agent-template-identity", () => ({
  claimOfAuthorizedTemplate: vi.fn(() => ({})),
  preflightAgentPublishClaim: vi.fn(async () => null),
}));

// Mock the lazily-imported notifications server surface (issue #79 emits).
// `hostState.loaded` flips when the "@/lib/notifications-host" adapter
// registration side-effect module is imported — the emit path must import it
// before the /server writers so the adapters are registered on EVERY call
// path (not just ones that already loaded the facade/boot graph).
const hostState = vi.hoisted(() => ({ loaded: false }));
vi.mock("@/lib/notifications-host", () => {
  hostState.loaded = true;
  return {};
});
const notificationsMock = vi.hoisted(() => ({
  createNotificationForRecipient: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/notifications/server", () => notificationsMock);

// cinatra#6177 — the publish destination the credential check resolves.
const destinationMock = vi.hoisted(() => ({
  resolvePublishDestination: vi.fn(async () => ({ token: "t" as string | null })),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => destinationMock);
const registryConfigMock = vi.hoisted(() => ({
  loadVerdaccioConfigForServer: vi.fn(async () => ({ token: null as string | null })),
}));
vi.mock("@/lib/verdaccio-config", () => registryConfigMock);
const devExtensionsMock = vi.hoisted(() => ({
  readEffectivePublishScopeOverride: vi.fn(() => null as string | null),
}));
vi.mock("@/lib/dev-extensions", () => devExtensionsMock);
const identityMock = vi.hoisted(() => ({
  readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "instance-ns" })),
  markFirstPublishedIfCurrentScope: vi.fn(),
}));
vi.mock("@/lib/instance-identity-store", () => identityMock);

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestDecide,
  handleAgentCreationRequestEdit,
} from "../mcp/agent-creation-request-handlers";

function req(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  return { primitiveName: name, input, actor, mode: "deterministic" } as Parameters<typeof handleAgentCreationRequestDecide>[0];
}

const NON_ADMIN = {
  actorType: "human" as const,
  source: "ui",
  userId: "user-author",
  organizationId: "org-1",
};
const ADMIN = {
  actorType: "human" as const,
  source: "ui",
  userId: "user-admin",
  organizationId: "org-1",
  platformRole: "platform_admin",
};

// cinatra#6302 — a review report with no blocker, so an approval may proceed.
// Every approvable fixture carries one; the review gate tests below vary it.
const CLEAN_REPORT = { ok: true, blockers: [], warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };

const SAMPLE_INPUT = {
  packageSlug: "test-agent",
  packageName: "@test/test-agent",
  packageVersion: "0.1.0",
  oas: { agentspec_version: "26.1.0", component_type: "Flow" },
  packageJson: { name: "@test/test-agent", version: "0.1.0" },
  // cinatra#6316: an agent package carries no SKILL.md.
  skillMd: null,
};

const PROPOSED_ROW = {
  id: "req-1", orgId: "org-1", authorId: "user-author", status: "proposed", reviewReport: CLEAN_REPORT,
  packageName: "@test/test-agent", packageSlug: "test-agent", packageVersion: "0.1.0", snapshotHash: "fakehash",
  proposalSnapshot: SAMPLE_INPUT,
};
const PUBLISHED_PACKAGE = {
  stage: "proposal", snapshotHash: "fakehash", packageName: "@instance-ns/test-agent", packageVersion: "0.1.0",
  integrity: "sha512-Zml4dHVyZS1ieXRlcw==",
  origin: { destinationId: null, scope: "@instance-ns", registryUrl: "http://registry.fixture.test" },
};
// The version a rejection or an edit removes: exactly the decided one, never a newer one of the same request.
const DECIDED = { packageVersion: "0.1.0", integrity: PUBLISHED_PACKAGE.integrity };
// The row of a proposal whose test install is in place.
const TESTED_PACKAGE = { ...PUBLISHED_PACKAGE, testInstall: { packageVersion: "0.1.0" } };

const approve = () =>
  handleAgentCreationRequestDecide(
    req("agent_creation_request_decide",
      { id: "req-1", decision: "approve", expectedSnapshotHash: "fakehash", accessTarget: { level: "organization", id: "org-1" } },
      ADMIN),
  );
const reject = () =>
  handleAgentCreationRequestDecide(
    req("agent_creation_request_decide", { id: "req-1", decision: "reject", reason: "not now", expectedSnapshotHash: "fakehash" }, ADMIN),
  );

describe("agent proposals: the private test install (cinatra#6310)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.computeSnapshotHash.mockReturnValue("fakehash");
    storeMock.recordAgentCreationRequestProposalPackage.mockReturnValue(true);
    notificationsMock.createNotificationForRecipient.mockResolvedValue([]);
    dbMock.readConnectorConfigFromDatabase.mockReturnValue({ allowSelfApproval: false });
    storeReadMock.readAgentTemplates.mockResolvedValue({ items: [], total: 0 });
    storeReadMock.templateRowsByPackageName.clear();
    betterAuthDbMock.countOtherPlatformAdmins.mockResolvedValue(1);
    betterAuthDbMock.readUserIsPlatformAdmin.mockResolvedValue(false);
    // As the install road does: the test install records itself on the proposal.
    testInstallMock.installProposalTestCopy.mockImplementation((async (input: { keepOnProposal?: () => boolean }) => {
      input.keepOnProposal?.();
      return { ok: true, templateId: "tmpl-test", packageVersion: "0.1.0" };
    }) as never);
    testInstallMock.removeProposalTestCopy.mockResolvedValue({ ok: true, removed: true });
    testInstallMock.proposalTestCopyHoldsName.mockResolvedValue(false);
  });

  it("a filed proposal's published version is installed for its creator; the row records it and the answer says so", async () => {
    storeMock.createAgentCreationRequest.mockReturnValue({ ...PROPOSED_ROW });
    const out = (await handleAgentCreationRequestPropose(
      req("agent_creation_request_propose", SAMPLE_INPUT, NON_ADMIN),
    )) as { structuredContent: { testInstall?: unknown } };
    expect(testInstallMock.installProposalTestCopy).toHaveBeenCalledTimes(1);
    expect(testInstallMock.installProposalTestCopy).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "req-1",
      orgId: "org-1",
      creatorId: "user-author",
      packageName: "@instance-ns/test-agent",
      packageVersion: "0.1.0",
      integrity: "sha512-Zml4dHVyZS1ieXRlcw==",
    }));
    expect(storeMock.recordAgentCreationRequestProposalPackage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "req-1",
        snapshotHash: "fakehash",
        proposalPackage: expect.objectContaining({ packageName: "@instance-ns/test-agent", testInstall: { packageVersion: "0.1.0" } }),
      }),
    );
    expect(out.structuredContent.testInstall).toEqual({ installed: true, packageName: "@instance-ns/test-agent", packageVersion: "0.1.0" });
    // Nothing is installed through the general road, and the version is not recorded as published.
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(trustMock.recordInstanceLocalPublish).not.toHaveBeenCalled();
  });

  it("a failed test install does not refuse the proposal, and the row records none", async () => {
    storeMock.createAgentCreationRequest.mockReturnValue({ ...PROPOSED_ROW });
    testInstallMock.installProposalTestCopy.mockResolvedValue({ ok: false, error: "the install gate refused it" });
    const out = (await handleAgentCreationRequestPropose(
      req("agent_creation_request_propose", SAMPLE_INPUT, NON_ADMIN),
    )) as { error?: string; structuredContent: { request: { status: string }; testInstall?: unknown } };
    expect(out.error).toBeUndefined();
    expect(out.structuredContent.request.status).toBe("proposed");
    expect(out.structuredContent.testInstall).toEqual({ installed: false, error: "the install gate refused it" });
    expect(storeMock.recordAgentCreationRequestProposalPackage).not.toHaveBeenCalledWith(
      expect.objectContaining({ proposalPackage: expect.objectContaining({ testInstall: expect.anything() }) }),
    );
  });

  it("a test install that is in place but failed a later step is recorded on the row, so the decision removes it", async () => {
    storeMock.createAgentCreationRequest.mockReturnValue({ ...PROPOSED_ROW });
    testInstallMock.installProposalTestCopy.mockImplementation((async (input: { keepOnProposal?: () => boolean }) => {
      input.keepOnProposal?.();
      return { ok: false, recorded: true, error: "its access could not be set" };
    }) as never);
    const out = (await handleAgentCreationRequestPropose(
      req("agent_creation_request_propose", SAMPLE_INPUT, NON_ADMIN),
    )) as { structuredContent: { testInstall?: unknown } };
    expect(out.structuredContent.testInstall).toEqual({ installed: false, error: "its access could not be set" });
    expect(storeMock.recordAgentCreationRequestProposalPackage).toHaveBeenLastCalledWith(
      expect.objectContaining({ proposalPackage: expect.objectContaining({ testInstall: { packageVersion: "0.1.0" } }) }),
    );
  });

  it("the test install reads the proposal's state and records itself on the proposal through the install road's lock", async () => {
    storeMock.createAgentCreationRequest.mockReturnValue({ ...PROPOSED_ROW });
    let seen: { stillPending?: () => boolean; keepOnProposal?: () => boolean } = {};
    testInstallMock.installProposalTestCopy.mockImplementation((async (input: typeof seen) => {
      seen = input;
      return { ok: true, templateId: "tmpl-test", packageVersion: "0.1.0" };
    }) as never);
    await handleAgentCreationRequestPropose(req("agent_creation_request_propose", SAMPLE_INPUT, NON_ADMIN));
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW });
    expect(seen.stillPending?.()).toBe(true);
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, status: "approved" });
    expect(seen.stillPending?.()).toBe(false);
    storeMock.recordAgentCreationRequestProposalPackage.mockReturnValue(false);
    expect(seen.keepOnProposal?.()).toBe(false);
    expect(storeMock.recordAgentCreationRequestProposalPackage).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "req-1", proposalPackage: expect.objectContaining({ testInstall: { packageVersion: "0.1.0" } }) }),
    );
  });

  it("an approval waits for a test install that is still being made, then removes it and installs", async () => {
    const { withInstallLock } = await import("../materialize-agent-package");
    let finishTestInstall!: () => void;
    const testInstallRunning = new Promise<void>((resolve) => {
      finishTestInstall = resolve;
    });
    const order: string[] = [];
    // The filing's test install holds the package's install lock and records itself on the proposal at its end.
    const filing = withInstallLock("@instance-ns/test-agent", async () => {
      order.push("test-install-started");
      await testInstallRunning;
      order.push("test-install-recorded");
    });
    testInstallMock.removeProposalTestCopy.mockImplementation(async () => {
      order.push("remove-test-install");
      return { ok: true, removed: true };
    });
    pipelineMock.installExtensionWithDependencies.mockImplementation(async () => {
      order.push("install-approved");
      return {};
    });
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: TESTED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "approved", publishResult: TESTED_PACKAGE });
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ ...PROPOSED_ROW, status: "published" });
    const approval = approve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["test-install-started"]);
    finishTestInstall();
    await Promise.all([filing, approval]);
    expect(order).toEqual(["test-install-started", "test-install-recorded", "remove-test-install", "install-approved"]);
  });

  it("a proposal that could not be built is not installed for a test", async () => {
    storeMock.createAgentCreationRequest.mockReturnValue({ ...PROPOSED_ROW });
    publisherMock.publishAgentPackageFromGitDir.mockRejectedValueOnce(new Error("publishAgentPackageFromGitDir: compile failed"));
    await handleAgentCreationRequestPropose(req("agent_creation_request_propose", SAMPLE_INPUT, NON_ADMIN));
    expect(testInstallMock.installProposalTestCopy).not.toHaveBeenCalled();
  });

  it("an edited proposal's new version replaces the test install", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, status: "rejected" });
    storeMock.editRejectedRequest.mockReturnValue({
      ...PROPOSED_ROW,
      packageVersion: "0.2.0",
      proposalSnapshot: { ...SAMPLE_INPUT, packageJson: { name: "@test/test-agent", version: "0.2.0" } },
    });
    testInstallMock.installProposalTestCopy.mockResolvedValue({ ok: true, templateId: "tmpl-test", packageVersion: "0.2.0" });
    const out = (await handleAgentCreationRequestEdit(
      req("agent_creation_request_edit", { id: "req-1", packageVersion: "0.2.0" }, NON_ADMIN),
    )) as { error?: string; structuredContent: { testInstall?: unknown } };
    expect(out.error).toBeUndefined();
    expect(testInstallMock.installProposalTestCopy).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-1", creatorId: "user-author", packageName: "@instance-ns/test-agent", packageVersion: "0.2.0" }),
    );
    expect(out.structuredContent.testInstall).toEqual({ installed: true, packageName: "@instance-ns/test-agent", packageVersion: "0.2.0" });
  });

  it("an edit after a failed removal first removes the old test install, as the administrator who rejected it", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...PROPOSED_ROW, status: "rejected", decidedBy: "user-admin", publishResult: TESTED_PACKAGE,
    });
    // The old test install is still in place: its template holds the published name,
    // so building the new version would be refused as a name collision.
    storeReadMock.templateRowsByPackageName.set("@instance-ns/test-agent", { id: "tmpl-test", orgId: "org-1" });
    const order: string[] = [];
    testInstallMock.removeProposalTestCopy.mockImplementation(async () => {
      order.push("remove-old-test-install");
      storeReadMock.templateRowsByPackageName.delete("@instance-ns/test-agent");
      return { ok: true, removed: true };
    });
    storeMock.editRejectedRequest.mockImplementation(() => {
      order.push("edit");
      return { ...PROPOSED_ROW, packageVersion: "0.2.0", proposalSnapshot: { ...SAMPLE_INPUT, packageJson: { name: "@test/test-agent", version: "0.2.0" } } };
    });
    testInstallMock.installProposalTestCopy.mockResolvedValue({ ok: true, templateId: "tmpl-test", packageVersion: "0.2.0" });
    const out = (await handleAgentCreationRequestEdit(
      req("agent_creation_request_edit", { id: "req-1", packageVersion: "0.2.0" }, NON_ADMIN),
    )) as { error?: string; code?: string };
    expect(out.error).toBeUndefined();
    expect(testInstallMock.removeProposalTestCopy).toHaveBeenCalledWith({
      requestId: "req-1", packageName: "@instance-ns/test-agent", orgId: "org-1", adminUserId: "user-admin", decided: DECIDED,
    });
    expect(order).toEqual(["remove-old-test-install", "edit"]);
    expect((out as { structuredContent?: { buildError?: unknown } }).structuredContent?.buildError).toBeUndefined();
    expect(publisherMock.publishAgentPackageFromGitDir).toHaveBeenCalled();
  });

  it("an edit whose old test install still cannot be removed is refused plainly, not as a name collision", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...PROPOSED_ROW, status: "rejected", decidedBy: "user-admin", publishResult: TESTED_PACKAGE,
    });
    testInstallMock.removeProposalTestCopy.mockResolvedValue({ ok: false, error: "the removal failed" });
    const out = (await handleAgentCreationRequestEdit(
      req("agent_creation_request_edit", { id: "req-1", packageVersion: "0.2.0" }, NON_ADMIN),
    )) as { error?: string; code?: string };
    expect(out.code).toBe("proposal_test_install_not_removed");
    expect(out.error).toMatch(/the removal failed/);
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
  });

  it("a rejection removes the test install, as the rejecting administrator", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: TESTED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "rejected", publishResult: TESTED_PACKAGE });
    const out = (await reject()) as { error?: string };
    expect(out.error).toBeUndefined();
    expect(testInstallMock.removeProposalTestCopy).toHaveBeenCalledWith({
      requestId: "req-1", packageName: "@instance-ns/test-agent", orgId: "org-1", adminUserId: "user-admin", decided: DECIDED,
    });
  });

  it("a rejection looks the test install up by its stored record even when the row carries no mark (a crash after the install)", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: PUBLISHED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "rejected", publishResult: PUBLISHED_PACKAGE });
    expect(((await reject()) as { error?: string }).error).toBeUndefined();
    expect(testInstallMock.removeProposalTestCopy).toHaveBeenCalledWith({
      requestId: "req-1", packageName: "@instance-ns/test-agent", orgId: "org-1", adminUserId: "user-admin", decided: DECIDED,
    });
  });

  it("an approval looks the test install up by its stored record even when the row carries no mark (a crash after the install)", async () => {
    storeReadMock.templateRowsByPackageName.set("@instance-ns/test-agent", { id: "tmpl-test", orgId: "org-1" });
    testInstallMock.proposalTestCopyHoldsName.mockResolvedValue(true);
    testInstallMock.removeProposalTestCopy.mockImplementation(async () => {
      storeReadMock.templateRowsByPackageName.delete("@instance-ns/test-agent");
      return { ok: true, removed: true };
    });
    pipelineMock.installExtensionWithDependencies.mockImplementation(async () => {
      storeReadMock.templateRowsByPackageName.set("@instance-ns/test-agent", { id: "tmpl-approved", orgId: "org-1" });
      return {};
    });
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: PUBLISHED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "approved", publishResult: PUBLISHED_PACKAGE });
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ ...PROPOSED_ROW, status: "published" });
    const out = (await approve()) as { error?: string; code?: string };
    expect(out.error).toBeUndefined();
    expect(out.code).toBeUndefined();
    expect(testInstallMock.proposalTestCopyHoldsName).toHaveBeenCalled();
    expect(testInstallMock.removeProposalTestCopy).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-1", packageName: "@instance-ns/test-agent" }),
    );
  });

  it("a rejection whose removal fails still rejects, and names the failure", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: TESTED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "rejected", publishResult: TESTED_PACKAGE });
    testInstallMock.removeProposalTestCopy.mockResolvedValue({ ok: false, error: "the removal failed" });
    const out = (await reject()) as { error?: string; structuredContent: { request: { status: string }; testInstallRemovalError?: string } };
    expect(out.error).toBeUndefined();
    expect(out.structuredContent.request.status).toBe("rejected");
    expect(out.structuredContent.testInstallRemovalError).toBe("the removal failed");
  });

  it("an approval removes the test install before it installs the approved version, and its own test install is no taken name", async () => {
    // The test install holds the name: an agent template under the published name.
    storeReadMock.templateRowsByPackageName.set("@instance-ns/test-agent", { id: "tmpl-test", orgId: "org-1" });
    testInstallMock.proposalTestCopyHoldsName.mockResolvedValue(true);
    const order: string[] = [];
    testInstallMock.removeProposalTestCopy.mockImplementation(async () => {
      order.push("remove-test-install");
      storeReadMock.templateRowsByPackageName.delete("@instance-ns/test-agent");
      return { ok: true, removed: true };
    });
    pipelineMock.installExtensionWithDependencies.mockImplementation(async () => {
      order.push("install-approved");
      storeReadMock.templateRowsByPackageName.set("@instance-ns/test-agent", { id: "tmpl-approved", orgId: "org-1" });
      return {};
    });
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: TESTED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "approved", publishResult: TESTED_PACKAGE });
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ ...PROPOSED_ROW, status: "published" });
    const out = (await approve()) as { error?: string; structuredContent?: { agentTemplateId?: string } };
    expect(out.error).toBeUndefined();
    expect(testInstallMock.proposalTestCopyHoldsName).toHaveBeenCalledWith({
      requestId: "req-1", packageName: "@instance-ns/test-agent", orgId: "org-1",
    });
    expect(order).toEqual(["remove-test-install", "install-approved"]);
    expect(testInstallMock.removeProposalTestCopy).toHaveBeenCalledWith({
      requestId: "req-1", packageName: "@instance-ns/test-agent", orgId: "org-1", adminUserId: "user-admin",
    });
    // The approved version is installed at the organization, as before.
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({
        packageName: "@instance-ns/test-agent",
        version: "0.1.0",
        rowOwnership: { ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" },
      }),
    );
    expect(out.structuredContent?.agentTemplateId).toBe("tmpl-approved");
  });

  it("an approval whose test install cannot be removed installs nothing and stays approved for a retry", async () => {
    testInstallMock.proposalTestCopyHoldsName.mockResolvedValue(true);
    testInstallMock.removeProposalTestCopy.mockResolvedValue({ ok: false, error: "the removal failed" });
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: TESTED_PACKAGE });
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...PROPOSED_ROW, status: "approved", publishResult: TESTED_PACKAGE });
    const out = (await approve()) as { error?: string; request?: { status: string } };
    expect(out.error).toBe("the removal failed");
    expect(out.request?.status).toBe("approved");
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  });

  it("a name held by something else than this request's test install is still refused at the approval", async () => {
    storeReadMock.templateRowsByPackageName.set("@instance-ns/test-agent", { id: "tmpl-other", orgId: "org-1" });
    testInstallMock.proposalTestCopyHoldsName.mockResolvedValue(false);
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...PROPOSED_ROW, publishResult: TESTED_PACKAGE });
    const out = (await approve()) as { error?: string; code?: string };
    expect(out.code).toBe("proposal_name_taken");
    expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
    expect(testInstallMock.removeProposalTestCopy).not.toHaveBeenCalled();
  });
});
