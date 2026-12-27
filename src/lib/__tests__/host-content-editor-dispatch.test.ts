// cinatra#246 — host content-editor A2A dispatch carries a REAL agent_run OBO
// identity to /api/mcp (production OBO path, NOT the dev-admin bypass).
//
// Asserts (cinatra#7789: an edit starts for a signed-in person or for a run):
//  - without a signed-in person and without a run nothing starts and nothing is sent,
//  - an edit called by a run carries that run's person, organization, project and ceiling,
//  - cinatra_run_id is injected into the A2A message text (mirrors execution.ts),
//  - the carrier run is driven queued→running→completed inline (never enqueued).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#7789 — a run that asks for an edit: the verified run on the request frame and its row.
const CALLING_CEILING = [{ tier: "organization", id: "org_1" }];
const callingRun = {
  id: "run_caller",
  orgId: "org_1",
  runBy: "u_admin",
  projectId: "project_1",
  launchScopeAnchor: { base: "team" },
};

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
// cinatra#1940 P3: createCarrierRun's creation perimeter is now guarded — it
// takes a REQUIRED trailing `authority` param. The mock forwards it so tests
// below can assert it was minted BEFORE the guarded create (Decision 1,
// content-editor row).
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
  // cinatra#7789: the verified starter on the frame; the real reading is agent-run-serde's own suite.
  runStartedByFromFrame: (frame: { delegatedActor?: { delegation: string; runId?: string } } | undefined) =>
    frame?.delegatedActor?.delegation === "agent_run" ? frame.delegatedActor.runId : null,
  starterRunCeiling: async () => CALLING_CEILING,
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async (run: { runBy: string | null; orgId: string }) => ({
    principalType: "HumanUser",
    principalId: run.runBy,
    organizationId: run.orgId,
  }),
}));

// #3745 explicit storage/selected-source ports: no operational PostgreSQL or loader request.
// The policy reader's real missing-ABI refusal is separately exercised by run-step-tool-policy.test.ts.
const readSourceRun = vi.fn(async () => {
  const input=createCarrierRun.mock.calls.at(-1)?.[0] as {orgId?:string}|undefined;
  // A carrier run the dispatch just created names no context yet (cinatra#4150).
  return {orgId:input?.orgId,executionAttemptId:"attempt",a2aContextId:null as string|null};
});
const selectSourcePolicy=vi.fn(async (input:{contextId:string})=>({version:1,contextId:input.contextId,source:"{}",sourceSha256:"a".repeat(64),executedSourceSha256:"b".repeat(64),declarationSourceSha256:"c".repeat(64)}));
const bindSourcePolicy=vi.fn(async (input:unknown)=>{void input;});
const updateRunContextId=vi.fn(async (runId:string,contextId:string)=>{void runId;void contextId;});
vi.mock("@cinatra-ai/agents/store",()=>({
 readAgentRunById:async(id:string)=>id===callingRun.id?callingRun:readSourceRun(),
 updateAgentRunA2AContextId:(runId:string,contextId:string)=>updateRunContextId(runId,contextId),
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

// cinatra#4220 — the carrier run's connector-instance derivation (pinned by
// host-content-editor-dispatch-binding-4220.test.ts); here it finds no binding,
// so this suite's dispatch behaves as before.
vi.mock("@/lib/connector-instance-write-authority", () => ({
  deriveAgentRunConnectorInstanceBinding: async () => null,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { dispatchContentEditorViaA2A } from "@/lib/host-content-editor-dispatch";
// Real (unmocked) — used to construct the exact rejection shape the guarded
// createCarrierRun throws under an archived org, and to assert the typed
// refusal it must become (cinatra#1940 P3, Decision 1 content-editor row).
import { OrgWriteRefusedError } from "@cinatra-ai/org-write-kernel";

/** The dispatch as a verified agent run asks for it (the frame the transport stamps). */
function dispatchByRun(input: Parameters<typeof dispatchContentEditorViaA2A>[0]) {
  const frame = { delegatedActor: { delegation: "agent_run", runId: callingRun.id, userId: callingRun.runBy, orgId: callingRun.orgId } };
  return mcpRequestContextStorage.run(frame as never, () => dispatchContentEditorViaA2A(input));
}

/** What a dispatch came to: the reply it returned, or the code and message it was refused with. */
async function outcomeOf(dispatch: Promise<string>) {
  return dispatch.then(
    (reply) => ({ reply, code: undefined as string | undefined, message: "" }),
    (err: Error & { code?: string }) => ({ reply: undefined, code: err.code, message: err.message }),
  );
}

function lastSentText(): string {
  const call = sendTask.mock.calls.at(-1)?.[0] as {
    message: { parts: Array<{ kind: string; text: string }> };
  };
  return call.message.parts[0].text;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default happy-path: a calling run + installed template + agent reply.
  buildA2aBearerToken.mockResolvedValue("bearer-token");
  createExternalA2AClient.mockResolvedValue({ sendTask });
  readAgentTemplateByPackageName.mockResolvedValue({ id: "tmpl_wp" });
  readLatestAgentVersionIdForTemplate.mockResolvedValue("ver_1");
  createCarrierRun.mockImplementation(async (input: { id: string }) => ({
    id: input.id,
    inputParams: {},
  }));
  // A completed Task: a carrier run completes only for one (cinatra#3745).
  sendTask.mockResolvedValue({
    kind: "task",
    status: { state: "completed" },
    history: [{ role: "agent", parts: [{ kind: "text", text: '{"postId":"7"}' }] }],
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("dispatchContentEditorViaA2A — without a signed-in person and without a run (cinatra#7789)", () => {
  // Only a verified run counts: a plain request, a chat turn and a run id that is not verified are none.
  it.each([
    ["no request frame", undefined],
    ["a frame that names nobody", {}],
    ["a run id that is not verified", { runId: "run_caller", orgId: "org_1", userId: "u_admin" }],
    ["a chat delegation", { delegatedActor: { delegation: "chat", userId: "u_admin", orgId: "org_1", platformRole: "member" } }],
  ])("creates no run, sends nothing and says that a sign-in is needed: %s", async (_what, frame) => {
    const outcome = await outcomeOf(
      mcpRequestContextStorage.run(frame as never, () =>
        dispatchContentEditorViaA2A({
          agentUrl: "http://localhost:3021",
          payload: { instanceId: "wp1", postId: "7", instructions: "do it" },
          timeoutMs: 300_000,
          packageName: "@cinatra-ai/wordpress-agent",
        }),
      ),
    );
    expect(outcome.code).toBe("CONTENT_EDITOR_SIGN_IN_REQUIRED");
    expect(outcome.message).toContain("Sign in to Cinatra");
    expect(readConnectionIdentity).not.toHaveBeenCalled();
    expect(createCarrierRun).not.toHaveBeenCalled();
    expect(buildA2aBearerToken).not.toHaveBeenCalled();
    expect(createExternalA2AClient).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });
});

describe("dispatchContentEditorViaA2A — an edit called by a run (cinatra#246, cinatra#7789)", () => {
  it("creates an agent_run with the calling run's person, organization, project and ceiling, and injects cinatra_run_id", async () => {
    const reply = await dispatchByRun({
      agentUrl: "http://localhost:3021",
      payload: { instanceId: "wp1", postId: "7", instructions: "do it" },
      timeoutMs: 300_000,
      packageName: "@cinatra-ai/wordpress-agent",
    });

    expect(readAgentTemplateByPackageName).toHaveBeenCalledWith("@cinatra-ai/wordpress-agent");
    expect(createCarrierRun).toHaveBeenCalledTimes(1);
    const runArg = createCarrierRun.mock.calls[0][0] as Record<string, unknown>;
    expect(runArg.orgId).toBe("org_1");
    expect(runArg.runBy).toBe("u_admin");
    expect(runArg.templateId).toBe("tmpl_wp");
    expect(runArg.versionId).toBe("ver_1");
    expect(runArg.sourceType).toBe("content_editor_dispatch");
    expect(readConnectionIdentity).not.toHaveBeenCalled();
    expect(runArg).toMatchObject({
      projectId: "project_1",
      startedByRunId: "run_caller",
      parentOboCeiling: CALLING_CEILING,
      scopeActor: { principalId: "u_admin", organizationId: "org_1" },
    });
    expect(runArg.inputParams).toMatchObject({ instanceId: "wp1", postId: "7" });

    // cinatra_run_id injected into the A2A message text (alongside the payload).
    const sent = JSON.parse(lastSentText());
    expect(sent.cinatra_run_id).toBe(runArg.id);
    expect(sent.postId).toBe("7");

    // Lifecycle: queued→running before dispatch, running→completed after.
    // cinatra#1939 wave 2: the trailing arg is the D-HOST system dispatch authority.
    expect(transitionRunStatus).toHaveBeenCalledWith(runArg.id, "queued", "running", expect.anything(), expect.anything());
    expect(transitionRunStatus).toHaveBeenCalledWith(runArg.id, "running", "completed", expect.anything(), expect.anything());

    expect(reply).toBe('{"postId":"7"}');
  });

  it("parses a pre-serialized (Drupal) string payload and still injects cinatra_run_id", async () => {
    readAgentTemplateByPackageName.mockResolvedValue({ id: "tmpl_drupal" });
    await dispatchByRun({
      agentUrl: "http://localhost:3020",
      payload: JSON.stringify({ instanceId: "d1", nodeId: "42" }),
      timeoutMs: 300_000,
      packageName: "@cinatra-ai/drupal-agent",
    });
    expect(createCarrierRun).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(lastSentText());
    expect(sent.nodeId).toBe("42");
    expect(typeof sent.cinatra_run_id).toBe("string");
  });

  it.each([
    ["no package name", { packageName: undefined }, true],
    ["a payload that is not an object", { payload: "edit it" }, true],
    ["no installed agent template", {}, false],
  ])("starts nothing and sends nothing with %s", async (_what, change, installed) => {
    if (!installed) readAgentTemplateByPackageName.mockResolvedValue(null);
    const outcome = await outcomeOf(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
        ...change,
      }),
    );
    expect(outcome.message).toContain("nothing was started");
    expect(createCarrierRun).not.toHaveBeenCalled();
    expect(createExternalA2AClient).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("marks the carrier run failed when the A2A dispatch throws", async () => {
    sendTask.mockRejectedValue(new Error("a2a boom"));
    await expect(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
      }),
    ).rejects.toThrow("a2a boom");
    const runArg = createCarrierRun.mock.calls[0][0] as { id: string };
    expect(transitionRunStatus).toHaveBeenCalledWith(runArg.id, "running", "failed", expect.anything(), expect.anything());
  });

  it("marks the carrier run queued→failed (never orphaned in queued) when client creation throws", async () => {
    // The carrier run is created BEFORE buildA2aBearerToken + createExternalA2AClient.
    // If the eager agent-card fetch throws, the still-`queued` run must be
    // transitioned →failed before the error propagates — never left orphaned.
    createExternalA2AClient.mockRejectedValue(new Error("card fetch boom"));
    await expect(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
      }),
    ).rejects.toThrow("card fetch boom");

    const runArg = createCarrierRun.mock.calls[0][0] as { id: string };
    // The failure happens before queued→running, so the carrier run transitions
    // FROM queued (not running) to failed — and never reaches sendTask.
    expect(transitionRunStatus).toHaveBeenCalledWith(runArg.id, "queued", "failed", expect.anything(), expect.anything());
    expect(transitionRunStatus).not.toHaveBeenCalledWith(runArg.id, "queued", "running", expect.anything(), expect.anything());
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("marks the carrier run queued→failed when token-build throws", async () => {
    buildA2aBearerToken.mockRejectedValue(new Error("token mint boom"));
    await expect(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
      }),
    ).rejects.toThrow("token mint boom");

    const runArg = createCarrierRun.mock.calls[0][0] as { id: string };
    expect(transitionRunStatus).toHaveBeenCalledWith(runArg.id, "queued", "failed", expect.anything(), expect.anything());
    expect(createExternalA2AClient).not.toHaveBeenCalled();
  });
});

describe("dispatchContentEditorViaA2A — per-user actorOverride (cinatra#408)", () => {
  it("uses the override {runBy, orgId, sourceType}", async () => {
    const reply = await dispatchContentEditorViaA2A({
      agentUrl: "http://localhost:3021",
      payload: { instanceId: "wp-1", postId: "7", instructions: "edit" },
      timeoutMs: 300_000,
      packageName: "@cinatra-ai/wordpress-agent",
      actorOverride: {
        runBy: "u_enduser",
        orgId: "org_1",
        instanceId: "wp-1",
        sourceType: "public_site_widget",
      },
    });

    expect(createCarrierRun).toHaveBeenCalledTimes(1);
    const runArg = createCarrierRun.mock.calls[0][0] as Record<string, unknown>;
    // runBy is the END USER, never the install's service identity (org admin).
    expect(runArg.runBy).toBe("u_enduser");
    expect(runArg.orgId).toBe("org_1");
    expect(runArg.sourceType).toBe("public_site_widget");
    expect(runArg.templateId).toBe("tmpl_wp");

    const sent = JSON.parse(lastSentText());
    expect(sent.cinatra_run_id).toBe(runArg.id);
    expect(reply).toBe('{"postId":"7"}');
  });

  it("does NOT downgrade to anonymous when the template is missing (throws instead — no fallback)", async () => {
    readAgentTemplateByPackageName.mockResolvedValue(null);
    await expect(
      dispatchContentEditorViaA2A({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
        actorOverride: {
          runBy: "u_enduser",
          orgId: "org_1",
          instanceId: "wp-1",
          sourceType: "public_site_widget",
        },
      }),
    ).rejects.toThrow(/no agent template installed/);
    // No carrier run and no dispatch either.
    expect(createCarrierRun).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });
});

describe("dispatchContentEditorViaA2A — preCreateAuthorize at the run-creation boundary (widget-stream runtime trust, slice 2)", () => {
  const overrideInput = {
    agentUrl: "http://localhost:3021",
    payload: { instanceId: "wp-1", postId: "7", instructions: "edit" },
    timeoutMs: 300_000,
    packageName: "@cinatra-ai/wordpress-agent",
    actorOverride: {
      runBy: "u_enduser",
      orgId: "org_1",
      instanceId: "wp-1",
      sourceType: "public_site_widget" as const,
    },
  };

  it("invokes the re-assert AFTER template/version reads and BEFORE createCarrierRun (override path)", async () => {
    const order: string[] = [];
    readLatestAgentVersionIdForTemplate.mockImplementation(async () => {
      order.push("version-read");
      return "ver_1";
    });
    createCarrierRun.mockImplementation(async (input: { id: string }) => {
      order.push("create-run");
      return { id: input.id, inputParams: {} };
    });
    const preCreateAuthorize = vi.fn(async () => {
      order.push("re-assert");
      return true;
    });
    await dispatchContentEditorViaA2A({ ...overrideInput, preCreateAuthorize });
    expect(preCreateAuthorize).toHaveBeenCalledTimes(1);
    // The re-assert is the LAST relay-path observation before the bounded
    // store operation is initiated — no relay-path reads between them.
    expect(order).toEqual(["version-read", "re-assert", "create-run"]);
  });

  it("REFUSES with NO run created when the re-assert returns false (revoked-mid-serve)", async () => {
    const preCreateAuthorize = vi.fn(async () => false);
    await expect(
      dispatchContentEditorViaA2A({ ...overrideInput, preCreateAuthorize }),
    ).rejects.toThrow(/point-of-use authorization re-assert failed/);
    expect(createCarrierRun).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("a THROWING re-assert refuses exactly like false (fail closed), no run created", async () => {
    const preCreateAuthorize = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(
      dispatchContentEditorViaA2A({ ...overrideInput, preCreateAuthorize }),
    ).rejects.toThrow(/point-of-use authorization re-assert failed/);
    expect(createCarrierRun).not.toHaveBeenCalled();
  });

  it("guards a calling run's run creation too", async () => {
    const preCreateAuthorize = vi.fn(async () => false);
    await expect(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
        preCreateAuthorize,
      }),
    ).rejects.toThrow(/point-of-use authorization re-assert failed/);
    expect(createCarrierRun).not.toHaveBeenCalled();
  });

  it("an ABSENT hook keeps existing callers unchanged (baked-trust paths)", async () => {
    await dispatchContentEditorViaA2A(overrideInput);
    expect(createCarrierRun).toHaveBeenCalledTimes(1);
  });
});

// cinatra#1940 P3 (Decision 1, content-editor row; Decision 8 acceptance
// map) — the archived-org typed refusal: nothing is created and nothing is
// sent. Both creation sites (a signed-in person + a calling run) wrap the guarded create and re-throw a
// typed `OrganizationArchivedDispatchError`, fail-loud to the connector.
describe("dispatchContentEditorViaA2A — archived-org typed refusal (cinatra#1940 P3)", () => {
  it("calling-run path: an archived-org capability-denied refusal becomes OrganizationArchivedDispatchError — NO A2A client opened", async () => {
    createCarrierRun.mockRejectedValue(new OrgWriteRefusedError("capability-denied"));
    await expect(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { instanceId: "wp1", postId: "7", instructions: "do it" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
      }),
    ).rejects.toMatchObject({
      name: "OrganizationArchivedDispatchError",
      code: "ORG_ARCHIVED_DISPATCH_REFUSED",
      surface: "content-editor",
    });
    expect(createExternalA2AClient).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
    expect(buildA2aBearerToken).not.toHaveBeenCalled();
  });

  it("actorOverride (per-user widget) path: the same typed refusal", async () => {
    createCarrierRun.mockRejectedValue(new OrgWriteRefusedError("capability-denied"));
    await expect(
      dispatchContentEditorViaA2A({
        agentUrl: "http://localhost:3021",
        payload: { instanceId: "wp-1", postId: "7", instructions: "edit" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
        actorOverride: {
          runBy: "u_enduser",
          orgId: "org_1",
          instanceId: "wp-1",
          sourceType: "public_site_widget",
        },
      }),
    ).rejects.toMatchObject({
      name: "OrganizationArchivedDispatchError",
      surface: "content-editor",
    });
    expect(createExternalA2AClient).not.toHaveBeenCalled();
    expect(sendTask).not.toHaveBeenCalled();
  });

  it("a non-archive createCarrierRun failure is NOT reinterpreted as an archive refusal (only capability-denied maps)", async () => {
    createCarrierRun.mockRejectedValue(new Error("db connection reset"));
    await expect(
      dispatchByRun({
        agentUrl: "http://localhost:3021",
        payload: { postId: "7" },
        timeoutMs: 300_000,
        packageName: "@cinatra-ai/wordpress-agent",
      }),
    ).rejects.toThrow("db connection reset");
  });

  it("threads a real authority (not undefined) into createCarrierRun for both creation sites", async () => {
    await dispatchByRun({
      agentUrl: "http://localhost:3021",
      payload: { instanceId: "wp1", postId: "7", instructions: "do it" },
      timeoutMs: 300_000,
      packageName: "@cinatra-ai/wordpress-agent",
    });
    const [, authority] = createCarrierRun.mock.calls[0] as [unknown, { orgId?: string } | undefined];
    expect(authority).toBeDefined();
    expect(authority?.orgId).toBe("org_1");
  });
});


describe("#3745 selected-source binding before content-editor effects",()=>{
 const input=()=>({agentUrl:"http://agent",packageName:"@cinatra-ai/wordpress-agent",payload:{postId:"7"},timeoutMs:1000});
 it("binds exact carrier attempt/org/context under real minted authority before sending",async()=>{
  await dispatchByRun(input());
  const run=createCarrierRun.mock.calls.at(-1)![0];
  // The dispatch mints the context id in this call and records it on the run before it binds.
  expect(updateRunContextId).toHaveBeenCalledTimes(1);
  const [contextRunId,minted]=updateRunContextId.mock.calls[0];
  expect(contextRunId).toBe(run.id);
  expect(minted).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(updateRunContextId.mock.invocationCallOrder[0]).toBeLessThan(bindSourcePolicy.mock.invocationCallOrder.at(-1)!);
  expect(bindSourcePolicy).toHaveBeenCalledWith(expect.objectContaining({runId:run.id,orgId:"org_1",executionAttemptId:"attempt",policy:expect.objectContaining({contextId:minted}),authority:expect.anything()}));
  expect(bindSourcePolicy.mock.invocationCallOrder.at(-1)!).toBeLessThan(sendTask.mock.invocationCallOrder.at(-1)!);
  expect(sendTask.mock.calls.at(-1)?.[0]).toMatchObject({message:{contextId:minted}});
 });
 // cinatra#3745 pre-1 finding 1: the runtime signs the attempt its task's message names.
 it("names the attempt it bound in the message metadata, and only that",async()=>{
  await dispatchByRun(input());
  const sent=sendTask.mock.calls.at(-1)?.[0] as {message:{metadata?:Record<string,unknown>;parts:Array<{text:string}>}};
  expect(sent.message.metadata).toEqual({__cinatra_execution_attempt__:"attempt"});
  expect(bindSourcePolicy).toHaveBeenCalledWith(expect.objectContaining({executionAttemptId:"attempt"}));
  // The attempt never rides the text part (the flow's input).
  expect(sent.message.parts[0]!.text).not.toContain("__cinatra_execution_attempt__");
 });
 it("refuses a carrier run that already names a context before any bind or send (cinatra#4150)",async()=>{
  readSourceRun.mockResolvedValueOnce({orgId:"org_1",executionAttemptId:"attempt",a2aContextId:"existing-context"});
  await expect(dispatchByRun(input())).rejects.toThrow("step_tool_dispatch_context_present");
  expect(sendTask).toHaveBeenCalledTimes(0);
  expect(bindSourcePolicy).not.toHaveBeenCalled();
  expect(selectSourcePolicy).not.toHaveBeenCalled();
  expect(updateRunContextId).not.toHaveBeenCalled();
 });
 it("refuses an absent durable attempt before any external task effect",async()=>{
  readSourceRun.mockResolvedValueOnce({orgId:"org_1",executionAttemptId:"",a2aContextId:null});
  await expect(dispatchByRun(input())).rejects.toThrow("step_tool_dispatch_attempt_missing");
  expect(sendTask).not.toHaveBeenCalled();expect(bindSourcePolicy).not.toHaveBeenCalled();
 });
 it("does not send when the trusted declaration ABI or immutable binding refuses",async()=>{
  selectSourcePolicy.mockRejectedValueOnce(Error("step_tool_reader_unavailable"));
  await expect(dispatchByRun(input())).rejects.toThrow("step_tool_reader_unavailable");expect(sendTask).not.toHaveBeenCalled();
  bindSourcePolicy.mockRejectedValueOnce(Error("step_tool_dispatch_rebind_refused"));
  await expect(dispatchByRun(input())).rejects.toThrow("step_tool_dispatch_rebind_refused");expect(sendTask).not.toHaveBeenCalled();
 });
 // cinatra#3745 dispatch fence: the loader's mount that receives the task runs it only for the source bound here.
 it("names the bound source's three digests in the message it sends",async()=>{
  await dispatchByRun(input());
  const sent=JSON.parse(lastSentText());
  expect(sent.__cinatra_expected_source__).toEqual({sourceSha256:"a".repeat(64),executedSourceSha256:"b".repeat(64),declarationSourceSha256:"c".repeat(64)});
  expect(sent.postId).toBe("7");
 });
 it("a queued -> running claim that fails sends nothing and fails the still-queued carrier run",async()=>{
  transitionRunStatus.mockImplementation(async (...a:unknown[])=>{if(a[1]==="queued"&&a[2]==="running")throw Error("claim_failed_before_commit");});
  try{
   await expect(dispatchByRun(input())).rejects.toThrow("claim_failed_before_commit");
   const run=createCarrierRun.mock.calls.at(-1)![0];
   expect(sendTask).not.toHaveBeenCalled();
   expect(selectSourcePolicy).not.toHaveBeenCalled();
   expect(bindSourcePolicy).not.toHaveBeenCalled();
   expect(transitionRunStatus).toHaveBeenCalledWith(run.id,"queued","failed",expect.objectContaining({error:"claim_failed_before_commit"}),expect.anything());
   expect(transitionRunStatus).not.toHaveBeenCalledWith(run.id,"running","failed",expect.anything(),expect.anything());
  }finally{transitionRunStatus.mockImplementation(async()=>{});}
 });
 // cinatra#3745: sendTask resolves a failed Task (the loader's mount refuses a task whose bound source is not its own,
 // before any step runs), so the carrier run completes only for a completed Task and fails for any other state.
 const resolvedTask=(state:string|undefined)=>({kind:"task",id:"task-1",contextId:"ctx-1",...(state===undefined?{}:{status:{state}}),
  history:[{role:"agent",parts:[{kind:"text",text:'{"postId":"7"}'}]}]});
 it.each(["failed","input-required","canceled","working",undefined])("a resolved Task in state %s fails the carrier run running -> failed and never completes it",async(state)=>{
  sendTask.mockResolvedValueOnce(resolvedTask(state));
  await expect(dispatchByRun(input())).rejects.toThrow("content_editor_task_not_completed");
  const run=createCarrierRun.mock.calls.at(-1)![0];
  expect(sendTask).toHaveBeenCalledTimes(1);
  expect(transitionRunStatus).toHaveBeenCalledWith(run.id,"running","failed",expect.objectContaining({error:expect.stringContaining("content_editor_task_not_completed")}),expect.anything());
  expect(transitionRunStatus).not.toHaveBeenCalledWith(run.id,"running","completed",expect.anything(),expect.anything());
 });
 it("a resolved completed Task completes the carrier run and returns the agent's reply",async()=>{
  sendTask.mockResolvedValueOnce(resolvedTask("completed"));
  await expect(dispatchByRun(input())).resolves.toBe('{"postId":"7"}');
  const run=createCarrierRun.mock.calls.at(-1)![0];
  expect(transitionRunStatus).toHaveBeenCalledWith(run.id,"running","completed",expect.anything(),expect.anything());
  expect(transitionRunStatus).not.toHaveBeenCalledWith(run.id,"running","failed",expect.anything(),expect.anything());
 });
});
