import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6407 — a new agent may name only agents that are installed on this
// instance at an approved version (maintainer decision of 2026-12-19). The
// proposal names them in a subflow (`FlowNode` metadata.cinatra.packageName)
// and as agent dependencies in its package.json; both lists must agree; the
// approval asks again and installs nothing but the new agent. The store and the
// publish tools are mocked as in agent-creation-request-handlers.test.ts; the
// install state of each named agent comes from the mocked trust reader.

const storeMock = vi.hoisted(() => ({
  createAgentCreationRequest: vi.fn(),
  readAgentCreationRequestById: vi.fn(),
  listAgentCreationRequests: vi.fn(() => []),
  editRejectedRequest: vi.fn(),
  decideAgentCreationRequestCas: vi.fn(),
  markAgentCreationRequestPublished: vi.fn(),
  markAgentCreationRequestNotificationSent: vi.fn(),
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

// The instance's operator-vendor segment. cinatra#2597: the REAL
// `agent_source_write_files` rewrites `package.json#name` UNCONDITIONALLY to
// `@<resolveInstanceVendorSegment()>/<packageSlug>`, and `agent_source_publish`
// reads the canonical name back off that same package.json — so the published
// identity is ALWAYS instance-scoped, whatever the author proposed. The mock
// below reproduces that rewrite instead of hiding it.

// Mock the handlers.ts circular target (materializeAndPublish lazy-imports it).
const innerHandlersMock = vi.hoisted(() => ({
  createAgentBuilderPrimitiveHandlers: vi.fn(() => ({
    agent_source_write: vi.fn(async () => ({ written: true })),
    agent_source_write_files: vi.fn(async () => ({ written: true })),
    agent_source_compile: vi.fn(async () => ({ compiled: true })),
    // cinatra#2597 — this used to return a bare `{ published: true }` with NO
    // packageName, which meant the namespace rewrite simply did not exist in
    // the test world. It now returns the namespace-rewritten canonical name the
    // real primitive returns. Every test that relies on THIS default uses
    // packageSlug "test-agent" (SAMPLE_INPUT), so the rewritten name is fixed;
    // the controlled-pair tests below install their own handler map and derive
    // it from the slug.
    //
    // The return type is annotated with every field OPTIONAL beyond `published`
    // so a per-test handler map that returns a narrower object stays assignable
    // to this mock — the real primitive can also return `{ error }` instead.
    agent_source_publish: vi.fn(
      async (): Promise<{
        published?: boolean;
        packageName?: string;
        packageVersion?: string;
        error?: string;
      }> => ({
        published: true,
        packageName: "@instance-ns/test-agent",
        packageVersion: "0.1.0",
      }),
    ),
  })),
}));
vi.mock("../mcp/handlers", () => innerHandlersMock);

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
  };
});
vi.mock("../store", () => storeReadMock);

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
}));
vi.mock("@/lib/instance-identity-store", () => identityMock);


type Trust =
  | { state: "installed-trusted"; version: string | null; tier: "trusted-signed" | "trusted-bootstrap" | "shipped" }
  | { state: "installed-untrusted"; reason: string }
  | { state: "not-installed" };
const trustMock = vi.hoisted(() => {
  const states = new Map<string, Trust>();
  return {
    states,
    readInstalledAgentTrust: vi.fn(
      async (...args: [packageName: string, orgId?: string, deps?: unknown]): Promise<Trust> =>
        states.get(args[0]) ?? { state: "not-installed" },
    ),
  };
});
vi.mock("@/lib/extension-install-anchor", () => ({ readInstalledAgentTrust: trustMock.readInstalledAgentTrust }));

const shippedMock = vi.hoisted(() => ({
  shippedRowImage: vi.fn(async (): Promise<{ sourceDir: string; version: string } | null> => null),
  isShippedRowSource: vi.fn(() => true),
}));
vi.mock("../install-from-package", () => shippedMock);

const batchMock = vi.hoisted(() => ({ installExtensionWithDependencies: vi.fn(async () => ({})) }));
vi.mock("@/lib/extension-install-batch", () => batchMock);
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
const canonicalStoreMock = vi.hoisted(() => ({ readInstalledExtensionsByPackageName: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => canonicalStoreMock);
const trustConfigMock = vi.hoisted(() => ({ recordInstanceLocalPublish: vi.fn(async () => undefined) }));
vi.mock("@/lib/extension-trust-config", () => trustConfigMock);

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestEdit,
  handleAgentCreationRequestDecide,
  installPublishedAgentThroughPipeline,
} from "../mcp/agent-creation-request-handlers";

function req(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

const NON_ADMIN = { actorType: "human" as const, source: "ui", userId: "user-author", organizationId: "org-1" };
const ADMIN = {
  actorType: "human" as const,
  source: "ui",
  userId: "user-admin",
  organizationId: "org-1",
  platformRole: "platform_admin",
};
const CLEAN_REPORT = { ok: true, blockers: [], warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };

// Made-up names only.
const LOCAL_AGENT = "@instance-ns/helper-agent";
const MARKET_AGENT = "@example-vendor/summary-agent";
const PENDING_AGENT = "@instance-ns/draft-helper-agent";
const INVENTED_AGENT = "@nowhere/imaginary-agent";

function subflowTo(packageName: string, id: string) {
  return {
    component_type: "FlowNode",
    id,
    name: id,
    metadata: { cinatra: { packageName } },
    subflow: { $component_ref: `${id}-flow` },
  };
}

function proposal(opts: { subflows: string[]; agentDeps: string[]; connectorDeps?: string[] }) {
  return {
    packageSlug: "parent-agent",
    packageName: "@test/parent-agent",
    packageVersion: "0.1.0",
    oas: {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      nodes: opts.subflows.map((name, i) => subflowTo(name, `step_${i}`)),
    },
    packageJson: {
      name: "@test/parent-agent",
      version: "0.1.0",
      cinatra: {
        kind: "agent",
        dependencies: [
          ...opts.agentDeps.map((packageName) => ({
            packageName,
            kind: "agent",
            edgeType: "runtime",
            requirement: "required",
            versionConstraint: { kind: "semver-range", range: "^1.0.0" },
          })),
          ...(opts.connectorDeps ?? []).map((packageName) => ({
            packageName,
            kind: "connector",
            edgeType: "runtime",
            requirement: "required",
            versionConstraint: { kind: "semver-range", range: "^1.0.0" },
          })),
        ],
      },
    },
    skillMd: null,
  };
}

function savedRow(input: ReturnType<typeof proposal>, extra: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    status: "proposed",
    authorId: "user-author",
    reviewReport: CLEAN_REPORT,
    snapshotHash: "fakehash",
    packageName: input.packageName,
    packageSlug: input.packageSlug,
    packageVersion: input.packageVersion,
    proposalSnapshot: { oas: input.oas, packageJson: input.packageJson, skillMd: null },
    ...extra,
  };
}

async function propose(input: ReturnType<typeof proposal>) {
  storeMock.createAgentCreationRequest.mockReturnValue(savedRow(input));
  return (await handleAgentCreationRequestPropose(req("agent_creation_request_propose", input, NON_ADMIN))) as {
    error?: string;
    code?: string;
    agents?: Array<{ packageName: string; reason: string }>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  storeMock.computeSnapshotHash.mockReturnValue("fakehash");
  storeMock.listAgentCreationRequests.mockReturnValue([]);
  dbMock.readConnectorConfigFromDatabase.mockReturnValue({ allowSelfApproval: false });
  storeReadMock.readAgentTemplates.mockResolvedValue({ items: [], total: 0 });
  storeReadMock.templateRowsByPackageName.clear();
  betterAuthDbMock.countOtherPlatformAdmins.mockResolvedValue(1);
  trustMock.states.clear();
  // An agent installed from the instance's own local registry (its approval recorded).
  trustMock.states.set(LOCAL_AGENT, { state: "installed-trusted", version: "1.0.0", tier: "trusted-bootstrap" });
  // An agent installed from the marketplace (signature and source accepted).
  trustMock.states.set(MARKET_AGENT, { state: "installed-trusted", version: "1.1.0", tier: "trusted-signed" });
});

describe("a proposal names only installed, approved agents (cinatra#6407)", () => {
  it("an agent installed from the local registry passes", async () => {
    const out = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
    expect(trustMock.readInstalledAgentTrust).toHaveBeenCalledWith(LOCAL_AGENT, "org-1", expect.anything());
  });

  it("an agent installed from the marketplace passes", async () => {
    const out = await propose(proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] }));
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
  });

  it("an agent shipped in the image (or synced from the development lock) passes", async () => {
    const shipped = "@example-vendor/shipped-helper-agent";
    trustMock.states.set(shipped, { state: "installed-trusted", version: "2.0.0", tier: "shipped" });
    const out = await propose(proposal({ subflows: [shipped], agentDeps: [shipped] }));
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
  });

  it("the check asks the shipped-row judgement for kind agent", async () => {
    await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
    const deps = (trustMock.readInstalledAgentTrust.mock.calls[0] as unknown[])[2] as {
      shippedImage: (row: unknown) => Promise<boolean>;
    };
    const row = { packageName: LOCAL_AGENT };
    shippedMock.shippedRowImage.mockResolvedValueOnce({ sourceDir: "extensions/x/y", version: "1.0.0" });
    expect(await deps.shippedImage(row)).toBe(true);
    expect(shippedMock.shippedRowImage).toHaveBeenCalledWith(row, "agent");
    shippedMock.shippedRowImage.mockResolvedValueOnce(null);
    expect(await deps.shippedImage(row)).toBe(false);
  });

  it("a proposal that names no agent reads nothing", async () => {
    const out = await propose(proposal({ subflows: [], agentDeps: [] }));
    expect(out.error).toBeUndefined();
    expect(trustMock.readInstalledAgentTrust).not.toHaveBeenCalled();
  });

  it("refuses a pending proposal, naming it, and saves nothing", async () => {
    storeMock.listAgentCreationRequests.mockReturnValue([
      { packageName: "@author/draft-helper-agent", packageSlug: "draft-helper-agent", status: "proposed" },
    ] as never);
    const out = await propose(proposal({ subflows: [PENDING_AGENT], agentDeps: [PENDING_AGENT] }));
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.agents).toEqual([
      { packageName: PENDING_AGENT, reason: "not approved: it is a proposal that waits for a decision" },
    ]);
    expect(out.error).toBe(
      "This agent cannot be proposed: it names an agent that is not available here. A new agent may use only " +
        "agents that are installed on this instance at an approved version. " +
        `${PENDING_AGENT}: not approved: it is a proposal that waits for a decision. ` +
        "An administrator has to install or approve it first, or the flow has to do without it. " +
        "The proposal was not saved.",
    );
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("refuses a marketplace agent that is not installed, naming it", async () => {
    const notInstalled = "@example-vendor/translate-agent";
    const out = await propose(proposal({ subflows: [notInstalled], agentDeps: [notInstalled] }));
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.agents).toEqual([{ packageName: notInstalled, reason: "not installed on this instance" }]);
    expect(out.error).toContain(`${notInstalled}: not installed on this instance.`);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("refuses an invented name, naming it", async () => {
    const out = await propose(proposal({ subflows: [INVENTED_AGENT], agentDeps: [INVENTED_AGENT] }));
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.agents).toEqual([{ packageName: INVENTED_AGENT, reason: "not installed on this instance" }]);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("refuses an installed agent that did not pass the trust check, with its reason", async () => {
    trustMock.states.set(MARKET_AGENT, { state: "installed-untrusted", reason: "its install does not pass the trust check (x)" });
    const out = await propose(proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] }));
    expect(out.agents).toEqual([
      { packageName: MARKET_AGENT, reason: "not approved: its install does not pass the trust check (x)" },
    ]);
  });

  it("names every unavailable agent, the subflow-only and the dependency-only ones too", async () => {
    const out = await propose(proposal({ subflows: [LOCAL_AGENT, INVENTED_AGENT], agentDeps: [LOCAL_AGENT, PENDING_AGENT] }));
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.agents?.map((a) => a.packageName)).toEqual([PENDING_AGENT, INVENTED_AGENT].sort());
  });

  it("refuses a subflow whose agent is not declared as a dependency (lists disagree)", async () => {
    const out = await propose(proposal({ subflows: [LOCAL_AGENT, MARKET_AGENT], agentDeps: [LOCAL_AGENT] }));
    expect(out.code).toBe("proposal_agent_lists_disagree");
    expect(out.error).toBe(
      "This agent cannot be proposed: the agents its flow uses and the agents its package.json declares must be " +
        `the same. Used in a subflow but not declared in cinatra.dependencies with kind "agent": ${MARKET_AGENT}. ` +
        "The proposal was not saved.",
    );
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("refuses a declared agent dependency that no subflow uses (lists disagree)", async () => {
    const out = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT, MARKET_AGENT] }));
    expect(out.code).toBe("proposal_agent_lists_disagree");
    expect(out.error).toContain(`Declared as an agent dependency but used in no subflow: ${MARKET_AGENT}.`);
  });

  it("a connector dependency is not an agent and is not checked here", async () => {
    const out = await propose(
      proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT], connectorDeps: ["@example-vendor/mail-connector"] }),
    );
    expect(out.error).toBeUndefined();
    expect(trustMock.readInstalledAgentTrust).not.toHaveBeenCalledWith("@example-vendor/mail-connector", "org-1", expect.anything());
  });

  it("an edit of a rejected proposal is checked the same way", async () => {
    const input = proposal({ subflows: [INVENTED_AGENT], agentDeps: [INVENTED_AGENT] });
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(proposal({ subflows: [], agentDeps: [] }), { status: "rejected" }));
    const out = (await handleAgentCreationRequestEdit(
      req("agent_creation_request_edit", { id: "req-1", oas: input.oas, packageJson: input.packageJson }, NON_ADMIN),
    )) as { code?: string };
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
  });
});

describe("the approval asks again and installs nothing but the new agent (cinatra#6407)", () => {
  const approve = () =>
    handleAgentCreationRequestDecide(
      req(
        "agent_creation_request_decide",
        { id: "req-1", decision: "approve", expectedSnapshotHash: "fakehash", accessTarget: { level: "organization", id: "org-1" } },
        ADMIN,
      ),
    ) as Promise<{ error?: string; code?: string; request?: unknown }>;

  it("refuses the approval when a named agent is no longer installed: nothing is decided or published", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] })));
    trustMock.states.delete(MARKET_AGENT);
    const out = await approve();
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.error).toBe(
      "This agent cannot be approved: it names an agent that is not available here. A new agent may use only " +
        "agents that are installed on this instance at an approved version. " +
        `${MARKET_AGENT}: not installed on this instance. ` +
        "An administrator has to install or approve it first, or the flow has to do without it. " +
        "Nothing was decided and nothing was installed.",
    );
    expect(out.request).toBeUndefined();
    expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
    expect(innerHandlersMock.createAgentBuilderPrimitiveHandlers).not.toHaveBeenCalled();
    expect(batchMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("approves a proposal whose named agents are installed and approved", async () => {
    const input = proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] });
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(input, { authorId: "user-other" }));
    storeMock.decideAgentCreationRequestCas.mockReturnValue(savedRow(input, { status: "approved" }));
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ id: "req-1", status: "published" });
    const out = await approve();
    expect(out.error).toBeUndefined();
    expect(storeMock.decideAgentCreationRequestCas).toHaveBeenCalled();
  });

  it("the approval's install installs one package, the new agent, and refuses to fetch any other agent", async () => {
    await installPublishedAgentThroughPipeline({
      packageName: "@instance-ns/parent-agent",
      packageVersion: "0.1.0",
      integrity: "sha512-abc",
      publisherUserId: "user-admin",
      publisherOrgId: "org-1",
    });
    expect(batchMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(batchMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({
        packageName: "@instance-ns/parent-agent",
        allowedRootKinds: ["agent"],
        agentDependencies: "refuse",
      }),
    );
  });
});
