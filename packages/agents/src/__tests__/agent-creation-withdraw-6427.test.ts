import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6427 — an author withdraws their own open agent proposal. The store
// keeps its rows in a list here, filtered as the real queries filter them; the
// withdraw and decide CAS mocks hold the real store's guards (author and
// `proposed` for a withdrawal, `proposed` for a decision). The real
// statement, its audit record and the roads to the version are proven against
// Postgres and a registry in agent-creation-approval-scope.integration.test.ts.

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  config: {} as Record<string, unknown>,
  /** Refused review runs per metadata key (cinatra#6341). */
  blocked: {} as Record<string, string[]>,
}));

const storeMock = vi.hoisted(() => {
  class InvalidStateTransitionError extends Error {}
  return {
    createAgentCreationRequest: vi.fn(),
    readAgentCreationRequestById: vi.fn((id: string, orgId: string) =>
      h.rows.find((r) => r.id === id && r.orgId === orgId) ?? null,
    ),
    listAgentCreationRequests: vi.fn(
      (q: { orgId: string; status?: string; authorId?: string; limit?: number }) =>
        h.rows
          .filter((r) => r.orgId === q.orgId)
          .filter((r) => !q.status || q.status === "all" || r.status === q.status)
          .filter((r) => !q.authorId || r.authorId === q.authorId)
          .slice(0, q.limit ?? 200),
    ),
    withdrawAgentCreationRequestCas: vi.fn((q: { id: string; orgId: string; authorId: string; expectedUpdatedAt: string }) => {
      const r = h.rows.find((x) => x.id === q.id && x.orgId === q.orgId);
      if (!r || r.authorId !== q.authorId || r.status !== "proposed" || r.updatedAt !== q.expectedUpdatedAt) return null;
      r.status = "withdrawn";
      return r;
    }),
    editRejectedRequest: vi.fn(),
    decideAgentCreationRequestCas: vi.fn((q: { id: string; orgId: string; decision: string }) => {
      const r = h.rows.find((x) => x.id === q.id && x.orgId === q.orgId);
      if (!r || r.status !== "proposed") {
        throw new InvalidStateTransitionError(`agent_creation_request invalid transition: ${String(r?.status)} → approved`);
      }
      r.status = q.decision === "approve" ? "approved" : "rejected";
      return r;
    }),
    markAgentCreationRequestPublished: vi.fn(),
    markAgentCreationRequestNotificationSent: vi.fn(),
    recordAgentCreationRequestProposalPackage: vi.fn(
      (q: { id: string; orgId: string; snapshotHash: string; proposalPackage: unknown }) => {
        const r = h.rows.find((x) => x.id === q.id && x.orgId === q.orgId);
        if (!r || r.snapshotHash !== q.snapshotHash || !["proposed", "approved"].includes(String(r.status))) return false;
        r.publishResult = q.proposalPackage;
        return true;
      },
    ),
    computeSnapshotHash: vi.fn(() => "hash-of-snapshot"),
    AgentCreationRequestNotFoundError: class extends Error {},
    StaleProposalError: class extends Error {},
    InvalidStateTransitionError,
  };
});
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);
const auditMock = vi.hoisted(() => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit-row" })) }));
vi.mock("@/lib/authz/audit", () => auditMock);
const dbMock = vi.hoisted(() => ({
  readConnectorConfigFromDatabase: vi.fn((key: string, fallback: unknown) => {
    return key === "agent_creation" ? h.config : fallback;
  }),
  readMetadataValueFromDatabase: vi.fn((k: string, d: unknown) => h.blocked[k] ?? d),
  writeMetadataValueToDatabase: vi.fn(),
}));
vi.mock("@/lib/database", () => dbMock);
vi.mock("@/lib/better-auth-db", () => ({
  countOtherPlatformAdmins: vi.fn(async () => 1),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));
const reviewMock = vi.hoisted(() => ({ handleAgentCreationReview: vi.fn() }));
vi.mock("../agent-creation-review", () => reviewMock);
vi.mock("../mcp/handlers", () => ({ createAgentBuilderPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("../store", () => ({
  readAgentTemplates: vi.fn(async () => ({ items: [] })),
  readAgentTemplateByPackageName: vi.fn(async () => null),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageName: vi.fn(async () => []) }));
// Building a proposal's package is not under test here.
vi.mock("../agent-template-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-template-identity")>()),
  preflightAgentPublishClaim: vi.fn(async () => null),
}));
vi.mock("../verdaccio/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verdaccio/client")>()),
  isVersionPublished: vi.fn(async () => true),
  publishAgentPackageFromGitDir: vi.fn(async () => ({ alreadyPublished: false })),
}));
vi.mock("../mcp/agent-source-paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../mcp/agent-source-paths")>()),
  resolveAgentPublishConfig: vi.fn(async () => ({ config: { registryUrl: "http://registry.invalid/", token: "registry-token" } })),
  resolveInstanceVendorSegment: vi.fn(() => "quarry"),
}));
// The approval's record is what admits a version to the listing and to every
// installer; a withdrawal never writes it.
const trustMock = vi.hoisted(() => ({
  recordInstanceLocalPublish: vi.fn(async () => undefined),
  readInstanceLocalPublishIntegrity: vi.fn(async () => null),
  // The proposal build refuses a registry on the marketplace host (cinatra#6400);
  // this instance has a registry of its own.
  isMarketplaceRegistryHost: vi.fn(() => false),
}));
vi.mock("@/lib/extension-trust-config", () => trustMock);
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: vi.fn(async () => ({ token: "registry-token" })),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForServer: vi.fn(async () => ({ token: "registry-token" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestDecide,
} from "../mcp/agent-creation-request-handlers";

// The new modules are read with a guarded import, so this file loads where they
// do not exist yet and its tests fail by assertion there.
type WithdrawModule = typeof import("../mcp/agent-creation-request-handlers");
async function withdrawModule(): Promise<Partial<WithdrawModule>> {
  return import("../mcp/agent-creation-request-handlers").catch(() => ({}));
}
async function handleAgentCreationRequestWithdraw(req: unknown): Promise<unknown> {
  const fn = (await withdrawModule()).handleAgentCreationRequestWithdraw;
  expect(fn, "agent_creation_request_withdraw has a handler").toBeTypeOf("function");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return fn!(req as any);
}
type Answer = {
  error?: string;
  code?: string;
  limit?: string;
  structuredContent?: {
    request?: { id?: string; status?: string };
  };
};

/** An agent that only starts and ends: enough for the real flow checks. */
function lanternFlow(name: string): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: name,
    name,
    description: name,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e0", from_node: { $component_ref: "start" }, to_node: { $component_ref: "end" } },
    ],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [], metadata: { cinatra: { required: [] } } },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    },
  };
}

function call(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

const PUBLISHED = {
  stage: "proposal",
  snapshotHash: "hash-of-snapshot",
  packageName: "@quarry/tide-notes",
  packageVersion: "0.1.0",
  integrity: "sha512-abc",
  origin: { destinationId: null, scope: "@quarry", registryUrl: "http://registry.invalid/" },
};

describe("cinatra#6427 — an author withdraws an open agent proposal", () => {
  const author = { actorType: "human", source: "ui", userId: "user-fennel", organizationId: "org-quarry" };
  const otherMember = { actorType: "human", source: "ui", userId: "user-moss", organizationId: "org-quarry" };
  const admin = {
    actorType: "human",
    source: "ui",
    userId: "user-admin",
    organizationId: "org-quarry",
    platformRole: "platform_admin",
  };
  let proposal: Record<string, unknown>;
  let row: (fields: Record<string, unknown>) => Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as Record<string, unknown>).__cinatraAgentCreationInFlight = undefined;
    h.rows = [];
    h.config = {};
    h.blocked = {};
    proposal = {
      packageSlug: "tide-notes",
      packageName: "@quarry/tide-notes",
      packageVersion: "0.2.0",
      oas: lanternFlow("tide-notes"),
      packageJson: { name: "@quarry/tide-notes", version: "0.2.0", license: "MIT" },
      skillMd: null,
    };
    let n = 0;
    row = (fields) => ({
      id: `req-${++n}`,
      orgId: "org-quarry",
      authorId: "user-fennel",
      status: "proposed",
      packageSlug: "tide-notes",
      packageName: "@quarry/tide-notes",
      snapshotHash: "hash-of-snapshot",
      proposalSnapshot: { oas: proposal.oas, packageJson: { name: "@quarry/tide-notes", version: "0.1.0" }, skillMd: null },
      reviewReport: { ok: true, findings: [], blockers: [] },
      publishResult: null,
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
      ...fields,
    });
    reviewMock.handleAgentCreationReview.mockImplementation(async () => ({ blockers: [], warnings: [], suggestions: [], findings: [] }));
    storeMock.createAgentCreationRequest.mockImplementation((input: Record<string, unknown>) => {
      const created = row({ ...input, id: "req-new", publishResult: null, proposalSnapshot: input.proposalSnapshot });
      h.rows.push(created);
      return created;
    });
  });

  it("an author at the limit withdraws a proposal and can file a new one", async () => {
    h.config = { maxOpenProposalsPerAuthor: 2 };
    h.rows = [row({ id: "req-a" }), row({ id: "req-b" })];

    const refused = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;
    expect(refused.code).toBe("agent_creation_limit_reached");
    expect(refused.limit).toBe("maxOpenProposalsPerAuthor");
    expect(refused.error).toContain("or withdraw one of them");

    const withdrawn = (await handleAgentCreationRequestWithdraw(
      call("agent_creation_request_withdraw", { id: "req-a" }, author),
    )) as Answer;
    expect(withdrawn.error).toBeUndefined();
    expect(withdrawn.structuredContent?.request?.status).toBe("withdrawn");

    const filed = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;
    expect(filed.code).toBeUndefined();
    expect(filed.structuredContent?.request?.id).toBe("req-new");
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
  });

  it("a withdrawn proposal frees its place in the organization's limit too", async () => {
    h.config = { maxOpenProposalsPerOrganization: 1 };
    h.rows = [row({ id: "req-a" })];
    // Full: the other member is refused, and told what frees a place.
    const refused = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, otherMember))) as Answer;
    expect(refused.limit).toBe("maxOpenProposalsPerOrganization");
    expect(refused.error).toContain("or its author withdraws it");
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author));

    const filed = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, otherMember))) as Answer;
    expect(filed.code).toBeUndefined();
    expect(filed.structuredContent?.request?.id).toBe("req-new");
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
  });

  it("a withdrawn proposal cannot be approved, and nothing is installed or recorded for it", async () => {
    h.rows = [row({ id: "req-a", publishResult: PUBLISHED })];
    await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author));

    const out = (await handleAgentCreationRequestDecide(
      call(
        "agent_creation_request_decide",
        {
          id: "req-a",
          decision: "approve",
          expectedSnapshotHash: "hash-of-snapshot",
          accessTarget: { level: "organization", id: "org-quarry" },
        },
        admin,
      ),
    )) as Answer;

    expect(out.error).toMatch(/withdrawn/);
    expect(h.rows[0]!.status).toBe("withdrawn");
    expect(trustMock.recordInstanceLocalPublish).not.toHaveBeenCalled();
    expect(storeMock.markAgentCreationRequestPublished).not.toHaveBeenCalled();
  });

  it("another member cannot withdraw it, and neither can an administrator", async () => {
    h.rows = [row({ id: "req-a", publishResult: PUBLISHED })];

    for (const actor of [otherMember, admin]) {
      const out = (await handleAgentCreationRequestWithdraw(
        call("agent_creation_request_withdraw", { id: "req-a" }, actor),
      )) as Answer;
      expect(out.code).toBe("not_the_author");
    }
    expect(storeMock.withdrawAgentCreationRequestCas).not.toHaveBeenCalled();
    expect(h.rows[0]!.status).toBe("proposed");
  });

  it("only an open proposal can be withdrawn", async () => {
    h.rows = [row({ id: "req-a", status: "rejected" }), row({ id: "req-b", status: "published" })];
    for (const id of ["req-a", "req-b"]) {
      const out = (await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id }, author))) as Answer;
      expect(out.code).toBe("not_open");
    }
    expect(h.rows.map((r) => r.status)).toEqual(["rejected", "published"]);
  });

  it("a decision that lands first wins: the withdrawal does not land", async () => {
    h.rows = [row({ id: "req-a" })];
    storeMock.withdrawAgentCreationRequestCas.mockImplementationOnce(() => {
      h.rows[0]!.status = "approved";
      return null;
    });
    const out = (await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author))) as Answer;
    expect(out.code).toBe("not_open");
    expect(out.error).toMatch(/approved/);
  });

  it("the withdrawal is of the filing that was read: the same content filed again meanwhile stays open, and the answer says so", async () => {
    h.rows = [row({ id: "req-a" })];
    const land = storeMock.withdrawAgentCreationRequestCas.getMockImplementation()!;
    storeMock.withdrawAgentCreationRequestCas.mockImplementationOnce((q) => {
      // Rejected and filed again, unchanged, between the read and the write.
      h.rows[0]!.updatedAt = "2020-01-02T00:00:00.000Z";
      return land(q);
    });
    const out = (await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author))) as Answer;
    expect(storeMock.withdrawAgentCreationRequestCas).toHaveBeenCalledWith(expect.objectContaining({ expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }));
    expect(h.rows[0]!.status).toBe("proposed");
    expect(out.code).toBe("proposal_changed");
    expect(out.error).toMatch(/changed/);
  });
});
