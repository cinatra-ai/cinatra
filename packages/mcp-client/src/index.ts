import "server-only";

export type PrimitiveInvocationMode = "deterministic" | "agentic" | "system";

export type PrimitiveActorContext = {
  actorType: "human" | "model" | "system" | "a2a";
  userId?: string;
  // Only server code that verified the A2A token may stamp the account's own id.
  serviceAccountId?: string;
  sessionId?: string;
  requestId?: string;
  campaignId?: string;
  provider?: string;
  model?: string;
  jobId?: string;
  operationId?: string;
  source: "ui" | "route" | "worker" | "scheduler" | "agent" | "a2a" | "mcp";
  // The origin STORED on an object row this call writes, when it is not the way
  // the call came in (cinatra#6464). A run's own flow step reaches the host over
  // the passthrough route (`source: "a2a"`), but the object it saves is the
  // agent's own, as one saved by a model step of the same run is. It names the
  // row's origin only: authorization and audit read `source`. Trust boundary:
  // only that route stamps it, for a call whose executing step and source it
  // verified; no input is read into it.
  storedSource?: "agent";
  approvedByUserId?: string;
  // JWT scope claim, threaded from /api/a2a route through the MCP boundary
  // into the auth-policy bridge. Undefined for non-A2A actors (HumanUser via
  // UI, InternalWorker via BullMQ, etc.). Empty array means "token issued with
  // no scopes" → enforceRunAccess denies all permissions.
  tokenScopes?: string[];
  // Trusted admin role hint. Stamped by upstream code paths that have already
  // verified the caller's better-auth session role at request boundary (route
  // handlers like /api/chat, MCP transport bridge).
  // Used by admin-gated MCP handlers (agent_source_publish,
  // extensions_install, etc.) so they don't have to re-read cookies inside
  // a streaming-response context (where request headers may be detached).
  // Trust boundary: only upstream server-only code may stamp this — no
  // path lets a downstream MCP client forge it.
  platformRole?: "platform_admin" | "member";
  // Trusted org id, stamped the same way as platformRole so downstream handlers
  // (e.g. agent_template upsert during publish) can attribute the new record to
  // the caller's active organization without re-reading the cookie session.
  orgId?: string | null;
  // Trusted org-membership role for `orgId` above, stamped the same way as
  // platformRole (the MCP transport resolves it once from the better-auth
  // membership row and registries forward it). Lets org-admin-gated decisions
  // (e.g. connector `manage` authority) evaluate natively instead of
  // re-resolving membership inside each gate. Only meaningful together with
  // the `orgId` stamped in the SAME envelope — consumers must not pair it
  // with an org id from any other source. Trust boundary: only upstream
  // server-only code may stamp this — no path lets a downstream MCP client
  // forge it.
  orgRole?: "org_owner" | "org_admin" | "member";
  // Agent-run OBO scope-ceiling CHAIN — the agent's anchored-scope upper bound
  // (`invoker authority ∩ agent anchor`). Present ONLY for agent-run-OBO
  // delegated actors (stamped by the MCP registries from
  // `McpRequestContext.oboCeiling`, which the transport forwards from the signed
  // token claim); undefined for every human / session / machine caller. The
  // kernels (`enforceResourceAccess`, `enforceRunAccess`) and the projects/agents
  // gates consult it to confine the delegated run — see W2 (#1051). Trust
  // boundary: only upstream server-only code stamps it; a downstream MCP client
  // cannot forge it. A valid agent-run token ALWAYS carries a non-empty chain
  // (the verifier fails closed on a missing chain — W1/#1050), so a present
  // value is authoritative and an undefined value legitimately means "not an
  // agent-run-OBO actor, do not enforce".
  //
  // Typed INLINE (not imported from `@cinatra-ai/mcp-server/obo-ceiling`) to
  // keep this leaf package zero-dependency — the same convention every other
  // trusted field here follows (`platformRole`, `orgRole`, …). The shape is
  // structurally identical to the pure `OboCeilingChain` carrier type, so it is
  // assignment-compatible in both directions with the enforcement helpers
  // (`resourceWithinCeiling` / `oboCeilingContains`) and the registries that
  // stamp the real chain onto this envelope.
  oboCeiling?: Array<{
    tier: "user" | "team" | "organization" | "workspace" | "project";
    id: string;
  }>;
  // SERVER-DERIVED launch origin for the IN-PROCESS chat pre-router ONLY.
  //
  // A remote MCP frame does NOT use this field: its chat origin is already
  // transport-verified as `McpRequestContext.delegatedRestricted` and forwarded
  // onto the model actor by the agents registry, so a second independently
  // stamped remote claim would be a second thing to forge. The in-process
  // pre-router has no such carrier (it never builds a delegated actor at all),
  // which is why this field exists.
  //
  // Trust boundary, and it is the whole point of the field: it is stamped in
  // EXACTLY ONE place — `chatActorToPrimitive` in the chat dispatch boundary,
  // which is server-only code holding an already-authenticated kernel
  // Principal. No primitive INPUT is ever read into it, so the model cannot set
  // it, and no client-side code can reach the envelope. Consumers must treat a
  // present value as authoritative and an absent value as "not the in-process
  // chat pre-router" — never as a reason to fall back to caller-supplied data.
  //
  // Presence, not permission: it decides whether a run is human-present (and so
  // whether it may pause on a lifecycle hold). It grants no authority and
  // widens no allowlist.
  launchOrigin?: "chat";
};

export type PrimitiveErrorShape = {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  fieldErrors?: Record<string, string>;
  operationId?: string;
};

export class PrimitiveInvocationError extends Error {
  code: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  fieldErrors?: Record<string, string>;
  operationId?: string;

  constructor(input: PrimitiveErrorShape) {
    super(input.message);
    this.name = "PrimitiveInvocationError";
    this.code = input.code;
    this.retryable = input.retryable;
    this.details = input.details;
    this.fieldErrors = input.fieldErrors;
    this.operationId = input.operationId;
  }
}

export type PrimitiveInvocationRequest<TInput> = {
  primitiveName: string;
  input: TInput;
  actor: PrimitiveActorContext;
  mode: PrimitiveInvocationMode;
  idempotencyKey?: string;
};

export type PrimitiveInvocationSuccess<TOutput> = {
  ok: true;
  output: TOutput;
};

export type PrimitiveInvocationFailure = {
  ok: false;
  error: PrimitiveErrorShape;
};

export type PrimitiveInvocationResponse<TOutput> =
  | PrimitiveInvocationSuccess<TOutput>
  | PrimitiveInvocationFailure;

export type PrimitiveTransport = {
  invoke<TInput, TOutput>(request: PrimitiveInvocationRequest<TInput>): Promise<PrimitiveInvocationResponse<TOutput>>;
};

export type PrimitiveInvocationTraceHook = (event: {
  primitiveName: string;
  actor: PrimitiveActorContext;
  mode: PrimitiveInvocationMode;
  status: "started" | "succeeded" | "failed";
  input?: unknown;
  output?: unknown;
  error?: PrimitiveErrorShape;
}) => void | Promise<void>;

export function createInProcessPrimitiveTransport(
  handlers: Record<string, (request: PrimitiveInvocationRequest<unknown>) => Promise<unknown>>,
  options?: {
    onTrace?: PrimitiveInvocationTraceHook;
  },
): PrimitiveTransport {
  return {
    async invoke<TInput, TOutput>(request: PrimitiveInvocationRequest<TInput>) {
      await options?.onTrace?.({
        primitiveName: request.primitiveName,
        actor: request.actor,
        mode: request.mode,
        status: "started",
        input: request.input,
      });

      const handler = handlers[request.primitiveName];
      if (!handler) {
        const error = {
          code: "primitive_not_found",
          message: `Unknown primitive "${request.primitiveName}".`,
          retryable: false,
        } satisfies PrimitiveErrorShape;
        await options?.onTrace?.({
          primitiveName: request.primitiveName,
          actor: request.actor,
          mode: request.mode,
          status: "failed",
          input: request.input,
          error,
        });
        return { ok: false, error };
      }

      try {
        const output = (await handler(request as PrimitiveInvocationRequest<unknown>)) as TOutput;
        await options?.onTrace?.({
          primitiveName: request.primitiveName,
          actor: request.actor,
          mode: request.mode,
          status: "succeeded",
          input: request.input,
          output,
        });
        return {
          ok: true,
          output,
        } satisfies PrimitiveInvocationSuccess<TOutput>;
      } catch (error) {
        const normalized = normalizePrimitiveError(error);
        await options?.onTrace?.({
          primitiveName: request.primitiveName,
          actor: request.actor,
          mode: request.mode,
          status: "failed",
          input: request.input,
          error: normalized,
        });
        return {
          ok: false,
          error: normalized,
        } satisfies PrimitiveInvocationFailure;
      }
    },
  };
}

export async function invokePrimitive<TInput, TOutput>(
  transport: PrimitiveTransport,
  request: PrimitiveInvocationRequest<TInput>,
) {
  const result = await transport.invoke<TInput, TOutput>(request);
  if (!result.ok) {
    throw new PrimitiveInvocationError(result.error);
  }
  return result.output;
}

export function normalizePrimitiveError(error: unknown): PrimitiveErrorShape {
  if (error instanceof PrimitiveInvocationError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      details: error.details,
      fieldErrors: error.fieldErrors,
      operationId: error.operationId,
    };
  }

  if (error instanceof Error) {
    return {
      code: "primitive_failed",
      message: error.message,
      retryable: false,
    };
  }

  return {
    code: "primitive_failed",
    message: "The primitive failed for an unknown reason.",
    retryable: false,
  };
}
