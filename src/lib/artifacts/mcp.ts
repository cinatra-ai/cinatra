import "server-only";
import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { resolveScope } from "@/lib/mcp-tool-scope";
// Sealed-room read filter for artifacts.
// `assertProjectReadAccess` is the 404-hidden authz gate; the actual
// SQL `AND project_id = $projectId` clause is enforced in
// `listObjectsByFilter` (via `listArtifacts`) so post-fetch,
// Graphiti, and semantic-search candidate sets are re-filtered in the
// data layer, not the handler.
import { assertProjectReadAccess } from "@/lib/sealed-room";
import {
  listArtifacts,
  listArtifactsPage,
  getArtifact,
  tombstoneArtifact,
} from "./artifact-service";
// artifact_assertion_* and artifact_representation_* primitives expose
// the semantic identity and representation history of each artifact.
// READ-ONLY: the classifier, matcher, and authoring runtime own the
// assert/confirm/archive primitives, gated by their own authz model.
import {
  listEligibleAssertions,
  listActiveAssertions,
  getAssertionByIdForReplay,
} from "./semantic-assertion-store";
import {
  listRepresentations,
  getLatestRepresentation,
  getRepresentationByIdForReplay,
} from "./representation-store";
// Chat-driven authoring service.
import {
  authorArtifact,
  searchArtifactExtensions,
  getArtifactExtension,
} from "./artifact-authoring";
import { getAuthoringChain } from "./authoring-recursion-ledger";
// Row-scope promotion request surface (cinatra#1437). STATIC import (entry-66:
// a server-side dynamic import over a heavy subgraph detonates Turbopack's
// linux-x64 native compile); shares the actor-gated service with the
// `requestArtifactPromotionAction` server action.
import { requestArtifactPromotion } from "./artifact-promotion-request";

// Agent MCP CRUD. Every tool wraps the canonical artifact service; never
// add a second write path. orgId is REQUIRED on all tools (fail-closed
// because objects-store treats orgId=null as "no org boundary"); the actor
// is the canonical ActorContext (a2a precedence) so ownership/visibility
// filters apply; results use the standard MCP envelope.

const listSchema = z.object({
  limit: z.number().int().positive().max(500).optional(),
  // Sealed-room read filter. When set, the handler 404-hides if the
  // actor has no read+ grant on the project, and `listArtifacts` passes
  // the projectId through to `listObjectsByFilter` so the SQL adds
  // `AND project_id = $projectId`. Artifacts are objects; there is no
  // separate physical artifacts table, so this rides the existing
  // `objects.project_id` column.
  projectId: z.string().nullish(),
  // Filter to artifacts whose eligible assertion set includes this extension
  // package (config-supplied by the artifact-list portlet; not a caller tenant
  // override). Backwards-compatible: omit → all artifacts.
  extensionPackageName: z.string().min(1).optional(),
  // cinatra#3031 (epic #3023 W7, plan (C) 0.26): "the listing gains a filter by
  // type and a cursor in place of its flat cap." `types` narrows the object
  // types read at all; `cursor` is the opaque continuation the previous page
  // returned as `nextCursor`. Both optional — a caller that passes neither gets
  // exactly the page it got before.
  types: z.array(z.string().min(1)).min(1).optional(),
  cursor: z.string().min(1).nullish(),
});
const idSchema = z.object({ artifactId: z.string().min(1) });

// DELIBERATELY NOT REGISTERED HERE (cinatra#3031, epic #3023 W7 — a named
// deviation, recorded rather than silent). Plan (C) 0.26's capped content read
// ships on the DETERMINISTIC passthrough road only
// (`@/lib/extension-scoped-tools`), where it is admitted per declared artifact
// dependency. Registering it on this self-served MCP surface as well pulls the
// reader module and its admission into the reachable graph of four ratcheted
// routes — /chat, /api/mcp, /api/a2a and /api/llm-bridge — and the
// route-graph ratchet's ceilings may only ever SHRINK. Widening them to admit a
// tool would spend a budget the ratchet exists to defend, so the self-served
// half waits for the graph-narrowing step that pays for it. The listing's type
// filter and cursor below need no new module and ship on both roads.

// Assertion + representation primitives.
const assertionListSchema = z.object({
  artifactId: z.string().min(1),
  // Default: eligible only. When `true`, include matcher drafts in
  // the response. Archived rows always require the by-id replay
  // primitive (never returned in a list).
  includeDrafts: z.boolean().optional(),
});
const assertionByIdSchema = z.object({ assertionId: z.string().min(1) });
const representationByIdSchema = z.object({
  representationRevisionId: z.string().min(1),
});

// Chat-driven authoring.
const artifactExtensionSearchSchema = z.object({
  query: z.string().min(1).max(200),
  limit: z.number().int().positive().max(20).optional(),
});
const artifactExtensionGetSchema = z.object({
  extension: z.string().min(1),
});
// Row-scope promotion request (cinatra#1437). The widen itself happens ONLY
// through the approvals surface (`approvals_decide` / the inline UI action →
// the admin-gated PromotionBackend decide) — this tool merely opens the
// pending request.
const promoteRequestSchema = z.object({
  artifactId: z.string().min(1),
  /** The widen target. Never-narrow is enforced server-side against the row's
   *  CURRENT visibility (at request time AND re-checked at approve time). */
  toVisibility: z.enum(["team", "organization"]),
  /** Required when `toVisibility` is `team`: the team that will own the
   *  widened row. Ignored for `organization`. */
  targetTeamId: z.string().min(1).optional(),
});

const artifactAuthoringEmitSchema = z.object({
  extension: z.string().min(1),
  /** Composed content (chat-authored markdown text). Capped server-side
   *  at 10MB — `content-too-large` rejection. */
  content: z.string().min(1),
  declaredMime: z.string().min(1),
  title: z.string().min(1).max(500),
  // ABSENT BY DESIGN: `parentStepId` is NOT an LLM-supplied field.
  // This primitive has no automatic server-side recursive fan-out, so
  // every emit through it is a ROOT step (parentStepId = null, depth = 0).
  // Server-side orchestrator-driven sub-authoring must derive parent step
  // ids from the agent_run chain, never from MCP input.
});

const TOOL_META = {
  artifacts_list: {
    description:
      "List artifacts (files, documents, dashboards, connector refs) for the active organization, newest first. Each summary carries the semantic identity (`primaryExtension`, `eligibleExtensions`). Optionally filter to artifacts eligible for a given `extensionPackageName`, or to a set of object `types`. Returns `{artifacts, nextCursor}`: pass `nextCursor` back as `cursor` for the next page (null when the listing is exhausted). Read-only.",
    inputSchema: listSchema,
    annotations: { title: "List artifacts", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifacts_get: {
    description:
      "Fetch one artifact's metadata (type, mime, size, origin, latest representation revision, semantic identity) by id. Read-only.",
    inputSchema: idSchema,
    annotations: { title: "Read an artifact", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifacts_tombstone: {
    description:
      "Tombstone (soft-delete) an artifact through the canonical object soft-delete path (emits an object change event + outbox delete projection; returns `changeSetId` for Undo). Requires canonical `object.delete` authorization on the row. A version still referenced by a run/message is retained and stays replay-resolvable; bytes are reclaimed only after retention. Never hard-deletes.",
    inputSchema: idSchema,
    annotations: { title: "Delete an artifact", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  // Semantic identity reads.
  artifact_assertion_list: {
    description:
      "List the active semantic assertions for an artifact: which extensions classify this row (matcher drafts + eligible non-default + the default-artifact floor). Pass `includeDrafts: true` to include matcher drafts; default returns eligible only. Read-only.",
    inputSchema: assertionListSchema,
    annotations: { title: "List type assignments", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_assertion_get: {
    description:
      "Fetch one assertion by its immutable id (replay-safe — returns the row regardless of CURRENT eligibility, including archived). Read-only.",
    inputSchema: assertionByIdSchema,
    annotations: { title: "Read a type assignment", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_representation_list: {
    description:
      "List the immutable representation revisions of an artifact, oldest→newest. Each row pins (resourceId, revision, form) and is the basis for `representationRevisionId`-keyed serve URLs. Read-only.",
    inputSchema: idSchema,
    annotations: { title: "List artifact revisions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_representation_get: {
    description:
      "Fetch one representation revision by its immutable id. The row itself is append-only and replay-safe, but the parent-artifact actor-visibility gate filters tombstoned (objects.deleted_at IS NOT NULL) parents, so a tombstoned-but-retained representation returns 404 until the deleted-allowed branch is used alongside semantic-aware tombstoning. Read-only.",
    inputSchema: representationByIdSchema,
    annotations: { title: "Read an artifact revision", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_representation_latest: {
    description:
      "Fetch the LATEST representation revision for an artifact. Convenience for downstream readers; identical to the highest-revision row from `artifact_representation_list`. Read-only.",
    inputSchema: idSchema,
    annotations: { title: "Read the latest artifact revision", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  // Chat-driven authoring primitives.
  artifact_extension_search: {
    description:
      "Search installed semantic artifact extensions by intent words, matched against the words of each extension's package name, without its scope. Returns a score-ranked list of candidates with `{packageName, label, acceptedMimes, authorableMimes, hasAuthoringSkill, score}`. `authorableMimes` is the SUBSET of `acceptedMimes` you may pass as `declaredMime` to `artifact_authoring_emit` (text/markdown, text/plain, text/html, application/json, application/xml, and an application/<x>+json type the extension declares, whose content must parse as JSON). Binary MIMEs in `acceptedMimes` are for the upload route only — passing them to emit returns `mime-not-text-authorable`. Use this BEFORE `artifact_authoring_emit` to pick the right extension. Read-only.",
    inputSchema: artifactExtensionSearchSchema,
    annotations: { title: "Search artifact extensions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_extension_get: {
    description:
      "Fetch the semantic manifest view for one artifact extension by package name (a `packageName` returned by `artifact_extension_search`). Returns `{packageName, label, acceptedMimes, authorableMimes, authoringSkillIds, matcherSkillIds, agentDependencies}`. The chat reads `authoringSkillIds[0]` (the authoring skill to follow) and picks a `declaredMime` from `authorableMimes` (NOT `acceptedMimes` — the latter includes binary upload-only MIMEs). Use AFTER `artifact_extension_search`. Read-only.",
    inputSchema: artifactExtensionGetSchema,
    annotations: { title: "Read an artifact extension", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_authoring_emit: {
    description:
      "Emit a chat-authored semantic artifact. Server validates: (1) extension installed, (2) extension accepts the `file` form (extensions that only declare `dashboard` or `connectorRef` forms are refused with `extension-not-file-form`), (3) `manifest.skills.authoring` non-empty (extensions without an authoring skill are refused with `extension-has-no-authoring-skill`; use `createArtifactFromTemplate` for those), (4) `declaredMime` in `manifest.acceptedMimes` (else `mime-not-accepted`) AND in `manifest.authorableMimes` (text MIMEs only — binary MIMEs return `mime-not-text-authorable`, use upload route instead), (5) content ≤ 10MB, (6) content of an application/<x>+json type parses as JSON (else `content-not-json`). Opens a recursion-ledger step (refuses on `cycle`, `depth-cap-exceeded`, or `parent-not-found`). Writes via createSemanticArtifact (`skipFallbackClassification: true`) with `originKind: 'agent_generated'`, asserts the type with `assertedBy: 'authoring_skill'`, and commits the ledger. Returns `{artifactId, representationRevisionId, depth, authoringStepId}`. Structured errors expose `error.reason`, one of: `extension-not-found` | `extension-not-file-form` | `extension-has-no-authoring-skill` | `mime-not-accepted` | `mime-not-text-authorable` | `content-too-large` | `content-not-json` | `cycle` | `depth-cap-exceeded` | `parent-not-found`.",
    inputSchema: artifactAuthoringEmitSchema,
    annotations: { title: "Create an artifact", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  artifact_authoring_chain_get: {
    description:
      "Inspect the authoring-recursion-ledger chain for one step (debug / replay surface). Returns ancestors from root to the named step. Read-only.",
    inputSchema: z.object({ authoringStepId: z.string().min(1) }),
    annotations: { title: "Read an authoring chain", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  artifact_promote_request: {
    description:
      "Request a row-scope visibility promotion (widen) for one artifact the caller can see: private → `team` (requires `targetTeamId`) or → `organization`. Opens a PENDING request in the approvals area (the unified /notifications inbox; also listable via `approvals_list`) — it does NOT widen the row; only an admin approve there does, re-checked against never-narrow + a fail-closed secret/PII scan and CAS-bound to the row version captured here (an edit after the request supersedes it). Structured refusals (`ok: false`) carry `code`: `not_found` (row absent OR not visible to the caller) | `narrowing` (target does not widen the current visibility) | `invalid_state` (team target without `targetTeamId`) | `conflict` (a pending request already exists for this row) | `not_authorized` (caller has no attributable user principal).",
    inputSchema: promoteRequestSchema,
    annotations: { title: "Request wider artifact access", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
} as const satisfies Record<string, { description: string; inputSchema: z.ZodType; annotations: McpToolMarkings }>;

function envelope(payload: unknown) {
  const resolved = payload === undefined ? null : payload;
  return {
    content: [{ type: "text", text: JSON.stringify(resolved) }],
    structuredContent:
      typeof resolved === "object" && resolved !== null
        ? (resolved as Record<string, unknown>)
        : { result: resolved },
  };
}

export function registerArtifactPrimitives(server: McpRuntimeToolServer): void {
  server.registerTool(
    "artifacts_list",
    { title: "artifacts_list", ...TOOL_META.artifacts_list },
    (async (input: unknown) => {
      const parsed = listSchema.parse(input ?? {});
      const { orgId, actor } = await resolveScope();
      // Sealed-room gate. The ActorContext built by resolveScope()
      // already carries projectGrants through buildActorContextFromPrimitive
      // on the A2A path; assertProjectReadAccess 404-hides if missing.
      const projectId =
        typeof parsed.projectId === "string" && parsed.projectId.trim().length > 0
          ? parsed.projectId.trim()
          : null;
      if (projectId !== null) {
        assertProjectReadAccess(actor, projectId);
      }
      const page = listArtifactsPage({
        orgId,
        actor,
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        projectId,
        ...(parsed.types ? { types: parsed.types } : {}),
        ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
        ...(parsed.extensionPackageName ? { extensionPackageName: parsed.extensionPackageName } : {}),
      });
      return envelope({ artifacts: page.artifacts, nextCursor: page.nextCursor });
    }) as never,
  );

  server.registerTool(
    "artifacts_get",
    { title: "artifacts_get", ...TOOL_META.artifacts_get },
    (async (input: unknown) => {
      const { artifactId } = idSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      const artifact = getArtifact({ artifactId, orgId, actor });
      if (!artifact) throw new Error(`artifact ${artifactId} not found`);
      return envelope({ artifact });
    }) as never,
  );

  server.registerTool(
    "artifacts_tombstone",
    { title: "artifacts_tombstone", ...TOOL_META.artifacts_tombstone },
    (async (input: unknown) => {
      const { artifactId } = idSchema.parse(input);
      const { orgId, userId, actor } = await resolveScope();
      // Pass the ActorContext so the service authorizes the delete through
      // the ownership/visibility filter; userId is only the audit-trail
      // string.
      const res = tombstoneArtifact({
        orgId,
        artifactId,
        actor,
        auditActor: userId,
      });
      return envelope({ tombstoned: true, ...res });
    }) as never,
  );

  // -----------------------------------------------------------------
  // Semantic identity reads. All five primitives are READ-ONLY;
  // classification, matcher, and authoring writes (assert/confirm/archive)
  // use their own authz model. Each primitive gates on
  // `getArtifact({actor})` first so the caller's ownership/visibility
  // filter applies before any semantic data is returned.
  // -----------------------------------------------------------------

  server.registerTool(
    "artifact_assertion_list",
    { title: "artifact_assertion_list", ...TOOL_META.artifact_assertion_list },
    (async (input: unknown) => {
      const { artifactId, includeDrafts } = assertionListSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      const visible = getArtifact({ artifactId, orgId, actor });
      if (!visible) throw new Error(`artifact ${artifactId} not found`);
      const assertions = includeDrafts
        ? listActiveAssertions(orgId, artifactId)
        : listEligibleAssertions(orgId, artifactId);
      return envelope({ artifactId, assertions });
    }) as never,
  );

  server.registerTool(
    "artifact_assertion_get",
    { title: "artifact_assertion_get", ...TOOL_META.artifact_assertion_get },
    (async (input: unknown) => {
      const { assertionId } = assertionByIdSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      const assertion = getAssertionByIdForReplay(orgId, assertionId);
      if (!assertion) {
        throw new Error(`assertion ${assertionId} not found`);
      }
      // Authz: gate on the parent artifact's actor-visibility.
      const visible = getArtifact({
        artifactId: assertion.artifactId,
        orgId,
        actor,
      });
      if (!visible) {
        throw new Error(`assertion ${assertionId} not found`);
      }
      return envelope({ assertion });
    }) as never,
  );

  server.registerTool(
    "artifact_representation_list",
    {
      title: "artifact_representation_list",
      ...TOOL_META.artifact_representation_list,
    },
    (async (input: unknown) => {
      const { artifactId } = idSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      const visible = getArtifact({ artifactId, orgId, actor });
      if (!visible) throw new Error(`artifact ${artifactId} not found`);
      return envelope({
        artifactId,
        representations: listRepresentations(orgId, artifactId),
      });
    }) as never,
  );

  server.registerTool(
    "artifact_representation_get",
    {
      title: "artifact_representation_get",
      ...TOOL_META.artifact_representation_get,
    },
    (async (input: unknown) => {
      const { representationRevisionId } =
        representationByIdSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      const rep = getRepresentationByIdForReplay(orgId, representationRevisionId);
      if (!rep) {
        throw new Error(
          `representation ${representationRevisionId} not found`,
        );
      }
      const visible = getArtifact({
        artifactId: rep.artifactId,
        orgId,
        actor,
      });
      if (!visible) {
        throw new Error(
          `representation ${representationRevisionId} not found`,
        );
      }
      return envelope({ representation: rep });
    }) as never,
  );

  server.registerTool(
    "artifact_representation_latest",
    {
      title: "artifact_representation_latest",
      ...TOOL_META.artifact_representation_latest,
    },
    (async (input: unknown) => {
      const { artifactId } = idSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      const visible = getArtifact({ artifactId, orgId, actor });
      if (!visible) throw new Error(`artifact ${artifactId} not found`);
      const latest = getLatestRepresentation(orgId, artifactId);
      if (!latest) {
        // An artifact MUST have at least one representation (created in
        // step 2's atomic creation tx). If we get here, the row was
        // created outside the canonical path.
        throw new Error(
          `artifact ${artifactId} has no representations (DB invariant break)`,
        );
      }
      return envelope({ artifactId, representation: latest });
    }) as never,
  );

  // ---- Chat-driven authoring primitives.
  server.registerTool(
    "artifact_extension_search",
    {
      title: "artifact_extension_search",
      ...TOOL_META.artifact_extension_search,
    },
    (async (input: unknown) => {
      const { query, limit } = artifactExtensionSearchSchema.parse(input);
      // Resolve scope to enforce auth (must have an active org) and to pass the
      // actor into the uniform access filter (install-governed artifact
      // extensions the actor can't list are dropped).
      const { actor } = await resolveScope();
      const results = await searchArtifactExtensions({ query, limit, actor });
      return envelope({ results });
    }) as never,
  );

  server.registerTool(
    "artifact_extension_get",
    {
      title: "artifact_extension_get",
      ...TOOL_META.artifact_extension_get,
    },
    (async (input: unknown) => {
      const { extension } = artifactExtensionGetSchema.parse(input);
      const { actor } = await resolveScope();
      const manifest = await getArtifactExtension(extension, actor);
      if (!manifest) {
        throw new Error(
          `artifact extension "${extension}" is not installed`,
        );
      }
      return envelope({ manifest });
    }) as never,
  );

  server.registerTool(
    "artifact_authoring_emit",
    {
      title: "artifact_authoring_emit",
      ...TOOL_META.artifact_authoring_emit,
    },
    (async (input: unknown) => {
      const parsed = artifactAuthoringEmitSchema.parse(input);
      const { orgId, actor } = await resolveScope();
      // Propagate agent_run provenance. The request context populates
      // `runId` when the emit runs inside an agent_run (an authoring
      // agent calling this primitive); the chat-skill direct path leaves
      // it undefined.
      const ctx = mcpRequestContextStorage.getStore();
      const runId = ctx?.runId ?? null;
      const result = await authorArtifact({
        orgId,
        actor,
        extension: parsed.extension,
        content: parsed.content,
        declaredMime: parsed.declaredMime,
        title: parsed.title,
        // Chat emit is ALWAYS a root step; parentStepId is never
        // input-controlled.
        parentStepId: null,
        runId,
      });
      if (!result.ok) {
        // Structured error — MCP framework surfaces error.message +
        // error.reason. The chat skill checks the reason and stops
        // the chain or asks the user.
        const err = new Error(result.message) as Error & {
          reason: typeof result.reason;
          detail?: string;
        };
        err.reason = result.reason;
        if ("detail" in result) err.detail = result.detail;
        throw err;
      }
      return envelope({
        artifactId: result.artifactId,
        representationRevisionId: result.representationRevisionId,
        depth: result.depth,
        authoringStepId: result.authoringStepId,
      });
    }) as never,
  );

  server.registerTool(
    "artifact_authoring_chain_get",
    {
      title: "artifact_authoring_chain_get",
      ...TOOL_META.artifact_authoring_chain_get,
    },
    (async (input: unknown) => {
      const parsed = z
        .object({ authoringStepId: z.string().min(1) })
        .parse(input);
      const { orgId } = await resolveScope();
      const chain = getAuthoringChain(orgId, parsed.authoringStepId);
      return envelope({ chain });
    }) as never,
  );

  // -----------------------------------------------------------------
  // Row-scope promotion request (cinatra#1437). Business refusals are
  // VALUES in the envelope (`{ ok: false, code, message }`) mirroring the
  // data layer — never throws — so an agent can branch on `code` (e.g.
  // `conflict` = a request is already pending). The adapter-internal row
  // is serialized to PUBLIC fields only.
  // -----------------------------------------------------------------

  server.registerTool(
    "artifact_promote_request",
    { title: "artifact_promote_request", ...TOOL_META.artifact_promote_request },
    (async (input: unknown) => {
      const parsed = promoteRequestSchema.parse(input);
      const { orgId, userId, actor } = await resolveScope();
      // A promotion request must be attributable to a USER principal: it keys
      // the requester's "Your requests" listing, and the reviewer inbox
      // excludes the requester's own rows. A userless caller is refused.
      if (!userId) {
        return envelope({
          ok: false,
          code: "not_authorized",
          message:
            "artifact_promote_request requires an attributable user principal.",
        });
      }
      const result = await requestArtifactPromotion({
        orgId,
        artifactId: parsed.artifactId,
        requestedBy: userId,
        toVisibility: parsed.toVisibility,
        ...(parsed.targetTeamId ? { targetTeamId: parsed.targetTeamId } : {}),
        actor,
      });
      if (!result.ok) {
        return envelope({ ok: false, code: result.code, message: result.message });
      }
      const r = result.request;
      return envelope({
        ok: true,
        request: {
          id: r.id,
          objectId: r.objectId,
          title: r.objectTitle,
          status: r.status,
          fromVisibility: r.fromVisibility,
          toVisibility: r.toVisibility,
          rowVersion: r.rowVersion,
          createdAt: r.createdAt,
        },
      });
    }) as never,
  );
}

export function createArtifactsModule() {
  return {
    registerCapabilities: registerArtifactPrimitives,
  };
}
