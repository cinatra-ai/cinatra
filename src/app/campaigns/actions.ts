"use server";

// This file contains compatibility server actions for campaign-adjacent settings
// and provider connectors.
//
// The file intentionally stays at `src/app/campaigns/actions.ts` so existing
// importers across src/ and packages/ continue to work without path churn.
//
// The OpenAI save/clear actions are connector-owned; this file wraps the
// impls resolved from the openai `llm-provider-surface` capability at
// invocation time so existing callers keep working.

import { redirect } from "next/navigation";
import { z } from "zod";
// Every LLM-connector reader/writer/action below resolves through the
// `llm-provider-surface` capability the connectors register at activation
// (lazy/guarded host-access cutover) — never a named import.
// An absent connector degrades the specific setting with a descriptive error
// (require*) or a silent skip where the legacy behavior was already optional.
import {
  getLlmProviderSurface,
  requireLlmProviderSurface,
} from "@/lib/llm-provider-surfaces";
import { requireAuthSession, requireAdminSession, isPlatformAdmin, resolveOrgRoleForSession, getActorContext } from "@/lib/auth-session";
import { updateDefaultLlmProvider } from "@/lib/admin/default-llm-provider-mutation";
import { DefaultLlmProviderNotActiveError } from "@/lib/admin/default-llm-provider-not-active";
// S3 (cinatra#2388): every global default-provider writer routes through the
// provider-commit machine's Administration transition.
import {
  SetupProviderCommitConflictError,
  transitionDefaultProviderViaAdministration,
} from "@/lib/setup-provider-commit";
import { buildKnownDefaultCapableProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import type { LlmProvider } from "@cinatra-ai/agents/llm-provider-policy";
import {
  getExternalMcpServerByIdFresh,
  insertExternalMcpServerStrict,
  updateExternalMcpServerGuarded,
  ExternalMcpServerWriteConflictError,
  saveTwentyConnection,
  disconnectTwentyConnection,
  TwentyConnectionError,
  type ExternalMcpServerScope,
} from "@/lib/external-mcp-registry";
import {
  deleteExternalMcpServerRowWithIdentities,
  keylessIdentityCollisionAtCreate,
  keylessIdentityCollisionMessage,
  reconcileKeylessConnectionIdentityAfterSave,
  reconcileOrphanKeylessConnectionIdentity,
} from "@/lib/external-mcp-keyless-identity";
import { getConnectorSetupHref } from "@/lib/connectors-registry.server";
import { randomUUID } from "node:crypto";
import { saveEmailSystemDevelopmentSettings } from "@/lib/email-system";
import { saveDevExtensionsSettings } from "@/lib/dev-extensions";
import { clearAllProviderLogEntries, saveAnthropicLoggingSettings } from "@/lib/logging";
import { saveMcpLoggingSettings } from "@/lib/mcp-logging";
import { createNotification } from "@/lib/notifications";
import {
  importNangoConnection,
  ensureNangoIntegration,
  saveNangoConnectionAction as _saveNangoConnectionAction,
} from "@/lib/nango-system";
// The WordPress instance save resolves the CONNECTOR-owned relocated client
// lazily (cinatra#975 Wave 3 — the vendor client is gone from core).
// FAIL-LOUD: an admin save with the connector absent throws a descriptive
// error (surfaced by the form wrapper) instead of silently dropping the row.
import { requireWordPressInstanceAdmin } from "@/lib/connector-client-providers";
import {
  writeDefaultImageProviderToDatabase,
  writeAgentCreationLlmProviderToDatabase,
  writeAgentCreationModelToDatabase,
  isAgentCreationPinActive,
} from "@/lib/database";
import { updateOpenAIPromptCaching } from "@/lib/openai-connection-store";

// The OpenAI save/clear actions are connector-owned impls resolved
// from the openai surface's `actions` member at INVOCATION time (the
// connector's register(ctx) builds them on the same gated action cores its
// "use server" exports wrap — permission gating identical). Re-exports are
// not allowed in "use server" files (Turbopack constraint) so we use async
// wrapper functions either way; the wrappers below are the stable action
// references client forms bind.
// The connector's Nango action is reached through the `@/lib/nango` shim (it
// re-exports the connector index), so core never names the extension directly.
// The setup-wizard completion-cache invalidation that used to live here is
// gone: S3 (cinatra#2388) removed the cache — completion is re-derived freshly
// on every read.

export async function saveOpenAIConnectionAction(formData: FormData) {
  // Raised from the connector's own `manage` authorization to the PLATFORM-ADMIN
  // gate (cinatra#2700, epic #2699): the surface this action serves is
  // `/configuration/llm`, and every `/configuration` write is admin-only. The
  // connector action's own gate still runs underneath — this is the stricter of
  // the two, never a replacement.
  await requireAdminSession();
  // The post-redirect onboarding re-read reflects the freshly-saved OpenAI
  // connection without any invalidation: setup completion is re-derived
  // freshly on every read (S3 cinatra#2388 removed the completion cache).
  const save = requireLlmProviderSurface("openai").actions?.saveConnection;
  if (!save) throw new Error("The OpenAI connector exposes no save-connection action.");
  await save(formData);
}

export async function clearOpenAIConnectionAction() {
  // Platform-admin, for the same reason as the save above (cinatra#2700).
  await requireAdminSession();
  const clear = requireLlmProviderSurface("openai").actions?.clearConnection;
  if (!clear) throw new Error("The OpenAI connector exposes no clear-connection action.");
  await clear();
}

// ---------------------------------------------------------------------------
// deleteCampaignAction (stub — legacy campaign pipeline removed)
// ---------------------------------------------------------------------------

/**
 * The campaign delete action is intentionally a stub. Until @cinatra/campaigns
 * grows a native delete endpoint, this action throws a descriptive error so
 * callers get a clear signal instead of silent data loss.
 */
export async function deleteCampaignAction(_formData: FormData) {
  await requireAuthSession();
  throw new Error(
    "Campaign delete is not yet implemented. The legacy campaign pipeline was removed; " +
      "rewire to the @cinatra/campaigns MCP tools once a delete endpoint is added.",
  );
}

// ---------------------------------------------------------------------------
// OpenAI prompt-caching
// ---------------------------------------------------------------------------

export async function saveOpenAIPromptCachingAction(formData: FormData) {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  const enabled = formData.get("enabled") === "on" || formData.get("enabled") === "true";
  await updateOpenAIPromptCaching(enabled);
  redirect("/configuration/llm");
}

// ---------------------------------------------------------------------------
// Nango
// ---------------------------------------------------------------------------

export async function saveNangoConnectionAction(formData: FormData) {
  return _saveNangoConnectionAction(formData);
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

const anthropicConnectorSchema = z.object({
  apiKey: z.string().optional(),
});

export async function saveAnthropicConnectionAction(formData: FormData) {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  const parsed = anthropicConnectorSchema.parse({
    apiKey: formData.get("apiKey") ?? undefined,
  });
  try {
    const save = requireLlmProviderSurface("anthropic").saveAPISettings;
    if (!save) throw new Error("The Anthropic connector exposes no API-settings writer.");
    await save({ apiKey: parsed.apiKey });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to save the Anthropic API connection.";
    throw new Error(message);
  }
}

export async function clearAnthropicConnectionAction() {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  await requireLlmProviderSurface("anthropic").clearAPISettings?.();
  redirect("/configuration/llm/initial-setup");
}

// `saveAnthropicSettingsAction` lives in the connector
// (extensions/cinatra-ai/anthropic-connector/src/actions.ts) and is gated with
// `requireExtensionAction("@cinatra-ai/anthropic-connector", "manage")`. The
// connector settings form binds the connector-owned action directly; no host
// wrapper is needed.

// saveAnthropicPromptCachingAction / setDefaultClaudeModelAction /
// setAnthropicMcpModeAction referenced optional fields on
// saveAnthropicAPISettings (defaultModel / promptCachingEnabled / mcpMode)
// that are not exposed by the mcp-client-connector API. Provide stubs
// that preserve the public signature; the underlying persistence layer only
// owns apiKey today.
//
// The cinatra#2700 sweep deliberately left these three UNGATED: each has no
// effect whatsoever — the whole body is a redirect to `/configuration/llm`,
// which is itself admin-gated now, so a non-admin invoking one directly is
// refused at the destination and nothing happens on the way there. A gate here
// would guard a no-op.
export async function saveAnthropicPromptCachingAction(_formData: FormData) {
  redirect("/configuration/llm");
}

export async function setDefaultClaudeModelAction(_formData: FormData) {
  redirect("/configuration/llm");
}

export async function setAnthropicMcpModeAction(_formData: FormData) {
  redirect("/configuration/llm");
}

// ---------------------------------------------------------------------------
// Default provider selection
// ---------------------------------------------------------------------------

export async function setDefaultLlmProviderAction(formData: FormData) {
  // Global default LLM provider is platform-level. S3 (cinatra#2388): this is
  // the EXPLICIT Administration provider change — it routes through the
  // provider-commit state machine's Administration transition, which drives
  // the four-state matrix (absent → create the commitment; pending setup
  // claim → typed classified conflict; committed-same → idempotent no-op;
  // committed-different → fence + audited write + record move) and still
  // performs every default write through the shared audited chokepoint
  // (platform-admin authority + strict-before-mutation audit + the
  // authoritative fail-closed sink).
  //
  // S6 (cinatra#2093): the accepted set is DERIVED from the ABI v2
  // `defaultCapable` flag instead of the hardcoded ["openai","gemini"] literal
  // that barred Anthropic.
  await requireAdminSession();
  const provider = z
    .enum(buildKnownDefaultCapableProviders() as [string, ...string[]])
    .parse(formData.get("provider")) as LlmProvider;
  const actor = await getActorContext();
  try {
    await transitionDefaultProviderViaAdministration({
      provider,
      actorId: actor?.principalId ?? null,
      writeAuditedDefault: (p, write) => updateDefaultLlmProvider({ actor, provider: p, write }),
    });
  } catch (err) {
    if (err instanceof SetupProviderCommitConflictError) {
      // CLASSIFIED conflict, surfaced as a flash code — never an unclassified
      // 500 error page.
      redirect("/configuration/llm?error=provider-change-conflict");
    }
    if (err instanceof DefaultLlmProviderNotActiveError) {
      redirect("/configuration/llm?error=provider-not-active");
    }
    throw err;
  }
  redirect("/configuration/llm");
}

export async function setDefaultImageProviderAction(formData: FormData) {
  // Platform-admin gate (cinatra#2700, epic #2699) — found by the sweep clause,
  // not by the named list: this writer had NO gate at all and its surface is
  // `/configuration/llm`. A server action is a POST endpoint invocable without
  // its form, so the page's gate never covered it.
  await requireAdminSession();
  const provider = z.string().min(1).parse(formData.get("provider"));
  writeDefaultImageProviderToDatabase(provider);
  redirect("/configuration/llm");
}

// Explicit OpenAI allow-list for the agent-creation per-purpose override. Kept
// aligned with the gpt-5 family that `packages/agents/src/agent-creation-review.ts`
// actually runs. Anthropic uses the connector's `CLAUDE_MODELS` allow-list.
const AGENT_CREATION_OPENAI_MODELS = [
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5",
  "gpt-5-mini",
] as const;

export async function setDefaultProvidersAction(formData: FormData) {
  // This action writes workspace-wide LLM provider/model config and the Anthropic
  // skill-upload governance opt-in (a non-ZDR data residency decision). Require
  // an admin session before any write.
  await requireAdminSession();
  // S3 (cinatra#2388): this combined save is SETTINGS-ONLY and BYPASSES the
  // provider-commit machine — it no longer reads `defaultProvider` /
  // `llmProvider` at all. The global default LLM provider is changed ONLY by
  // the explicit split action (`setDefaultLlmProviderAction`), which routes
  // through the machine's Administration transition. A crafted POST carrying a
  // provider field here is deliberately ignored: every global default writer
  // must route through the transition, and a combined save silently moving the
  // committed provider is exactly the unfenced write S3 removes.
  const imageProvider = (formData.get("imageProvider") as string | null)?.trim();
  const anthropicDefaultModel = (formData.get("anthropicDefaultModel") as string | null)?.trim();
  const agentCreationProvider = (formData.get("agentCreationLlmProvider") as string | null)?.trim();
  const agentCreationModel = (formData.get("agentCreationModel") as string | null)?.trim();

  if (imageProvider) {
    writeDefaultImageProviderToDatabase(imageProvider);
  }
  // Connector-default Claude model: distinct scope from the agent-creation
  // per-purpose model below. Validated against the connector's surface
  // allow-list (absent connector → empty list → no save, degraded).
  const anthropicSurface = getLlmProviderSurface("anthropic");
  const claudeModels: readonly string[] = anthropicSurface?.models ?? [];
  if (anthropicDefaultModel && claudeModels.includes(anthropicDefaultModel)) {
    anthropicSurface?.saveDefaultModel?.(anthropicDefaultModel);
  }
  // Explicit per-purpose agent-creation override. DEFENSE-IN-DEPTH: only persist
  // these settings while the agent-creation readiness pin is active. The pin
  // (`isAgentCreationPinActive()`) is hardcoded false today — the subsystem that
  // would consume `agent_creation_*` is inert and no live LLM call reads it — so
  // the admin UI already hides the fields and omits them from the POST while
  // inert. A crafted POST could still carry them, so the server refuses to
  // persist a value nothing consumes until the readiness gate flips.
  // Validate the provider and that the model belongs to the chosen provider's
  // family so we never persist poisoned cross-provider config. An invalid model
  // is dropped while the provider is still saved.
  const validAgentCreationProvider =
    agentCreationProvider === "openai" || agentCreationProvider === "anthropic"
      ? agentCreationProvider
      : null;
  if (isAgentCreationPinActive() && validAgentCreationProvider) {
    writeAgentCreationLlmProviderToDatabase(validAgentCreationProvider);
    // Validate the model against an explicit per-provider allow-list, not
    // "any non-Claude string", so a crafted POST cannot persist a bogus or
    // cross-provider model id. The OpenAI list is the agent-creation-relevant
    // gpt-5 family.
    //
    // Also: if the submitted model is absent/invalid for the chosen provider,
    // CLEAR the stored model rather than leaving a stale value from a previous
    // provider — otherwise switching provider could persist a mismatched
    // (provider, model) pair.
    const allowed: readonly string[] =
      validAgentCreationProvider === "anthropic"
        ? claudeModels
        : AGENT_CREATION_OPENAI_MODELS;
    if (agentCreationModel && allowed.includes(agentCreationModel)) {
      writeAgentCreationModelToDatabase(agentCreationModel);
    } else {
      // Empty string = "use the provider's adapter default"; never a stale
      // cross-provider id.
      writeAgentCreationModelToDatabase("");
    }
  }
  // Anthropic skill-upload opt-in + its eager catalog-sync/stale-GC were
  // RELOCATED out of core (cinatra#1104): the anthropic-connector Skills tab
  // now owns that control and persists it through the
  // `@cinatra-ai/host:anthropic-skill-config` write capability, which runs the
  // identical host-side orchestration. This action no longer reads the field,
  // persists the setting, or triggers the sync — there is deliberately no host
  // control left here that could leave a silently-dead write behind (the
  // removal is pinned by set-default-providers-skill-write-removed.test.ts).

  redirect("/configuration/llm");
}

// ---------------------------------------------------------------------------
// WordPress
// ---------------------------------------------------------------------------

const wordpressSchema = z.object({
  id: z.string().optional(),
  siteUrl: z.string().min(1),
  username: z.string().min(1),
  applicationPassword: z.string().min(1),
  // Optional vendor-scoped blog-connector binding. When the form field is absent
  // or empty, the save path inherits the existing instance's value (see
  // `saveWordPressInstance`); pass an explicit value ("default" / a named site
  // connector id) to switch the binding.
  blogConnectorId: z.string().optional(),
});

export async function saveWordPressInstanceAction(formData: FormData) {
  // Admin gate + identity capture in one step. The configuring admin's
  // {orgId, runBy} is persisted as the install→org binding (cinatra#274) so a
  // host-initiated content-editor write for THIS install executes as the
  // admin's org/user instead of the single-tenant default.
  const session = await requireAdminSession();
  const orgId = session.session?.activeOrganizationId?.trim() || undefined;
  const runBy = session.user.id?.trim() || undefined;
  const parsed = wordpressSchema.parse({
    id: (formData.get("id") as string | null) ?? undefined,
    siteUrl: formData.get("siteUrl"),
    username: formData.get("username"),
    applicationPassword: formData.get("applicationPassword"),
    blogConnectorId: (formData.get("blogConnectorId") as string | null) ?? undefined,
  });
  await requireWordPressInstanceAdmin().saveWordPressInstance({
    id: parsed.id?.trim() || randomUUID(),
    siteUrl: parsed.siteUrl,
    username: parsed.username,
    applicationPassword: parsed.applicationPassword,
    blogConnectorId: parsed.blogConnectorId,
    orgId,
    runBy,
  });
  redirect("/configuration/llm");
}

// `deleteWordPressInstanceAction` lives in the wordpress connector
// (manage-gated) — the dispatch-route settings page imports it from
// @cinatra-ai/wordpress-mcp-connector/setup-actions. There is no hub forwarder.
//
// The legacy per-instance blog-connector selector action
// (`setWordPressBlogConnectorAction`) was evicted with the vendor-literal
// /connectors/wordpress page (cinatra#977) — its only form lived there. The
// binding itself persists (`saveWordPressInstance` inherits it; the write
// helper stays in @/lib/wordpress-api); a connector-owned selector home is
// blog-domain residue tracked on the boundary epic (cinatra#978 / #975).

// ---------------------------------------------------------------------------
// External MCP servers
// ---------------------------------------------------------------------------

// The external-MCP management UI moved to the "MCP Servers" connector's setup
// page (cinatra#612). These host actions still OWN the admin-authorization
// boundary + the post-write redirect; they redirect back to the connector
// setup page (where the saved/deleted banner renders) instead of the retired
// /configuration/llm modal. Falls back to /configuration/llm if the connector
// is somehow absent from the catalog.
function externalMcpRedirectBase(): string {
  return getConnectorSetupHref("mcp-server-connector") ?? "/configuration/llm";
}

const externalMcpSchema = z.object({
  id: z.string().optional(),
  label: z.string().min(1),
  serverUrl: z.string().min(1),
  scope: z.enum(["global", "user"]).optional(),
  // llm-providers S2 (#1713): the operator write surface may declare the MCP
  // transport; an omitted value persists "unknown" (never inferred from URL).
  transport: z.enum(["streamable-http", "sse", "unknown"]).optional(),
});

export async function createExternalMcpServerAction(formData: FormData) {
  const parsed = externalMcpSchema.parse({
    id: (formData.get("id") as string | null) ?? undefined,
    label: formData.get("label") ?? formData.get("name"),
    serverUrl: formData.get("serverUrl") ?? formData.get("url"),
    scope: (formData.get("scope") as string | null) ?? "global",
    transport: (formData.get("transport") as string | null) ?? undefined,
  });
  const scope: ExternalMcpServerScope = parsed.scope === "user" ? "user" : "global";

  // Authorization boundary. Global external MCP rows are injected into every LLM call's
  // MCP toolbox with `approval: "auto_execute"` — a global write is a
  // platform-wide trust mutation and MUST require platform admin. The default
  // scope is "global", so the unauthenticated/non-admin default path is
  // admin-gated. User-scoped rows only require an authenticated actor, and are
  // bound to that actor's own userId.
  const session =
    scope === "user" ? await requireAuthSession() : await requireAdminSession();

  // ID-overwrite guard. An attacker-supplied existing `id` must not let a
  // user-scoped write overwrite a global row (or another user's row). Re-derive
  // the authority required from the EXISTING row's scope/owner, not just the
  // requested scope, and deny cross-actor / cross-scope id reuse.
  //
  // TOCTOU hardening (Refs cinatra#658): the authorization read is FRESH
  // (`getExternalMcpServerByIdFresh` — bypasses the 30s in-process TTL cache that
  // `getExternalMcpServerById` serves from, which could otherwise return a row
  // whose scope/owner changed on another worker), and the write is CONDITIONAL on
  // the row STILL matching the witnessed scope+owner
  // (`updateExternalMcpServerGuarded` for an existing row;
  // `insertExternalMcpServerStrict` for a new id, which never clobbers a
  // concurrently-created row). A race that flips the row under the actor is
  // refused (fail-closed) rather than applied.
  const requestedId = parsed.id?.trim() || undefined;
  let guard:
    | { scope: ExternalMcpServerScope; userId: string | null; nangoConnectionId?: string | null }
    | undefined;
  let preservedUserId: string | null | undefined;
  // This form carries no API-key field, so it must never DECIDE anything about
  // the row's key: an edit preserves the connection the row already stores
  // (cinatra#3485). Writing null here dropped a stored key on a label or URL
  // edit and left the credential behind with nothing pointing at it.
  let preservedNangoConnectionId: string | null | undefined;
  if (requestedId) {
    const existing = getExternalMcpServerByIdFresh(requestedId);
    if (existing) {
      preservedNangoConnectionId = existing.nangoConnectionId;
      if (existing.scope === "global") {
        // Touching an existing global row always requires platform admin,
        // regardless of the scope the caller requested.
        await requireAdminSession();
      } else if (existing.scope === "user") {
        // A PERSONAL row: its owner (same userId) or a platform admin.
        const actorIsAdmin = isPlatformAdmin(session);
        const actorOwnsRow =
          existing.userId !== null && existing.userId === session.user.id;
        if (!actorIsAdmin && !actorOwnsRow) {
          redirect("/not-authorized");
        }
        // A non-admin must not re-scope an existing user row to global.
        if (scope === "global" && !actorIsAdmin) {
          redirect("/not-authorized");
        }
        // Preserve the existing owner of a user row on overwrite — an admin edit
        // must never silently reassign ownership to the admin (mirrors the
        // connector-setup handler's `preservedUserId`).
        if (scope === "user") {
          preservedUserId = existing.userId;
        }
      } else {
        // An existing org / team / workspace row is a SHARED row, never an
        // actor-owned one: the store carries only `org_id` and `user_id`, so
        // such a row maps to org-wide visibility whatever `user_id` happens to
        // hold. Reading "not global" as "personal" let a non-admin whose id sat
        // in that column overwrite it as their own (cinatra#3485 fix leg 4, the
        // seventh round). The connector setup handler has always required
        // platform standing here, and these actions reach the same rows.
        await requireAdminSession();
      }
      // The compare-and-write guard is the WITNESSED existing scope+owner AND
      // its current connection (cinatra#3485): this write now carries that
      // connection forward, so a concurrent re-key that moved it must fail the
      // write closed instead of resurrecting a revoked pointer.
      guard = {
        scope: existing.scope,
        userId: existing.userId,
        nangoConnectionId: existing.nangoConnectionId,
      };
    }
  }

  const id = requestedId || randomUUID();
  // The identity a keyless row carries, derived exactly as the connector setup
  // surface derives it (cinatra#3485), so which road a server was saved on never
  // changes whose connection it is or where it shares. An admin editing ANOTHER
  // person's row keeps that row org-less: it is not the admin's connection and
  // must never be re-homed to the acting admin's organization.
  const organizationId = session.session?.activeOrganizationId ?? null;
  const identityOwnerUserId =
    scope === "user" ? preservedUserId ?? session.user.id : session.user.id;
  const identityOrganizationId =
    scope === "user" ? (identityOwnerUserId === session.user.id ? organizationId : null) : organizationId;
  const nangoConnectionId = preservedNangoConnectionId ?? null;
  // IS THE SUPPLIED ID FREE? (cinatra#3485 fix leg 4, the seventh round.) The
  // same refusal the connector setup handler makes, on the same rule and
  // BEFORE the row write: a create at an id another person's live identity
  // still holds used to be reported as saved while the panel, the workspace
  // seed and the authority to share it stayed with that person.
  if (requestedId && !guard) {
    const collision = await keylessIdentityCollisionAtCreate({
      serverId: id,
      identityOwnerUserId: identityOwnerUserId,
    });
    if (collision) throw new Error(keylessIdentityCollisionMessage(id));
  }
  const row = {
    id,
    label: parsed.label,
    serverUrl: parsed.serverUrl,
    scope,
    nangoConnectionId,
    orgId: null,
    userId: scope === "user" ? preservedUserId ?? session.user.id : null,
    enabled: true,
    // Persist the declared transport, or "unknown" when omitted (#1713).
    transport: parsed.transport ?? "unknown",
  };
  let written: { createdAt: string | null; updatedAt: string | null } | undefined;
  try {
    if (guard) {
      written = updateExternalMcpServerGuarded(row, guard);
    } else {
      written = insertExternalMcpServerStrict(row);
    }
  } catch (err) {
    if (err instanceof ExternalMcpServerWriteConflictError) {
      // The row changed under the authorized operation (TOCTOU race) → deny.
      redirect("/not-authorized");
    }
    throw err;
  }
  // cinatra#3485: this road can promote a personal keyless server to global, move
  // its owner or leave it altogether, and the connection identity that carries
  // the Sharing tab's panel has to follow. It is reconciled through the ONE
  // lifecycle the connector setup surface travels, never a copy of it.
  await reconcileKeylessConnectionIdentityAfterSave({
    serverId: id,
    row: { scope: row.scope, userId: row.userId },
    guard,
    written,
    storedCredential: nangoConnectionId,
    identity: {
      ownerUserId: identityOwnerUserId,
      organizationId: identityOrganizationId,
      seed: scope === "user" ? "owner" : "workspace",
    },
    actorIsAdmin: isPlatformAdmin(session),
  });
  redirect(`${externalMcpRedirectBase()}?saved=1`);
}

export async function deleteExternalMcpServerAction(formData: FormData) {
  const id = z.string().min(1).parse(formData.get("id"));
  // Authorization boundary. The delete path had NO authz guard at all. Require platform admin to delete
  // a global row, and owner-or-admin for a user-scoped row. Fail closed.
  //
  // TOCTOU hardening (Refs cinatra#658): authorize against a FRESH read (not the
  // 30s TTL cache) and delete CONDITIONALLY on the witnessed scope+owner so a row
  // promoted/re-owned between read and delete fails closed instead of being
  // deleted under the actor's stale view.
  const session = await requireAuthSession();
  const server = getExternalMcpServerByIdFresh(id);
  if (!server) {
    // Already gone: the identity of a row an earlier delete removed while its
    // own retire failed is reconciled here too (cinatra#3485), on the same terms
    // the connector setup surface reconciles it.
    await reconcileOrphanKeylessConnectionIdentity({
      serverId: id,
      actorUserId: session.user.id,
      actorIsAdmin: isPlatformAdmin(session),
    });
    redirect(externalMcpRedirectBase());
  }
  if (server.scope === "user") {
    // A PERSONAL row: its owner or a platform admin.
    const actorIsAdmin = isPlatformAdmin(session);
    const actorOwnsRow =
      server.userId !== null && server.userId === session.user.id;
    if (!actorIsAdmin && !actorOwnsRow) {
      redirect("/not-authorized");
    }
  } else {
    // global, org, team or workspace: a SHARED row, never an actor-owned one,
    // so it takes platform standing to delete. The same rule the connector
    // setup handler has always applied (cinatra#3485 fix leg 4).
    await requireAdminSession();
  }
  try {
    // THE ONE DELETE STEP (cinatra#3485 fix leg 4): the stored credential is
    // revoked, the row is deleted under a guard that witnesses its connection,
    // and the derived keyless identity is retired after the row is gone. This
    // road used to remove the row and reconcile only the keyless identity, so a
    // KEYED server deleted here kept its credential and the identity that mints
    // its bearer, and its panel survived a delete reported as done.
    await deleteExternalMcpServerRowWithIdentities({
      serverId: id,
      row: {
        scope: server.scope,
        userId: server.userId,
        nangoConnectionId: server.nangoConnectionId,
      },
      actorUserId: session.user.id,
      actorIsAdmin: isPlatformAdmin(session),
    });
  } catch (err) {
    if (err instanceof ExternalMcpServerWriteConflictError) {
      // The row changed/vanished under the authorized delete (TOCTOU race), or a
      // concurrent re-key moved the connection this delete witnessed → deny.
      redirect("/not-authorized");
    }
    throw err;
  }
  redirect(`${externalMcpRedirectBase()}?deleted=1`);
}

// GitHub connection actions are connector-owned (@cinatra-ai/github-connector/actions),
// imported relative by the connector's own settings-page. There are no host
// forwarders here.

// ---------------------------------------------------------------------------
// Development logging
// ---------------------------------------------------------------------------

export async function saveDevelopmentLoggingAction(formData: FormData) {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  const anthropicLoggingEnabled =
    formData.get("anthropicLoggingEnabled") === "on" ||
    formData.get("anthropicLoggingEnabled") === "true";
  const openAiLoggingEnabled =
    formData.get("openAiLoggingEnabled") === "on" ||
    formData.get("openAiLoggingEnabled") === "true";
  const mcpLoggingEnabled =
    formData.get("mcpLoggingEnabled") === "on" ||
    formData.get("mcpLoggingEnabled") === "true";
  const geminiLoggingEnabled =
    formData.get("geminiLoggingEnabled") === "on" ||
    formData.get("geminiLoggingEnabled") === "true";
  const apolloLoggingEnabled =
    formData.get("apolloLoggingEnabled") === "on" ||
    formData.get("apolloLoggingEnabled") === "true";

  // Connector logging writers resolve from the live surfaces; an absent
  // connector's toggle is skipped (its row is not rendered on the telemetry
  // page either — degraded symmetrically).
  await Promise.all([
    saveAnthropicLoggingSettings(anthropicLoggingEnabled),
    getLlmProviderSurface("openai")?.saveLoggingSettings?.(openAiLoggingEnabled),
    saveMcpLoggingSettings({ serverEnabled: mcpLoggingEnabled, clientEnabled: mcpLoggingEnabled }),
    getLlmProviderSurface("gemini")?.saveLoggingSettings?.(geminiLoggingEnabled),
    getLlmProviderSurface("apollo")?.saveLoggingSettings?.(apolloLoggingEnabled),
  ]);
  redirect("/configuration/development");
}

export async function clearDevelopmentLogEntriesAction() {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  await clearAllProviderLogEntries();
  redirect("/configuration/development");
}

export async function saveEmailSystemDevelopmentSettingsAction(formData: FormData) {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  // The form posts the field name `developmentModeEnabled`, matching the checkbox
  // `name=` attribute in src/app/configuration/development/page.tsx. Read that
  // exact field so the toggle round-trips.
  const enabled =
    formData.get("developmentModeEnabled") === "on" ||
    formData.get("developmentModeEnabled") === "true";
  const overrideRecipientEmail = (formData.get("overrideRecipientEmail") as string | null)?.trim() ?? undefined;
  await saveEmailSystemDevelopmentSettings({
    developmentModeEnabled: enabled,
    overrideRecipientEmail,
  });
  redirect("/configuration/development");
}

// Vendor-delegation instance-side override. Server-side gate by admin and by
// runtime mode; the client UI also disables the form when !isDevMode, but the
// action never trusts the client. Throws (which the form wrapper surfaces as a
// notification toast) on either gate failure.
export async function saveDevExtensionsSettingsAction(formData: FormData) {
  await requireAdminSession();
  if (process.env.CINATRA_RUNTIME_MODE !== "development") {
    throw new Error("Publish scope override can only be changed in development mode.");
  }
  const raw = (formData.get("publishScopeOverride") as string | null)?.trim() ?? null;
  saveDevExtensionsSettings({
    publishScopeOverride: raw && raw.length > 0 ? raw : null,
  });
  redirect("/configuration/development?tab=extensions");
}

// ---------------------------------------------------------------------------
// OpenAI Skills administration
//
// REMOVED (openai-connector 0.1.9, cinatra#1715 core switch-over): the host
// `saveOpenAISkillsSettingsAction` wrapper reached the openai surface's
// `actions.saveSkillsSettings`, which the connector retired when it dropped
// src/openai-skills.ts. Skills administration is moving connector-side —
// delivery rides the #1967 skill-delivery registration channel and the setup
// surface is owned by the #1104/#1926 track. There is deliberately no host
// wrapper (and no host settings control) for it here: the settings-menu entry
// and the /configuration/(llm|apps)/openai-skills routes already redirect to
// the connector's own schema-config setup surface, so nothing renders a
// silently-dead host control. The openai-skills gate test pins the ABSENCE of
// both the connector body and this host wrapper so an ungated re-introduction
// fails CI. The anthropic skill-sync analog has now been relocated
// connector-side too (cinatra#1104): its opt-in + host orchestration are
// reached only through the anthropic-connector Skills tab's
// `@cinatra-ai/host:anthropic-skill-config` write capability — core no longer
// wires it (pinned by set-default-providers-skill-write-removed.test.ts).
// ---------------------------------------------------------------------------

// Gmail send-as refresh/clear is owned by its connector: the gated extension
// action (gmail-connector/src/actions.ts, `requireExtensionAction(pkg,…)`-first)
// is the ONLY path. Likewise the Google OAuth client-credential save lives in
// google-oauth-connector/src/actions.ts behind the same gate, and adding an
// appointment schedule is a host-dispatched named action on the
// google-appointment-schedules connector (the host resolves and authorizes the
// actor before the handler runs — cinatra#2367). No lower-privilege copies live
// here, so there is no reach-around to the same mutations.

// Silence unused-import warnings for helpers kept as safety shims.
void createNotification;
void importNangoConnection;
void ensureNangoIntegration;

// ---------------------------------------------------------------------------
// Twenty CRM connect flow (issue cinatra-ai/twenty-connector#39).
//
// These two actions back the twenty-connector setup page's connect/disconnect
// forms. They own the AUTHORIZATION boundary host-side (derived from the trusted
// session — never from connector/package input) and delegate the guard + live
// probe + Nango import + row write to the host `twenty-connection-service`.
// The instance-global Twenty workspace is shared, LLM-adjacent connector state,
// so a write requires org-manager / platform-admin authority (mirrors the
// /api/nango/connections/save app-scope authz). The pasted API key transits this
// server action only and is never logged.
// ---------------------------------------------------------------------------

function twentyConnectorSetupHref(): string {
  // getConnectorSetupHref expects a BARE descriptor slug (e.g. "twenty-connector"),
  // not a vendor-prefixed one — a vendor-prefixed slug never resolves, so the
  // lookup silently fell through to the hardcoded fallback on every call.
  return (
    getConnectorSetupHref("twenty-connector") ??
    "/connectors/cinatra-ai/twenty-connector/setup"
  );
}

async function requireTwentyConnectManager(): Promise<
  { userId: string; organizationId: string | null } | null
> {
  const session = await requireAuthSession();
  const orgRole = await resolveOrgRoleForSession(session);
  const allowed =
    isPlatformAdmin(session) || orgRole === "org_owner" || orgRole === "org_admin";
  if (!allowed) return null;
  return {
    userId: session.user.id,
    organizationId: session.session?.activeOrganizationId ?? null,
  };
}

export async function saveTwentyConnectionAction(formData: FormData): Promise<void> {
  const base = twentyConnectorSetupHref();
  const owner = await requireTwentyConnectManager();
  if (!owner) {
    // Codes-only flash: the connector dispatch route's schema-config island maps
    // the code to a static toast (never toasts URL-derived text).
    redirect(`${base}?error=admin-only`);
  }
  const instanceUrl = String(formData.get("instanceUrl") ?? "");
  const apiKey = String(formData.get("apiKey") ?? "");
  let failed = false;
  try {
    await saveTwentyConnection({ instanceUrl, apiKey, owner });
  } catch (err) {
    // Log the vetted message server-side; emit a stable code (never place the
    // message — which could embed request payload — into the redirect URL).
    console.error(
      "[twenty] connect failed:",
      err instanceof TwentyConnectionError ? err.message : err,
    );
    failed = true;
  }
  if (failed) {
    redirect(`${base}?error=connect-failed`);
  }
  redirect(`${base}?saved=1`);
}

export async function disconnectTwentyConnectionAction(formData: FormData): Promise<void> {
  void formData; // the disconnect form carries no fields; the param satisfies `<form action>`
  const base = twentyConnectorSetupHref();
  if (!(await requireTwentyConnectManager())) {
    redirect(`${base}?error=admin-only`);
  }
  await disconnectTwentyConnection();
  redirect(`${base}?deleted=1`);
}
