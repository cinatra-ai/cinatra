import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6427 — an author withdraws their own open agent proposal, and an
// administrator sees and sets the proposal limits (cinatra#6318). The store
// keeps its rows in a list here, filtered as the real queries filter them; the
// withdraw and decide CAS mocks hold the real store's guards (author and
// `proposed` for a withdrawal, `proposed` for a decision), which the store's
// own test pins on the SQL.

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  config: {} as Record<string, unknown>,
  distTags: {} as Record<string, unknown>,
  /** Refused review runs per metadata key (cinatra#6341). */
  blocked: {} as Record<string, string[]>,
  /** The publisher's registry write waits for this, when set. */
  publishGate: null as Promise<void> | null,
  /** Called inside the publisher between its record and its registry write. */
  betweenRecordAndWrite: null as null | (() => void),
  /** Resolves once the publisher wrote the registry. */
  published: Promise.resolve() as Promise<void>,
  configReadFails: false,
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
    listAgentCreationReviewAuthorIds: vi.fn((orgId: string, prefix: string) => {
      const authors = new Set(h.rows.filter((r) => r.orgId === orgId).map((r) => r.authorId as string));
      for (const key of Object.keys(h.blocked)) {
        if (key.startsWith(prefix)) authors.add(JSON.parse(key.slice(prefix.length, -1)) as string);
      }
      return [...authors].sort();
    }),
    countOpenAgentCreationRequestsByAuthor: vi.fn((orgId: string) => {
      const by = new Map<string, number>();
      for (const r of h.rows) {
        if (r.orgId === orgId && r.status === "proposed") by.set(r.authorId as string, (by.get(r.authorId as string) ?? 0) + 1);
      }
      return [...by].map(([authorId, open]) => ({ authorId, open })).sort((a, b) => b.open - a.open);
    }),
    withdrawAgentCreationRequestCas: vi.fn((q: { id: string; orgId: string; authorId: string }) => {
      const r = h.rows.find((x) => x.id === q.id && x.orgId === q.orgId);
      if (!r || r.authorId !== q.authorId || r.status !== "proposed") return null;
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
    if (h.configReadFails) throw new Error("the database is not reachable");
    return key === "agent_creation" ? h.config : fallback;
  }),
  writeConnectorConfigToDatabase: vi.fn((key: string, value: Record<string, unknown>) => {
    if (key === "agent_creation") h.config = value;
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
const registryMock = vi.hoisted(() => ({
  isVersionPublished: vi.fn(async () => true),
  getRegistryPackument: vi.fn(async () => ({ "dist-tags": h.distTags })),
  removeRegistryDistTag: vi.fn(async (input: { tag: string }) => {
    delete h.distTags[input.tag];
  }),
  // The proposal build's publisher: it records the version first, then writes
  // the registry (the version and its `proposed` tag), as the real one does.
  publishAgentPackageFromGitDir: vi.fn(
    async (input: {
      distTag: string;
      beforeRegistryWrite: (p: { packageName: string; packageVersion: string; integrity: string }) => Promise<void>;
    }) => {
      let wrote!: () => void;
      h.published = new Promise<void>((resolve) => (wrote = resolve));
      await input.beforeRegistryWrite({ packageName: "@quarry/tide-notes", packageVersion: "0.2.0", integrity: "sha512-new" });
      h.betweenRecordAndWrite?.();
      if (h.publishGate) await h.publishGate;
      h.distTags[input.distTag] = "0.2.0";
      wrote();
      return { alreadyPublished: false };
    },
  ),
}));
vi.mock("../agent-template-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-template-identity")>()),
  preflightAgentPublishClaim: vi.fn(async () => null),
}));
vi.mock("../verdaccio/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verdaccio/client")>()),
  ...registryMock,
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
type LimitsModule = typeof import("../mcp/agent-creation-limits-settings");
async function withdrawModule(): Promise<Partial<WithdrawModule>> {
  return import("../mcp/agent-creation-request-handlers").catch(() => ({}));
}
async function limitsModule(): Promise<Partial<LimitsModule>> {
  return import("../mcp/agent-creation-limits-settings").catch(() => ({}));
}
async function handleAgentCreationRequestWithdraw(req: unknown): Promise<unknown> {
  const fn = (await withdrawModule()).handleAgentCreationRequestWithdraw;
  expect(fn, "agent_creation_request_withdraw has a handler").toBeTypeOf("function");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return fn!(req as any);
}
async function readAgentCreationLimitsOverview(orgId: string | null) {
  const fn = (await limitsModule()).readAgentCreationLimitsOverview;
  expect(fn, "the limits overview is read").toBeTypeOf("function");
  return fn!(orgId);
}
async function writeAgentCreationLimits(input: Parameters<LimitsModule["writeAgentCreationLimits"]>[0]) {
  const fn = (await limitsModule()).writeAgentCreationLimits;
  expect(fn, "the limits are written").toBeTypeOf("function");
  return fn!(input);
}

type Answer = {
  error?: string;
  code?: string;
  limit?: string;
  structuredContent?: {
    request?: { id?: string; status?: string };
    proposalVersion?: { offered?: boolean; proposedTagRemoved?: boolean };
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
    h.distTags = { latest: "0.0.9", proposed: "0.1.0" };
    h.blocked = {};
    h.publishGate = null;
    h.betweenRecordAndWrite = null;
    h.published = Promise.resolve();
    h.configReadFails = false;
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
    await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author));

    const filed = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, otherMember))) as Answer;
    expect(filed.code).toBeUndefined();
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
    expect(h.distTags.proposed).toBe("0.1.0");
    expect(registryMock.removeRegistryDistTag).not.toHaveBeenCalled();
  });

  it("only an open proposal can be withdrawn", async () => {
    h.rows = [row({ id: "req-a", status: "rejected" }), row({ id: "req-b", status: "published" })];
    for (const id of ["req-a", "req-b"]) {
      const out = (await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id }, author))) as Answer;
      expect(out.code).toBe("not_open");
    }
    expect(storeMock.withdrawAgentCreationRequestCas).not.toHaveBeenCalled();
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
    expect(registryMock.removeRegistryDistTag).not.toHaveBeenCalled();
  });

  it("its published proposed version is no longer offered: the proposed tag naming it is removed, no record is written", async () => {
    h.rows = [row({ id: "req-a", publishResult: PUBLISHED })];
    const out = (await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author))) as Answer;

    expect(out.structuredContent?.proposalVersion).toMatchObject({ offered: false, proposedTagRemoved: true });
    expect(registryMock.removeRegistryDistTag).toHaveBeenCalledWith(
      { packageName: "@quarry/tide-notes", tag: "proposed" },
      expect.anything(),
    );
    expect(h.distTags).toEqual({ latest: "0.0.9" });
    expect(trustMock.recordInstanceLocalPublish).not.toHaveBeenCalled();
    expect(auditMock.logAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "withdraw", resourceId: "req-a" }),
    );
  });

  it("a withdrawal does not take the proposed tag of a build that publishes meanwhile", async () => {
    h.rows = [row({ id: "req-a", publishResult: PUBLISHED })];
    let reached!: () => void;
    const atRegistryWrite = new Promise<void>((resolve) => (reached = resolve));
    let open!: () => void;
    h.publishGate = new Promise<void>((resolve) => (open = resolve));
    h.betweenRecordAndWrite = () => reached();
    // The withdrawal's registry read: what the registry holds when it is read,
    // answered once the build in flight has written.
    registryMock.getRegistryPackument.mockImplementationOnce(async () => {
      const snapshot = { "dist-tags": { ...h.distTags } };
      await h.published;
      return snapshot;
    });

    const filing = handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author));
    await atRegistryWrite;
    const withdrawing = handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author));
    await new Promise((resolve) => setTimeout(resolve, 20));
    open();
    const [filed, withdrawn] = (await Promise.all([filing, withdrawing])) as [Answer, Answer];

    expect(filed.structuredContent?.request?.id).toBe("req-new");
    expect(withdrawn.structuredContent?.request?.status).toBe("withdrawn");
    expect(h.distTags.proposed).toBe("0.2.0");
    expect(registryMock.removeRegistryDistTag).not.toHaveBeenCalled();
  });

  it("a build that writes its version after the withdrawal takes its own proposed tag back", async () => {
    h.distTags = { latest: "0.0.9" };
    // Another process withdraws between the build's record and its registry write.
    h.betweenRecordAndWrite = () => {
      storeMock.withdrawAgentCreationRequestCas({ id: "req-new", orgId: "org-quarry", authorId: "user-fennel" });
    };

    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer & {
      structuredContent?: { buildError?: { code?: string } };
    };

    expect(h.rows.find((r) => r.id === "req-new")!.status).toBe("withdrawn");
    expect(h.distTags).toEqual({ latest: "0.0.9" });
    expect(out.structuredContent?.buildError?.code).toBe("proposal_withdrawn");
  });

  it("a build of an open proposal keeps its proposed tag", async () => {
    h.distTags = { latest: "0.0.9" };
    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer & {
      structuredContent?: { buildError?: unknown };
    };
    expect(out.structuredContent?.buildError).toBeUndefined();
    expect(h.distTags.proposed).toBe("0.2.0");
  });

  it("limits an administrator saves are the ones the next proposal is checked against", async () => {
    h.rows = [row({ id: "req-a" }), row({ id: "req-b" })];
    const values = (perAuthor: string) => ({
      maxOpenProposalsPerAuthor: perAuthor,
      maxOpenProposalsPerOrganization: "40",
      maxReviewsPerAuthorPerWindow: "12",
      reviewWindowMinutes: "60",
    });

    expect((await writeAgentCreationLimits({ orgId: "org-quarry", actorUserId: "user-admin", values: values("2") })).ok).toBe(true);
    const refused = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer & { max?: number };
    expect(refused.code).toBe("agent_creation_limit_reached");
    expect(refused.limit).toBe("maxOpenProposalsPerAuthor");
    expect(refused.max).toBe(2);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();

    expect((await writeAgentCreationLimits({ orgId: "org-quarry", actorUserId: "user-admin", values: values("3") })).ok).toBe(true);
    const filed = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;
    expect(filed.code).toBeUndefined();
    expect(filed.structuredContent?.request?.id).toBe("req-new");
  });

  it("a proposed tag that names another proposal's version stays", async () => {
    h.distTags = { latest: "0.0.9", proposed: "0.3.0" };
    h.rows = [row({ id: "req-a", publishResult: PUBLISHED })];
    const out = (await handleAgentCreationRequestWithdraw(call("agent_creation_request_withdraw", { id: "req-a" }, author))) as Answer;

    expect(out.structuredContent?.request?.status).toBe("withdrawn");
    expect(out.structuredContent?.proposalVersion).toMatchObject({ offered: false, proposedTagRemoved: false });
    expect(registryMock.removeRegistryDistTag).not.toHaveBeenCalled();
    expect(h.distTags.proposed).toBe("0.3.0");
  });
});

describe("cinatra#6427 — an administrator sees and sets the proposal limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.rows = [];
    h.config = {};
    h.blocked = {};
    h.configReadFails = false;
  });

  it("shows the limits in force, their defaults and ceilings, and the organization's current use", async () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    h.config = { maxOpenProposalsPerAuthor: 4, allowSelfApproval: true };
    h.rows = [
      { id: "a", orgId: "org-quarry", authorId: "user-fennel", status: "proposed", reviewReport: { reviewRuns: [recent, recent] }, createdAt: recent },
      { id: "b", orgId: "org-quarry", authorId: "user-fennel", status: "proposed", reviewReport: { reviewRuns: [recent] }, createdAt: recent },
      { id: "c", orgId: "org-quarry", authorId: "user-moss", status: "proposed", reviewReport: { reviewRuns: [recent] }, createdAt: recent },
      { id: "d", orgId: "org-quarry", authorId: "user-moss", status: "withdrawn", reviewReport: { reviewRuns: [recent] }, createdAt: recent },
      { id: "e", orgId: "org-elsewhere", authorId: "user-lark", status: "proposed", reviewReport: null, createdAt: recent },
    ];

    const overview = await readAgentCreationLimitsOverview("org-quarry");

    expect(overview.limits.maxOpenProposalsPerAuthor).toBe(4);
    expect(overview.limits.maxOpenProposalsPerOrganization).toBe(overview.defaults.maxOpenProposalsPerOrganization);
    expect(overview.use).toEqual({ openInOrganization: 3, mostOpenByOneAuthor: 2, mostReviewsByOneAuthorInWindow: 3 });
  });

  it("counts the reviews of an author whose every filing was refused, as the limit check does", async () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    h.rows = [
      { id: "a", orgId: "org-quarry", authorId: "user-fennel", status: "proposed", reviewReport: { reviewRuns: [recent, recent] }, createdAt: recent },
    ];
    h.blocked = {
      [`agent_creation_blocked_review_runs:${JSON.stringify(["org-quarry", "user-lark"])}`]: [recent, recent, recent, recent],
      [`agent_creation_blocked_review_runs:${JSON.stringify(["org-elsewhere", "user-moss"])}`]: [recent, recent, recent, recent, recent],
    };

    const overview = await readAgentCreationLimitsOverview("org-quarry");

    expect(overview.use.mostReviewsByOneAuthorInWindow).toBe(4);
  });

  it("a setting that cannot be read stops the save, so its other keys are not erased", async () => {
    h.config = { allowSelfApproval: true };
    h.configReadFails = true;
    const out = await writeAgentCreationLimits({
      orgId: "org-quarry",
      actorUserId: "user-admin",
      values: {
        maxOpenProposalsPerAuthor: "7",
        maxOpenProposalsPerOrganization: "40",
        maxReviewsPerAuthorPerWindow: "12",
        reviewWindowMinutes: "60",
      },
    });
    expect(out.ok).toBe(false);
    expect(dbMock.writeConnectorConfigToDatabase).not.toHaveBeenCalled();
    expect(h.config).toEqual({ allowSelfApproval: true });
  });

  it("sets the limits and keeps the other keys of the setting", async () => {
    h.config = { allowSelfApproval: true };
    const out = await writeAgentCreationLimits({
      orgId: "org-quarry",
      actorUserId: "user-admin",
      values: {
        maxOpenProposalsPerAuthor: "7",
        maxOpenProposalsPerOrganization: "40",
        maxReviewsPerAuthorPerWindow: "12",
        reviewWindowMinutes: "60",
      },
    });

    expect(out.ok).toBe(true);
    expect(h.config).toEqual({
      allowSelfApproval: true,
      maxOpenProposalsPerAuthor: 7,
      maxOpenProposalsPerOrganization: 40,
      maxReviewsPerAuthorPerWindow: 12,
      reviewWindowMinutes: 60,
    });
    expect((await readAgentCreationLimitsOverview(null)).limits.maxOpenProposalsPerAuthor).toBe(7);
    expect(auditMock.logAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: "agent_creation_limits", operation: "update" }),
    );
  });

  it("refuses a value that is not a whole number from 1 to its ceiling, naming the field, and writes nothing", async () => {
    for (const bad of ["0", "-1", "2.5", "", "abc", "1001"]) {
      const out = await writeAgentCreationLimits({
        orgId: "org-quarry",
        actorUserId: "user-admin",
        values: {
          maxOpenProposalsPerAuthor: bad,
          maxOpenProposalsPerOrganization: "40",
          maxReviewsPerAuthorPerWindow: "12",
          reviewWindowMinutes: "60",
        },
      });
      expect(out).toMatchObject({ ok: false, field: "maxOpenProposalsPerAuthor" });
    }
    expect(dbMock.writeConnectorConfigToDatabase).not.toHaveBeenCalled();
  });
});
