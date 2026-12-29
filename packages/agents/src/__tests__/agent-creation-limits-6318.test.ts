import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6318 — a bound on open agent proposals (per author, per organization)
// and on how often the creation review runs (per author per time window). The
// refusal names the limit, comes before the review (whose reviewer agents are
// the model calls), before any build and before any write, and binds an
// administrator too. The store keeps its rows in a list here, filtered as the
// real query filters them; the setting is the instance's `agent_creation` one.

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  config: {} as Record<string, unknown>,
}));

const storeMock = vi.hoisted(() => ({
  createAgentCreationRequest: vi.fn(),
  readAgentCreationRequestById: vi.fn(),
  // The newest run times after `since`, at most `limit`, as the real query gives them.
  listNewestAgentCreationReviewRuns: vi.fn((q: { orgId: string; authorId: string; since: string; limit: number }) =>
    h.rows
      .filter((r) => r.orgId === q.orgId && r.authorId === q.authorId)
      .flatMap((r) => (r.reviewReport as { reviewRuns?: string[] } | null)?.reviewRuns ?? [r.createdAt as string])
      .filter((at) => at > q.since)
      .sort()
      .reverse()
      .slice(0, q.limit),
  ),
  listAgentCreationRequests: vi.fn(
    (q: { orgId: string; status?: string; authorId?: string; limit?: number }) =>
      h.rows
        .filter((r) => r.orgId === q.orgId)
        .filter((r) => !q.status || q.status === "all" || r.status === q.status)
        .filter((r) => !q.authorId || r.authorId === q.authorId)
        .slice(0, q.limit ?? 200),
  ),
  editRejectedRequest: vi.fn(),
  decideAgentCreationRequestCas: vi.fn(),
  markAgentCreationRequestPublished: vi.fn(),
  markAgentCreationRequestNotificationSent: vi.fn(),
  computeSnapshotHash: vi.fn(() => "hash-of-snapshot"),
  AgentCreationRequestNotFoundError: class extends Error {},
  StaleProposalError: class extends Error {},
  InvalidStateTransitionError: class extends Error {},
}));
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit-row" })) }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: vi.fn((key: string, fallback: unknown) =>
    key === "agent_creation" ? h.config : fallback,
  ),
  readMetadataValueFromDatabase: vi.fn((_k: string, d: unknown) => d),
  // cinatra#6315 — the access an approval states is kept with the request.
  writeMetadataValueToDatabase: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", () => ({
  countOtherPlatformAdmins: vi.fn(async () => 1),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));
// The creation review runs the model reviewer agents; it must never be reached
// by a refused call.
const reviewMock = vi.hoisted(() => ({ handleAgentCreationReview: vi.fn() }));
vi.mock("../agent-creation-review", () => reviewMock);
const builderMock = vi.hoisted(() => ({ createAgentBuilderPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("../mcp/handlers", () => builderMock);
// cinatra#6332 — the package-name check of a build and of an approval; a read
// that is not set up here refuses, as a failed read does.
const templateRead = vi.hoisted(() => ({
  readAgentTemplateByPackageName: vi.fn(async (): Promise<null> => {
    throw new Error("not read in this test");
  }),
}));
vi.mock("../store", () => ({ readAgentTemplates: vi.fn(async () => ({ items: [] })), ...templateRead }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageName: vi.fn(async () => []) }));
// The approval reads whether the recorded version is in the registry.
vi.mock("../verdaccio/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../verdaccio/client")>()),
  isVersionPublished: vi.fn(async () => true),
}));
// The approval path reads the publish destination first; it is configured here.
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: vi.fn(async () => ({ token: "registry-token" })),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForServer: vi.fn(async () => ({ token: "registry-token" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestEdit,
  handleAgentCreationRequestDecide,
} from "../mcp/agent-creation-request-handlers";

type Answer = {
  error?: string;
  code?: string;
  limit?: string;
  max?: number;
  open?: number;
  retryAfter?: string;
  structuredContent?: { request?: { id?: string } };
};

function call(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

describe("cinatra#6318 — limits on agent proposals and their creation reviews", () => {
  let member: Record<string, unknown>;
  let proposal: Record<string, unknown>;
  let row: (fields: Record<string, unknown>) => Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    // A call that is still in its review is held in this process; start empty.
    (globalThis as unknown as Record<string, unknown>).__cinatraAgentCreationInFlight = undefined;
    h.rows = [];
    h.config = {};
    member = { actorType: "human", source: "ui", userId: "user-fennel", organizationId: "org-quarry" };
    proposal = {
      packageSlug: "tide-notes",
      packageName: "@quarry/tide-notes",
      packageVersion: "0.1.0",
      oas: { agentspec_version: "26.1.0", component_type: "Flow" },
      packageJson: { name: "@quarry/tide-notes", version: "0.1.0" },
      skillMd: null,
    };
    let n = 0;
    row = (fields) => ({
      id: `req-${++n}`,
      orgId: "org-quarry",
      authorId: "user-fennel",
      status: "proposed",
      reviewReport: null,
      createdAt: "2020-01-01T00:00:00.000Z",
      ...fields,
    });
    reviewMock.handleAgentCreationReview.mockImplementation(async () => ({ ok: true, findings: [] }));
    storeMock.createAgentCreationRequest.mockImplementation((input: Record<string, unknown>) =>
      row({ ...input, id: "req-new", snapshotHash: "hash-of-snapshot" }),
    );
    storeMock.editRejectedRequest.mockImplementation((input: Record<string, unknown>) =>
      row({ id: input.id, reviewReport: input.newReviewReport, status: "proposed" }),
    );
  });

  it("refuses a proposal over the per-author limit, naming it, before the review and any write", async () => {
    h.config = { maxOpenProposalsPerAuthor: 2 };
    h.rows = [row({}), row({})];

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(out.code).toBe("agent_creation_limit_reached");
    expect(out.limit).toBe("maxOpenProposalsPerAuthor");
    expect(out.max).toBe(2);
    expect(out.error).toMatch(/Wait until an administrator approves or rejects one of them/);
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(builderMock.createAgentBuilderPrimitiveHandlers).not.toHaveBeenCalled();
  });

  it("an administrator raises the limit and the same proposal passes", async () => {
    h.rows = [row({}), row({})];
    h.config = { maxOpenProposalsPerAuthor: 3 };

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(out.code).toBeUndefined();
    expect(out.structuredContent?.request?.id).toBe("req-new");
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    const saved = storeMock.createAgentCreationRequest.mock.calls[0]![0] as { reviewReport: { reviewRuns: string[] } };
    expect(saved.reviewReport.reviewRuns).toHaveLength(1);
  });

  it("refuses over the per-organization limit although the author has nothing open", async () => {
    h.config = { maxOpenProposalsPerOrganization: 3 };
    h.rows = [
      row({ authorId: "user-moss" }),
      row({ authorId: "user-moss" }),
      row({ authorId: "user-lark" }),
      row({ authorId: "user-lark", orgId: "org-elsewhere" }),
    ];

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(out.code).toBe("agent_creation_limit_reached");
    expect(out.limit).toBe("maxOpenProposalsPerOrganization");
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("rejected, approved and published proposals free their slots", async () => {
    h.config = { maxOpenProposalsPerAuthor: 1, maxOpenProposalsPerOrganization: 1 };
    h.rows = [row({ status: "rejected" }), row({ status: "approved" }), row({ status: "published" })];

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(out.code).toBeUndefined();
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
  });

  it("refuses once the author's reviews in the window reach the limit, and says when to try again", async () => {
    const now = Date.now();
    const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();
    h.config = { maxReviewsPerAuthorPerWindow: 3, reviewWindowMinutes: 60 };
    h.rows = [
      row({ status: "rejected", reviewReport: { reviewRuns: [minutesAgo(50), minutesAgo(10)] } }),
      row({ status: "published", reviewReport: { reviewRuns: [minutesAgo(5)] } }),
      row({ status: "rejected", reviewReport: { reviewRuns: [minutesAgo(600)] } }),
    ];

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(out.code).toBe("agent_creation_limit_reached");
    expect(out.limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(Date.parse(out.retryAfter!)).toBeGreaterThan(now);
    expect(out.error).toContain(out.retryAfter!);
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("an edit counts as a review run: refused over the limit before its review and its write", async () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    h.config = { maxReviewsPerAuthorPerWindow: 2 };
    const rejected = row({ id: "req-ember", status: "rejected", reviewReport: { reviewRuns: [recent, recent] } });
    h.rows = [rejected];
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...rejected,
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    const out = (await handleAgentCreationRequestEdit(
      call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
    )) as Answer;

    expect(out.code).toBe("agent_creation_limit_reached");
    expect(out.limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
  });

  it("an edit keeps the proposal's earlier review runs and adds its own", async () => {
    const earlier = new Date(Date.now() - 120_000).toISOString();
    const rejected = row({ id: "req-ember", status: "rejected", reviewReport: { reviewRuns: [earlier] } });
    h.rows = [rejected];
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...rejected,
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    await handleAgentCreationRequestEdit(
      call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
    );

    const saved = storeMock.editRejectedRequest.mock.calls[0]![0] as { newReviewReport: { reviewRuns: string[] } };
    expect(saved.newReviewReport.reviewRuns).toHaveLength(2);
    expect(saved.newReviewReport.reviewRuns[0]).toBe(earlier);
  });

  it("a limit above 50 ends too: every run of one proposal that is edited again and again counts", async () => {
    h.config = { maxReviewsPerAuthorPerWindow: 60, reviewWindowMinutes: 60 };
    const runs = Array.from({ length: 59 }, (_, i) => new Date(Date.now() - (60 - i) * 1_000).toISOString());
    const filed = row({
      id: "req-ember",
      status: "rejected",
      reviewReport: { reviewRuns: runs },
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });
    h.rows = [filed];
    storeMock.readAgentCreationRequestById.mockImplementation(() => filed);
    storeMock.editRejectedRequest.mockImplementation((q: { newReviewReport: unknown }) => {
      // Filed again, and rejected again.
      filed.reviewReport = q.newReviewReport;
      return filed;
    });
    const edit = async () =>
      (await handleAgentCreationRequestEdit(
        call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
      )) as Answer;

    expect((await edit()).code).not.toBe("agent_creation_limit_reached");
    expect((filed.reviewReport as { reviewRuns: string[] }).reviewRuns).toHaveLength(60);
    expect(await edit()).toMatchObject({ code: "agent_creation_limit_reached", limit: "maxReviewsPerAuthorPerWindow" });
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
  });

  it("counts the runs in the window of a request older than the author's newest 200", async () => {
    const DAY = 24 * 60 * 60_000;
    const at = (ago: number) => new Date(Date.now() - ago).toISOString();
    h.config = { maxReviewsPerAuthorPerWindow: 10, reviewWindowMinutes: 60 };
    // Newest first, as the store lists them: 200 requests from yesterday, and one from the day before that was
    // edited ten times within this hour.
    h.rows = [
      ...Array.from({ length: 200 }, (_, i) => row({ id: `req-${i}`, status: "rejected", createdAt: at(DAY + i), reviewReport: { reviewRuns: [at(DAY + i)] } })),
      row({ id: "req-old", status: "rejected", createdAt: at(2 * DAY), reviewReport: { reviewRuns: Array.from({ length: 10 }, (_, i) => at((i + 1) * 60_000)) } }),
    ];
    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member))) as Answer;
    expect(out).toMatchObject({ code: "agent_creation_limit_reached", limit: "maxReviewsPerAuthorPerWindow" });
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
  });

  it("more runs than the limit: the time to try again is when the count falls below the limit", async () => {
    const now = Date.now();
    const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();
    h.config = { maxReviewsPerAuthorPerWindow: 2, reviewWindowMinutes: 60 };
    h.rows = [row({ status: "rejected", reviewReport: { reviewRuns: [minutesAgo(50), minutesAgo(30), minutesAgo(10)] } })];

    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member))) as Answer;
    expect(out.limit).toBe("maxReviewsPerAuthorPerWindow");
    // The run of 50 minutes ago leaves first and two still count; the one of 30 minutes ago frees a place.
    expect(out.retryAfter).toBe(new Date(now + 30 * 60_000).toISOString());
  });

  it("an author with 200,000 runs in the window gets the refusal", async () => {
    const now = Date.now();
    h.config = { maxReviewsPerAuthorPerWindow: 3, reviewWindowMinutes: 60 };
    h.rows = [
      row({ status: "rejected", reviewReport: { reviewRuns: Array.from({ length: 200_000 }, (_, i) => new Date(now - (200_000 - i) * 10).toISOString()) } }),
    ];

    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member))) as Answer;
    expect(out).toMatchObject({ code: "agent_creation_limit_reached", limit: "maxReviewsPerAuthorPerWindow" });
    expect(out.retryAfter).toBe(new Date(now - 30 + 60 * 60_000).toISOString());
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
  });

  it("an edit of a request that is not rejected is refused before its review runs", async () => {
    const open = row({ id: "req-ember", status: "proposed" });
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...open,
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    const out = (await handleAgentCreationRequestEdit(
      call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
    )) as Answer;

    expect(out.error).toBeDefined();
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
  });

  it("binds an administrator too: no review and no instant grant over the limit", async () => {
    h.config = { maxOpenProposalsPerAuthor: 1 };
    h.rows = [row({ authorId: "user-heron" })];
    const admin = {
      actorType: "human",
      source: "ui",
      userId: "user-heron",
      organizationId: "org-quarry",
      platformRole: "platform_admin",
    };

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, admin),
    )) as Answer;

    expect(out.code).toBe("agent_creation_limit_reached");
    expect(out.limit).toBe("maxOpenProposalsPerAuthor");
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(storeMock.decideAgentCreationRequestCas).not.toHaveBeenCalled();
  });

  it("two calls at once cannot both pass the last open slot", async () => {
    h.config = { maxOpenProposalsPerAuthor: 1 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    reviewMock.handleAgentCreationReview.mockImplementation(async () => {
      await gate;
      return { ok: true, findings: [] };
    });

    const first = handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member));
    const second = handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member));
    await vi.waitFor(() => expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1));
    release();
    const answers = (await Promise.all([first, second])) as Answer[];

    expect(answers.filter((a) => a.code === "agent_creation_limit_reached")).toHaveLength(1);
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
  });

  it("a write that throws after the review still counts that review for the window", async () => {
    h.config = { maxReviewsPerAuthorPerWindow: 1 };
    storeMock.createAgentCreationRequest.mockImplementationOnce(() => {
      throw new Error("invalid input syntax for type json");
    });

    await expect(
      handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member)),
    ).rejects.toThrow(/invalid input syntax/);
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);

    const next = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;
    expect(next.code).toBe("agent_creation_limit_reached");
    expect(next.limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
  });

  it("refuses a NUL character or an unpaired surrogate in the proposal's text before any review", async () => {
    const bad = [
      { ...proposal, oas: { component_type: "Flow", description: "tide\u0000notes" } },
      { ...proposal, packageName: "@quarry/tide\u0000notes" },
      { ...proposal, packageJson: { name: "@quarry/tide-notes", description: "half \uD800 pair" } },
    ];
    for (const input of bad) {
      const out = (await handleAgentCreationRequestPropose(
        call("agent_creation_request_propose", input, member),
      )) as Answer;
      expect(out.code).toBe("proposal_text_invalid");
    }
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("two parallel edits of one rejected request: the losing edit's review counts too", async () => {
    h.config = { maxReviewsPerAuthorPerWindow: 2 };
    const rejected = row({ id: "req-ember", status: "rejected", reviewReport: { reviewRuns: [] } });
    h.rows = [rejected];
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...rejected,
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });
    storeMock.editRejectedRequest
      .mockImplementationOnce((input: Record<string, unknown>) => {
        h.rows = [{ ...rejected, status: "proposed", reviewReport: input.newReviewReport }];
        return h.rows[0];
      })
      .mockImplementationOnce(() => {
        throw new storeMock.InvalidStateTransitionError();
      });

    // Both edits start in the same turn, so both pass the limits before either writes.
    const editOnce = () =>
      handleAgentCreationRequestEdit(call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member));
    const answers = (await Promise.all([editOnce(), editOnce()])) as Answer[];
    expect(storeMock.editRejectedRequest).toHaveBeenCalledTimes(2);
    expect(answers.filter((a) => a.error !== undefined)).toHaveLength(1);

    const next = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;
    expect(next.limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });

  it("a malformed setting takes the default, and a huge one takes the ceiling", async () => {
    h.rows = Array.from({ length: 5 }, () => row({}));
    for (const value of [0, -3, "7", Number.NaN, 2.5, null]) {
      h.config = { maxOpenProposalsPerAuthor: value };
      const out = (await handleAgentCreationRequestPropose(
        call("agent_creation_request_propose", proposal, member),
      )) as Answer;
      expect(out.limit).toBe("maxOpenProposalsPerAuthor");
      expect(out.max).toBe(5);
    }

    h.rows = Array.from({ length: 1_000 }, () => row({}));
    h.config = { maxOpenProposalsPerAuthor: 1e20, maxOpenProposalsPerOrganization: 1e20 };
    const clamped = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;
    expect(clamped.limit).toBe("maxOpenProposalsPerAuthor");
    expect(clamped.max).toBe(1_000);

    h.rows = [row({ status: "rejected", reviewReport: { reviewRuns: [new Date().toISOString()] } })];
    h.config = { maxReviewsPerAuthorPerWindow: 1, reviewWindowMinutes: 1e15 };
    const windowed = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;
    expect(windowed.limit).toBe("maxReviewsPerAuthorPerWindow");
    expect(Number.isFinite(Date.parse(windowed.retryAfter!))).toBe(true);
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
  });

  it("the organization refusal says how many are open and that an administrator's decision frees a slot", async () => {
    h.config = { maxOpenProposalsPerOrganization: 3 };
    h.rows = [row({ authorId: "user-moss" }), row({ authorId: "user-moss" }), row({ authorId: "user-lark" })];

    const out = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(out.limit).toBe("maxOpenProposalsPerOrganization");
    expect(out.open).toBe(3);
    expect(out.error).toContain("has 3 agent proposals waiting for an administrator's decision");
    expect(out.error).toContain("A slot frees only when an administrator approves or rejects one of the open proposals");
  });

  it("an administrator's decide is never blocked by these limits", async () => {
    h.config = { maxOpenProposalsPerAuthor: 1, maxOpenProposalsPerOrganization: 1, maxReviewsPerAuthorPerWindow: 1 };
    const recent = new Date().toISOString();
    const waiting = row({
      id: "req-sable",
      authorId: "user-moss",
      reviewReport: { ok: true, blockers: [], warnings: [], reviewRuns: [recent] },
      snapshotHash: "hash-of-snapshot",
      packageName: "@quarry/sable",
      // cinatra#6332 — the version its build published, so the approval installs it.
      publishResult: {
        stage: "proposal",
        snapshotHash: "hash-of-snapshot",
        packageName: "@quarry/sable",
        packageVersion: "0.1.0",
        integrity: "sha512-c2FibGUtYnl0ZXM=",
        origin: { destinationId: null, scope: "@quarry", registryUrl: "http://registry.quarry.test" },
      },
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });
    h.rows = [waiting, row({ authorId: "user-heron", reviewReport: { reviewRuns: [recent] } })];
    storeMock.readAgentCreationRequestById.mockReturnValue(waiting);
    templateRead.readAgentTemplateByPackageName.mockResolvedValueOnce(null);
    storeMock.decideAgentCreationRequestCas
      .mockImplementationOnce(() => ({ ...waiting, status: "rejected", decidedBy: "user-heron" }))
      .mockImplementationOnce(() => {
        throw new storeMock.StaleProposalError();
      });
    const admin = {
      actorType: "human",
      source: "ui",
      userId: "user-heron",
      organizationId: "org-quarry",
      platformRole: "platform_admin",
    };

    const rejected = (await handleAgentCreationRequestDecide(
      call(
        "agent_creation_request_decide",
        { id: "req-sable", decision: "reject", reason: "out of scope", expectedSnapshotHash: "hash-of-snapshot" },
        admin,
      ),
    )) as Answer;
    const approved = (await handleAgentCreationRequestDecide(
      call(
        "agent_creation_request_decide",
        {
          id: "req-sable",
          decision: "approve",
          expectedSnapshotHash: "hash-of-snapshot",
          accessTarget: { level: "organization", id: "org-quarry" },
        },
        admin,
      ),
    )) as Answer;

    expect(rejected.code).not.toBe("agent_creation_limit_reached");
    expect(approved.code).not.toBe("agent_creation_limit_reached");
    expect(storeMock.decideAgentCreationRequestCas).toHaveBeenCalledTimes(2);
    expect(storeMock.decideAgentCreationRequestCas.mock.calls.map((c) => (c[0] as { decision: string }).decision)).toEqual([
      "reject",
      "approve",
    ]);
  });

  // cinatra#6332 — the version refusal costs nothing and runs before the limit
  // check takes its hold, so a refused version holds no slot and no review run.
  it("a repeated mismatched version is refused each time and leaves the limits unspent; a valid proposal then passes", async () => {
    h.config = { maxOpenProposalsPerAuthor: 1, maxOpenProposalsPerOrganization: 1, maxReviewsPerAuthorPerWindow: 1 };
    const mismatched = { ...proposal, packageVersion: "0.3.0" };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const out = (await handleAgentCreationRequestPropose(
        call("agent_creation_request_propose", mismatched, member),
      )) as Answer;
      expect(out.code).toBe("proposal_version_invalid");
    }
    const valid = (await handleAgentCreationRequestPropose(
      call("agent_creation_request_propose", proposal, member),
    )) as Answer;

    expect(valid.code).toBeUndefined();
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
  });

  it("an edit with a version that is not exact is refused each time and leaves the limits unspent; a valid edit then passes", async () => {
    h.config = { maxOpenProposalsPerAuthor: 1, maxOpenProposalsPerOrganization: 1, maxReviewsPerAuthorPerWindow: 1 };
    const rejected = row({ id: "req-ember", status: "rejected", reviewReport: { reviewRuns: [] } });
    h.rows = [rejected];
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...rejected,
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const out = (await handleAgentCreationRequestEdit(
        call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1" }, member),
      )) as Answer;
      expect(out.code).toBe("proposal_version_invalid");
    }
    const valid = (await handleAgentCreationRequestEdit(
      call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
    )) as Answer;

    expect(valid.code).toBeUndefined();
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    expect(storeMock.editRejectedRequest).toHaveBeenCalledTimes(1);
  });
});
