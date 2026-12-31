import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6315 — an administrator's proposal from a client other than the chat
// is published at once only by the rule of the approval decision: a blocker of
// the review's fixed rule check, or a missing report, leaves it `proposed`; its
// access is stated with the call (checked and written by the decision's own
// code) or it waits at `proposed` for the approval screen.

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
// cinatra#8895 — the limits on submissions have their own test, on Postgres.
const limitsMock = vi.hoisted(() => ({
  startSubmissionCheck: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
}));
vi.mock("@/lib/extension-submission-limits", () => limitsMock);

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

// The instance's operator-vendor segment. cinatra#2597 / cinatra#6332: the
// proposal build names the package `@<resolveInstanceVendorSegment()>/<packageSlug>`,
// whatever the author proposed, so the published identity is ALWAYS
// instance-scoped.
const INSTANCE_NS = "@instance-ns";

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
vi.mock("@/lib/extension-install-batch", () => pipelineMock);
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

// cinatra#6315 — the access check and the access write the approval decision
// uses (../agent-approval-access runs for real over these two).
const authzMock = vi.hoisted(() => ({
  assertTargetBelongsToActiveOrg: vi.fn(async () => ({})),
  assertCanInstallAtTarget: vi.fn(async () => undefined),
}));
vi.mock("../install-target-authz", () => authzMock);
const accessMock = vi.hoisted(() => ({ setExtensionInstallAccess: vi.fn(async () => undefined) }));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => accessMock);

import {
  handleAgentCreationRequestPropose as proposeHandler,
  handleAgentCreationRequestRetryPublish,
} from "../mcp/agent-creation-request-handlers";
import { handleAgentCreationReview } from "../agent-creation-review";
import { eachCheckRunsOnce } from "./each-check-runs-once";

const atItsCost = eachCheckRunsOnce(limitsMock.startSubmissionCheck, vi.mocked(handleAgentCreationReview));
const handleAgentCreationRequestPropose = atItsCost(proposeHandler);

function req(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  return {
    primitiveName: name,
    input,
    actor,
    mode: "deterministic",
  } as unknown as Parameters<typeof handleAgentCreationRequestPropose>[0];
}

const ADMIN = {
  actorType: "human" as const,
  source: "ui",
  userId: "user-admin",
  organizationId: "org-1",
  platformRole: "platform_admin",
};
// A platform_admin authoring via the DELEGATED-CHAT surface (the chat model
// acting on the user's behalf). `delegatedRestricted` is stamped by
// buildActorFromMcpContext for chat delegation. cinatra#538: the admin
// instant-grant must be withheld here so the chat model can't auto-publish
// N versions per turn.
const DELEGATED_CHAT_ADMIN = {
  actorType: "model" as const,
  source: "agent",
  userId: "user-admin",
  organizationId: "org-1",
  platformRole: "platform_admin",
  delegatedRestricted: true,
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

const ORG_TARGET = { level: "organization", id: "org-1" } as const;
const PUBLISHED_NAME = `${INSTANCE_NS}/test-agent`;
const ROW = {
  id: "req-1", orgId: "org-1", authorId: "user-admin", status: "proposed", reviewReport: CLEAN_REPORT,
  snapshotHash: "fakehash", packageName: "@test/test-agent", packageSlug: "test-agent",
  packageVersion: "0.1.0", proposalSnapshot: SAMPLE_INPUT,
};
const LINT_BLOCKER = {
  code: "OAS-LITERAL-SECRET", severity: "blocker", source: "rule-check",
  message: "A literal credential is in the flow.",
};

type ProposeAnswer = {
  error?: string;
  code?: string;
  requestId?: string;
  instantGrant?: boolean;
  structuredContent?: {
    request?: { id?: string; status?: string };
    accessScopeRequired?: string;
    agentTemplateId?: string | null;
    accessDecision?: unknown;
  };
};
const propose = (input: Record<string, unknown>, actor: Record<string, unknown> = ADMIN) =>
  handleAgentCreationRequestPropose(req("agent_creation_request_propose", input, actor)) as Promise<ProposeAnswer>;

function expectNothingApproved() {
  expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
  expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  expect(accessMock.setExtensionInstallAccess).not.toHaveBeenCalled();
  expect(auditMock.logAuditEventStrict).not.toHaveBeenCalledWith(expect.objectContaining({ operation: "approve" }));
}

describe("an administrator's proposal outside the chat (cinatra#6315)", () => {
  const metadata = new Map<string, unknown>();
  beforeEach(() => {
    vi.clearAllMocks();
    metadata.clear();
    dbMock.readMetadataValueFromDatabase.mockImplementation((k: string, d: unknown) => (metadata.has(k) ? metadata.get(k) : d));
    storeMock.computeSnapshotHash.mockReturnValue("fakehash");
    dbMock.readConnectorConfigFromDatabase.mockReturnValue({ allowSelfApproval: false });
    storeReadMock.readAgentTemplates.mockResolvedValue({ items: [], total: 0 });
    storeReadMock.templateRowsByPackageName.clear();
    storeMock.createAgentCreationRequest.mockReturnValue(ROW);
    // A decision that lands stores what comes with it, as the store's one statement does.
    storeMock.decideAgentCreationRequestCas.mockImplementation((input: { metadata?: { key: string; value: unknown } }) => {
      if (input.metadata) metadata.set(input.metadata.key, input.metadata.value);
      return { ...ROW, status: "approved" };
    });
    // The install writes the agent's template row under its published name.
    pipelineMock.installExtensionWithDependencies.mockImplementation(async () => {
      storeReadMock.templateRowsByPackageName.set(PUBLISHED_NAME, { id: "tmpl-1", orgId: "org-1" });
      return {};
    });
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ ...ROW, status: "published" });
    innerHandlersMock.createAgentBuilderPrimitiveHandlers.mockReturnValue({
      agent_source_write: vi.fn(async () => ({ written: true })),
      agent_source_write_files: vi.fn(async () => ({ written: true })),
    });
  });

  it("with a stated access scope and no blocker: published, and that access is written to the agent", async () => {
    const out = await propose({ ...SAMPLE_INPUT, accessTarget: ORG_TARGET });
    expect(out.error).toBeUndefined();
    expect(out.structuredContent?.request?.status).toBe("published");
    expect(out.structuredContent?.accessDecision).toEqual({ mode: "scoped", target: ORG_TARGET });
    // Checked as the approval decision checks it, before anything was saved.
    expect(authzMock.assertTargetBelongsToActiveOrg).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: "user-admin", organizationId: "org-1", platformRole: "platform_admin" }),
      ORG_TARGET,
      "org-1",
    );
    expect(authzMock.assertCanInstallAtTarget).toHaveBeenCalled();
    expect(accessMock.setExtensionInstallAccess).toHaveBeenCalledWith({
      kind: "agent_template",
      resourceId: "tmpl-1",
      policy: expect.objectContaining({ runExecuteVisibility: ["workspace"] }),
      installedFor: ORG_TARGET,
      installedByUserId: "user-admin",
    });
    expect(auditMock.logAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "approve",
        metadata: expect.objectContaining({
          decisionOrigin: "admin_authoring_instant_grant",
          accessScope: { level: "organization", id: "org-1" },
        }),
      }),
    );
  });

  it("after a failed install, the retry publishes with the access the administrator stated, not the default", async () => {
    const TEAM_TARGET = { level: "team", id: "team-ops" } as const;
    pipelineMock.installExtensionWithDependencies.mockRejectedValueOnce(new Error("registry unreachable"));
    const first = await propose({ ...SAMPLE_INPUT, accessTarget: TEAM_TARGET });
    expect(first.error).toBeDefined();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
    expect(accessMock.setExtensionInstallAccess).not.toHaveBeenCalled();

    storeMock.readAgentCreationRequestById.mockReturnValue({ ...ROW, status: "approved" });
    authzMock.assertTargetBelongsToActiveOrg.mockClear();
    const retried = (await handleAgentCreationRequestRetryPublish(
      req("agent_creation_request_retry_publish", { id: "req-1" }, ADMIN),
    )) as ProposeAnswer;
    expect(retried.error).toBeUndefined();
    // Checked again as the approval decision checks it, then written before the request is published.
    expect(authzMock.assertTargetBelongsToActiveOrg).toHaveBeenCalledWith(expect.anything(), TEAM_TARGET, "org-1");
    expect(accessMock.setExtensionInstallAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: "tmpl-1",
        policy: expect.objectContaining({ runExecuteVisibility: ["team:team-ops"] }),
      }),
    );
    expect(accessMock.setExtensionInstallAccess.mock.invocationCallOrder[0]).toBeLessThan(
      storeMock.markAgentCreationRequestPublished.mock.invocationCallOrder[0],
    );
  });

  it("an approval that does not land stores no access scope", async () => {
    storeMock.decideAgentCreationRequestCas.mockImplementation(() => {
      throw new storeMock.InvalidStateTransitionError("already decided");
    });
    const out = await propose({ ...SAMPLE_INPUT, accessTarget: { level: "team", id: "team-ops" } });
    expect(out.error).toBe("already decided");
    expect(dbMock.writeMetadataValueToDatabase).not.toHaveBeenCalled();
    expect(metadata.size).toBe(0);
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("a retry of a request with no recorded access scope publishes nothing", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({ ...ROW, status: "approved" });
    const out = (await handleAgentCreationRequestRetryPublish(
      req("agent_creation_request_retry_publish", { id: "req-1" }, ADMIN),
    )) as ProposeAnswer;
    expect(out.code).toBe("access_scope_missing");
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  });

  it("without an access scope: stays proposed for the approval screen, and says so", async () => {
    const out = await propose(SAMPLE_INPUT);
    expect(out.error).toBeUndefined();
    expect(out.structuredContent?.request?.status).toBe("proposed");
    expect(out.structuredContent?.accessScopeRequired).toMatch(/not published.*approval screen/);
    // Published to the registry under `proposed` like every queued proposal, not installed.
    expect(publisherMock.publishAgentPackageFromGitDir).toHaveBeenCalledWith(
      expect.objectContaining({ distTag: "proposed" }),
      expect.anything(),
    );
    expectNothingApproved();
  });

  it("with an access scope and a blocker of the fixed rule check in its report: stays proposed", async () => {
    storeMock.createAgentCreationRequest.mockReturnValue({
      ...ROW, reviewReport: { ...CLEAN_REPORT, ok: false, blockers: [LINT_BLOCKER] },
    });
    const out = await propose({ ...SAMPLE_INPUT, accessTarget: ORG_TARGET });
    expect(out).toMatchObject({ code: "review_blocked", requestId: "req-1", instantGrant: true });
    expect(out.error).toMatch(/OAS-LITERAL-SECRET.*saved as request 'req-1' and is not approved/);
    expectNothingApproved();
  });

  it("with an access scope and a review that breaks: nothing is saved (cinatra#8895)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(handleAgentCreationReview).mockRejectedValueOnce(new Error("review lane failed"));
    const out = await propose({ ...SAMPLE_INPUT, accessTarget: ORG_TARGET });
    log.mockRestore();
    expect(out).toMatchObject({ code: "review_report_missing" });
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expectNothingApproved();
  });

  it("an access scope the administrator may not grant is refused before anything is saved", async () => {
    authzMock.assertTargetBelongsToActiveOrg.mockRejectedValueOnce(new Error("team is not in this organization"));
    const out = await propose({ ...SAMPLE_INPUT, accessTarget: { level: "team", id: "team-elsewhere" } });
    expect(out).toMatchObject({ code: "target_forbidden", error: "team is not in this organization" });
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(handleAgentCreationReview).not.toHaveBeenCalled();
    expectNothingApproved();
  });

  it("from the chat the access scope publishes nothing: the proposal waits at proposed", async () => {
    const out = await propose(
      { ...SAMPLE_INPUT, accessTarget: ORG_TARGET },
      DELEGATED_CHAT_ADMIN,
    );
    expect(out.structuredContent?.request?.status).toBe("proposed");
    expect(authzMock.assertTargetBelongsToActiveOrg).not.toHaveBeenCalled();
    expectNothingApproved();
  });
});
