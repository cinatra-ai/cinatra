/**
 * THE WIDGET'S CONTENT-EDIT RUN LAUNCHES THROUGH THE COORDINATOR AND KEEPS ITS
 * BLOCKING REPLY (cinatra#2929, epic #2926 W2b).
 *
 * The acceptance's fourth fixture, widget half. This dispatch was the other
 * surface that bypassed the worker: it created its OBO-carrier run directly,
 * which is why the creation fence carried the file as owed. It now launches, and
 * the contract `HostContentEditorDispatchService` requires of it is unmoved:
 *
 *   · the answer is a `Promise<string>` — the agent's own reply text;
 *   · it comes back INSIDE the caller's `timeoutMs`, which is still what bounds
 *     the external client;
 *   · the carrier run is created `queued` and driven inline
 *     (queued -> running -> completed) because nothing ever enqueues it.
 *
 * The launch claims NO present human deliberately: a presence claim would have
 * the coordinator create the run parked so a moment could open, holding a
 * carrier at a card nobody is shown while the person at the other end of the
 * widget waits for a reply that could never arrive inside its timeout.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const ORG = "org-2929";
const RUN_BY = "user-2929";
// cinatra#7789 — a run that asks for an edit: the verified run on the request frame and its row.
const CALLING_CEILING = [{ tier: "organization", id: ORG }];
const callingRun = {
  id: "run_caller",
  orgId: ORG,
  runBy: RUN_BY,
  projectId: "project_1",
  launchScopeAnchor: { base: "team" },
};

const launchAgentRun = vi.fn();
const transitionRunStatus = vi.fn(async () => undefined);
const createAgentRun = vi.fn();
const sendTask = vi.fn();
const createExternalA2AClient = vi.fn(async () => ({ sendTask }));

vi.mock("@cinatra-ai/agents/lifecycle-coordinator", () => ({
  launchAgentRun: (...a: unknown[]) => launchAgentRun(...a),
}));
vi.mock("@cinatra-ai/agents", () => ({
  buildInitialMessagePayloadWithRunToken: vi.fn(async (payload: Record<string, unknown>, runId: string) => ({
    ...payload,
    cinatra_run_id: runId,
  })),
  createAgentRun: (...a: unknown[]) => createAgentRun(...a),
  readAgentTemplateByPackageName: vi.fn(async () => ({ id: "tmpl-cms" })),
  readLatestAgentVersionIdForTemplate: vi.fn(async () => "ver-cms"),
  transitionRunStatus: (...a: unknown[]) => transitionRunStatus(...(a as [])),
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
vi.mock("@cinatra-ai/llm", () => ({ buildA2aBearerToken: vi.fn(async () => null) }));
// The run's selected flow source is bound before the task is sent (cinatra#3745):
// explicit storage and selected-source ports, so no PostgreSQL or loader request.
// The policy reader's own refusals are exercised by run-step-tool-policy.test.ts.
const readSourceRun = vi.fn(async () => {
  const launch = launchAgentRun.mock.calls.at(-1)?.[0] as
    | { create: { input: { orgId?: string } } }
    | undefined;
  return { orgId: launch?.create.input.orgId, executionAttemptId: "attempt", a2aContextId: null as string | null };
});
const selectSourcePolicy = vi.fn(async (input: { contextId: string }) => ({
  version: 1,
  contextId: input.contextId,
  source: "{}",
  sourceSha256: "a".repeat(64),
  executedSourceSha256: "b".repeat(64),
  declarationSourceSha256: "c".repeat(64),
}));
const bindSourcePolicy = vi.fn(async (input: unknown) => {
  void input;
});
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: async (id: string) => (id === callingRun.id ? callingRun : readSourceRun()),
  updateAgentRunA2AContextId: vi.fn(),
  selectWayflowRunStepToolPolicy: (input: { contextId: string }) => selectSourcePolicy(input),
  bindRunStepToolPolicy: (input: unknown) => bindSourcePolicy(input),
  CINATRA_EXPECTED_SOURCE_MESSAGE_KEY: "__cinatra_expected_source__",
}));
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: (...a: unknown[]) => createExternalA2AClient(...(a as [])),
}));
// cinatra#7789: the connection of the website stores a person and an organization of its own;
// an edit never runs for them, and they are never read.
const readConnectionIdentity = vi.fn(async () => ({ orgId: "org_connection", runBy: "u_connection" }));
vi.mock("@/lib/content-editor-run-identity", () => ({
  resolveContentEditorIdentityForInstance: () => readConnectionIdentity(),
}));
vi.mock("@/lib/widget-actor-frame", () => ({ resolveWidgetActorFromFrame: vi.fn(() => null) }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: vi.fn(async () => "member") }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({
  mintContentEditorDispatchAuthority: vi.fn(() => ({ kind: "system" })),
}));
vi.mock("@cinatra-ai/org-write-kernel", () => ({
  OrgWriteRefusedError: class OrgWriteRefusedError extends Error {
    reason = "capability-denied";
  },
}));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({
  OrganizationArchivedDispatchError: class OrganizationArchivedDispatchError extends Error {},
}));

// cinatra#4220 — the carrier run's connector-instance derivation (pinned by
// host-content-editor-dispatch-binding-4220.test.ts); here it finds no binding,
// so this suite's dispatch behaves as before.
vi.mock("@/lib/connector-instance-write-authority", () => ({
  deriveAgentRunConnectorInstanceBinding: async () => null,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { dispatchContentEditorViaA2A } from "../host-content-editor-dispatch";

const TIMEOUT_MS = 300_000;

function input(overrides: Record<string, unknown> = {}) {
  return {
    agentUrl: "https://cms.test/a2a",
    payload: { action: "update", title: "A draft" },
    timeoutMs: TIMEOUT_MS,
    packageName: "@cinatra-ai/wordpress-agent",
    ...overrides,
  } as Parameters<typeof dispatchContentEditorViaA2A>[0];
}

/** The dispatch as a verified agent run asks for it (the frame the transport stamps). */
function dispatchByRun(input: Parameters<typeof dispatchContentEditorViaA2A>[0]) {
  const frame = { delegatedActor: { delegation: "agent_run", runId: callingRun.id, userId: callingRun.runBy, orgId: callingRun.orgId } };
  return mcpRequestContextStorage.run(frame as never, () => dispatchContentEditorViaA2A(input));
}

beforeEach(() => {
  vi.clearAllMocks();
  createExternalA2AClient.mockResolvedValue({ sendTask });
  // A completed Task: a carrier run completes only for one (cinatra#3745).
  sendTask.mockResolvedValue({
    kind: "task",
    status: { state: "completed" },
    history: [
      { role: "user", parts: [{ kind: "text", text: "{}" }] },
      { role: "agent", parts: [{ kind: "text", text: "{\"ok\":true}" }] },
    ],
  });
  launchAgentRun.mockImplementation(async (launch: { create: { input: { id: string } } }) => ({
    carrier: { kind: "run", run: { id: launch.create.input.id, status: "queued" } },
    status: "queued",
    moment: null,
  }));
});

describe("the widget's content-edit run", () => {
  it("is created through the coordinator, never around it", async () => {
    await dispatchByRun(input());

    expect(createAgentRun).not.toHaveBeenCalled();
    expect(launchAgentRun).toHaveBeenCalledTimes(1);
    const launch = launchAgentRun.mock.calls[0]![0] as {
      producer: string;
      frame: unknown;
      dispatch: { kind: string; why?: string };
      create: { kind: string; input: Record<string, unknown> };
    };
    expect(launch.producer).toBe("widget_content_edit");
    expect(launch.dispatch.kind).toBe("caller_dispatches");
    expect(launch.dispatch.why ?? "").not.toEqual("");
    // Headless, so the coordinator creates it `queued` and parks nothing.
    expect(launch.frame).toBeNull();
    expect(launch.create.input).toMatchObject({
      templateId: "tmpl-cms",
      orgId: ORG,
      runBy: RUN_BY,
      sourceType: "content_editor_dispatch",
    });
    // cinatra#7789: a run's child belongs to the place that run was launched from.
    expect(readConnectionIdentity).not.toHaveBeenCalled();
    expect(launchAgentRun.mock.calls[0]![0]).toMatchObject({ launchScopeAnchor: callingRun.launchScopeAnchor });
  });

  it("HOLDS ITS BLOCKING REPLY WITHIN THE TIMEOUT", async () => {
    // The service contract in two assertions: the caller's budget is what bounds
    // the external client, and the answer arrives before that budget is spent.
    const timedOut = Symbol("timed-out");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<symbol>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), TIMEOUT_MS);
    });

    const winner = await Promise.race([dispatchByRun(input()), budget]);
    if (timer) clearTimeout(timer);

    expect(winner).not.toBe(timedOut);
    expect(winner).toBe('{"ok":true}');
    // …and it is the LAUNCHED run's reply. Without this the case would pass with
    // the adapter reverted, proving only that the dispatch still answers.
    expect(launchAgentRun).toHaveBeenCalledTimes(1);
    expect(createAgentRun).not.toHaveBeenCalled();
    expect(createExternalA2AClient).toHaveBeenCalledWith(
      expect.objectContaining({ agentUrl: "https://cms.test/a2a", timeoutMs: TIMEOUT_MS }),
    );
  });

  it("drives the carrier's lifecycle inline, because nothing enqueues it", async () => {
    await dispatchByRun(input());
    const runId = (launchAgentRun.mock.calls[0]![0] as { create: { input: { id: string } } })
      .create.input.id;

    expect(transitionRunStatus).toHaveBeenCalledWith(
      runId,
      "queued",
      "running",
      expect.anything(),
      expect.anything(),
    );
    expect(transitionRunStatus).toHaveBeenCalledWith(
      runId,
      "running",
      "completed",
      expect.anything(),
      expect.anything(),
    );
  });

  it("injects the launched run's own id into the message the agent receives", async () => {
    await dispatchByRun(input());
    const runId = (launchAgentRun.mock.calls[0]![0] as { create: { input: { id: string } } })
      .create.input.id;

    const sent = sendTask.mock.calls[0]![0] as {
      message: { parts: Array<{ text: string }> };
    };
    expect(JSON.parse(sent.message.parts[0]!.text)).toMatchObject({
      cinatra_run_id: runId,
      action: "update",
    });
  });

  it("the per-user widget path launches under the same producer, with the person's own identity", async () => {
    await dispatchContentEditorViaA2A(
      input({
        actorOverride: {
          runBy: "widget-person",
          orgId: ORG,
          sourceType: "public_site_widget",
          instanceId: "inst-1",
        },
      }),
    );
    const launch = launchAgentRun.mock.calls[0]![0] as {
      producer: string;
      create: { input: Record<string, unknown> };
    };
    expect(launch.producer).toBe("widget_content_edit");
    expect(launch.create.input).toMatchObject({
      runBy: "widget-person",
      orgId: ORG,
      sourceType: "public_site_widget",
    });
  });

  // cinatra#3745: the launched carrier run binds the loader's selected source before the send,
  // and the message carries the context the bind recorded and the bound source's digests.
  it("binds the loader's selected source to the launched run before it sends (cinatra#3745)", async () => {
    await dispatchByRun(input());
    const runId = (launchAgentRun.mock.calls[0]![0] as { create: { input: { id: string } } })
      .create.input.id;

    expect(bindSourcePolicy).toHaveBeenCalledTimes(1);
    expect(bindSourcePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ runId, orgId: ORG, executionAttemptId: "attempt" }),
    );
    expect(bindSourcePolicy.mock.invocationCallOrder[0]!).toBeLessThan(sendTask.mock.invocationCallOrder[0]!);
    const contextId = (selectSourcePolicy.mock.calls[0]![0] as { contextId: string }).contextId;
    const sent = sendTask.mock.calls[0]![0] as {
      message: { contextId?: string; parts: Array<{ text: string }> };
    };
    expect(sent.message.contextId).toBe(contextId);
    expect(JSON.parse(sent.message.parts[0]!.text).__cinatra_expected_source__).toEqual({
      sourceSha256: "a".repeat(64),
      executedSourceSha256: "b".repeat(64),
      declarationSourceSha256: "c".repeat(64),
    });
  });

  it("a dispatch failure still lands the carrier, never leaving it queued with no job", async () => {
    sendTask.mockRejectedValue(new Error("peer unreachable"));
    await expect(dispatchByRun(input())).rejects.toThrow("peer unreachable");
    const runId = (launchAgentRun.mock.calls[0]![0] as { create: { input: { id: string } } })
      .create.input.id;
    expect(transitionRunStatus).toHaveBeenCalledWith(
      runId,
      "running",
      "failed",
      expect.anything(),
      expect.anything(),
    );
  });
});
