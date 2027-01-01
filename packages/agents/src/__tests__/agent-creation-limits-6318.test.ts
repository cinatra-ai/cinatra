import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6318, cinatra#8895 — what the agent proposals ask of the limits on
// submissions: the check is counted after everything that refuses without one,
// and before the review (whose reviewer agents are the model calls), any build
// and any write. An administrator is bound too, and a decision never asks. The
// counting itself is tested on Postgres (extension-submission-limits-8895.integration.test.ts).

const limitsMock = vi.hoisted(() => ({
  startSubmissionCheck: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
}));
vi.mock("@/lib/extension-submission-limits", () => limitsMock);

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
}));

const storeMock = vi.hoisted(() => ({
  createAgentCreationRequest: vi.fn(),
  readAgentCreationRequestById: vi.fn(),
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
  readConnectorConfigFromDatabase: vi.fn((_key: string, fallback: unknown) => fallback),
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
// The first thing the build of a proposal does is to read the saved review report with this
// function, and in an edit or a propose without an access target nothing else calls it: its calls are the builds that started.
const buildStarted = vi.hoisted(() => vi.fn());
vi.mock("../review-merge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../review-merge")>();
  const reviewApprovalRefusal: typeof actual.reviewApprovalRefusal = (report) => {
    buildStarted();
    return actual.reviewApprovalRefusal(report);
  };
  return { ...actual, reviewApprovalRefusal };
});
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
  handleAgentCreationRequestPropose as proposeHandler,
  handleAgentCreationRequestEdit as editHandler,
  handleAgentCreationRequestDecide,
} from "../mcp/agent-creation-request-handlers";
import { eachCheckRunsOnce } from "./each-check-runs-once";

const atItsCost = eachCheckRunsOnce(limitsMock.startSubmissionCheck, reviewMock.handleAgentCreationReview);
const handleAgentCreationRequestPropose = atItsCost(proposeHandler);
const handleAgentCreationRequestEdit = atItsCost(editHandler);

type Answer = {
  error?: string;
  code?: string;
  structuredContent?: { request?: { id?: string } };
};

function call(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

describe("agent proposals and the limits on submissions", () => {
  let member: Record<string, unknown>;
  let proposal: Record<string, unknown>;
  let row: (fields: Record<string, unknown>) => Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    h.rows = [];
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
    reviewMock.handleAgentCreationReview.mockImplementation(async () => ({ ok: true, blockers: [], findings: [] }));
    storeMock.createAgentCreationRequest.mockImplementation((input: Record<string, unknown>) =>
      row({ ...input, id: "req-new", snapshotHash: "hash-of-snapshot" }),
    );
    storeMock.editRejectedRequest.mockImplementation((input: Record<string, unknown>) =>
      row({ id: input.id, reviewReport: input.newReviewReport, status: "proposed" }),
    );
  });

  it("control: a proposal and an edit that are saved each start a build", async () => {
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...row({ id: "req-ember", status: "rejected" }),
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });
    await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member));
    expect(buildStarted).toHaveBeenCalledTimes(1);
    await handleAgentCreationRequestEdit(call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member));
    expect(buildStarted).toHaveBeenCalledTimes(2);
  });

  it("a reached limit refuses a proposal and an edit, an administrator's too, before the review, any build and any write", async () => {
    const reached = { code: "extension_submission_limit_reached", limit: "openPerPerson", max: 1, error: "reached" };
    limitsMock.startSubmissionCheck.mockResolvedValueOnce(reached).mockResolvedValueOnce(reached).mockResolvedValueOnce(reached);
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...row({ id: "req-ember", status: "rejected" }),
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    const answers = [
      await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member)),
      await handleAgentCreationRequestPropose(
        call("agent_creation_request_propose", proposal, { ...member, platformRole: "platform_admin" }),
      ),
      await handleAgentCreationRequestEdit(
        call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
      ),
    ];

    expect(answers).toEqual([reached, reached, reached]);
    expect(limitsMock.startSubmissionCheck.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [{ orgId: "org-quarry", authorId: "user-fennel", kind: "agent" }]),
    );
    expect(reviewMock.handleAgentCreationReview).not.toHaveBeenCalled();
    expect(buildStarted).not.toHaveBeenCalled();
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
  });

  it("a limit that is reached while the review ran is the answer of the write: nothing is built", async () => {
    const reached = { code: "extension_submission_limit_reached", limit: "openPerPerson", max: 1, error: "reached" };
    storeMock.createAgentCreationRequest.mockReturnValueOnce(reached);
    storeMock.editRejectedRequest.mockReturnValueOnce(reached);
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...row({ id: "req-ember", status: "rejected" }),
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    expect([
      await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member)),
      await handleAgentCreationRequestEdit(
        call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
      ),
    ]).toEqual([reached, reached]);
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(2);
    expect(buildStarted).not.toHaveBeenCalled();
  });

  it("a review that breaks refuses the proposal and the edit: no approval would accept them (cinatra#8895)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    reviewMock.handleAgentCreationReview.mockRejectedValue(new Error("socket hang up"));
    storeMock.readAgentCreationRequestById.mockReturnValue({
      ...row({ id: "req-ember", status: "rejected" }),
      packageSlug: "tide-notes",
      proposalSnapshot: { oas: proposal.oas, packageJson: proposal.packageJson, skillMd: null },
    });

    const answers = [
      await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, member)),
      await handleAgentCreationRequestEdit(
        call("agent_creation_request_edit", { id: "req-ember", packageVersion: "0.1.1" }, member),
      ),
    ];
    log.mockRestore();

    expect(answers).toEqual([
      {
        code: "review_report_missing",
        error: "This agent was not sent for approval, because its automatic check did not finish. Send it again.",
      },
      {
        code: "review_report_missing",
        error:
          "This edit was not sent for approval, because its automatic check did not finish; the request stays rejected. Send the edit again.",
      },
    ]);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
    expect(storeMock.editRejectedRequest).not.toHaveBeenCalled();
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

  it("an administrator's decide is never blocked by these limits", async () => {
    const waiting = row({
      id: "req-sable",
      authorId: "user-moss",
      reviewReport: { ok: true, blockers: [], warnings: [] },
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
    h.rows = [waiting, row({ authorId: "user-heron", reviewReport: null })];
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

    expect([rejected.code, approved.code]).not.toContain("extension_submission_limit_reached");
    expect(limitsMock.startSubmissionCheck).not.toHaveBeenCalled();
    expect(storeMock.decideAgentCreationRequestCas).toHaveBeenCalledTimes(2);
    expect(storeMock.decideAgentCreationRequestCas.mock.calls.map((c) => (c[0] as { decision: string }).decision)).toEqual([
      "reject",
      "approve",
    ]);
  });

  it("a repeated mismatched version is refused each time and counts no check; a valid proposal then passes", async () => {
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
    expect(limitsMock.startSubmissionCheck).toHaveBeenCalledTimes(1);
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    expect(storeMock.createAgentCreationRequest).toHaveBeenCalledTimes(1);
  });

  it("an edit with a version that is not exact is refused each time and counts no check; a valid edit then passes", async () => {
    const rejected = row({ id: "req-ember", status: "rejected", reviewReport: null });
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
    expect(limitsMock.startSubmissionCheck).toHaveBeenCalledTimes(1);
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(1);
    expect(storeMock.editRejectedRequest).toHaveBeenCalledTimes(1);
  });
});
