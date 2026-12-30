import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { createObjectsPrimitiveHandlers } from "./handlers";
import { createObjectHistoryPrimitiveHandlers } from "./object-history-handlers";
import * as schemas from "./schemas";

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny; annotations: McpToolMarkings }> = {
  "objects_save": {
    description:
      "Save a structured data object. REQUIRED: rawData must contain the actual data as a JSON object (e.g. {\"title\":\"...\", \"items\":[...]}). typeHint must be a namespaced type identifier of the form '@<scope>/<package>:<type>', defined by an installed artifact extension; a save under a type that is not registered, is retired or is kept only for reads is refused. It is NOT a description of the data. Never put data inside typeHint.",
    inputSchema: schemas.objectsSaveSchema,
    annotations: { title: "Save an object", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "objects_list": {
    description: "List objects filtered by type, category, or free-text query.",
    inputSchema: schemas.objectsListSchema,
    annotations: { title: "List objects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "objects_get": {
    description: "Fetch an object by id.",
    inputSchema: schemas.objectsGetSchema,
    annotations: { title: "Read an object", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "objects_update": {
    description:
      "Update an object's data by id. Optional expectedVersion: the update writes only if the object is still at that version (the version objects_get returns); otherwise it is refused with OBJECTS_VERSION_CONFLICT and nothing is written.",
    inputSchema: schemas.objectsUpdateSchema,
    annotations: { title: "Update an object", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "objects_delete": {
    description: "Soft-delete an object by id (marks deletedAt).",
    inputSchema: schemas.objectsDeleteSchema,
    annotations: { title: "Delete an object", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "objects_classify": {
    description:
      "Dry-run classify raw data. Returns type + confidence + normalizedData with NO write.",
    inputSchema: schemas.objectsClassifySchema,
    // Writes no object. The classifier may call the model provider, and the usage row
    // that call adds is a record of the call itself.
    annotations: { title: "Classify data", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "objects_types_list": {
    description: "List all registered object types.",
    inputSchema: schemas.objectsTypesListSchema,
    annotations: { title: "List object types", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  // cinatra#1380 (epic #1373) — the shared-memory recall surface. The
  // description is written FOR a tool-calling agent, and it names `mode`
  // explicitly: a caller that cannot tell semantic recall from a recent-rows
  // fallback will state things the memory corpus never said, which is the one
  // failure this primitive exists to prevent.
  "memory_recall": {
    description:
      "Recall shared agent-memory concepts by meaning. Searches ONLY the memory rows the caller is entitled to (scope lanes are derived server-side from the authenticated actor; there is no lane input). Optional `kind` filters on the concept's OKF frontmatter type, optional `projectId` restricts the recall to memory tagged for that project (project memory ONLY: pan-project/ambient memory is not returned; omit `projectId` to recall across your scope). ALWAYS read `mode`: \"semantic\" means the results are ranked answers to your query; \"degraded-recent\" means the semantic index was unavailable or returned no known rows, so these are simply RECENT memory rows in your scope and are NOT an answer to the query — do not present them as one. `ordering` says how the rows were sorted (\"semantic-rank\" or, on the degraded path, a plain \"lexical-fallback\" token match). Each item carries a capped body excerpt; read the whole concept with objects_get. A recall answer is also bounded in total size, so trailing rows can be dropped to keep it under the limit; when that happens the response says so with `meta.responseCeiling: \"applied\"`, which means there were MORE matching rows than you were given; ask again with a smaller `limit` if you need to see them.",
    inputSchema: schemas.memoryRecallSchema,
    annotations: { title: "Recall memory", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  // Data Safety: Undo & Versioning MCP primitives.
  "change_set_undo": {
    description:
      "Undo a change-set by replaying inverse events under the CURRENT actor's RBAC authority. Appends a new change-set; never rewrites history. All-or-none. CAS-guarded. Hard-deleted objects are ineligible.",
    inputSchema: schemas.changeSetUndoSchema,
    annotations: { title: "Undo a change set", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "object_version_restore": {
    description:
      "Restore a single object to a specific prior version. Degenerate change-set of size 1. Same CAS + all-or-none + current-actor authz semantics as change_set_undo.",
    inputSchema: schemas.objectVersionRestoreSchema,
    annotations: { title: "Restore an object version", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "change_set_get": {
    description:
      "Get a change-set with its events + eligibility verdict. Events on objects the current actor cannot read are redacted (partial-visibility safety).",
    inputSchema: schemas.changeSetGetSchema,
    annotations: { title: "Read a change set", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "change_set_list": {
    description:
      "List change-sets for an org/run, ordered by opened_at DESC. Cursor-paginated.",
    inputSchema: schemas.changeSetListSchema,
    annotations: { title: "List change sets", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "object_history_list": {
    description:
      "List object_change_event rows for a single object, ordered by created_at DESC. Requires object.read on the target.",
    inputSchema: schemas.objectHistoryListSchema,
    annotations: { title: "List object history", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "change_set_eligibility_get": {
    description:
      "Read-only eligibility verdict for a change-set. Computes restore eligibility on demand against the current snapshot (referenced reachability + retention + external freshness).",
    inputSchema: schemas.changeSetEligibilityGetSchema,
    annotations: { title: "Check if a change set can be undone", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  // Operational-visibility primitives. NOT in the delegated-chat allowlist
  // (packages/mcp-server delegated-chat-tool-policy.ts), so chat assistants
  // cannot call them; reachable via the UI + authorized direct callers. Each
  // handler enforces org-scoped + per-event read authz (reads) or
  // platform_admin (retry).
  "freshness_check_for_change_set": {
    description:
      "Probe remote freshness for a change-set's CMS-tagged events. Returns a per-event verdict (fresh/changed/missing/unknown/unsupported). Reader authz; results are limited to events the actor can read.",
    inputSchema: schemas.freshnessCheckForChangeSetSchema,
    // A write: the first probe of a connection stores its default tool policy and
    // server enrollment.
    annotations: { title: "Check remote content for changes", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  "remote_effect_attempts_list_for_change_set": {
    description:
      "List remote_effect_attempts (connector restore lifecycle) for a change-set's events. Reader authz; org-scoped + per-event read on the parent change-set.",
    inputSchema: schemas.remoteEffectAttemptsListForChangeSetSchema,
    annotations: { title: "List remote restore attempts", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "remote_effect_attempt_retry": {
    description:
      "Retry a failed/pending connector restore attempt. platform_admin ONLY. Re-invokes the connector restore with the stored intendedState under a fresh idempotency key.",
    inputSchema: schemas.remoteEffectAttemptRetrySchema,
    annotations: { title: "Retry a remote restore", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
};

/**
 * Resolve the caller's project grants for the frame's OWN identity pair.
 *
 * `resolveActorGrantsForUserInOrg` is the single canonical assembly (org role →
 * teams → `readProjectGrantsForUser`), the same one the widget and session
 * lineages call, so an objects primitive and an in-app read of the same row
 * cannot disagree because one of them resolved the axis differently. It is
 * called with the ids this frame resolved, never with an id from another
 * source, so no identity is crossed.
 *
 * Imported dynamically: the host module pulls better-auth + the Postgres
 * bridge, and this registry is loaded by the extension host at boot. Any
 * failure (no ids, module unavailable, query error) returns `undefined` — the
 * "not resolved" state both gates read as NO grants, so the failure direction
 * is a refusal, never a widening.
 */
async function resolveFrameGrants(
  userId: string | null,
  orgId: string | null,
): Promise<{ projectGrants: Array<{ projectId: string }>; teamIds: string[] } | undefined> {
  if (!userId || !orgId) return undefined;
  try {
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    const { projectGrants, teamIds } = await resolveActorGrantsForUserInOrg(userId, orgId);
    return { projectGrants, teamIds };
  } catch {
    return undefined;
  }
}

export function registerObjectsPrimitives(server: McpRuntimeToolServer) {
  const handlers = {
    ...createObjectsPrimitiveHandlers(),
    ...createObjectHistoryPrimitiveHandlers(),
  };

  for (const [name, handler] of Object.entries(handlers)) {
    const meta = TOOL_META[name] ?? {
      description: name,
      inputSchema: z.object({}).passthrough(),
    };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        annotations: TOOL_META[name]?.annotations,
      },
      (async (input: unknown) => {
        // Resolve orgId + userId from AsyncLocalStorage populated by the
        // MCP server transport handler from the active better-auth session.
        // Object handlers enforce an orgId guard; without this wiring, every
        // agent-side call throws "actor.orgId is null".
        const requestCtx = mcpRequestContextStorage.getStore();
        const orgId = requestCtx?.orgId ?? null;
        const userId = requestCtx?.userId ?? null;

        // Construct the actor using the unsafe-cast extension pattern
        // (see packages/objects/src/mcp/handlers.ts:41-50 for the consumer
        // side). orgId and userId are not declared on PrimitiveActorContext
        // yet — handlers read them via a typed cast of an opaque key bag.
        //
        // Also propagate platformRole from the MCP request context. The MCP
        // transport resolves platformRole from the cookie session's user.role
        // ('admin' → 'platform_admin'). Without forwarding it here, the
        // kernel `resolveRoles` returns [] for cookie-authenticated admins
        // on org-visibility objects, and `filterByAuthz` silently drops
        // every row in `objects_list` — including legitimately accessible
        // lists, which a caller then reads as "no lists".
        // Switch actorType to "human" when a session-derived platformRole
        // is present, otherwise keep "model" for in-process agent calls
        // (no session).
        const platformRole = requestCtx?.platformRole;
        // Also forward the transport-resolved org-membership role (carried
        // natively on the request context, coherent with the orgId/userId
        // read from the same frame above) so org-admin-gated decisions in
        // the generic authz path (deriveRoleHints direct fallback in
        // src/lib/authz/enforce-resource-access.ts) evaluate natively.
        const orgRole = requestCtx?.orgRole;
        const actorBase: Record<string, unknown> = {
          actorType: platformRole ? "human" : "model",
          source: "agent",
        };
        if (userId) actorBase.userId = userId;
        if (orgId) actorBase.orgId = orgId;
        if (platformRole) actorBase.platformRole = platformRole;
        if (orgRole) actorBase.orgRole = orgRole;
        // Forward the agent-run OBO scope-ceiling chain from the request frame
        // (W1 stamps it onto `McpRequestContext.oboCeiling` for agent-run-OBO
        // delegations only; undefined for chat/session/machine callers). The
        // objects kernel `enforceResourceAccess` consults `actor.oboCeiling` to
        // confine the delegated run to its anchored scope (W2/#1051).
        if (requestCtx?.oboCeiling) actorBase.oboCeiling = requestCtx.oboCeiling;
        // Forward the canonical PROJECT-GRANT axis, resolved for the SAME
        // identity pair this frame carries (userId + orgId read above). Two
        // objects surfaces read `actor.projectGrants` directly and treat an
        // unresolved axis as "no grants":
        //   - `assertProjectReadAccess` (@/lib/sealed-room) — the 404-hidden
        //     gate on an explicit `objects_save` projectId (cinatra#1377) and
        //     on a project-filtered `objects_list`;
        //   - `assertProjectWritable` (@/lib/project-writable) — the write-tier
        //     gate on that same explicit binding.
        // Without this stamp both refuse EVERY non-platform-admin caller over
        // this transport, including one holding `write` on the target project.
        // Sibling registries forward the same axis off their own frame —
        // packages/projects/src/mcp/registry.ts:202 (session lineage),
        // packages/agents/src/mcp/registry.ts:67 and src/lib/artifacts/mcp.ts:229
        // (A2A carrier lineage). This registry has no A2A branch (identity is
        // the transport-resolved pair only), so it resolves the axis for that
        // pair through the canonical assembly instead of a carrier.
        const grants = await resolveFrameGrants(userId, orgId);
        if (grants) {
          const { projectGrants, teamIds } = grants;
          actorBase.projectGrants = projectGrants;
          // Single canonical derivation (sorted), never set independently of
          // the grants — mirrors `buildActorContextFromPrimitive`
          // (src/lib/authz/build-actor-context.ts:181-187) so a back-compat
          // consumer reading the binary list cannot disagree with the grants.
          actorBase.projectIds = projectGrants
            .map((g) => g.projectId)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          // A run finds the rows that only the team of its place may see. Other
          // teams of the person, and a call outside a run, are not named.
          const place = requestCtx?.oboCeiling?.filter((part) => part.tier === "team");
          if (place?.length) actorBase.teamIds = teamIds.filter((id) => place.some((part) => part.id === id));
        }

        const result = await handler({
          primitiveName: name,
          input,
          actor: actorBase as unknown as Parameters<typeof handler>[0]["actor"],
          mode: "agentic",
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: Array.isArray(result)
            ? { items: result }
            : (result as Record<string, unknown>),
        };
      }) as any,
    );
  }
}
