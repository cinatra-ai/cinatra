import { z } from "zod";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { createAgentBuilderPrimitiveHandlers, createAgentsPrimitiveHandlers } from "./handlers";
import { AGENT_BUILDER_TOOL_META, AGENTS_TOOL_META, type ToolMeta } from "./schemas";
import { registerPublishedAgentTools } from "./agent-tools-registry";
import { registerAgentBuilderDiscovery } from "./discovery";

export { AGENT_BUILDER_TOOL_META } from "./schemas";

/**
 * Bridges A2A-authenticated SDK context
 * (mcpRequestContextStorage.a2aActorContext) into the loose actor envelope
 * handlers receive. Returns actorType:'a2a' branch when a2aActorContext is
 * present, else actorType:'model' fallback.
 *
 * Trust boundary: a2aActorContext is ONLY written by src/app/api/a2a/route.ts
 * after verifyA2AAccessToken succeeds (see auth-policy.ts:15). Never trust
 * client-supplied scopes.
 */
function buildActorFromMcpContext(): Record<string, unknown> {
  const requestCtx = mcpRequestContextStorage.getStore();
  const a2a = requestCtx?.a2aActorContext;
  const userId = a2a?.userId ?? requestCtx?.userId ?? null;
  // Forward the cookie-session-derived platformRole into the
  // actor envelope so admin-gated handlers (e.g. agent_source_publish) can
  // authorise without re-reading cookies. Stamped only when the transport
  // resolved a session (cookie-authenticated MCP traffic); A2A and
  // bearer-only paths leave it undefined, and the handlers then look up the
  // caller's own user id. A caller recorded under another user's id is a member.
  const platformRole =
    requestCtx?.platformRole ?? (requestCtx?.userId && requestCtx.userIsCaller === false ? "member" : undefined);
  // Forward the transport-resolved orgId so the non-A2A
  // (model) actor carries it for delegated/cookieless MCP. Without this a
  // hosted-MCP `agent_run` relayed by OpenAI under the delegated chat-user
  // token reaches handleAgentBuilderRun with no org (no cookie session
  // either) and fails with "Active organization required.".
  const orgId = requestCtx?.orgId ?? null;
  // Forward the transport-resolved org-membership role alongside orgId so
  // org-admin-gated decisions (e.g. connector `manage` authority via
  // checkConnectorAccess) evaluate natively instead of re-resolving the
  // membership row inside each gate. Stamped on the MODEL branch only: the
  // transport resolved it for ITS identity pair (requestCtx.userId/orgId),
  // while the a2a branch's identity comes from a2aActorContext — potentially
  // a different user/org — so stamping it there would cross identities.
  const orgRole = requestCtx?.orgRole;
  // True only for the CHAT delegation type (index.tsx sets it from
  // `delegation === "chat"`). Forwarded so handlers can treat delegated-chat
  // callers differently — e.g. the agent-creation propose handler must NOT
  // admin-instant-publish a chat proposal (cinatra#538), since the chat model
  // can call propose repeatedly.
  const delegatedRestricted = requestCtx?.delegatedRestricted;

  if (a2a) {
    return {
      actorType: "a2a",
      source: "a2a",
      ...(userId ? { userId } : {}),
      ...(a2a.orgId !== undefined ? { orgId: a2a.orgId } : {}),
      ...(a2a.clientId ? { clientId: a2a.clientId } : {}),
      ...(a2a.tokenScopes ? { tokenScopes: a2a.tokenScopes } : {}),
      ...(a2a.teamIds ? { teamIds: a2a.teamIds } : {}),
      ...(a2a.projectIds ? { projectIds: a2a.projectIds } : {}),
      // Forward projectGrants alongside projectIds
      // so the canonical resolver's output (owned ∪ accessed,
      // role-by-authority) survives the A2A→primitive carrier boundary.
      // projectIds is kept for back-compat consumers (auth-policy.ts
      // binary shortcuts at :198 / :490-491).
      ...(a2a.projectGrants ? { projectGrants: a2a.projectGrants } : {}),
      ...(platformRole ? { platformRole } : {}),
      // Forward the agent-run OBO scope-ceiling chain (W1 stamps it onto the
      // request frame for agent-run-OBO delegations only). `enforceRunAccess`
      // and the reads of an agent (`agent_get`, `agent_version_*`) consult
      // `actor.oboCeiling` to confine the delegated run to its anchored scope
      // (W2/#1051). Undefined for
      // ordinary external-A2A calls — a no-op spread.
      ...(requestCtx?.oboCeiling ? { oboCeiling: requestCtx.oboCeiling } : {}),
      // Host-minted org-write authority (cinatra#1939) forwarded OPAQUELY from
      // the same frame so run-lifecycle handlers (e.g. agent_run_stop) can
      // thread it. DARK until the run-status writer converts (wave 2 Commit B);
      // the seam narrows it fail-closed. Mirrors the dashboards MCP forward.
      ...(requestCtx?.orgWriteAuthority
        ? { orgWriteAuthority: requestCtx.orgWriteAuthority }
        : {}),
    };
  }

  return {
    actorType: "model",
    source: "agent",
    ...(userId ? { userId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(platformRole ? { platformRole } : {}),
    // Coherent with the orgId spread above by construction — both come from
    // the same transport-written store frame.
    ...(orgRole ? { orgRole } : {}),
    ...(delegatedRestricted ? { delegatedRestricted: true } : {}),
    // Forward the agent-run OBO scope-ceiling chain from the request frame.
    // This MODEL branch is the agent-run-OBO carrier path: `enforceRunAccess`
    // (runs), `enforceResourceAccess` (agent-owned objects/projects the agent
    // touches) and the reads of an agent (agent_get/agent_list) consult
    // `actor.oboCeiling` to confine the delegated run (W2/#1051). Undefined for
    // non-OBO model calls — a no-op spread.
    ...(requestCtx?.oboCeiling ? { oboCeiling: requestCtx.oboCeiling } : {}),
    // Host-minted org-write authority (cinatra#1939) forwarded OPAQUELY from
    // the same frame so run-lifecycle handlers (e.g. agent_run_stop) can thread
    // it — chat/session carries a SESSION authority, agent_run OBO a RUN
    // authority. DARK until the run-status writer converts (wave 2 Commit B);
    // the seam narrows it fail-closed. Mirrors the dashboards MCP forward.
    ...(requestCtx?.orgWriteAuthority
      ? { orgWriteAuthority: requestCtx.orgWriteAuthority }
      : {}),
  };
}

/** The abort signal of one tool call (cinatra#6984). On the stateless 2025-era
 *  transport only the HTTP request's fires when the caller goes away. */
function callerAbortSignal(context: unknown): AbortSignal | undefined {
  const call = context as { mcpReq?: { signal?: AbortSignal }; http?: { req?: { signal?: AbortSignal } } } | undefined;
  const signals = [call?.mcpReq?.signal, call?.http?.req?.signal].filter(
    (signal): signal is AbortSignal => signal instanceof AbortSignal,
  );
  return signals.length > 0 ? AbortSignal.any(signals) : undefined;
}

export async function registerAgentBuilderPrimitives(server: McpRuntimeToolServer): Promise<void> {
  // MCP primitives are auto-registered via the loop below
  // (they appear in createAgentBuilderPrimitiveHandlers()):
  //   - agent_run_trigger_set     — configure side-effects gate
  //   - agent_run_trigger_get     — read trigger configuration
  //   - agent_run_trigger_delete  — remove trigger + cancel BullMQ job
  // No explicit server.registerTool() call is needed here — the existing
  // for-of pattern picks up every handler-map key and looks up its
  // schema/description in AGENT_BUILDER_TOOL_META.
  const agentsHandlers = createAgentsPrimitiveHandlers();
  const allToolMeta = { ...AGENTS_TOOL_META, ...AGENT_BUILDER_TOOL_META };
  const handlers = { ...agentsHandlers, ...createAgentBuilderPrimitiveHandlers() };

  for (const [name, handler] of Object.entries(handlers)) {
    const meta: ToolMeta = allToolMeta[name] ?? {
      description: name,
      inputSchema: z.object({}).passthrough(),
    };

    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        // The tool's own statement that it acts outward (cinatra#6473); a chat call of
        // such a tool is held until the person confirms it (cinatra#6324).
        ...(meta.outward === undefined ? {} : { outward: meta.outward }),
        ...(meta.annotations ? { annotations: meta.annotations } : {}),
      },
      (async (input: unknown, context?: unknown) => {
        // Bridge A2A actor context for authenticated actor threading.
        // Trust boundary: a2aActorContext is ONLY written by src/app/api/a2a/route.ts
        // after verifyA2AAccessToken succeeds (see auth-policy.ts:15). When present,
        // build actorType:"a2a" so enforceRunAccess sees the originating user's
        // scopes/teams/projects rather than the bot's model identity.
        // mcp-run-access-denied fix: inject userId from MCP session context so
        // run.runBy is populated at creation time and the owner short-circuit
        // in enforceRunAccess fires on subsequent agent_run_get calls.
        // Mirrors the pattern in packages/objects/src/mcp/registry.ts:66-86.
        const actorBase = buildActorFromMcpContext();
        const signal = callerAbortSignal(context);

        const result = await handler({
          primitiveName: name,
          input,
          actor: actorBase as any,
          mode: "agentic",
          ...(signal ? { signal } : {}),
        });

        const baseContent = [{ type: "text" as const, text: JSON.stringify(result) }];
        const structuredContent =
          Array.isArray(result)
            ? { items: result }
            : typeof result === "object" && result !== null
              ? (result as Record<string, unknown>)
              : { result };

        // Render hints for HITL-adjacent tools only.
        // Guard: handlers return { error: ... } on failure; check shape before casting.
        // Guard: this _meta lives on the CALLBACK RETURN, not on the tool definition above.
        let renderMeta: Record<string, unknown> | undefined;
        if (
          name === "agent_run" &&
          result &&
          typeof result === "object" &&
          "runId" in result &&
          typeof (result as { runId: unknown }).runId === "string"
        ) {
          renderMeta = {
            "io.cinatra.render": {
              type: "agent-run",
              runId: (result as { runId: string }).runId,
              protocols: ["ag-ui", "a2ui"],
            },
          };
        } else if (
          name === "agent_run_get" &&
          result &&
          typeof result === "object" &&
          "id" in result &&
          "status" in result
        ) {
          const run = result as { id: string; status: string };
          renderMeta = {
            "io.cinatra.render": {
              type: "agent-run-status",
              runId: run.id,
              status: run.status,
              approvalRequired: run.status === "pending_approval",
            },
          };
        } else if (
          name === "agent_run_messages_list" &&
          result &&
          typeof result === "object" &&
          "runId" in result &&
          "runStatus" in result
        ) {
          const r = result as { runId: string; runStatus: string };
          renderMeta = {
            "io.cinatra.render": {
              type: "agent-run-messages",
              runId: r.runId,
              runStatus: r.runStatus,
            },
          };
        }

        // A handler that answers with a result envelope of its own says that it failed with the protocol's error
        // mark (cinatra#6324): the mark stays the mark of this answer.
        const envelope = result as { content?: unknown; isError?: unknown } | null | undefined;
        const failed = Array.isArray(envelope?.content) && envelope.isError === true;

        return {
          content: baseContent,
          structuredContent,
          ...(renderMeta ? { _meta: renderMeta } : {}),
          ...(failed ? { isError: true } : {}),
        };
      }) as any,
    );
  }

  // Register published agent templates as dynamic MCP tools
  await registerPublishedAgentTools(server);

  // Register cinatra:// resources + cinatra/getting-started prompt
  registerAgentBuilderDiscovery(server);
}
