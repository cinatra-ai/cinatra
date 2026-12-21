import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6317 — a person who may edit an installed agent made in the chat
// proposes a new version of it from the chat. It is reviewed, published and
// approved like every proposal, and the approval installs it as an UPDATE of
// that agent through the shared install pipeline; when that update fails, the
// installed version stays (nothing after the install runs, `latest` stays).
// Who may: the authorization kernel's `agent.update` on that agent, within its
// access scope. The store, the publisher and the pipeline's entry are stood in
// as in agent-creation-named-agents-6407.test.ts; the permission kernel
// (`can`) and the access-scope rule are the real ones. Made-up agents only.
// agent-creation-approval-scope.integration.test.ts runs the same road on a
// real database and the real install pipeline, with archive and removal.

const storeMock = vi.hoisted(() => ({
  createAgentCreationRequest: vi.fn(),
  readAgentCreationRequestById: vi.fn(),
  listAgentCreationRequests: vi.fn((): unknown[] => []),
  editRejectedRequest: vi.fn(),
  decideAgentCreationRequestCas: vi.fn(),
  markAgentCreationRequestPublished: vi.fn(),
  markAgentCreationRequestNotificationSent: vi.fn(),
  recordAgentCreationRequestProposalPackage: vi.fn(() => true),
  computeSnapshotHash: vi.fn(() => "fakehash"),
  AgentCreationRequestNotFoundError: class extends Error {},
  StaleProposalError: class extends Error {},
  InvalidStateTransitionError: class extends Error {},
}));
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit-1" })) }));
vi.mock("@/lib/database", () => ({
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
vi.mock("@/lib/better-auth-db", () => ({
  countOtherPlatformAdmins: vi.fn(async () => 1),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));

const sourceTools = vi.hoisted(() => ({
  agent_source_write: vi.fn(async () => ({ written: true })),
  agent_source_write_files: vi.fn(async () => ({ written: true })),
}));
vi.mock("../mcp/handlers", () => ({ createAgentBuilderPrimitiveHandlers: vi.fn(() => sourceTools) }));

const publisherMock = vi.hoisted(() => ({
  publishAgentPackageFromGitDir: vi.fn(
    async (input: {
      agentDir: string;
      beforeRegistryWrite?: (p: { packageName: string; packageVersion: string; integrity: string }) => Promise<void>;
    }): Promise<Record<string, unknown>> => {
      const { readFile } = await import("node:fs/promises");
      const pkg = JSON.parse(await readFile(`${input.agentDir}/package.json`, "utf8")) as { name: string; version: string };
      const integrity = "sha512-Zml4dHVyZS1ieXRlcw==";
      await input.beforeRegistryWrite?.({ packageName: pkg.name, packageVersion: pkg.version, integrity });
      return { packageName: pkg.name, packageVersion: pkg.version, published: true, alreadyPublished: false, integrity };
    },
  ),
  isVersionPublished: vi.fn(async () => true),
  setRegistryDistTag: vi.fn(async () => undefined),
}));
vi.mock("../verdaccio/client", () => publisherMock);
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

// The installed agent: its template row and its install row.
type Template = { id: string; orgId: string | null; ownerLevel: string | null; ownerId: string | null; packageVersion: string };
const installed = vi.hoisted(() => ({
  templates: new Map<string, Template>(),
  rows: new Map<string, Array<{ status: string; kind: string; source: { version: string } }>>(),
}));
vi.mock("../store", () => ({
  readAgentTemplates: vi.fn(async () => ({ items: [], total: 0 })),
  readAgentTemplateByPackageName: vi.fn(async (name: string) => installed.templates.get(name) ?? null),
  updateAgentTemplate: vi.fn(async () => undefined),
  updateAgentTemplateOrigin: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) => installed.rows.get(name) ?? []),
}));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
const pipelineMock = vi.hoisted(() => ({ installExtensionWithDependencies: vi.fn(async () => ({})) }));
vi.mock("@/lib/extension-install-batch", () => pipelineMock);
vi.mock("@/lib/extension-trust-config", () => ({ recordInstanceLocalPublish: vi.fn(async () => undefined) }));
vi.mock("../agent-template-identity", () => ({
  claimOfAuthorizedTemplate: vi.fn(() => ({})),
  preflightAgentPublishClaim: vi.fn(async () => null),
}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@cinatra-ai/notifications/server", () => ({ createNotificationForRecipient: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: vi.fn(async () => ({ token: "t" as string | null })),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForServer: vi.fn(async () => ({ token: null })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "instance-ns" })),
  markFirstPublishedIfCurrentScope: vi.fn(),
}));
vi.mock("@/lib/extension-install-anchor", () => ({ readInstalledAgentTrust: vi.fn(async () => ({ state: "not-installed" })) }));
vi.mock("../install-from-package", () => ({ shippedRowImage: vi.fn(async () => null), isShippedRowSource: vi.fn(() => true) }));

// Who the actor is in the organization: its organization role, its role
// grants and its teams. The kernel (`can`) and the access-scope rule are real.
const people = vi.hoisted(() => ({
  orgRoles: new Map<string, "org_owner" | "org_admin" | "member">(),
  grants: new Map<string, string[]>(),
  teams: new Map<string, string[]>(),
}));
vi.mock("../auth-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-policy")>()),
  actorContextFromMcpRequest: vi.fn(async (actor: { userId?: string }, orgId: string) => ({
    principalId: actor.userId,
    principalType: "User",
    organizationId: orgId,
    teamIds: people.teams.get(actor.userId ?? "") ?? [],
    projectIds: [],
  })),
}));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: vi.fn(async (_orgId: string, userId: string) => people.orgRoles.get(userId)),
}));
vi.mock("@/lib/authz/role-grant-store", () => ({
  resolveEffectiveRoleNamesForUser: vi.fn(async (userId: string) => people.grants.get(userId) ?? []),
}));

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestEdit,
  handleAgentCreationRequestDecide,
} from "../mcp/agent-creation-request-handlers";

function req(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

const EDITOR = { actorType: "human" as const, source: "ui", userId: "user-editor", organizationId: "org-1" };
const DEVELOPER = { actorType: "human" as const, source: "ui", userId: "user-developer", organizationId: "org-1" };
const MEMBER = { actorType: "human" as const, source: "ui", userId: "user-member", organizationId: "org-1" };
const ADMIN = { actorType: "human" as const, source: "ui", userId: "user-admin", organizationId: "org-1", platformRole: "platform_admin" };
const CLEAN_REPORT = { ok: true, blockers: [], warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };

// A made-up agent created in the chat, installed at 0.1.0.
const SLUG = "meadow-notes-agent";
const AGENT = `@instance-ns/${SLUG}`;

function proposal(version: string) {
  return {
    packageSlug: SLUG,
    packageName: AGENT,
    packageVersion: version,
    oas: { agentspec_version: "26.1.0", component_type: "Flow", name: SLUG, description: `notes ${version}` },
    packageJson: { name: AGENT, version, license: "MIT", cinatra: { kind: "agent" } },
    skillMd: null,
  };
}

function savedRow(input: ReturnType<typeof proposal>, extra: Record<string, unknown> = {}) {
  return {
    id: "req-2",
    orgId: "org-1",
    status: "proposed",
    authorId: "user-editor",
    reviewReport: CLEAN_REPORT,
    snapshotHash: "fakehash",
    packageName: input.packageName,
    packageSlug: input.packageSlug,
    packageVersion: input.packageVersion,
    proposalSnapshot: { oas: input.oas, packageJson: input.packageJson, skillMd: null },
    publishResult: null,
    ...extra,
  };
}

/** The row of a proposal whose version is in the local registry (cinatra#6332). */
function publishedProposalRow(version: string) {
  return savedRow(proposal(version), {
    publishResult: {
      stage: "proposal",
      snapshotHash: "fakehash",
      packageName: AGENT,
      packageVersion: version,
      integrity: "sha512-Zml4dHVyZS1ieXRlcw==",
      origin: { destinationId: null, scope: "@instance-ns", registryUrl: "http://registry.fixture.test" },
    },
  });
}

type Answer = {
  error?: string;
  code?: string;
  request?: { status?: string };
  structuredContent?: {
    updateOf?: unknown;
    collisionWarning?: string;
    buildError?: { code?: string };
    agentTemplateId?: string | null;
  };
};

async function propose(version: string, actor: Record<string, unknown> = EDITOR): Promise<Answer> {
  const input = proposal(version);
  storeMock.createAgentCreationRequest.mockReturnValue(savedRow(input));
  return (await handleAgentCreationRequestPropose(req("agent_creation_request_propose", input, actor))) as Answer;
}

async function approve(): Promise<Answer> {
  return (await handleAgentCreationRequestDecide(
    req(
      "agent_creation_request_decide",
      { id: "req-2", decision: "approve", expectedSnapshotHash: "fakehash", accessTarget: { level: "organization", id: "org-1" } },
      ADMIN,
    ),
  )) as Answer;
}

function installAgent(opts: { ownerLevel?: string; ownerId?: string; createdInChat?: boolean } = {}) {
  installed.templates.set(AGENT, {
    id: "tmpl-meadow",
    orgId: "org-1",
    ownerLevel: opts.ownerLevel ?? "organization",
    ownerId: opts.ownerId ?? "org-1",
    packageVersion: "0.1.0",
  });
  installed.rows.set(AGENT, [{ status: "active", kind: "agent", source: { version: "0.1.0" } }]);
  // The proposal that created it, published under its name.
  storeMock.listAgentCreationRequests.mockReturnValue(
    opts.createdInChat === false
      ? []
      : [{ id: "req-1", status: "published", packageSlug: SLUG, publishResult: { packageName: AGENT, packageVersion: "0.1.0" } }],
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  installed.templates.clear();
  installed.rows.clear();
  people.orgRoles.clear();
  people.grants.clear();
  people.teams.clear();
  people.orgRoles.set("user-editor", "org_admin");
  people.orgRoles.set("user-developer", "member");
  people.grants.set("user-developer", ["developer"]);
  people.orgRoles.set("user-member", "member");
  storeMock.computeSnapshotHash.mockReturnValue("fakehash");
  storeMock.listAgentCreationRequests.mockReturnValue([]);
  installAgent();
});

describe("a new version of an installed chat-created agent, proposed from the chat (cinatra#6317)", () => {
  it("is filed, published to the local registry as that version, and named as an update of the installed agent", async () => {
    const out = await propose("0.2.0");
    expect(out.error).toBeUndefined();
    expect(out.structuredContent?.buildError).toBeUndefined();
    expect(out.structuredContent?.collisionWarning).toBeUndefined();
    expect(out.structuredContent?.updateOf).toEqual({ packageName: AGENT, installedVersion: "0.1.0" });
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
    expect(publisherMock.publishAgentPackageFromGitDir).toHaveBeenCalledTimes(1);
    expect(storeMock.recordAgentCreationRequestProposalPackage).toHaveBeenCalledWith(
      expect.objectContaining({ proposalPackage: expect.objectContaining({ packageName: AGENT, packageVersion: "0.2.0" }) }),
    );
    // Published, not installed: only the approval installs.
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("a person with the developer role (agent.update) may propose it too", async () => {
    const out = await propose("0.2.0", DEVELOPER);
    expect(out.error).toBeUndefined();
    expect(out.structuredContent?.updateOf).toEqual({ packageName: AGENT, installedVersion: "0.1.0" });
  });

  it("the approval installs it as an update of the installed agent through the install pipeline", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue(publishedProposalRow("0.2.0"));
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...publishedProposalRow("0.2.0"), status: "approved" });
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ ...publishedProposalRow("0.2.0"), status: "published" });
    const out = await approve();
    expect(out.error).toBeUndefined();
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: AGENT, version: "0.2.0", rootAction: "update", allowedRootKinds: ["agent"] }),
    );
    // The registry's latest moves to the new version; the agent keeps its template.
    expect(publisherMock.setRegistryDistTag).toHaveBeenCalledWith(
      { packageName: AGENT, tag: "latest", version: "0.2.0" },
      expect.anything(),
    );
    expect(storeMock.markAgentCreationRequestPublished).toHaveBeenCalled();
    expect(out.structuredContent?.agentTemplateId).toBe("tmpl-meadow");
  });

  it("a failed update keeps the installed version: nothing after the install runs and latest stays", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue(publishedProposalRow("0.2.0"));
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...publishedProposalRow("0.2.0"), status: "approved" });
    pipelineMock.installExtensionWithDependencies.mockRejectedValueOnce(new Error("the new version did not activate"));
    const out = await approve();
    expect(out.error).toBe(`${AGENT}@0.2.0 could not be installed: the new version did not activate`);
    expect(out.request?.status).toBe("approved");
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: AGENT, version: "0.2.0", rootAction: "update" }),
    );
    expect(publisherMock.setRegistryDistTag).not.toHaveBeenCalled();
    expect(sourceTools.agent_source_write).not.toHaveBeenCalled();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  });

  it("refuses a person who may not edit the agent, and saves and publishes nothing", async () => {
    const out = await propose("0.2.0", MEMBER);
    expect(out.code).toBe("proposal_update_not_permitted");
    expect(out.error).toBe(
      `${AGENT} is an installed agent, and this proposal would change it. Only a person who may edit that ` +
        "agent can propose a new version of it. The proposal was not saved.",
    );
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
  });

  it("refuses a person outside the agent's access scope, even with agent.update", async () => {
    installAgent({ ownerLevel: "team", ownerId: "team-meadow" });
    expect((await propose("0.2.0")).code).toBe("proposal_update_not_permitted");
    people.teams.set("user-editor", ["team-meadow"]);
    expect((await propose("0.2.0")).error).toBeUndefined();
  });

  it("refuses a version that is not higher than the installed one", async () => {
    for (const version of ["0.1.0", "0.0.9"]) {
      const out = await propose(version);
      expect(out.code).toBe("proposal_update_version_not_newer");
      expect(out.error).toContain(`${AGENT} is installed at 0.1.0.`);
    }
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("an edit of a rejected new version asks the same question", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...savedRow(proposal("0.2.0")),
      status: "rejected",
      authorId: "user-member",
    });
    const out = (await handleAgentCreationRequestEdit(
      req("agent_creation_request_edit", { id: "req-2", packageVersion: "0.3.0" }, MEMBER),
    )) as Answer;
    expect(out.code).toBe("proposal_update_not_permitted");
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
  });

  it("an installed agent that was not created in the chat keeps its name: the build refuses it as taken", async () => {
    installAgent({ createdInChat: false });
    const out = await propose("0.2.0");
    expect(out.structuredContent?.updateOf).toBeUndefined();
    expect(out.structuredContent?.buildError?.code).toBe("proposal_name_taken");
  });

  it("after the agent was removed, a proposal under its name is a new agent again", async () => {
    installed.templates.clear();
    installed.rows.clear();
    const out = await propose("0.3.0", MEMBER);
    expect(out.error).toBeUndefined();
    expect(out.structuredContent?.updateOf).toBeUndefined();
    expect(out.structuredContent?.buildError).toBeUndefined();
  });
});
