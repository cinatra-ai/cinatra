"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  requireAuthSession,
  // cinatra#2202: the canonical session-lineage ActorContext RESOLVER (org
  // role + team ids/roles + project grants). Aliased on import because
  // `@cinatra-ai/llm/actor-context` exports a same-named `getActorContext` that
  // is a different thing entirely — the ALS frame READER. Keeping the resolver
  // and the reader visibly distinct at the import site avoids exactly the
  // confusion that let this branch ship with no frame at all.
  getActorContext as resolveSessionActorContext,
} from "@/lib/auth-session";
// cinatra#2202: the SAME actor-context primitive the EXTERNAL A2A surface uses
// (src/app/api/a2a/route.ts wraps `mount.handle` in it). Not a parallel
// invention — one ALS carrier, read by InProcessAgentExecutor.execute().
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import { enqueueAgentRun } from "@/lib/agent-run-enqueue";
// cinatra#1940 P3 (Decision 2): the creation perimeter is now guarded
// (capability run.execute) — this file's external-A2A dispatch branch mints
// the member session authority for its direct createAgentRun call; the
// internal in-process branch resolves the SAME session's authority for the
// executor's injected createRunWithAuthority contract (below).
import { verifySessionAuthority } from "@/lib/org-write/authority";
import { readOrgArchivedAtForDispatch } from "@/lib/org-write/dispatch-freeze";
import { resolveRunCreationAuthority } from "@/lib/org-write/run-creation-authority";
import { OrgWriteRefusedError } from "@cinatra-ai/org-write-kernel";
import { getA2AMount } from "@/lib/a2a-server";
import {
  createInProcessA2AClient,
  createExternalA2AClient,
  startExternalSseProxyFromStream,
  type A2AStreamEventData,
  type ExternalA2AClient,
  type ExternalA2AClientCredentials,
} from "@cinatra-ai/a2a";
import type { TaskState } from "@cinatra-ai/a2a";
import { getNangoConnection } from "@/lib/nango-system";
import {
  readAgentRunById,
  readAgentRunByTaskId,
  readAgentRunMessages,
  readAgentTemplateByPackageName,
  findSavedConnectionForAgentUrl,
  updateAgentRunStreamedText,
  type AgentRunRecord,
  type AgentRunMessageRecord,
} from "./store";
import type { SerializedAgentRunMessage } from "./agentic-run-panel";
import { publishAgUiEvent } from "@cinatra-ai/agent-ui-protocol/server";
import { deriveRunHitlContext, type HitlContext } from "./hitl-context";
// cinatra#2929 (epic #2926 W2b) — THE ADAPTER. Both branches of this action used
// to create their run directly, which is why the creation fence carried this
// file as owed. They now launch through the coordinator and keep every contract
// they had: the external branch keeps the remote task stream (the peer runs the
// task, so the launch does not enqueue and the SSE proxy is handed the very same
// iterator), and the in-process branch keeps the executor's own dispatch.
//
// NEITHER LAUNCH CLAIMS A PRESENT HUMAN, and that is deliberate rather than an
// omission. A presence claim makes the coordinator create the run PARKED so a
// moment can open before it dispatches — which would hold a run whose execution
// belongs to a remote peer, or to the executor that is about to enqueue it, with
// no card on any surface able to release it. This slice changes no screen and
// parks no run that does not park today; the moment these two surfaces are shown
// their cards is the wave that draws them.
import { launchAgentRun } from "./lifecycle-coordinator";
import { readStartAgent } from "./agent-start-unreadable";
import { agentStartRefusalSentence, agentStartUnreadableSentence } from "./auth-policy";
import type { AgentStartPermit } from "./agent-start-access";

// ---------------------------------------------------------------------------
// Nango-to-external-A2A credential adapter.
// Nango "private-api-key" provider stores the token at credentials.apiKey; we
// surface it as a bearer ({ token }). Empty / absent → undefined (no-auth dev
// peers are a legitimate case — createExternalA2AClient handles undefined).
// Security: we NEVER log the NangoConnection or credential object anywhere.
// ---------------------------------------------------------------------------
function mapNangoCredentialsToExternalA2A(
  connection: unknown,
): ExternalA2AClientCredentials | undefined {
  if (!connection || typeof connection !== "object") return undefined;
  const raw = (connection as { credentials?: unknown }).credentials as
    | { apiKey?: unknown }
    | undefined;
  if (raw && typeof raw.apiKey === "string" && raw.apiKey.length > 0) {
    return { token: raw.apiKey };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type { HitlContext } from "./hitl-context";

export type TaskSnapshot = {
  taskId: string;
  state: string; // A2A TaskState
  cinatraStatus: string; // authoritative run.status from DB
  runId: string | null;
  messages: SerializedAgentRunMessage[];
  hitlContext: HitlContext | null;
  error: string | null;
};

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const sendInputSchema = z.object({
  packageName: z.string().min(1),
  inputParams: z.record(z.string(), z.unknown()),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function serializeMessage(m: AgentRunMessageRecord): SerializedAgentRunMessage {
  return {
    id: m.id,
    runId: m.runId,
    sequence: m.sequence,
    role: m.role,
    messageType: m.messageType,
    toolCallId: m.toolCallId,
    toolName: m.toolName,
    body: m.body,
    createdAt: m.createdAt.toISOString(),
  };
}

async function deriveA2AStateForTaskId(
  taskId: string | null,
): Promise<TaskState | "unknown"> {
  if (!taskId) return "unknown";
  try {
    const mount = await getA2AMount();
    const resp = (await mount.handle({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tasks/get",
      params: { id: taskId },
    })) as { error?: unknown; result?: { status?: { state?: TaskState } } };
    if (resp && !("error" in resp && resp.error)) {
      return resp.result?.status?.state ?? "unknown";
    }
  } catch {
    // fall through to unknown
  }
  return "unknown";
}

async function buildSnapshot(run: AgentRunRecord): Promise<TaskSnapshot> {
  // deriveRunHitlContext internally short-circuits (no Redis read) for runs
  // that are not pending_approval.
  const [state, messages, hitlContext] = await Promise.all([
    deriveA2AStateForTaskId(run.a2aTaskId),
    readAgentRunMessages(run.id),
    deriveRunHitlContext(run),
  ]);
  return {
    taskId: run.a2aTaskId ?? run.id,
    state,
    cinatraStatus: run.status,
    runId: run.id,
    messages: messages.map(serializeMessage),
    hitlContext,
    error: run.error,
  };
}

// ---------------------------------------------------------------------------
// sendAgentBuilderMessage
// ---------------------------------------------------------------------------

const ORGANIZATION_ARCHIVED = "This organization is archived — agents cannot start new work.";

export async function sendAgentBuilderMessage(input: {
  packageName: string;
  inputParams: Record<string, unknown>;
}): Promise<
  { ok: true; taskId: string; runId: string } | { ok: false; error: string }
> {
  const session = await requireAuthSession().catch(() => null);
  if (!session?.user?.id) return { ok: false, error: "unauthorized" };

  // Short-circuit BEFORE any external A2A streamTask call: we don't want to
  // incur the remote dispatch when the local agent_runs insert is doomed by a
  // missing orgId. requireAuthSession's ensureDefaultOrganizationMembership
  // normally guarantees presence — this is defense-in-depth.
  const orgId = session.session?.activeOrganizationId;
  if (!orgId) return { ok: false, error: "no active organization" };

  const parsed = sendInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid input" };
  const { packageName, inputParams } = parsed.data;

  // -------------------------------------------------------------------------
  // External A2A dispatch branch.
  //
  // MUST precede the internal createInProcessA2AClient block:
  // external templates are opaque to Cinatra and their executionProvider
  // column is meaningless; the sourceType is the sole dispatch-routing signal.
  // Dispatch-time flow:
  //   1. Read the template (composite-key lookup would be ideal; packageName
  //      read path is kept as a secondary lookup since the MCP client already
  //      has the packageName in hand).
  //   2. If external, locate the saved Nango connection whose metadata.baseUrl
  //      matches template.agentUrl; fetch fresh credentials each run (no cache).
  //   3. Call createExternalA2AClient + client.sendTask(JSON.stringify(inputParams)).
  //   4. Insert a local agent_runs row with a2aTaskId = externalTask.id BEFORE
  //      returning — the SSE proxy subscribes by runId.
  // -------------------------------------------------------------------------
  const found = await readStartAgent(() => readAgentTemplateByPackageName(packageName));
  if (found.unreadable) return { ok: false, error: found.unreadable.message };
  const template = found.agent;
  // The access setting of the agent, before anything is sent (cinatra#7093): the
  // external branch opens the remote task before it creates the local run. It is
  // the one decision of this start: the launch takes the permit and does not ask
  // again, so a task that was opened always has its run here.
  let startPermit: AgentStartPermit | undefined;
  if (template) {
    try {
      const { assertAgentStartAllowed } = await import("./agent-start-access");
      startPermit = await assertAgentStartAllowed({ templateId: template.id, template, orgId, userId: session.user.id });
    } catch (err) {
      const refusal = agentStartRefusalSentence(err) ?? agentStartUnreadableSentence(err);
      if (refusal) return { ok: false, error: refusal };
      throw err;
    }
  }
  if (template?.sourceType === "external") {
    if (!template.agentUrl) {
      return { ok: false, error: "external template missing agentUrl" };
    }
    const saved = findSavedConnectionForAgentUrl(template.agentUrl);
    if (!saved) {
      return { ok: false, error: "no credentials for external A2A server" };
    }

    let credentials: ExternalA2AClientCredentials | undefined;
    try {
      const connection = await getNangoConnection(
        saved.providerConfigKey,
        saved.connectionId,
      );
      // Null connection = no-auth connection (dev peer registered only in local store).
      // Credentials remain undefined; createExternalA2AClient handles unauthenticated servers.
      credentials = connection ? mapNangoCredentialsToExternalA2A(connection) : undefined;
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error ? err.message : "nango credentials fetch failed",
      };
    }

    // The other questions the run's creation asks, answered before anything is
    // sent: the standing of the person, the install scope of the agent, and
    // whether the organization is open. A state that cannot be read sends nothing.
    let authority: Awaited<ReturnType<typeof verifySessionAuthority>>;
    try {
      authority = await verifySessionAuthority(session.user.id, orgId);
      const { assertAgentRunScopeAuthorized } = await import("./agent-run-serde");
      await assertAgentRunScopeAuthorized({ stage: "create", templateId: template.id, orgId, runBy: session.user.id });
    } catch (err) {
      const refusal = agentStartRefusalSentence(err);
      if (refusal) return { ok: false, error: refusal };
      throw err;
    }
    const archived = await readOrgArchivedAtForDispatch(orgId);
    if (archived !== false) {
      return { ok: false, error: archived ? ORGANIZATION_ARCHIVED : "The state of this organization could not be read. Try again." };
    }

    // Use streamTask only — avoids double-task creation.
    // streamTask (sendMessageStream) both creates the remote task AND streams results.
    // We peek at the first event to extract the task ID for the local agent_runs row,
    // then fire-and-forget the rest of the stream through the SSE proxy.
    let client: ExternalA2AClient | null = null;
    let stream: AsyncGenerator<A2AStreamEventData, void, undefined> | null = null;
    let firstEvent: A2AStreamEventData | undefined;
    let externalTaskId: string;
    let initialStatus = "submitted";
    try {
      client = await createExternalA2AClient({
        agentUrl: template.agentUrl,
        credentials,
      });
      stream = client.streamTask(JSON.stringify(inputParams));
      const first = await stream.next();
      if (first.done) {
        return { ok: false, error: "external streamTask returned empty stream" };
      }
      firstEvent = first.value;
      // A2A 'task' events carry the created task id; 'status-update' events also carry id.
      const ev = firstEvent as { kind?: string; id?: string; status?: { state?: string } };
      externalTaskId = ev.id ?? randomUUID();
      if (ev.kind === "status-update" && ev.status?.state) {
        initialStatus = ev.status.state;
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "external streamTask failed",
      };
    }
    if (!client || !stream) {
      return { ok: false, error: "external client not created" };
    }

    // Create the local run row BEFORE returning so useAgUiRunStream can
    // subscribe by runId. The SSE proxy publishes on runId, not taskId.
    const runId = randomUUID();
    try {
      await launchAgentRun({
        producer: "external_agent_message",
        frame: null,
        startPermit,
        authority,
        dispatch: {
          kind: "caller_dispatches",
          why: "the remote peer already runs the task; this run records it locally and the SSE proxy carries the peer's own stream",
        },
        create: {
          kind: "full",
          input: {
            id: runId,
            templateId: template.id,
            runBy: session.user.id,
            inputParams,
            sourceType: "agent_builder",
            a2aTaskId: externalTaskId,
            orgId,
            // External A2A has no parent run on this branch (it is the entry from
            // an external peer). Resolve from the active MCP request frame if
            // present, else NULL; when no project chat is active, NULL is expected.
            projectId: null,
          },
        },
      });
    } catch (err) {
      if (err instanceof OrgWriteRefusedError && err.reason === "capability-denied") {
        return { ok: false, error: ORGANIZATION_ARCHIVED };
      }
      return {
        ok: false,
        error:
          err instanceof Error ? err.message : "local run record insert failed",
      };
    }

    // Re-inject the already-consumed first event at the head of the stream,
    // then hand the whole iterator to the SSE proxy (fire-and-forget).
    const peeked = firstEvent;
    async function* resumeStream(): AsyncGenerator<A2AStreamEventData, void, undefined> {
      yield peeked!;
      yield* stream!;
    }

    void startExternalSseProxyFromStream(
      resumeStream(),
      initialStatus,
      runId,
      {
        publishAgUiEvent: (event) => publishAgUiEvent(runId, event as never),
        // Persist accumulated streamed text for Results tab replay.
        persistStreamedText: (text) => updateAgentRunStreamedText(runId, text),
      },
    ).catch((err) => {
      console.error("[external-sse-proxy] unexpected failure:", err);
    });

    return { ok: true, taskId: externalTaskId, runId };
  }
  // -------------------------------------------------------------------------
  // Internal (in-process) dispatch branch.
  //
  // cinatra#2202 — ESTABLISH THE ACTOR IDENTITY FIRST.
  //
  // This branch reaches the very same `InProcessAgentExecutor.execute()` the
  // external HTTP surface reaches, and that executor reads the ActorContext ALS
  // frame for the run's `orgId`, its `runBy` attribution and its parent OBO
  // ceiling chain. The external surface sets the frame up correctly
  // (src/app/api/a2a/route.ts: `withActorContext(resolvedActorContext,
  // () => mount.handle(body, ctx))`); this branch used to dispatch with NO
  // frame at all, so every downstream authority check and audit attribution saw
  // nothing (the executor's terminal ORG_CONTEXT_REQUIRED event then surfaced
  // here as the misleading "run created but bridge missing").
  //
  // Roleless-actor doctrine: a missing actor FAILS LOUD. We refuse BEFORE any
  // dispatch — never a synthesized/anonymous principal, never a silent
  // continue. `packages/a2a`'s `requireInProcessDispatchActor` re-asserts the
  // same precondition at the seam itself, so no future caller can slip past it.
  // -------------------------------------------------------------------------
  const actorContext = await resolveSessionActorContext();
  if (!actorContext) {
    return {
      ok: false,
      error: "no actor context for in-process dispatch",
    };
  }
  // IDENTITY COHERENCE. The executor stamps the run's org AND its `runBy` from
  // the FRAME, while the creation authority below is resolved from the SESSION.
  // If those two identities could ever disagree, the run would be authorized as
  // one principal and attributed to another — so assert they are the same
  // principal and the same org, and refuse otherwise. Today `getAuthSession`
  // memoizes one session promise per request, so both reads see the identical
  // user/active-org snapshot: this is a cheap invariant, not a live bypass.
  if (
    actorContext.principalType !== "HumanUser" ||
    actorContext.principalId !== session.user.id ||
    actorContext.organizationId !== orgId
  ) {
    return {
      ok: false,
      error: "actor context does not match the dispatching session",
    };
  }

  // Resolve the creation authority BEFORE dispatching. Doing it here (rather
  // than only inside the executor's injected contract) turns a stale session
  // whose active-org membership was revoked into a loud, accurate refusal
  // instead of a run that dies deep inside the executor and resurfaces here as
  // the misleading "run created but bridge missing".
  const runAuthority = await resolveRunCreationAuthority(orgId, {
    userId: session.user.id,
  });
  if (!runAuthority) {
    return {
      ok: false,
      error: "no run-creation authority for this organization",
    };
  }

  let task;
  try {
    // The frame wraps client construction too — deliberately the SAME scope the
    // external surface uses (`withActorContext(ctx, () => mount.handle(...))`
    // covers the executor's own template reads). Narrowing it to `sendMessage`
    // alone would make the two A2A surfaces diverge for no gain.
    task = await withActorContext(actorContext, async () => {
      const client = await createInProcessA2AClient({
        packageName,
        enqueueJob: async (_name, data) => {
          const payload = data as { runId: string };
          await enqueueAgentRun({ runId: payload.runId });
        },
        // cinatra#1940 P3: the creation perimeter is now guarded — this
        // in-process executor cannot resolve an authority itself (packages/a2a
        // imports no @/lib host modules), so the host wires it here. Always a
        // session dispatch (session.user.id is required above), never a
        // non-human principal — the delegating-member resolution is enough.
        createRunWithAuthority: async (runInput) => {
          // The executor derives `runInput.orgId` from the same frame this
          // action asserted above, so the pre-resolved authority applies. Never
          // ASSUME it: on any divergence re-resolve for the org actually being
          // written (and `undefined` ⇒ the guarded write refuses "missing").
          const authority =
            runInput.orgId === orgId
              ? runAuthority
              : await resolveRunCreationAuthority(runInput.orgId, {
                  userId: session.user.id,
                });
          // cinatra#2485 C: the UI A2A action's in-process executor derives
          // `runBy` from the frame, but a runInput without one would otherwise
          // fall through to the installation-principal path. The frame actor
          // was asserted identical to the dispatching session above, so it is
          // the right scope actor for this dispatch.
          const launched = await launchAgentRun({
            producer: "agent_builder_in_process",
            frame: null,
            startPermit,
            authority,
            dispatch: {
              kind: "caller_dispatches",
              why: "the in-process executor enqueues through its own enqueueJob contract",
            },
            create: {
              kind: "full",
              input: { ...runInput, scopeActor: actorContext },
            },
          });
          if (launched.carrier.kind !== "run") {
            throw new Error("the in-process A2A launch answered with a carrier that is not a run");
          }
          return launched.carrier.run;
        },
      });
      return client.sendMessage({ json: inputParams });
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "sendMessage failed",
    };
  }

  // Discover runId via the bridge column populated by InProcessAgentExecutor.
  // The write is sync-within-execute(), but poll defensively to absorb any async race.
  for (let i = 0; i < 5; i++) {
    const run = await readAgentRunByTaskId(task.id);
    if (run) return { ok: true, taskId: task.id, runId: run.id };
    await new Promise((r) => setTimeout(r, 100));
  }
  return { ok: false, error: "run created but bridge missing" };
}

// ---------------------------------------------------------------------------
// getAgentBuilderTask
// ---------------------------------------------------------------------------

export async function getAgentBuilderTask(
  idOrTaskId: string,
  opts: { legacyFallback?: boolean } = {},
): Promise<TaskSnapshot | { error: string }> {
  const session = await requireAuthSession().catch(() => null);
  if (!session?.user?.id) return { error: "unauthorized" };

  const legacyFallback = opts.legacyFallback !== false;

  let run = await readAgentRunByTaskId(idOrTaskId);
  if (!run && legacyFallback) {
    run = await readAgentRunById(idOrTaskId);
  }
  if (!run) return { error: "not found" };

  // Ownership check returns 'not found' rather than 'forbidden' to avoid an
  // enumeration signal.
  if (run.runBy && run.runBy !== session.user.id) return { error: "not found" };

  return buildSnapshot(run);
}
