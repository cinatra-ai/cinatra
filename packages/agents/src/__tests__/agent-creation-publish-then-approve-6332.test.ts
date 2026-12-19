import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";

// cinatra#6332 — a proposal is published to the instance's local registry when
// it is filed or edited, and nothing is installed; the admin's approval installs
// exactly that version (same integrity) through the install pipeline.
//
// Real here: the handlers under test and the trust check's publish record
// (`@/lib/extension-trust-config`, over an in-memory metadata table). Stood in:
// the request store (an in-memory row), the agent_source_* adapter (a registry
// that refuses a second publish of a version, as the real publisher does), and
// the install pipeline entry (a spy).

const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  metadata: new Map<string, unknown>(),
  registry: new Map<string, string>(),
  seq: 0,
}));

const storeMock = vi.hoisted(() => {
  const hash = (v: unknown) => JSON.stringify(v);
  class InvalidStateTransitionError extends Error {}
  class StaleProposalError extends Error {}
  class AgentCreationRequestNotFoundError extends Error {}
  const read = (id: string) => {
    const r = state.rows.get(id);
    return r ? { ...r } : null;
  };
  return {
    computeSnapshotHash: hash,
    InvalidStateTransitionError,
    StaleProposalError,
    AgentCreationRequestNotFoundError,
    createAgentCreationRequest: vi.fn((input: Record<string, unknown>) => {
      const id = `req-${++state.seq}`;
      state.rows.set(id, {
        ...input, id, status: "proposed", snapshotHash: hash(input.proposalSnapshot),
        publishResult: null, notificationState: null,
      });
      return read(id);
    }),
    readAgentCreationRequestById: vi.fn((id: string) => read(id)),
    listAgentCreationRequests: vi.fn(() => []),
    editRejectedRequest: vi.fn((input: { id: string; newSnapshot: unknown; newReviewReport?: unknown; packageVersion?: string }) => {
      const r = state.rows.get(input.id)!;
      if (r.status !== "rejected") throw new InvalidStateTransitionError("not rejected");
      Object.assign(r, {
        status: "proposed", proposalSnapshot: input.newSnapshot, snapshotHash: hash(input.newSnapshot),
        reviewReport: input.newReviewReport, publishResult: null,
        ...(input.packageVersion ? { packageVersion: input.packageVersion } : {}),
      });
      return read(input.id);
    }),
    decideAgentCreationRequestCas: vi.fn((input: { id: string; decision: string; expectedSnapshotHash: string }) => {
      const r = state.rows.get(input.id)!;
      if (r.status !== "proposed") throw new InvalidStateTransitionError(`from ${String(r.status)}`);
      if (r.snapshotHash !== input.expectedSnapshotHash) throw new StaleProposalError("stale");
      r.status = input.decision === "approve" ? "approved" : "rejected";
      return read(input.id);
    }),
    markAgentCreationRequestPublished: vi.fn((input: { id: string; publishResult: unknown }) => {
      const r = state.rows.get(input.id)!;
      Object.assign(r, { status: "published", publishResult: input.publishResult });
      return read(input.id);
    }),
    markAgentCreationRequestNotificationSent: vi.fn(),
    recordAgentCreationRequestProposalPackage: vi.fn(
      (input: { id: string; snapshotHash: string; proposalPackage: unknown }) => {
        const r = state.rows.get(input.id);
        if (!r || r.snapshotHash !== input.snapshotHash || !["proposed", "approved"].includes(String(r.status))) return false;
        r.publishResult = input.proposalPackage;
        return true;
      },
    ),
  };
});
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);

vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit" })) }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: vi.fn(() => ({ allowSelfApproval: true })),
  readMetadataValueFromDatabase: vi.fn((k: string, d: unknown) => (state.metadata.has(k) ? state.metadata.get(k) : d)),
  writeMetadataValueIfAbsentToDatabase: vi.fn((k: string, v: unknown) => {
    if (!state.metadata.has(k)) state.metadata.set(k, v);
  }),
}));
vi.mock("@/lib/better-auth-db", () => ({
  countOtherPlatformAdmins: vi.fn(async () => 0),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@cinatra-ai/notifications/server", () => ({ createNotificationForRecipient: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({ resolvePublishDestination: vi.fn(async () => ({ token: "t" })) }));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForServer: vi.fn(async () => ({ token: "t" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "fixture-ns" })) }));
vi.mock("@/lib/deployment-registry-config", () => ({ loadDeploymentRegistryConfig: vi.fn(() => ({})) }));

const reviewMock = vi.hoisted(() => ({
  handleAgentCreationReview: vi.fn(async () => ({ blockers: [], warnings: [], suggestions: [] })),
}));
vi.mock("../agent-creation-review", () => reviewMock);

vi.mock("../store", () => ({
  readAgentTemplates: vi.fn(async () => ({ items: [], total: 0 })),
  readAgentTemplateByPackageName: vi.fn(async () => null),
  updateAgentTemplate: vi.fn(async () => undefined),
  updateAgentTemplateOrigin: vi.fn(async () => undefined),
}));
vi.mock("../agent-template-identity", () => ({ claimOfAuthorizedTemplate: vi.fn(() => ({})) }));

const pipelineMock = vi.hoisted(() => ({ installExtensionWithDependencies: vi.fn(async () => ({})) }));
vi.mock("@/lib/extension-install-batch", () => pipelineMock);
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageName: vi.fn(async () => []) }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));

// The agent_source_* adapter over a registry that refuses a second publish of
// the same version (the publisher's overwrite guard answers alreadyPublished).
const adapter = vi.hoisted(() => ({ compileError: null as string | null, calls: [] as Array<{ name: string; input: Record<string, unknown> }> }));
vi.mock("../mcp/handlers", () => ({
  createAgentBuilderPrimitiveHandlers: () => {
    let written: { oas?: string; packageJson?: string } = {};
    const call = (name: string, fn: (input: Record<string, unknown>) => unknown) => async (r: { input: Record<string, unknown> }) => {
      adapter.calls.push({ name, input: r.input });
      return fn(r.input);
    };
    return {
      agent_source_write: call("agent_source_write", (i) => { written = { ...written, oas: String(i.content) }; return { written: true }; }),
      agent_source_write_files: call("agent_source_write_files", (i) => { written = { ...written, packageJson: String(i.packageJson) }; return { written: true }; }),
      agent_source_compile: call("agent_source_compile", () => (adapter.compileError ? { error: adapter.compileError } : { compiled: true })),
      agent_source_publish: call("agent_source_publish", (i) => {
        const pkg = JSON.parse(written.packageJson ?? "{}") as { version?: string };
        const packageName = `@fixture-ns/${String(i.packageSlug)}`;
        const key = `${packageName}@${pkg.version}`;
        const base = { packageName, packageVersion: pkg.version, registryUrl: "http://registry.fixture.test" };
        if (state.registry.has(key)) return { ...base, published: false, alreadyPublished: true };
        const integrity = `sha512-${createHash("sha512").update(`${written.oas}|${written.packageJson}`).digest("base64")}`;
        state.registry.set(key, integrity);
        return {
          ...base, published: true, alreadyPublished: false, integrity,
          origin: { destinationId: null, scope: "@fixture-ns", registryUrl: "http://registry.fixture.test" },
        };
      }),
    };
  },
}));

import {
  handleAgentCreationRequestPropose,
  handleAgentCreationRequestDecide,
  handleAgentCreationRequestEdit,
} from "../mcp/agent-creation-request-handlers";
import { readInstanceLocalPublishIntegrity } from "@/lib/extension-trust-config";

type Answer = { structuredContent?: { request?: Record<string, unknown>; buildError?: { code: string; error: string } }; error?: string; code?: string };

function call(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

describe("agent creation: published when filed, the approval installs that exact version (cinatra#6332)", () => {
  let author: Record<string, unknown>;
  let admin: Record<string, unknown>;
  let proposal: Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    state.rows.clear();
    state.metadata.clear();
    state.registry.clear();
    adapter.calls.length = 0;
    adapter.compileError = null;
    author = { actorType: "human", source: "ui", userId: "user-quill", organizationId: "org-lantern" };
    admin = { actorType: "human", source: "ui", userId: "user-warden", organizationId: "org-lantern", platformRole: "platform_admin" };
    proposal = {
      packageSlug: "lantern-notes",
      packageName: "@quill/lantern-notes",
      packageVersion: "0.1.0",
      oas: { agentspec_version: "26.1.0", component_type: "Flow", name: "lantern-notes" },
      packageJson: { name: "@quill/lantern-notes", version: "0.1.0" },
    };
  });

  const approve = (row: Record<string, unknown>) =>
    handleAgentCreationRequestDecide(call("agent_creation_request_decide", {
      id: row.id, decision: "approve", expectedSnapshotHash: row.snapshotHash,
      accessTarget: { level: "organization", id: "org-lantern" },
    }, admin)) as Promise<Answer>;

  it("a filed proposal publishes a version and installs nothing", async () => {
    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;

    const publish = adapter.calls.find((c) => c.name === "agent_source_publish");
    expect(publish?.input).toMatchObject({ packageSlug: "lantern-notes", destination: "private", install: false });
    expect(state.registry.has("@fixture-ns/lantern-notes@0.1.0")).toBe(true);
    const row = state.rows.get(out.structuredContent!.request!.id as string)!;
    expect(row.status).toBe("proposed");
    expect(row.publishResult).toMatchObject({
      packageName: "@fixture-ns/lantern-notes",
      packageVersion: "0.1.0",
      integrity: state.registry.get("@fixture-ns/lantern-notes@0.1.0"),
      snapshotHash: row.snapshotHash,
    });
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(await readInstanceLocalPublishIntegrity("@fixture-ns/lantern-notes", "0.1.0")).toBeNull();
  });

  it("the approval installs exactly that version through the install pipeline, with the same integrity", async () => {
    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;
    const row = state.rows.get(out.structuredContent!.request!.id as string)!;
    const integrity = state.registry.get("@fixture-ns/lantern-notes@0.1.0");
    const publishesBefore = adapter.calls.filter((c) => c.name === "agent_source_publish").length;

    const decided = await approve(row);

    expect(decided.error).toBeUndefined();
    expect(adapter.calls.filter((c) => c.name === "agent_source_publish")).toHaveLength(publishesBefore);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledTimes(1);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: "@fixture-ns/lantern-notes", version: "0.1.0", allowedRootKinds: ["agent"] }),
    );
    expect(await readInstanceLocalPublishIntegrity("@fixture-ns/lantern-notes", "0.1.0")).toBe(integrity);
    expect(state.rows.get(row.id as string)!.status).toBe("published");
  });

  it("a rejected proposal's version cannot be installed: the trust check holds no record of it", async () => {
    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;
    const row = state.rows.get(out.structuredContent!.request!.id as string)!;
    await handleAgentCreationRequestDecide(call("agent_creation_request_decide", {
      id: row.id, decision: "reject", reason: "needs work", expectedSnapshotHash: row.snapshotHash,
    }, admin));

    const late = await approve(row);

    expect(late.error).toBeTruthy();
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
    expect(await readInstanceLocalPublishIntegrity("@fixture-ns/lantern-notes", "0.1.0")).toBeNull();
  });

  it("an edit publishes a new version and runs the review again; the old version is not reused", async () => {
    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;
    const id = out.structuredContent!.request!.id as string;
    const first = state.rows.get(id)!;
    await handleAgentCreationRequestDecide(call("agent_creation_request_decide", {
      id, decision: "reject", reason: "rename a step", expectedSnapshotHash: first.snapshotHash,
    }, admin));
    reviewMock.handleAgentCreationReview.mockClear();

    const sameVersion = (await handleAgentCreationRequestEdit(call("agent_creation_request_edit", {
      id, oas: { agentspec_version: "26.1.0", component_type: "Flow", name: "lantern-notes-2" },
    }, author))) as Answer;
    expect(sameVersion.structuredContent?.buildError?.code).toBe("proposal_version_taken");
    expect(state.rows.get(id)!.publishResult).toBeNull();

    // Rejected again so the author can edit once more, now with a new version.
    await handleAgentCreationRequestDecide(call("agent_creation_request_decide", {
      id, decision: "reject", reason: "new version", expectedSnapshotHash: state.rows.get(id)!.snapshotHash,
    }, admin));
    const edited = (await handleAgentCreationRequestEdit(call("agent_creation_request_edit", {
      id, packageVersion: "0.2.0", oas: { agentspec_version: "26.1.0", component_type: "Flow", name: "lantern-notes-2" },
    }, author))) as Answer;

    expect(edited.structuredContent?.buildError).toBeUndefined();
    expect(reviewMock.handleAgentCreationReview).toHaveBeenCalledTimes(2);
    const row = state.rows.get(id)!;
    expect(row.publishResult).toMatchObject({
      packageVersion: "0.2.0",
      integrity: state.registry.get("@fixture-ns/lantern-notes@0.2.0"),
      snapshotHash: row.snapshotHash,
    });
    await approve(row);
    expect(pipelineMock.installExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: "@fixture-ns/lantern-notes", version: "0.2.0" }),
    );
  });

  it("a build error is reported when the proposal is filed, and the approval is refused before it is recorded", async () => {
    adapter.compileError = "the flow names a step that does not exist";

    const out = (await handleAgentCreationRequestPropose(call("agent_creation_request_propose", proposal, author))) as Answer;

    expect(out.structuredContent?.buildError).toMatchObject({ code: "proposal_build_failed" });
    expect(out.structuredContent?.buildError?.error).toMatch(/does not exist/);
    const row = state.rows.get(out.structuredContent!.request!.id as string)!;
    expect(row.publishResult).toBeNull();
    expect(state.registry.size).toBe(0);

    const decided = await approve(row);
    expect(decided).toMatchObject({ code: "proposal_build_failed" });
    expect(state.rows.get(row.id as string)!.status).toBe("proposed");
    expect(pipelineMock.installExtensionWithDependencies).not.toHaveBeenCalled();
  });
});
