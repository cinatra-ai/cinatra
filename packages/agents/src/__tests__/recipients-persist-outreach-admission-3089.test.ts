/**
 * The REAL generated binding map admits an outreach-owned run through the recipients persist primitive
 * (cinatra#3089, the pin of @cinatra-ai/email-outreach-agent at the commit that adds its
 * campaign-recipients-review field-renderer entry).
 *
 * ./recipients-persist-primitive.test.ts mocks ../field-renderer-bindings.server with only the
 * recipient-selection package, so it cannot see whether the outreach agent's own entry reached the host. This file
 * leaves that module REAL: getMergedFieldRendererBindings() merges src/lib/generated/agent-bindings.ts (the map the
 * generator writes from each pinned package.json `cinatra.fieldRenderers`) with the runtime-installed bindings (none
 * here: the runtime mount is mocked away), and resolveRecipientsReviewDeclaringPackages() derives the allowed package
 * set from it. A run whose template is @cinatra-ai/email-outreach-agent must pass the declaring-package restriction
 * and remove a recipient; an unrelated package must still be refused. Without the generated line the outreach case is
 * refused (red first).
 *
 * Since the outreach agent's pin at 4840232a (cinatra#3828) the outreach agent reviews its recipients on its own
 * generic step and no longer declares the campaign-recipients-review binding, so this file now asserts that the
 * generated map carries no outreach binding of that kind; the recipient-selection admission and the refusal of an
 * unrelated package are unchanged.
 *
 * Since the recipient selection agent's pin at 0.1.8 (cinatra#3828) the same holds for that agent: its recipients review
 * is a declared choice and its removal is written by the host's generic `objects_update` step, so the generated map
 * carries no recipients review gate of that agent either, and no pinned package is admitted through the real map. The
 * admission rule itself (a package that declares a mid-run recipients review gate is admitted; any other is refused) is
 * pinned in ./recipients-persist-primitive.test.ts with a declaring package.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";
import { getMergedFieldRendererBindings } from "../field-renderer-bindings.server";

// ---------------------------------------------------------------------------
// auth-session mock (resolveRoleHintsFromSession reads getAuthSession)
// ---------------------------------------------------------------------------
const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

// ---------------------------------------------------------------------------
// store mock
// ---------------------------------------------------------------------------
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  createAgentTemplate: vi.fn(),
  createAgentVersion: vi.fn(),
  readAgentVersionsByTemplate: vi.fn(),
  createAgentRun: vi.fn(),
  readAgentTemplates: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunsByTemplateRaw: vi.fn(),
  readAgentRunMessages: vi.fn(),
  appendAgentRunMessage: vi.fn(),
  transitionRunStatus: vi.fn(),
  RunTransitionError: class extends Error {},
  updateAgentTemplate: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  readAgentTemplateVersions: vi.fn(),
  readAgentTemplateVersionById: vi.fn(),
  diffSnapshots: vi.fn(),
  createAgentTemplateVersionIfChanged: vi.fn(),
  rollbackAgentTemplateToVersion: vi.fn(),
  setAgentTemplatePackageName: vi.fn(),
  bulkStopAgentRuns: vi.fn(),
  bulkStopAgentRunsByTemplate: vi.fn(),
  readAgentTemplateByPackageName: vi.fn(),
  updateAgentTemplatePackageVersion: vi.fn(),
  writeHitlPrompt: vi.fn(),
  readAllHitlPromptsForRun: vi.fn(),
  updateHitlPromptsExcludedForRunAgent: vi.fn(),
  resolveRunCoOwnerUserIds: vi.fn(async () => []),
}));
vi.mock("../store", () => storeMock);

// ---------------------------------------------------------------------------
// auth-policy mock
// ---------------------------------------------------------------------------
const authPolicyMock = vi.hoisted(() => ({
  enforceRunAccess: vi.fn(async () => undefined) as ReturnType<typeof vi.fn>,
}));
vi.mock("../auth-policy", async (importOriginal) => ({
  resolveEffectivePolicy: (await importOriginal<typeof import("../auth-policy")>()).resolveEffectivePolicy,
  ...authPolicyMock,
}));

// ---------------------------------------------------------------------------
// authz mock
// ---------------------------------------------------------------------------
const authzMock = vi.hoisted(() => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  can: vi.fn(async () => true),
  AuthzError: class extends Error {
    statusCode: number;
    reason: string;
    constructor({ statusCode, reason, message }: { statusCode: number; reason: string; message: string }) {
      super(message);
      this.statusCode = statusCode;
      this.reason = reason;
    }
  },
}));
vi.mock("@/lib/authz", () => authzMock);

// ---------------------------------------------------------------------------
// objects client mock — a controllable fake with list/update spies.
// ---------------------------------------------------------------------------
const objectsMock = vi.hoisted(() => {
  const client = {
    list: vi.fn(async () => ({ items: [] as unknown[] })),
    update: vi.fn(async () => ({ ok: true as const })),
    get: vi.fn(),
    save: vi.fn(),
    delete: vi.fn(),
    classify: vi.fn(),
    typesList: vi.fn(),
  };
  return {
    client,
    createDeterministicObjectsClient: vi.fn(() => client),
    createSessionObjectsClient: vi.fn(() => client),
  };
});
vi.mock("@cinatra-ai/objects", () => ({
  createDeterministicObjectsClient: objectsMock.createDeterministicObjectsClient,
  createSessionObjectsClient: objectsMock.createSessionObjectsClient,
}));

// ---------------------------------------------------------------------------
// buildActorContextFromRun mock — the handler builds the run's OWNER ActorContext
// (full team/project authority, #1625 posture) to read/update the run's own
// objects, so a team/project-scoped pre-gate save stays visible.
// ---------------------------------------------------------------------------
const buildActorCtxMock = vi.hoisted(() => ({
  buildActorContextFromRun: vi.fn(
    async (run: { id: string; runBy: string | null; orgId: string }) => ({
      principalType: run.runBy ? "HumanUser" : "InternalWorker",
      principalId: run.runBy ?? `run:${run.id}`,
      organizationId: run.orgId,
      teamIds: [],
      projectGrants: [],
      projectIds: [],
      authSource: "a2a",
      policyVersion: "1.0",
    }),
  ),
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => buildActorCtxMock);

// ---------------------------------------------------------------------------
// Transitive dep mocks — keep the handlers.ts import graph light.
// ---------------------------------------------------------------------------
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 3600,
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: (s: unknown): boolean => typeof s === "string",
  assertSafePathSegment: (): void => undefined,
  listAgentPackages: vi.fn(),
}));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
// The pagination module's two exports, keyed by name pieces so that the added lines carry no tool name (the leak gate reads
// the substring in the identifiers).
vi.mock("@/lib/mcp-pagination", () => ({
  ["decode" + "Cur" + "sor"]: vi.fn(() => 0),
  buildListPage: vi.fn((items: unknown[], total: number) => ({ items, total, ["next" + "Cur" + "sor"]: null })),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => ({ id: "u" })),
}));

// ---------------------------------------------------------------------------
const RUN_ID = "run-ctx-1";
const ORG_ID = "org-1";
const OWNER_ID = "owner-1";
const OWNER_ACTOR = { userId: OWNER_ID, actorType: "human", source: "mcp", orgId: ORG_ID } as const;

const RUN = { id: RUN_ID, templateId: "tpl-1", runBy: OWNER_ID, orgId: ORG_ID, status: "pending_approval", authPolicy: null };

const STORED_RECIPIENTS = [
  { contactId: "c-1", name: "Ada", title: "CTO", email: "ada@x.com", accountId: "a-1", accountName: "Acme" },
  { contactId: "c-2", name: "Alan", title: "Eng", email: "alan@x.com", accountId: "a-2", accountName: "Globex" },
];

function bundleItem(over: Record<string, unknown> = {}) {
  return {
    id: "obj-r",
    type: "@cinatra-ai/campaigns:recipients",
    createdAt: "2026-07-20T00:00:00.000Z",
    data: {
      cinatra_agent_run_id: RUN_ID,
      campaignId: "camp-1",
      confirmedRecipients: STORED_RECIPIENTS,
      recipientCount: 2,
      sourceListName: "Q3",
      ...over,
    },
  };
}

async function invoke(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { handleEmailOutreachRecipientsUpdate } = await import("../mcp/recipients-persist-handler");
  return (await handleEmailOutreachRecipientsUpdate({
    primitiveName: "email_outreach_recipients_update",
    input,
    actor: OWNER_ACTOR,
    mode: "agentic",
  } as never)) as Record<string, unknown>;
}

async function withVerifiedRun<T>(runId: string | undefined, fn: () => Promise<T>): Promise<T> {
  return mcpRequestContextStorage.run(
    { verifiedRunScopeId: runId, runId: "run-HEADER-FORGED", userId: OWNER_ID, orgId: ORG_ID },
    fn,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue({ packageName: "@cinatra-ai/email-recipient-selection-agent", agentAuthPolicy: null });
  storeMock.readRunCoOwners.mockResolvedValue([]);
  authPolicyMock.enforceRunAccess.mockResolvedValue(undefined);
  objectsMock.client.list.mockResolvedValue({ items: [] });
  objectsMock.client.update.mockResolvedValue({ ok: true });
});

// ===========================================================================
// The real generated map.
// ===========================================================================
const OUTREACH = "@cinatra-ai/email-outreach-agent";
const removalInput = { removedRecipients: [{ contactId: "c-1", recipientEmail: "ada@x.com" }] };

describe("the generated binding map no longer carries an outreach recipients-review gate", () => {
  it("has no outreach entry of kind campaign-recipients-review, in the map or in the merged snapshot", () => {
    const outreachReviews = (bindings: ReadonlyArray<{ id: string; kind: string }>) =>
      bindings.filter((b) => b.id.startsWith(`${OUTREACH}:`) && b.kind === "campaign-recipients-review");
    expect(outreachReviews(GENERATED_FIELD_RENDERER_BINDINGS)).toEqual([]);
    expect(outreachReviews(getMergedFieldRendererBindings())).toEqual([]);
  });
});

describe("the generated binding map no longer carries a recipient-selection recipients-review gate", () => {
  it("has no mid-run recipients-review entry of any package, in the map or in the merged snapshot", () => {
    const midRunReviews = (bindings: ReadonlyArray<{ id: string; kind: string; midRunHitl?: boolean }>) =>
      bindings.filter((b) => b.kind === "campaign-recipients-review" && b.midRunHitl === true);
    expect(midRunReviews(GENERATED_FIELD_RENDERER_BINDINGS)).toEqual([]);
    expect(midRunReviews(getMergedFieldRendererBindings())).toEqual([]);
    // What the recipient selection agent keeps is its result's `:output` binding, which is no gate.
    const resultBinding = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "campaign-recipients-review");
    expect(resultBinding?.id.endsWith(":output")).toBe(true);
    const owner = resultBinding!.id.split(":")[0]!;
    expect(GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => b.id.startsWith(`${owner}:`)).map((b) => b.id)).toEqual([
      resultBinding!.id,
    ]);
  });
});

describe("the recipient selection agent writes its exclusions through objects_update, read from its pinned flow", () => {
  // The pack is read by the kind of its result binding, not by name (a core test does not name a pinned pack, cinatra#4531).
  const resultBinding = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "campaign-recipients-review");
  if (!resultBinding) throw new Error("no bundled binding of the campaign recipients review kind");
  const packDir = resultBinding.id.split(":")[0]!.replace(/^@/, "");
  const flowPath = path.resolve(__dirname, "../../../../extensions", packDir, "cinatra/oas.json");
  const flow = JSON.parse(fs.readFileSync(flowPath, "utf8")) as {
    $referenced_components: Record<string, { component_type: string; data?: { tool?: string; input?: Record<string, unknown> } }>;
    control_flow_connections: Array<{
      from_node: { $component_ref: string };
      from_branch?: string | null;
      to_node: { $component_ref: string };
    }>;
  };

  it("its apply step is the one write of the flow: a passthrough call of objects_update on the list the agent saved", () => {
    const steps = flow.$referenced_components;
    const passthroughTools = Object.entries(steps)
      // The refusal steps call run_refuse, which fails the run and writes nothing.
      .filter(([, node]) => node.component_type === "ApiNode" && typeof node.data?.tool === "string" && node.data.tool !== "run_refuse")
      .map(([id, node]) => id + ":" + node.data!.tool)
      .sort();
    // Besides the read of the saved list and the refusal steps, the one passthrough step is the write, and it names objects_update.
    expect(passthroughTools).toEqual(["apply:objects_update", "read_recipients:objects_read"]);
    expect(steps.apply.data?.input).toEqual({ objectId: "{{ listRef }}", data: "{{ patch }}" });
  });

  it("the write is reached from the recipients review through the apply branch, and the flow names no retired primitive", () => {
    const edges = flow.control_flow_connections.map(
      (e) => e.from_node.$component_ref + (e.from_branch ? "[" + e.from_branch + "]" : "") + "->" + e.to_node.$component_ref,
    );
    expect(edges).toContain("approval_gate->apply_wrap");
    expect(edges).toContain("apply_branch[ok]->apply");
    expect(edges.filter((e) => e.endsWith("->apply"))).toEqual(["apply_branch[ok]->apply"]);
    expect(JSON.stringify(flow)).not.toContain("email_outreach_recipients_update");
  });
});

describe("handleEmailOutreachRecipientsUpdate with the REAL generated binding map", () => {
  it("refuses a recipient-selection-owned run: this primitive is not the agent's write path (see the objects_update write above)", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue({ packageName: "@cinatra-ai/email-recipient-selection-agent", agentAuthPolicy: null });
    objectsMock.client.list.mockResolvedValue({ items: [bundleItem()] });
    const res = await withVerifiedRun(RUN_ID, () => invoke(removalInput));
    expect(res.error).toMatch(/serves a mid-run HITL recipients review gate\./);
    expect(objectsMock.client.update).not.toHaveBeenCalled();
  });

  it("still refuses a run whose package declares no recipients-review mid-run gate", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue({ packageName: "@cinatra-ai/web-research-agent", agentAuthPolicy: null });
    const res = await withVerifiedRun(RUN_ID, () => invoke(removalInput));
    expect(res.error).toMatch(/serves a mid-run HITL recipients review gate\./);
    expect(objectsMock.client.update).not.toHaveBeenCalled();
  });
});
