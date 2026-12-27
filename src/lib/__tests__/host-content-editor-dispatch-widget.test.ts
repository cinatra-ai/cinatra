// S5-W1 §5 — the HOST-side delegated-widget dispatch guarantees:
//  - ATOMICITY GUARD: a public_site_widget delegation on the MCP frame WITHOUT a
//    matching actorOverride FAILS LOUD (never a silent fall-through to install
//    identity) — closing the parity gap even if a connector never binds
//    resolveWidgetActor.
//  - actorOverride FORWARDED VERBATIM into the carrier agent_run (runBy/orgId/
//    sourceType) with cinatra_run_id injected (G1/G4).
//  - G11 POINT-OF-USE re-assert: a caller preCreateAuthorize is honored; absent
//    one, the widget path defaults to a live org-membership re-check (a revoked
//    member is refused at the run-creation boundary, no run created).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// --- A2A + LLM runtime edges -------------------------------------------------
const sendTask = vi.fn();
const createExternalA2AClient = vi.fn(async () => ({ sendTask }));
const buildA2aBearerToken = vi.fn(async () => "bearer-token");
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: (...a: unknown[]) => createExternalA2AClient(...(a as [])),
}));
vi.mock("@cinatra-ai/llm", () => ({
  buildA2aBearerToken: (...a: unknown[]) => buildA2aBearerToken(...(a as [])),
}));

// --- agents store ------------------------------------------------------------
// cinatra#1940 P3: createCarrierRun now takes a REQUIRED trailing `authority`
// param (the guarded creation perimeter); the mock forwards it.
const createCarrierRun = vi.fn<(input: { id: string }, authority?: unknown) => Promise<unknown>>();

// cinatra#2929 (epic #2926 W2b) — the carrier run is created THROUGH the
// lifecycle coordinator now, not around it. The spy observes the same two
// things it always did — the run being created and the authority it is created
// under — one rung further out, so every assertion below still reads the
// carrier this dispatch asks for. The launch answers with the coordinator's own
// carrier shape, and a refusal still travels by throwing.
vi.mock("@cinatra-ai/agents/lifecycle-coordinator", () => ({
  launchAgentRun: async (launch: {
    create: { input: { id: string } };
    authority?: unknown;
  }) => ({
    carrier: {
      kind: "run",
      run: await createCarrierRun(launch.create.input, launch.authority),
    },
    status: "queued",
    moment: null,
  }),
}));

const readAgentTemplateByPackageName = vi.fn<(pkg: string) => Promise<unknown>>();
const readLatestAgentVersionIdForTemplate = vi.fn<(id: string) => Promise<unknown>>();
const transitionRunStatus = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {});
vi.mock("@cinatra-ai/agents", () => ({
  // #1193: the carrier run now also mints + persists a per-run token and embeds
  // the RAW value in the initial message. Mirror the real builder's
  // spread-then-overwrite so the identity keys stay dispatch-owned.
  buildInitialMessagePayloadWithRunToken: async (
    inputParams: Record<string, unknown> | null | undefined,
    runId: string,
  ) => ({
    ...(inputParams ?? {}),
    cinatra_run_id: runId,
    __cinatra_run_token__: `raw-token-for-${runId}`,
  }),
  readAgentTemplateByPackageName: (pkg: string) => readAgentTemplateByPackageName(pkg),
  readLatestAgentVersionIdForTemplate: (id: string) => readLatestAgentVersionIdForTemplate(id),
  transitionRunStatus: (...a: unknown[]) => transitionRunStatus(...a),
  runStartedByFromFrame: () => null,
}));

// #3745 explicit storage/selected-source ports: no operational PostgreSQL or loader request.
// The policy reader's real missing-ABI refusal is separately exercised by run-step-tool-policy.test.ts.
const readSourceRun = vi.fn(async () => {
  const input=createCarrierRun.mock.calls.at(-1)?.[0] as {orgId?:string}|undefined;
  return {orgId:input?.orgId,executionAttemptId:"attempt",a2aContextId:null as string|null};
});
const selectSourcePolicy=vi.fn(async (input:{contextId:string})=>({version:1,contextId:input.contextId,source:"{}",sourceSha256:"a".repeat(64),executedSourceSha256:"b".repeat(64),declarationSourceSha256:"c".repeat(64)}));
const bindSourcePolicy=vi.fn(async (input:unknown)=>{void input;});
vi.mock("@cinatra-ai/agents/store",()=>({
 readAgentRunById:()=>readSourceRun(),
 updateAgentRunA2AContextId:vi.fn(),
 selectWayflowRunStepToolPolicy:(input:{contextId:string})=>selectSourcePolicy(input),
 bindRunStepToolPolicy:(input:unknown)=>bindSourcePolicy(input),
 CINATRA_EXPECTED_SOURCE_MESSAGE_KEY:"__cinatra_expected_source__",
}));

// cinatra#7789: the connection of the website stores a person and an organization of its own;
// an edit never runs for them, and they are never read.
const readConnectionIdentity = vi.fn(async () => ({ orgId: "org_connection", runBy: "u_connection" }));
vi.mock("@/lib/content-editor-run-identity", () => ({
  resolveContentEditorIdentityForInstance: () => readConnectionIdentity(),
}));

// --- the trusted widget-frame reader + membership re-check (host seams) -------
let frameActor: { delegation: "public_site_widget"; runBy: string; orgId: string; instanceId: string } | null =
  null;
vi.mock("@/lib/widget-actor-frame", () => ({
  resolveWidgetActorFromFrame: () => frameActor,
}));
const resolveOrgRoleForUser = vi.fn<(orgId: string, userId: string) => Promise<string | undefined>>();
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: (orgId: string, userId: string) => resolveOrgRoleForUser(orgId, userId),
}));

// cinatra#4220 — the carrier run's connector-instance derivation (pinned by
// host-content-editor-dispatch-binding-4220.test.ts); here it finds no binding,
// so this suite's dispatch behaves as before.
vi.mock("@/lib/connector-instance-write-authority", () => ({
  deriveAgentRunConnectorInstanceBinding: async () => null,
}));

import { dispatchContentEditorViaA2A } from "@/lib/host-content-editor-dispatch";

const OVERRIDE = {
  runBy: "user-77",
  orgId: "org-9",
  instanceId: "site-1",
  sourceType: "public_site_widget" as const,
};

function lastRunInput(): { runBy?: string; orgId?: string; sourceType?: string } {
  return (createCarrierRun.mock.calls.at(-1)?.[0] ?? {}) as {
    runBy?: string;
    orgId?: string;
    sourceType?: string;
  };
}
function lastSentText(): string {
  const call = sendTask.mock.calls.at(-1)?.[0] as {
    message: { parts: Array<{ kind: string; text: string }> };
  };
  return call.message.parts[0].text;
}

beforeEach(() => {
  vi.clearAllMocks();
  frameActor = null;
  buildA2aBearerToken.mockResolvedValue("bearer-token");
  createExternalA2AClient.mockResolvedValue({ sendTask });
  readAgentTemplateByPackageName.mockResolvedValue({ id: "tmpl_wp" });
  readLatestAgentVersionIdForTemplate.mockResolvedValue("ver_1");
  createCarrierRun.mockImplementation(async (input: { id: string }) => ({ id: input.id, inputParams: {} }));
  // A completed Task: a carrier run completes only for one (cinatra#3745).
  sendTask.mockResolvedValue({
    kind: "task",
    status: { state: "completed" },
    history: [{ role: "agent", parts: [{ kind: "text", text: '{"postId":"7"}' }] }],
  });
  resolveOrgRoleForUser.mockResolvedValue("member");
});
afterEach(() => vi.clearAllMocks());

/** What a dispatch came to: the reply it returned, or the code and message it was refused with. */
async function outcomeOf(dispatch: Promise<string>) {
  return dispatch.then(
    (reply) => ({ reply, code: undefined as string | undefined, message: "" }),
    (err: Error & { code?: string }) => ({ reply: undefined, code: err.code, message: err.message }),
  );
}

describe("host content-editor dispatch — S5 delegated-widget", () => {
  it("ATOMICITY: widget frame present + NO actorOverride → fail loud, no run", async () => {
    frameActor = { delegation: "public_site_widget", runBy: "user-77", orgId: "org-9", instanceId: "site-1" };
    await expect(
      dispatchContentEditorViaA2A({
        agentUrl: "http://agent",
        payload: { instanceId: "site-1" },
        timeoutMs: 1000,
        packageName: "@cinatra-ai/wordpress-agent",
        // NO actorOverride — the parity gap.
      }),
    ).rejects.toThrow(/public_site_widget delegation is active/);
    expect(createCarrierRun).not.toHaveBeenCalled();
  });

  it("ATOMICITY: override that does NOT match the frame actor → fail loud, no run", async () => {
    frameActor = { delegation: "public_site_widget", runBy: "user-77", orgId: "org-9", instanceId: "site-1" };
    await expect(
      dispatchContentEditorViaA2A({
        agentUrl: "http://agent",
        payload: { instanceId: "site-1" },
        timeoutMs: 1000,
        packageName: "@cinatra-ai/wordpress-agent",
        // orgId differs from the trusted frame actor.
        actorOverride: { ...OVERRIDE, orgId: "org-EVIL" },
        preCreateAuthorize: async () => true,
      }),
    ).rejects.toThrow(/does not match the server-verified/);
    expect(createCarrierRun).not.toHaveBeenCalled();
  });

  it("forwards actorOverride VERBATIM into the carrier run + injects cinatra_run_id (G1/G4)", async () => {
    frameActor = { delegation: "public_site_widget", runBy: "user-77", orgId: "org-9", instanceId: "site-1" };
    await dispatchContentEditorViaA2A({
      agentUrl: "http://agent",
      payload: { instanceId: "site-1", postId: 7 },
      timeoutMs: 1000,
      packageName: "@cinatra-ai/wordpress-agent",
      actorOverride: OVERRIDE,
      preCreateAuthorize: async () => true,
    });
    const run = lastRunInput();
    expect(run.runBy).toBe("user-77");
    expect(run.orgId).toBe("org-9");
    expect(run.sourceType).toBe("public_site_widget");
    expect(lastSentText()).toContain("cinatra_run_id");
  });

  // cinatra#3745: the widget's carrier run binds the loader's selected source before the send,
  // and the message names the bound source's digests.
  it("binds the loader's selected source to the widget carrier run before it sends (cinatra#3745)", async () => {
    frameActor = { delegation: "public_site_widget", runBy: "user-77", orgId: "org-9", instanceId: "site-1" };
    await dispatchContentEditorViaA2A({
      agentUrl: "http://agent",
      payload: { instanceId: "site-1", postId: 7 },
      timeoutMs: 1000,
      packageName: "@cinatra-ai/wordpress-agent",
      actorOverride: OVERRIDE,
      preCreateAuthorize: async () => true,
    });
    const runId = (createCarrierRun.mock.calls.at(-1)![0] as { id: string }).id;
    expect(bindSourcePolicy).toHaveBeenCalledTimes(1);
    expect(bindSourcePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ runId, orgId: "org-9", executionAttemptId: "attempt" }),
    );
    expect(bindSourcePolicy.mock.invocationCallOrder[0]!).toBeLessThan(sendTask.mock.invocationCallOrder.at(-1)!);
    expect(JSON.parse(lastSentText()).__cinatra_expected_source__).toEqual({
      sourceSha256: "a".repeat(64),
      executedSourceSha256: "b".repeat(64),
      declarationSourceSha256: "c".repeat(64),
    });
  });

  it("G11 default re-assert: absent caller hook, a LIVE member proceeds", async () => {
    frameActor = { delegation: "public_site_widget", runBy: "user-77", orgId: "org-9", instanceId: "site-1" };
    resolveOrgRoleForUser.mockResolvedValue("org_admin");
    await dispatchContentEditorViaA2A({
      agentUrl: "http://agent",
      payload: { instanceId: "site-1" },
      timeoutMs: 1000,
      packageName: "@cinatra-ai/wordpress-agent",
      actorOverride: OVERRIDE,
      // no preCreateAuthorize — the host default membership re-check applies.
    });
    expect(resolveOrgRoleForUser).toHaveBeenCalledWith("org-9", "user-77");
    expect(createCarrierRun).toHaveBeenCalledTimes(1);
  });

  it("G11 default re-assert: absent caller hook, a REVOKED member → refused, no run", async () => {
    frameActor = { delegation: "public_site_widget", runBy: "user-77", orgId: "org-9", instanceId: "site-1" };
    resolveOrgRoleForUser.mockResolvedValue(undefined); // no membership row
    await expect(
      dispatchContentEditorViaA2A({
        agentUrl: "http://agent",
        payload: { instanceId: "site-1" },
        timeoutMs: 1000,
        packageName: "@cinatra-ai/wordpress-agent",
        actorOverride: OVERRIDE,
      }),
    ).rejects.toThrow();
    expect(createCarrierRun).not.toHaveBeenCalled();
  });

  it("no widget frame + no override + no run → refused, no run, nothing sent (cinatra#7789)", async () => {
    frameActor = null;
    const outcome = await outcomeOf(
      dispatchContentEditorViaA2A({
        agentUrl: "http://agent",
        payload: { instanceId: "site-1" },
        timeoutMs: 1000,
        packageName: "@cinatra-ai/wordpress-agent",
      }),
    );
    expect(outcome.code).toBe("CONTENT_EDITOR_SIGN_IN_REQUIRED");
    expect(readConnectionIdentity).not.toHaveBeenCalled();
    expect(createCarrierRun).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });
});
