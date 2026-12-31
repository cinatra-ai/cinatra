import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
  // A retry of an approved request applies the access its approval recorded (cinatra#6315): this file
  // tests other refusals of the retry, so every request has an approved access scope on record.
  readMetadataValueFromDatabase: vi.fn((k: string, d: unknown) =>
    k.startsWith("agent_creation_approved_access:") ? { level: "organization", id: "org-1" } : d),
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
// The recorded access is checked and written by the real module in its own test; here both steps pass.
vi.mock("../agent-approval-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-approval-access")>()),
  agentApprovalAccessTargetRefusal: vi.fn(async () => null),
  applyAgentApprovalAccess: vi.fn(async () => null),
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
// cinatra#6408 — the registry read the install planner uses (`fetchRegistryExtensionSummary`):
// by default the registry lists exactly the installed version of each agent;
// `registryMock.versions` lists others.
const registryMock = vi.hoisted(() => ({ versions: new Map<string, string[]>(), hiddenFromRanges: new Set<string>() }));
const pipelineMock = vi.hoisted(() => ({
  installExtensionWithDependencies: vi.fn(async () => ({})),
  fetchRegistryExtensionSummary: vi.fn(async (packageName: string, versionOrRange: string) => {
    const semver = (await import("semver")).default;
    const trust = agentTrustMock.states.get(packageName);
    const listed =
      registryMock.versions.get(packageName) ??
      (trust?.state === "installed-trusted" && trust.version ? [trust.version] : []);
    const exact = semver.valid(versionOrRange) !== null;
    const version = exact
      ? listed.includes(versionOrRange) ? versionOrRange : null
      : semver.maxSatisfying(listed.filter((v) => !registryMock.hiddenFromRanges.has(`${packageName}@${v}`)), versionOrRange);
    if (!version) {
      throw Object.assign(new Error(`no published version of ${packageName} satisfies "${versionOrRange}"`), exact ? {} : { code: "NO_SATISFYING_VERSION" });
    }
    return { resolvedVersion: version, kind: "agent", manifest: {} };
  }),
}));
vi.mock("@/lib/extension-install-batch", () => pipelineMock);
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


type Trust =
  | { state: "installed-trusted"; version: string | null; tier: "trusted-signed" | "trusted-bootstrap" | "shipped" }
  | { state: "installed-untrusted"; reason: string }
  | { state: "not-installed" };
const agentTrustMock = vi.hoisted(() => {
  const states = new Map<string, Trust>();
  return {
    states,
    readInstalledAgentTrust: vi.fn(
      async (...args: [packageName: string, orgId?: string, deps?: unknown]): Promise<Trust> =>
        states.get(args[0]) ?? { state: "not-installed" },
    ),
  };
});
vi.mock("@/lib/extension-install-anchor", () => ({ readInstalledAgentTrust: agentTrustMock.readInstalledAgentTrust }));

const shippedMock = vi.hoisted(() => ({
  shippedRowImage: vi.fn(async (): Promise<{ sourceDir: string; version: string } | null> => null),
  isShippedRowSource: vi.fn(() => true),
}));
vi.mock("../install-from-package", () => shippedMock);

// cinatra#6408 — the host places the steps of each named agent from its
// installed package; here the installed flow of an installed agent is a
// fixture (embedded-agent-copy-6408.test.ts reads a real package folder).
const installedFlowMock = vi.hoisted(() => ({ flows: new Map<string, Record<string, unknown> | null>() }));
vi.mock("../embedded-agent-copy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../embedded-agent-copy")>()),
  installedAgentFlowReader: () => async (packageName: string) => {
    const trust = agentTrustMock.states.get(packageName);
    // A flow set to null here is one the host cannot read.
    if (trust?.state !== "installed-trusted" || installedFlowMock.flows.get(packageName) === null) return null;
    return {
      packageName,
      version: trust.version ?? "0.0.0",
      flow: installedFlowMock.flows.get(packageName) ?? {
        component_type: "Flow",
        id: "installed",
        name: "installed",
        $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start" } },
      },
    };
  },
}));


import {
  handleAgentCreationRequestPropose as proposeHandler,
  handleAgentCreationRequestEdit as editHandler,
  handleAgentCreationRequestDecide,
  handleAgentCreationRequestRetryPublish,
  installPublishedAgentThroughPipeline,
  agentDependencyRefusalOf,
} from "../mcp/agent-creation-request-handlers";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { handleAgentCreationReview } from "../agent-creation-review";
import { eachCheckRunsOnce } from "./each-check-runs-once";

const atItsCost = eachCheckRunsOnce(limitsMock.startSubmissionCheck, vi.mocked(handleAgentCreationReview));
const handleAgentCreationRequestPropose = atItsCost(proposeHandler);
const handleAgentCreationRequestEdit = atItsCost(editHandler);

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

function proposal(opts: {
  subflows: string[];
  agentDeps: string[];
  connectorDeps?: string[];
  /** The agent dependencies' constraint (default: the range ^1.0.0). */
  agentConstraint?: { kind: "semver-range"; range: string } | { kind: "exact"; version: string };
  /** cinatra.dependencies entries declared without a kind. */
  kindlessDeps?: string[];
  /** The agent dependencies' requirement and edge type (default: required, runtime). */
  agentRequirement?: "required" | "optional";
  agentEdgeType?: "runtime" | "peer";
}) {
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
            edgeType: opts.agentEdgeType ?? "runtime",
            requirement: opts.agentRequirement ?? "required",
            versionConstraint: opts.agentConstraint ?? { kind: "semver-range", range: "^1.0.0" },
          })),
          ...(opts.kindlessDeps ?? []).map((packageName) => ({
            packageName,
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
  agentTrustMock.states.clear();
  registryMock.versions.clear();
  registryMock.hiddenFromRanges.clear();
  // An agent installed from the instance's own local registry (its approval recorded).
  agentTrustMock.states.set(LOCAL_AGENT, { state: "installed-trusted", version: "1.0.0", tier: "trusted-bootstrap" });
  // An agent installed from the marketplace (signature and source accepted).
  agentTrustMock.states.set(MARKET_AGENT, { state: "installed-trusted", version: "1.1.0", tier: "trusted-signed" });
});

describe("a proposal names only installed, approved agents (cinatra#6407)", () => {
  it("an agent installed from the local registry passes", async () => {
    const out = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
    expect(agentTrustMock.readInstalledAgentTrust).toHaveBeenCalledWith(LOCAL_AGENT, "org-1", expect.anything());
  });

  it("an agent installed from the marketplace passes", async () => {
    const out = await propose(proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] }));
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
  });

  it("an agent shipped in the image (or synced from the development lock) passes", async () => {
    const shipped = "@example-vendor/shipped-helper-agent";
    // At a version the declared ^1.0.0 admits (cinatra#6408: the install takes that version).
    agentTrustMock.states.set(shipped, { state: "installed-trusted", version: "1.4.0", tier: "shipped" });
    const out = await propose(proposal({ subflows: [shipped], agentDeps: [shipped] }));
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
  });

  it("the check asks the shipped-row judgement for kind agent", async () => {
    await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
    const deps = (agentTrustMock.readInstalledAgentTrust.mock.calls[0] as unknown[])[2] as {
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
    expect(agentTrustMock.readInstalledAgentTrust).not.toHaveBeenCalled();
  });

  const memberText = (name: string) =>
    "This agent cannot be proposed: it names an agent that is not available here. A new agent may use only " +
    "agents that are installed on this instance at an approved version. " +
    `${name}: not installed on this instance at an approved version. ` +
    "An administrator has to install or approve it first, or the flow has to do without it. " +
    "The proposal was not saved.";

  it("a member cannot tell a colleague's pending proposal from an invented name; nothing is saved or published", async () => {
    storeMock.listAgentCreationRequests.mockReturnValue([
      { packageName: "@author/draft-helper-agent", packageSlug: "draft-helper-agent", status: "proposed", authorId: "user-colleague" },
    ] as never);
    const pending = await propose(proposal({ subflows: [PENDING_AGENT], agentDeps: [PENDING_AGENT] }));
    expect(pending.code).toBe("proposal_names_unavailable_agent");
    expect(pending.error).toBe(memberText(PENDING_AGENT));
    expect(pending.agents).toEqual([
      { packageName: PENDING_AGENT, reason: "not installed on this instance at an approved version" },
    ]);
    const invented = await propose(proposal({ subflows: [INVENTED_AGENT], agentDeps: [INVENTED_AGENT] }));
    expect(invented.error).toBe(memberText(INVENTED_AGENT));
    expect(invented.agents).toEqual([
      { packageName: INVENTED_AGENT, reason: "not installed on this instance at an approved version" },
    ]);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
  });

  it("a member reads the state of a proposal of their own", async () => {
    storeMock.listAgentCreationRequests.mockReturnValue([
      { packageName: "@author/draft-helper-agent", packageSlug: "draft-helper-agent", status: "rejected", authorId: "user-author" },
    ] as never);
    const out = await propose(proposal({ subflows: [PENDING_AGENT], agentDeps: [PENDING_AGENT] }));
    expect(out.agents).toEqual([{ packageName: PENDING_AGENT, reason: "not approved: its proposal was rejected" }]);
  });

  it("an administrator reads the detailed reason", async () => {
    storeMock.listAgentCreationRequests.mockReturnValue([
      { packageName: "@author/draft-helper-agent", packageSlug: "draft-helper-agent", status: "proposed", authorId: "user-colleague" },
    ] as never);
    const input = proposal({ subflows: [PENDING_AGENT], agentDeps: [PENDING_AGENT] });
    const out = (await handleAgentCreationRequestPropose(req("agent_creation_request_propose", input, ADMIN))) as {
      error?: string;
      agents?: unknown;
    };
    expect(out.agents).toEqual([
      { packageName: PENDING_AGENT, reason: "not approved: it is a proposal that waits for a decision" },
    ]);
    expect(out.error).toContain(`${PENDING_AGENT}: not approved: it is a proposal that waits for a decision.`);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
  });

  it("refuses a marketplace agent that is not installed, naming it", async () => {
    const notInstalled = "@example-vendor/translate-agent";
    const out = await propose(proposal({ subflows: [notInstalled], agentDeps: [notInstalled] }));
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.error).toBe(memberText(notInstalled));
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("no operator setting or raw read error reaches a member; an administrator and the server log get them", async () => {
    const detail = "its install does not pass the trust check (registry registry.internal.example is not a trusted activation host (marketplace.example))";
    agentTrustMock.states.set(MARKET_AGENT, { state: "installed-untrusted", reason: detail });
    agentTrustMock.states.set(LOCAL_AGENT, { state: "installed-untrusted", reason: "its install could not be checked (connect ECONNREFUSED 10.0.0.7:5432)" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const member = await propose(proposal({ subflows: [MARKET_AGENT, LOCAL_AGENT], agentDeps: [MARKET_AGENT, LOCAL_AGENT] }));
    expect(member.error).not.toMatch(/registry\.internal|marketplace\.example|ECONNREFUSED|10\.0\.0\.7/);
    expect(JSON.stringify(member.agents)).not.toMatch(/registry\.internal|marketplace\.example|ECONNREFUSED|10\.0\.0\.7/);
    expect(member.agents).toEqual([
      { packageName: MARKET_AGENT, reason: "not installed on this instance at an approved version" },
      { packageName: LOCAL_AGENT, reason: "not installed on this instance at an approved version" },
    ]);
    expect(warn.mock.calls.flat().join(" ")).toContain("registry.internal.example");
    const admin = (await handleAgentCreationRequestPropose(
      req("agent_creation_request_propose", proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] }), ADMIN),
    )) as { error?: string; agents?: unknown };
    expect(admin.agents).toEqual([{ packageName: MARKET_AGENT, reason: `not approved: ${detail}` }]);
    expect(admin.error).toContain("registry.internal.example");
    warn.mockRestore();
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
    expect(agentTrustMock.readInstalledAgentTrust).not.toHaveBeenCalledWith("@example-vendor/mail-connector", "org-1", expect.anything());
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

describe("what is refused before the automatic check runs none and counts none (cinatra#8895)", () => {
  const noAgents = proposal({ subflows: [], agentDeps: [] });
  const oneAgent = proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] });
  const badText = { ...noAgents, packageJson: { ...noAgents.packageJson, description: "a\u0000b" } };
  const unplaceable = { ...noAgents, skillMd: "Always cite sources." };
  /** The installed helper's own flow uses an agent that is not installed. */
  const helperNamesAnother = () =>
    void installedFlowMock.flows.set(LOCAL_AGENT, {
      component_type: "Flow", id: "helper", name: "helper", $referenced_components: { inner: subflowTo(INVENTED_AGENT, "inner") },
    });
  const helperUnreadable = () => void installedFlowMock.flows.set(LOCAL_AGENT, null);
  const refusals = [
    ["the host cannot read the flow of a named agent", oneAgent, "proposal_named_agent_unreadable", helperUnreadable],
    ["the placed steps name an agent that is not installed", oneAgent, "proposal_names_unavailable_agent", helperNamesAnother],
    ["the skill text has no place in the flow", unplaceable, "skill_text_unplaceable", () => {}],
    ["the text cannot be stored", badText, "proposal_text_invalid", () => {}],
  ] as const;
  const edit = async (input: Record<string, unknown>, actor: Record<string, unknown> = NON_ADMIN) =>
    (await handleAgentCreationRequestEdit(req("agent_creation_request_edit", { id: "req-1", ...input }, actor))) as { code?: string; error?: string };
  /** An edit is `atItsCost`: it also holds that a refusal ran no review. */
  const nothingCounted = () => {
    expect(limitsMock.startSubmissionCheck).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
  };
  beforeEach(() => storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(noAgents, { status: "rejected" })));
  afterEach(() => void installedFlowMock.flows.delete(LOCAL_AGENT));

  it.each(refusals)("a proposal: %s", async (_what, input, code, arrange) => {
    arrange();
    expect((await propose(input as never)).code).toBe(code);
    nothingCounted();
  });
  it.each(refusals)("an edit: %s", async (_what, input, code, arrange) => {
    arrange();
    const { oas, packageJson, skillMd } = input;
    expect((await edit({ oas, packageJson, ...(skillMd ? { skillMd } : {}) })).code).toBe(code);
    nothingCounted();
  });
  it("a proposal and an edit whose input cannot be read", async () => {
    await expect(propose({ ...noAgents, packageVersion: 1 } as never)).rejects.toThrow(/packageVersion/);
    await expect(edit({ packageVersion: 1 })).rejects.toThrow(/packageVersion/);
    nothingCounted();
  });
  it("an edit of a request that is not there, and one of another author's request", async () => {
    expect((await edit({ packageVersion: "0.2.0" }, { ...NON_ADMIN, userId: "user-other" })).error).toMatch(/original author/);
    storeMock.readAgentCreationRequestById.mockReturnValue(null as never);
    expect((await edit({ packageVersion: "0.2.0" })).error).toMatch(/not found/);
    nothingCounted();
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
    agentTrustMock.states.delete(MARKET_AGENT);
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
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("approves a proposal whose named agents are installed and approved", async () => {
    const input = proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] });
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(input, { authorId: "user-other" }));
    storeMock.decideAgentCreationRequestCas.mockReturnValue(savedRow(input, { status: "approved" }));
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ id: "req-1", status: "published" });
    const out = await approve();
    expect(out.error).toBeUndefined();
    expect(storeMock.decideAgentCreationRequestCas).toHaveBeenCalled();
    // cinatra#6332 road: the approval builds and publishes the package, then installs that version once.
    expect(publisherMock.publishAgentPackageFromGitDir).toHaveBeenCalledTimes(1);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ agentDependencies: "refuse" }),
    );
  });

  it("the approval's install installs one package, the new agent, and refuses to fetch any other agent", async () => {
    await installPublishedAgentThroughPipeline({
      packageName: "@instance-ns/parent-agent",
      packageVersion: "0.1.0",
      integrity: "sha512-abc",
      publisherUserId: "user-admin",
      publisherOrgId: "org-1",
    });
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({
        packageName: "@instance-ns/parent-agent",
        allowedRootKinds: ["agent"],
        agentDependencies: "refuse",
      }),
    );
  });
});

describe("the source tools' private publish returns the install guard's refusal (cinatra#6407)", () => {
  it("maps the guard's refusal to the tool's error form, and nothing else", () => {
    const guard = Object.assign(new Error("@x/parent-agent cannot be installed: it needs the agent @x/helper-agent@1.0.0, …"), {
      code: "AGENT_DEPENDENCY_NOT_INSTALLED",
    });
    expect(agentDependencyRefusalOf(guard)).toEqual({ error: guard.message, code: "AGENT_DEPENDENCY_NOT_INSTALLED" });
    expect(agentDependencyRefusalOf(Object.assign(new Error("other"), { code: "INSTALLED_VERSION_CONFLICT" }))).toBeNull();
    expect(agentDependencyRefusalOf("AGENT_DEPENDENCY_NOT_INSTALLED")).toBeNull();
  });
});

describe("the host places the steps of the agents a proposal uses (cinatra#6408)", () => {
  it("the saved proposal and its review carry the host's copy, with the agent and version recorded", async () => {
    const input = proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] });
    const out = await propose(input);
    expect(out.error).toBeUndefined();
    const saved = (storeMock.createAgentCreationRequest.mock.calls[0] as unknown[])[0] as {
      proposalSnapshot: { oas: { nodes: Array<Record<string, unknown>>; $referenced_components: Record<string, Record<string, unknown>> } };
    };
    const copy = saved.proposalSnapshot.oas.$referenced_components["step_0-flow"]!;
    expect(copy.metadata).toEqual({ cinatra: { packageName: MARKET_AGENT, packageVersion: "1.1.0" } });
    expect(Object.keys(copy.$referenced_components as object)).toEqual(["summary-agent__start"]);
    // The proposal as given is not changed; the review reads the flow as saved.
    expect((input.oas as { $referenced_components?: unknown }).$referenced_components).toBeUndefined();
    const { handleAgentCreationReview } = await import("../agent-creation-review");
    const call = vi.mocked(handleAgentCreationReview).mock.calls[0] as unknown as [
      { input: { oasJson: string } },
      string,
      { readInstalledAgentFlow?: unknown },
    ];
    expect(JSON.parse(call[0].input.oasJson)).toEqual(saved.proposalSnapshot.oas);
    expect(call[1]).toBe("agent");
    expect(typeof call[2].readInstalledAgentFlow).toBe("function");
  });

  it("the agents the placed steps name are checked as installed, through the real placement, and need no dependency of the new agent", async () => {
    // The installed helper's own flow uses the marketplace agent in a subflow.
    installedFlowMock.flows.set(LOCAL_AGENT, {
      component_type: "Flow",
      id: "helper",
      name: "helper",
      $referenced_components: { inner: subflowTo(MARKET_AGENT, "inner") },
    });
    try {
      const input = proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] });
      expect((await propose(input)).error).toBeUndefined();
      expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
      agentTrustMock.states.delete(MARKET_AGENT);
      const refused = await propose(input);
      expect(refused.code).toBe("proposal_names_unavailable_agent");
      expect(refused.agents?.map((a) => a.packageName)).toEqual([MARKET_AGENT]);
      expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
    } finally {
      installedFlowMock.flows.delete(LOCAL_AGENT);
    }
  });
});

describe("the approval reads a copy the review left out again (cinatra#6408)", () => {
  const approve = () =>
    handleAgentCreationRequestDecide(
      req(
        "agent_creation_request_decide",
        { id: "req-1", decision: "approve", expectedSnapshotHash: "fakehash", accessTarget: { level: "organization", id: "org-1" } },
        ADMIN,
      ),
    ) as Promise<{ error?: string; code?: string; request?: unknown }>;

  /** A proposal saved through the real placement, with a review that left its copy out as unchanged. */
  async function reviewedRow() {
    const input = proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] });
    expect((await propose(input)).error).toBeUndefined();
    const saved = (storeMock.createAgentCreationRequest.mock.calls[0] as unknown[])[0] as {
      proposalSnapshot: { oas: unknown; packageJson: unknown; skillMd: null };
    };
    // What the approval does is read from here on.
    publisherMock.publishAgentPackageFromGitDir.mockClear();
    pipelineMock.installExtensionWithDependencies.mockClear();
    storeMock.decideAgentCreationRequestCas.mockClear();
    return savedRow(input, {
      authorId: "user-other",
      proposalSnapshot: saved.proposalSnapshot,
      reviewReport: {
        ...CLEAN_REPORT,
        embeddedCopies: [
          { copyId: "step_0-flow", packageName: LOCAL_AGENT, recordedVersion: "1.0.0", installedVersion: "1.0.0", state: "unchanged" },
        ],
      },
    });
  }

  it("refuses when the installed agent moved to another version after the review: nothing is decided or published", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue(await reviewedRow());
    agentTrustMock.states.set(LOCAL_AGENT, { state: "installed-trusted", version: "1.2.0", tier: "trusted-bootstrap" });
    const out = await approve();
    expect(out.code).toBe("proposal_copy_changed_since_review");
    expect(out.error).toContain("reviewed again");
    expect(out.error).toContain(LOCAL_AGENT);
    expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("approves when the copy still equals the agent installed at the version the review read", async () => {
    const row = await reviewedRow();
    storeMock.readAgentCreationRequestById.mockReturnValue(row);
    storeMock.decideAgentCreationRequestCas.mockReturnValue({ ...row, status: "approved" });
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ id: "req-1", status: "published" });
    const out = await approve();
    expect(out.code).toBeUndefined();
    expect(out.error).toBeUndefined();
    expect(storeMock.decideAgentCreationRequestCas).toHaveBeenCalled();
  });
});

describe("the next stage of cinatra#6408: versions, the retry, entries without a kind, the authoring text", () => {
  it("refuses at proposal time an installed agent older than the version the install takes for its range, naming both", async () => {
    // Installed from the local registry at 1.0.0; the registry has 1.2.0 in ^1.0.0.
    registryMock.versions.set(LOCAL_AGENT, ["1.0.0", "1.2.0"]);
    const out = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
    expect(out.code).toBe("proposal_agent_version_not_installed");
    expect(out.agents).toEqual([
      {
        packageName: LOCAL_AGENT,
        reason: "installed at 1.0.0, but the install takes 1.2.0 for ^1.0.0 (the highest version the registry has in it)",
      },
    ]);
    expect(out.error).toContain("The proposal was not saved.");
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
  });

  it("the same for an agent installed from the marketplace", async () => {
    registryMock.versions.set(MARKET_AGENT, ["1.1.0", "1.3.0"]);
    const out = await propose(proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] }));
    expect(out.code).toBe("proposal_agent_version_not_installed");
    expect(out.agents?.[0]?.reason).toContain("the install takes 1.3.0");
  });

  it("passes an exact version equal to the installed one while the registry has a newer one", async () => {
    registryMock.versions.set(LOCAL_AGENT, ["1.0.0", "1.2.0"]);
    const out = await propose(
      proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT], agentConstraint: { kind: "exact", version: "1.0.0" } }),
    );
    expect(out.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
  });

  it("passes an installed version the registry's range listing hides when the registry still carries that version", async () => {
    // The registry lists nothing in ^1.0.0; the installed 1.0.0 satisfies it and is
    // still read exactly (the rule of the install planner, cinatra#6400).
    registryMock.versions.set(LOCAL_AGENT, ["1.0.0"]);
    registryMock.hiddenFromRanges.add(`${LOCAL_AGENT}@1.0.0`);
    expect((await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }))).error).toBeUndefined();
    // Not carried any more: the install could take no version, and the proposal says so.
    registryMock.versions.set(LOCAL_AGENT, []);
    const gone = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
    expect(gone.code).toBe("proposal_agent_version_not_installed");
    expect(gone.agents?.[0]?.reason).toBe("installed at 1.0.0, and the registry has no version in ^1.0.0 that the install can take");
  });

  it("an optional or a peer agent dependency, which the install does not resolve, keeps any installed version", async () => {
    registryMock.versions.set(LOCAL_AGENT, ["1.0.0", "1.2.0"]);
    const optional = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT], agentRequirement: "optional" }));
    expect(optional.error).toBeUndefined();
    const peer = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT], agentEdgeType: "peer" }));
    expect(peer.error).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(2);
    expect(pipelineMock.fetchRegistryExtensionSummary).not.toHaveBeenCalled();
  });

  it("on the gatekept install road the version is not known before the install: a valid range is not refused", async () => {
    const before = process.env.CINATRA_GATEKEPT_INSTALL;
    process.env.CINATRA_GATEKEPT_INSTALL = "true";
    try {
      registryMock.versions.set(LOCAL_AGENT, ["1.0.0", "1.2.0"]);
      const out = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] }));
      expect(out.error).toBeUndefined();
      expect(storeMock.createAgentCreationRequest).toHaveBeenCalled();
      // Nothing is sent to the marketplace's authorize or the registry outside an install batch.
      expect(pipelineMock.fetchRegistryExtensionSummary).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env.CINATRA_GATEKEPT_INSTALL;
      else process.env.CINATRA_GATEKEPT_INSTALL = before;
    }
  });

  it("the approval asks the version question too, before anything is decided", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] })));
    registryMock.versions.set(LOCAL_AGENT, ["1.0.0", "1.2.0"]);
    const out = (await handleAgentCreationRequestDecide(
      req(
        "agent_creation_request_decide",
        { id: "req-1", decision: "approve", expectedSnapshotHash: "fakehash", accessTarget: { level: "organization", id: "org-1" } },
        ADMIN,
      ),
    )) as { code?: string; error?: string; request?: unknown };
    expect(out.code).toBe("proposal_agent_version_not_installed");
    expect(out.error).toContain("Nothing was decided and nothing was installed.");
    expect(out.request).toBeUndefined();
    expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });

  it("a retry of a failed install after an approval asks the named-agent question again and installs nothing", async () => {
    const input = proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] });
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(input, { status: "approved" }));
    agentTrustMock.states.delete(MARKET_AGENT);
    const out = (await handleAgentCreationRequestRetryPublish(
      req("agent_creation_request_retry_publish", { id: "req-1" }, ADMIN),
    )) as { code?: string; error?: string; request?: unknown };
    expect(out.code).toBe("proposal_names_unavailable_agent");
    expect(out.error).toBe(
      "This agent cannot be installed: it names an agent that is not available here. A new agent may use only " +
        "agents that are installed on this instance at an approved version. " +
        `${MARKET_AGENT}: not installed on this instance. ` +
        "An administrator has to install or approve it first, or the flow has to do without it. " +
        "Nothing was installed.",
    );
    expect(out.request).toBeDefined();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  });

  it("a retry asks the approval's copy question too: a copy reviewed at 1.0.0 is not installed after the agent moved to 1.1.0", async () => {
    // Filed through the real placement; the review left the copy of the helper at 1.0.0 out as unchanged.
    const input = proposal({ subflows: [LOCAL_AGENT], agentDeps: [LOCAL_AGENT] });
    expect((await propose(input)).error).toBeUndefined();
    const saved = (storeMock.createAgentCreationRequest.mock.calls[0] as unknown[])[0] as {
      proposalSnapshot: { oas: unknown; packageJson: unknown; skillMd: null };
    };
    publisherMock.publishAgentPackageFromGitDir.mockClear();
    storeMock.readAgentCreationRequestById.mockReturnValue(
      savedRow(input, {
        status: "approved",
        proposalSnapshot: saved.proposalSnapshot,
        reviewReport: {
          ...CLEAN_REPORT,
          embeddedCopies: [
            { copyId: "step_0-flow", packageName: LOCAL_AGENT, recordedVersion: "1.0.0", installedVersion: "1.0.0", state: "unchanged" },
          ],
        },
      }),
    );
    // The approval's install failed; then the agent and the registry moved to 1.1.0.
    agentTrustMock.states.set(LOCAL_AGENT, { state: "installed-trusted", version: "1.1.0", tier: "trusted-bootstrap" });
    registryMock.versions.set(LOCAL_AGENT, ["1.0.0", "1.1.0"]);
    const out = (await handleAgentCreationRequestRetryPublish(
      req("agent_creation_request_retry_publish", { id: "req-1" }, ADMIN),
    )) as { code?: string; error?: string; request?: unknown };
    expect(out.code).toBe("proposal_copy_changed_since_review");
    expect(out.error).toContain(LOCAL_AGENT);
    expect(out.error).toContain("Nothing was installed.");
    expect(out.request).toBeDefined();
    expect(publisherMock.publishAgentPackageFromGitDir).not.toHaveBeenCalled();
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  });

  it("a retry whose named agents are still installed and approved goes on to the install", async () => {
    const input = proposal({ subflows: [MARKET_AGENT], agentDeps: [MARKET_AGENT] });
    storeMock.readAgentCreationRequestById.mockReturnValue(savedRow(input, { status: "approved" }));
    storeMock.markAgentCreationRequestPublished.mockReturnValue({ id: "req-1", status: "published" });
    const out = (await handleAgentCreationRequestRetryPublish(
      req("agent_creation_request_retry_publish", { id: "req-1" }, ADMIN),
    )) as { code?: string };
    expect(out.code).toBeUndefined();
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
  });

  it("refuses a cinatra.dependencies entry without a kind, naming it, and saves nothing", async () => {
    const out = await propose(proposal({ subflows: [], agentDeps: [], kindlessDeps: [INVENTED_AGENT] }));
    expect(out.code).toBe("proposal_dependencies_invalid");
    expect(out.agents).toEqual([{ packageName: INVENTED_AGENT, reason: "declared without a kind" }]);
    expect(out.error).toContain(`declares ${INVENTED_AGENT} in cinatra.dependencies without a kind`);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    const used = await propose(proposal({ subflows: [LOCAL_AGENT], agentDeps: [], kindlessDeps: [LOCAL_AGENT] }));
    expect(used.code).toBe("proposal_dependencies_invalid");
  });

  it("the chat authoring instruction declares each subflow agent with kind agent and leaves its steps to the host", () => {
    const description = AGENT_BUILDER_TOOL_META["agent_creation_request_propose"]!.description;
    expect(description).toContain(
      "Declare each subflow agent as a dependency with kind \"agent\" in package.json cinatra.dependencies",
    );
    expect(description).toContain(
      "The chat and the author agent name the installed agent and its inputs and outputs (a FlowNode whose " +
        "metadata.cinatra.packageName names it) without writing its steps: the host places the installed " +
        "agent's steps.",
    );
  });
});
