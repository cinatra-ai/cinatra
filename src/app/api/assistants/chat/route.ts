import "server-only";

import { z } from "zod";

// cinatra#2932 (lifecycle-b W5a) — the wire bound for a lifecycle card ref.
// The SAME constant the card producers mint against, so a claim this schema
// accepts is exactly a ref the resolver could have produced.
import { LIFECYCLE_VIEW_REF_MAX_LENGTH } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import { getAuthSession, requireActorContext, isPlatformAdmin, resolveOrgRoleForUser } from "@/lib/auth-session";
import { describeLlmRuntimeUnavailability, runChatTurn, type ChatRequestMessage } from "@/app/api/chat/runner";
import {
  authorizeThreadForTurn,
  streamAgUiChatTurn,
} from "@/lib/assistant-runtime/ag-ui-stream-route";
import { runAssistantTurn } from "@/lib/assistant-runtime/runtime";
import { resolveAssistantRuntimeConfigByPrincipal } from "@/lib/assistant-runtime/resolve-runtime-config";
import { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";
import { readUserIsPlatformAdmin, resolveAssistantHandles } from "@/lib/better-auth-db";
import { isBuiltinAssistantByPackage } from "@/lib/assistant-registry-reader";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import type { WidgetPrincipal } from "@/lib/assistant-runtime/widget-principal";
import { WIDGET_BROKER_ROUTE_PATH } from "@/lib/widget-broker-route";
import { WIDGET_LIFECYCLE_READ_SCOPE } from "@/lib/widget-lifecycle-scope";
import { resolveAssistantWidgetBinding, listAssistantWidgetBindings } from "@/lib/assistant-widget-handles";
import { CINATRA_SELECTOR, getAssistantThread, listPausedParticipants, ownAssistantPackageOfChat } from "@/lib/assistant-thread-store";
import {
  findVisibleAssistantByPackage,
  isSelectedAssistantVisible,
  sessionSelectorCaller,
  widgetSelectorCaller,
} from "@/lib/assistant-selector-audience";
import {
  resolveWidgetStreamAgentUnion,
  widgetStreamRequestSource,
  reassertWidgetStreamGrantBeforeOboRun,
} from "@/lib/widget-stream-agents.server";
import {
  resolveWidgetStreamOrigin,
  buildWidgetStreamCorsHeaders,
} from "@/lib/widget-stream-auth";
import { consumeWidgetStreamToken, normalizeOriginStrict } from "@/lib/widget-token-broker";
import { consumeUserWidgetToken, resolveCanonicalInstanceForOrigin } from "@/lib/widget-user-auth";
import { emitWidgetAuthAudit } from "@/lib/widget-auth-audit";
import { issueWidgetChatResumeToken } from "@/lib/widget-chat-resume-token";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// POST /api/assistants/chat — the Cinatra assistant AG-UI endpoint
// (cinatra#1218, epic #1216 S2; realizes #1037 P3's wire half).
//
// One /chat turn on the ONE wire: the caller's messages drive the assistant
// runtime (`runChatTurn` — the #1037 P2 producer) through the shared AG-UI
// streaming harness (`streamAgUiChatTurn`) — the durable Redis-Streams log
// substrate, turn linkage, TOCTOU-safe thread binding, abort lifecycle, and
// resume window all live in the harness so any additional AG-UI producer reuses
// them verbatim (cinatra#1218 predecessor 3). This route owns exactly the
// producer choice + the validation/auth posture; behavior is byte-identical to
// before the extraction (the harness is the same code).
//
// AUTH + THREAD BINDING — TWO branches sharing ONE runtime:
//
//   1. COOKIE SESSION (default, byte-identical to before): same posture as
//      POST /api/chat; the caller-supplied threadId is authorized against the
//      PERSISTED ownership axes — never against request-body claims (the exact
//      POST /api/chat/save matrix): personal → its owner alone; team →
//      member-of-owning-org-or-admin; legacy unowned → allowed; absent →
//      claimed for the caller.
//
//   2. BROKER-AUTH WIDGET (S5, cinatra#1221): a cross-origin public-site
//      (WordPress/Drupal) browser widget presents a site `cit_` token on
//      `Authorization` PLUS a per-user `cwu_` token on
//      `X-Cinatra-Widget-User-Token`. This branch ports the `/api/agents/
//      {slug}/stream` route's dual-token FAIL-CLOSED sequence VERBATIM (cit_
//      origin consume → cwu_ user consume → two-token origin agreement →
//      canonical origin re-pin → live org membership → handle↔agent_slug
//      binding (G9)), then builds a SERVER-VERIFIED `WidgetPrincipal` and drives
//      the SAME `runAssistantTurn` — which mints a `cinatra.widget.mcp-obo` OBO
//      token so the CMS write authorizes AS THE END USER against the pinned
//      canonical instance, platform-admin floored to `member` (no privilege
//      widening vs. the OLD relay). `authorizeThreadForTurn` is UNCHANGED.
// ---------------------------------------------------------------------------

// cinatra#408 — per-user widget identity proof header (the "dual token"). The
// site `cit_` transport token stays on `Authorization`; this carries the
// short-lived `cwu_` user token minted by the hosted /widget-auth PKCE login.
const USER_TOKEN_HEADER = "X-Cinatra-Widget-User-Token";
// Lane A (#1998) forwarded seam — mirrors the capabilities route. Post-S5 the
// turn is issued by the `/embed/assistant` iframe, which is SAME-ORIGIN to the
// Cinatra app, so the browser `Origin` header is the Cinatra origin (never the
// CMS site origin) and JS cannot set the forbidden `Origin`. The embed forwards
// the server-resolved parent (CMS) origin here; it is the origin the cit_/cwu_
// tokens were minted against and is validated INTRINSICALLY by the consume (a
// forged value fails closed — the tokens, never this header, are the authority).
const WIDGET_ORIGIN_HEADER = "X-Cinatra-Widget-Origin";
// Emitted on a fail-closed per-user 401 so the cross-origin widget can tell
// "re-login required" from a generic error and swap back to the login window.
const WIDGET_AUTH_REQUIRED_HEADER = "X-Cinatra-Widget-Auth";
// The site transport token prefix — the discriminant for the broker-auth
// branch. A cookie-session caller carries NO Authorization bearer.
const SHORT_LIVED_TOKEN_PREFIX = "cit_";

/**
 * The machine-readable discriminant on the ONE rejection body whose reason the
 * chat client is allowed to render (cinatra#2094 F10).
 *
 * The client refuses to surface a server-supplied reason unless it sees this
 * code, so an arbitrary 5xx / HTML proxy page / stack-bearing JSON can never
 * reach the chat banner. A DRIFT-PINNED LITERAL on both sides, deliberately:
 * `packages/chat` cannot value-import from core or from the llm barrel (the
 * barrel pulls the host graph; see this route's client counterpart for the same
 * pattern applied to the contract version). Drift FAILS CLOSED — the client
 * falls back to its generic text — and is caught by the F10 tests on both sides,
 * which use this exact string.
 */
const LLM_PROVIDER_UNAVAILABLE_CODE = "llm-provider-unavailable";

/** What a website widget is told about a chat it may not use, as on its save and its read. */
const WIDGET_REFUSAL = { status: 404, error: "Not found" };

const attachmentRefSchema = z
  .object({
    artifactId: z.string().min(1),
    representationRevisionId: z.string().min(1),
    digest: z.string().min(1),
    mime: z.string().min(1),
    originKind: z.enum([
      "upload",
      "email_attachment",
      "agent_generated",
      "external_link",
      "live_generator",
    ]),
    title: z.string().optional(),
    filename: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .strict();

const chatMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    attachments: z.array(attachmentRefSchema).max(20).optional(),
  })
  .strict();

const assistantChatBodySchema = z.object({
  threadId: z.string().max(200).regex(/\S/),
  messages: z.array(chatMessageSchema),
  // OPTIONAL assistant selector (cinatra#1823, epic #1037 P4.1): the mention
  // handle of the registered assistant to drive this turn (e.g. "wordpress",
  // "drupal", "cinatra"). ABSENT = nobody was named: the assistant of the chat
  // answers, read from the stored chat (cinatra#7877), and that is @cinatra in a
  // chat without an assistant of its own. When present, the
  // turn is driven by that assistant's OWN persisted `assistant_config` resolved
  // through its `assistant_user_id` link — never the hardcoded Cinatra fallback.
  assistant: z.string().min(1).max(200).optional(),
  // OPTIONAL /chat CONTAINER assertion (cinatra#2650): the assistant container
  // the browser is IN, so a thread created by this turn is bound to its home
  // from its first persisted moment. DISTINCT from `assistant` above, which
  // selects the PRODUCER of this one turn — a `@mention` answers a turn without
  // re-homing the conversation, so these two may intentionally differ and the
  // binding NEVER reads `assistant`.
  //
  // ASSERTED, NEVER TRUSTED: the value the client sends back is the one THIS
  // SERVER gave it (the /chat page resolved the URL and handed the client
  // `initialAssistantPackage`/`initialInstanceId`), and it is RE-RESOLVED here
  // through the actor's own audience + per-instance authority
  // (`resolveChatContainerForCurrentActor`). What gets bound is the registry
  // entry's OWN canonical package name — never this string. A forged,
  // uninstalled, out-of-audience, or unauthorized-instance assertion 404-hides
  // exactly like a forged `assistant` selection; ABSENT (an older client, a
  // non-browser caller) falls back to the implicit default container.
  chatContainer: z
    .object({
      assistantPackage: z.string().min(1).max(200),
      instanceId: z.string().min(1).max(200).nullish(),
    })
    .strict()
    .optional(),
  // OPTIONAL BOUND-CARD CLAIM (cinatra#2932, lifecycle-b W5a): what the
  // composer could SEE when the person pressed send — the opaque refs of the
  // lifecycle cards on screen, and the one they explicitly picked.
  //
  // ASSERTED, NEVER TRUSTED, and the schema is the smaller half of that. Every
  // ref is re-resolved server-side under the reader's OWN access before
  // anything binds (`resolveBoundCard`), so a ref for a card this person may
  // not see contributes nothing, a forged ref does not decode, and a page that
  // claims one card while two are really open still gets the platform's
  // refusal. The schema's job is only to bound the SHAPE so a body cannot ask
  // the server to do unbounded resolve work.
  //
  // ABSENT is the ordinary case: no binding, no grant, and a turn byte-identical
  // to one sent before this field existed.
  boundCard: z
    .object({
      refs: z.array(z.string().min(1).max(LIFECYCLE_VIEW_REF_MAX_LENGTH)).max(10),
      focused: z.string().min(1).max(LIFECYCLE_VIEW_REF_MAX_LENGTH).nullish(),
      // cinatra#2934 — the RUNS whose waiting screen the composer sits under. A
      // screen carries no ref on any client, so the page names the run and the
      // server mints the ref from the run's own durable row, under the reader's
      // access. Bounded here for the same reason `refs` is: an unbounded list
      // would be the client choosing how much resolve work the server does.
      screenRunIds: z.array(z.string().min(1).max(200)).max(4).optional(),
    })
    .strict()
    .optional(),
});

// ---------------------------------------------------------------------------
// OPTIONS — CORS preflight for the cross-origin widget branch.
//
// A widget preflight carries no body, so the target assistant handle is
// unknown here. We reflect the request Origin if it matches ANY public-site
// widget binding's configured-instance allowlist (wordpress ∪ drupal). CORS is
// RESPONSE-HEADER POLICY only — never the authorization mechanism; the POST's
// dual-token sequence is the authoritative gate. A non-matching origin gets a
// 403 preflight (no reflected header), consistent with the stream route.
// ---------------------------------------------------------------------------
export async function OPTIONS(request: Request): Promise<Response> {
  const requestOrigin = request.headers.get("Origin");
  if (!requestOrigin) return new Response(null, { status: 403 });

  for (const binding of listAssistantWidgetBindings()) {
    const resolved = await resolveWidgetStreamAgentUnion(binding.agentSlug, undefined, {
      requestSource: widgetStreamRequestSource(request),
    });
    if (!resolved) continue;
    const allowed = resolveWidgetStreamOrigin(requestOrigin, resolved.entry.auth);
    if (allowed) {
      return new Response(null, { status: 200, headers: buildWidgetStreamCorsHeaders(allowed) });
    }
  }
  return new Response(null, { status: 403 });
}

export async function POST(request: Request) {
  const auth = request.headers.get("Authorization");
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";

  // Discriminate the broker-auth WIDGET branch by the `cit_` transport-token
  // prefix. A cookie-session caller carries no Authorization bearer and falls
  // to the byte-identical cookie path below. The legacy long-lived key path is
  // NOT accepted here — it stays on `/api/agents/{slug}/stream` (W4 banked); the
  // unified route is the modern short-lived-token surface only.
  if (bearer.startsWith(SHORT_LIVED_TOKEN_PREFIX)) {
    return handleWidgetBrokerTurn(request, bearer);
  }

  return handleCookieSessionTurn(request);
}

// ---------------------------------------------------------------------------
// Branch 2 — the broker-auth widget turn (S5, cinatra#1221).
// ---------------------------------------------------------------------------
async function handleWidgetBrokerTurn(request: Request, citToken: string): Promise<Response> {
  // Browser `Origin` (the SAME-ORIGIN embed→Cinatra request) — used ONLY to
  // source the CORS response header. The AUTHORITATIVE origin for the token
  // consume is the CMS site origin the embed forwards (the browser cannot send
  // it — see WIDGET_ORIGIN_HEADER), matching the capabilities route.
  const requestOrigin = request.headers.get("Origin");
  const forwardedOrigin = request.headers.get(WIDGET_ORIGIN_HEADER);

  const raw = (await request.json().catch(() => null)) as unknown;
  const parsed = assistantChatBodySchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid assistant chat request shape", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // The broker-auth branch is ONLY reachable for a public-site widget assistant.
  // Resolve the CLOSED host binding (handle → agentSlug/instancesConfigKey/kind)
  // from the caller's `body.assistant`. A missing/unknown handle (or the built-in
  // "cinatra") presenting a `cit_` token is a fail-closed 403 — a `cit_` token is
  // NEVER valid for the cookie-session assistant surface.
  const handle = parsed.data.assistant?.trim().toLowerCase() ?? "";
  const binding = resolveAssistantWidgetBinding(handle);
  if (!binding) {
    return new Response("Forbidden", { status: 403 });
  }

  // Resolve the widget-stream union for the bound agentSlug (build-time ∪
  // runtime-approved, serve-time re-verified) — the SAME resolution the stream
  // route uses, so the point-of-use grant re-assert + CORS origin allowlist +
  // entry.auth are consistent. Null → 404.
  const resolved = await resolveWidgetStreamAgentUnion(binding.agentSlug, undefined, {
    requestSource: widgetStreamRequestSource(request),
  });
  if (!resolved) {
    return Response.json({ error: "Unknown assistant" }, { status: 404 });
  }
  const entry = resolved.entry;

  // CORS is RESPONSE-HEADER POLICY only — never the authorization mechanism. We
  // resolve the request Origin against the configured-instance allowlist to
  // SOURCE the reflected Access-Control-Allow-Origin; the AUTHORITATIVE gate is
  // the token-bound origin checked inside consumeWidgetStreamToken below.
  const allowedOrigin = resolveWidgetStreamOrigin(requestOrigin, entry.auth);
  const corsHeaders = buildWidgetStreamCorsHeaders(allowedOrigin ?? requestOrigin ?? "");

  // ----- cit_ SHORT-LIVED PATH. The token is authoritative: it binds
  // origin/aud/scope/expiry and is re-checked against the STORED row + live
  // config. The aud is the UNIFIED chat route (S5 audience re-scope), so a token
  // minted for the OLD stream aud fails aud_mismatch here — and vice versa.
  const consumed = consumeWidgetStreamToken({
    token: citToken,
    agentSlug: binding.agentSlug,
    auth: entry.auth,
    routePath: WIDGET_BROKER_ROUTE_PATH,
    requestOrigin: forwardedOrigin,
  });
  if (!consumed.ok) {
    console.warn(`[assistant-chat:${binding.handle}] cit_ token rejected:`, consumed.reason);
    return new Response("Unauthorized", { status: 401, headers: corsHeaders });
  }
  // Re-checked against the stored row AND the live configured-instance list.
  const verifiedOrigin = consumed.origin;

  // -------------------------------------------------------------------------
  // DUAL-TOKEN per-user validation (FAIL-CLOSED BY DEFAULT) — ported verbatim
  // from the stream route. Every request reaching THIS broker-auth branch is
  // the interactive `public_site_widget` surface, so the per-user `cwu_` token
  // is REQUIRED unless the entry EXPLICITLY opts out with `requireUserToken:
  // false`. Absent/true → enforce. ANY failure denies (401) with NO fallback to
  // any install/session/anonymous identity, and creates NO run.
  // -------------------------------------------------------------------------
  const userTokenHeader = request.headers.get(USER_TOKEN_HEADER)?.trim() ?? "";
  const userTokenPresent = userTokenHeader.length > 0;
  const requireUserToken =
    (entry.auth as { requireUserToken?: boolean }).requireUserToken !== false;

  // The single generic deny — never leaks WHICH check failed to the browser (a
  // scrubbed, reason-coded audit line is emitted server-side instead).
  const denyUserAuth = (reason: string): Response => {
    emitWidgetAuthAudit("assistant_chat_widget_token_rejected", {
      agentSlug: binding.agentSlug,
      siteOrigin: verifiedOrigin,
      reason,
      ip: request.headers.get("x-forwarded-for"),
      ua: request.headers.get("user-agent"),
    });
    return new Response("Unauthorized (widget login required)", {
      status: 401,
      headers: { ...corsHeaders, [WIDGET_AUTH_REQUIRED_HEADER]: "required" },
    });
  };

  if (requireUserToken && !userTokenPresent) {
    return denyUserAuth("user_token_required");
  }
  if (!userTokenPresent) {
    // An explicit opt-out (`requireUserToken: false`) is unsupported on the
    // broker-auth turn: the widget principal REQUIRES an authenticated end user
    // to run AS. Fail closed rather than dispatch without a per-user identity.
    return denyUserAuth("user_token_required");
  }

  const consumedUser = consumeUserWidgetToken({
    token: userTokenHeader,
    agentSlug: binding.agentSlug,
    routePath: WIDGET_BROKER_ROUTE_PATH,
    requestOrigin: forwardedOrigin,
  });
  if (!consumedUser.ok) {
    return denyUserAuth(consumedUser.reason);
  }
  const claims = consumedUser.claims;

  // TWO-TOKEN AGREEMENT — origin: the cit_-derived verifiedOrigin MUST equal the
  // cwu_-bound siteOrigin, so a valid user token for site A cannot ride a site
  // token for site B. Agent agreement is intrinsic (both consumes gated
  // agent_slug + aud == this route path; a wordpress cit_ under
  // assistant:"drupal" already failed agent_mismatch above — G9).
  if (normalizeOriginStrict(verifiedOrigin) !== normalizeOriginStrict(claims.siteOrigin)) {
    return denyUserAuth("origin_disagreement");
  }

  // CANONICAL RE-PIN: re-derive the canonical instance for the VERIFIED origin
  // via the strict resolver and assert it agrees with the token's server-derived
  // instanceId. Zero/multiple origin-matched rows, or a divergent id → deny.
  // This re-pins the write target to the verified origin's single canonical row
  // (the server-verified-origin authority the AUTH INVARIANT preserves EXACTLY).
  // cinatra#3715: a sign-in pinned to the handshake's identity re-pins through
  // the same opt-in the sign-in used — the frame gate's one handshake rule.
  const reResolvedInstance = resolveCanonicalInstanceForOrigin({
    instancesConfigKey: entry.auth.instancesConfigKey,
    origin: verifiedOrigin ?? "",
    claimedInstanceId: claims.instanceId,
    connectSiteFallbackClient: entry.auth.instancesConfigKey,
  });
  if (!reResolvedInstance || reResolvedInstance !== claims.instanceId) {
    return denyUserAuth("instance_binding_failed");
  }

  // LIVE org membership re-check BEFORE any run creation (up-front gate; the OBO
  // mint path re-checks live too, defense-in-depth). A non-member (or demoted
  // between mint and now) user is denied — no run created.
  const role = await resolveOrgRoleForUser(claims.orgId, claims.userId);
  if (!role) {
    return denyUserAuth("not_org_member");
  }

  // POINT-OF-USE grant re-assert (widget-stream runtime trust): immediately
  // before the turn runs, re-assert the pinned grant descriptor live. A
  // revocation that landed after resolution linearizes HERE — refuse with an
  // OPAQUE 404 (real reason server-side only) and create NO run.
  if (!(await reassertWidgetStreamGrantBeforeOboRun(resolved))) {
    console.warn(
      `[assistant-chat:${binding.handle}] point-of-use grant re-assert failed before OBO run — refusing (fail closed)`,
    );
    return Response.json({ error: "Unknown assistant" }, { status: 404, headers: corsHeaders });
  }

  // Build the SERVER-VERIFIED widget principal — the SINGLE source of the pinned
  // instance + connector kind + `public_site_widget` discriminator that ride the
  // widget OBO token across the MCP boundary. `instanceId` is the server-derived
  // canonical re-pin (== claims.instanceId, asserted above), never a body field.
  // The person's REAL platform tier (cinatra#2674, epic #2564 S8e). Resolved
  // HERE, server-side, from the user record — after the whole dual-token
  // sequence and the live membership re-check have already passed, so it is read
  // for a principal this route has fully verified. `readUserIsPlatformAdmin`
  // fails closed to `false` on any read error, so an unreadable role narrows.
  //
  // This is the axis #2574 had to floor while the embedding site possessed the
  // widget bearer. S8e ends that possession in the same change set, which is why
  // the tier is read at all: through the widget a person has the rights they
  // have inside Cinatra, on every axis.
  const widgetPlatformRole = (await readUserIsPlatformAdmin(claims.userId))
    ? ("platform_admin" as const)
    : ("member" as const);

  const widgetPrincipal: WidgetPrincipal = {
    kind: "public_site_widget",
    userId: claims.userId,
    orgId: claims.orgId,
    // cinatra#2687 — the `cwu_` row this turn authenticated against, from the
    // VERIFIED claims. Every credential this turn derives seals it, so each one
    // dies when the sign-in behind it does: the resume token below, and the MCP
    // OBO token the runtime mints out of this principal.
    parentTokenJti: claims.jti,
    instanceId: reResolvedInstance,
    verifiedOrigin: verifiedOrigin ?? "",
    assistantHandle: binding.handle,
    instancesConfigKey: entry.auth.instancesConfigKey,
    // cinatra#2577 (epic #2564 S8d) — the lifecycle READ grant, read off THIS
    // consume's own claims. `grantedScopes` is the verifier's narrowing of the
    // stored scope column to the extension scopes this build knows, so an
    // unknown or withdrawn entry can never appear here. A session that signed in
    // before the grant existed carries none, and the widget's lifecycle
    // primitives refuse it generically (AC-1 of S8a, enforced at S8d's reads).
    // ABSENCE IS NO GRANT, read defensively rather than trusted from the type:
    // a pre-#2574 row, a rollback, or any consume that could not populate the
    // narrowed set yields `false` here instead of throwing mid-turn — the same
    // fail-closed reading the `lcr` claim gets at the far end.
    lifecycleRead:
      Array.isArray(claims.grantedScopes) &&
      claims.grantedScopes.includes(WIDGET_LIFECYCLE_READ_SCOPE),
    // cinatra#2674 (epic #2564 S8e) — the REAL platform tier, resolved
    // server-side above from the user record after the whole dual-token
    // sequence. Nothing the browser or the CMS sends can reach it.
    platformRole: widgetPlatformRole,
  };

  emitWidgetAuthAudit("assistant_chat_widget_dispatch_authorized", {
    actor: claims.userId,
    orgId: claims.orgId,
    siteId: claims.siteId,
    client: claims.client,
    agentSlug: binding.agentSlug,
    siteOrigin: claims.siteOrigin,
    instanceId: reResolvedInstance,
  });

  // Thread binding. The widget user is the caller, in its own org, and — since
  // cinatra#2674 (convergence round 0, finding 5) — with its REAL admin standing. The
  // `isAdmin: false` that stood here was the last of the widget floors: it would
  // have refused a platform admin a team thread they can continue in the app,
  // which is an under-grant and therefore still a divergence. A personal thread
  // is its owner's alone on both branches.
  const authz = authorizeThreadForTurn({
    threadId: parsed.data.threadId,
    callerId: widgetPrincipal.userId,
    isAdmin: widgetPrincipal.platformRole === "platform_admin",
    sessionOrgId: widgetPrincipal.orgId,
  });
  if (!authz.ok) {
    return Response.json({ error: WIDGET_REFUSAL.error }, { status: WIDGET_REFUSAL.status, headers: corsHeaders });
  }

  // cinatra#2094 F10 — see the cookie-session branch below for the full note. The
  // guard sits AFTER the whole dual-token fail-closed sequence and the thread
  // authorization for the same reason it does there: naming the stored provider
  // makes the body privileged configuration, and this branch is reachable
  // cross-origin from a public site. An invalid/expired `cit_`/`cwu_` pair must
  // therefore never learn which provider the instance is bound to. The DECISION is
  // unchanged (it reads no request input).
  const runtimeUnavailable = await describeLlmRuntimeUnavailability();
  if (runtimeUnavailable) {
    return Response.json(
      { error: runtimeUnavailable, code: LLM_PROVIDER_UNAVAILABLE_CODE },
      { status: 400, headers: corsHeaders },
    );
  }

  // Resolve the assistant's OWN persisted runtime config (the SAME generalized
  // resolution ladder the cookie-session selector branch uses). Unknown/corrupt
  // → 404, never a Cinatra fallback for a non-built-in principal.
  const resolvedHandles = await resolveAssistantHandles([binding.handle]);
  const assistantUserId = resolvedHandles.get(binding.handle);
  if (!assistantUserId) {
    return Response.json({ error: "Assistant not found" }, { status: 404, headers: corsHeaders });
  }

  // AC#3 audience closure (cinatra#1875 W2) + the FIRST-PARTY BUILT-IN exception
  // (cinatra#2031). Site auth is NOT an installed assistant's audience: the
  // dual-token sequence proved the end user is a legit member of the bound org for
  // this SITE, but for an INSTALLED assistant the verified end user must ALSO be IN
  // its audience — an out-of-audience end user 404-HIDES.
  //
  // The bound widget assistant here, however, is a boot-seeded FIRST-PARTY BUILT-IN
  // (WordPress / Drupal siblings of the @cinatra builtin, cinatra#1823): it carries
  // NO `assistant_audience` rows and has NO `installed_extension` row, so the W1
  // registry reader (installed-extension assistants + the single @cinatra builtin)
  // never lists it — the audience gate alone would 404 EVERY widget turn. The
  // CLOSED binding names the built-in's reserved package; recognizing the resolved
  // principal AS that first-party built-in admits it (it is the platform's own
  // always-available widget assistant), fail-closed and scoped to the EXACT
  // reserved package — never a global audience widen, never an installed assistant.
  // An installed (non-built-in) assistant still closes through the audience gate.
  const isBoundBuiltinAssistant = await isBuiltinAssistantByPackage(
    assistantUserId,
    binding.builtinPackageName,
  );
  if (
    !isBoundBuiltinAssistant &&
    !(await isSelectedAssistantVisible(assistantUserId, widgetSelectorCaller(widgetPrincipal)))
  ) {
    emitWidgetAuthAudit("assistant_chat_widget_out_of_audience", {
      actor: widgetPrincipal.userId,
      orgId: widgetPrincipal.orgId,
      agentSlug: binding.agentSlug,
      siteOrigin: verifiedOrigin,
    });
    return Response.json({ error: "Unknown assistant" }, { status: 404, headers: corsHeaders });
  }

  const resolvedConfig = await resolveAssistantRuntimeConfigByPrincipal({
    assistantUserId,
    handle: binding.handle,
  });
  if (!resolvedConfig.ok) {
    return Response.json({ error: "Assistant not found" }, { status: 404, headers: corsHeaders });
  }
  const runtimeConfig = resolvedConfig.runtimeConfig;

  // A MINIMAL, LEAST-PRIVILEGE ActorContext for the CHAT TURN — narrow on every
  // axis: no team or project grants, `member` org role, `member` platform tier.
  //
  // THE SENTENCE THAT USED TO BE HERE IS NO LONGER TRUE and has been corrected
  // (cinatra#2674, codex confirming round): it said the OBO token "independently
  // floors the MCP boundary". It does not — since S8e the OBO token carries the
  // person's real tier, as do the selector audience, the thread gate and the
  // carrier run. What survives is THIS context, and it is not the widget floor:
  // it is the turn actor's own ceiling, applied to org role and grants exactly as
  // to the platform tier, and barred from every lifecycle read by a structural
  // test. Widget-vs-app asymmetry on permission-bearing surfaces is gone; a
  // deliberately narrow actor for driving an LLM turn is not that asymmetry.
  //
  // DEGRADED_WIDGET_RUNTIME_ACTOR — LIFECYCLE-BARRED (cinatra#2574, epic #2564
  // S8a). This context is correct for a CHAT TURN, where the floor is the point,
  // and WRONG for any permission-bearing lifecycle READ: its empty `teamIds` /
  // `projectGrants` are not "narrow", they are UNRESOLVED, so a reader entitled
  // to a review through a team or a project would be shown nothing and would
  // reasonably conclude the review does not exist. Every widget lifecycle read
  // builds its actor through `resolveWidgetLifecycleActorContext`
  // (src/lib/lifecycle/widget-lifecycle-actor.ts) instead, which resolves those
  // axes live. A structural test forbids this marker and this identifier from
  // the lifecycle read paths.
  const degradedWidgetRuntimeActorContext: ActorContext = {
    principalType: "HumanUser",
    principalId: widgetPrincipal.userId,
    organizationId: widgetPrincipal.orgId,
    teamIds: [],
    projectGrants: [],
    projectIds: [],
    // EVERY axis here is floored, and that is what this context IS (cinatra#2674,
    // convergence round 0, finding 5, considered and kept). This is NOT the widget
    // platform floor S8e removed: that one was widget-vs-app asymmetry on
    // permission-bearing surfaces — the lifecycle actor, the OBO token, the
    // carrier run, the selector audience, the thread gate — and every one of them
    // now carries the person's real tier. THIS is the chat turn's own
    // least-privilege actor, narrow on org role, teams and projects alike, and a
    // structural test bars it from every lifecycle read for exactly that reason.
    // Raising one of its axes would widen the turn actor, not close a gap.
    platformRole: "member",
    orgRole: "member",
    authSource: "a2a",
    policyVersion: POLICY_VERSION,
  };

  const messages: ChatRequestMessage[] = parsed.data.messages;
  // cinatra#2932 (lifecycle-b W5a) — the bound-card claim, normalized ONCE for
  // both producers. Normalizing here and not in the runtime keeps the wire shape
  // (`refs`/`focused`) a property of this route's schema and the runtime's input
  // a plain claim, so a second entry point cannot invent a third spelling.
  const boundCardClaim = parsed.data.boundCard
    ? {
        candidateRefs: parsed.data.boundCard.refs,
        focusedRef: parsed.data.boundCard.focused ?? null,
        ...(parsed.data.boundCard.screenRunIds
          ? { screenRunIds: parsed.data.boundCard.screenRunIds }
          : {}),
      }
    : null;
  const runProducer: Parameters<typeof streamAgUiChatTurn>[0]["runProducer"] = (
    send,
    signal,
    turnIdentity,
  ) =>
    runAssistantTurn(runtimeConfig, {
      messages,
      actorContext: degradedWidgetRuntimeActorContext,
      userId: widgetPrincipal.userId,
      // The runtime consumes this argument on its COOKIE-CHAT branch only (it
      // builds the chat OBO token); the widget branch builds its own token from
      // `widgetPrincipal`. Passing the real tier rather than a literal keeps a
      // reader from having to work out whether a `"member"` here is a floor.
      platformRole: widgetPrincipal.platformRole,
      sessionOrgId: widgetPrincipal.orgId,
      send,
      signal,
      // cinatra#2240 — the harness-bound turn/run identity keys this turn's
      // durable skill-delivery record.
      turnIdentity,
      // cinatra#2815 S3: the DURABLE thread identifier, so assigned-skill
      // delivery resolves this conversation's frozen assignment scopes. Without
      // it the runtime mints a per-turn binding, delivery finds no thread behind
      // that id, and every turn of every thread falls back to the narrowest
      // answer, losing the layers somebody granted the conversation.
      sessionId: parsed.data.threadId,
      widgetPrincipal,
      // cinatra#2932 — the bound-card claim, re-checked inside the runtime under
      // this person's own standing. The widget is on the same road as the chat
      // page and carries it the same way.
      ...(boundCardClaim ? { boundCard: boundCardClaim } : {}),
    });

  const response = await streamAgUiChatTurn({
    request,
    threadId: parsed.data.threadId,
    // cinatra#2815 S3: the scopes a NEW conversation freezes. This branch's
    // turn actor is floored on teams and projects by design, so the frozen
    // snapshot names the organization and the person and no team layer: never
    // wider than what this seam can vouch for.
    scopeActor: {
      principalType: "HumanUser",
      principalId: widgetPrincipal.userId,
      teamIds: [],
    },
    mirrorOrgId: authz.mirrorOrgId,
    needsStructuredRow: authz.needsStructuredRow,
    userId: widgetPrincipal.userId,
    // The SAME real standing the thread gate above uses (cinatra#2674, codex
    // round 0, finding 5). This one decides the concurrent-turn ownership race;
    // a widget platform admin losing it where an in-app one would not is the
    // same under-grant, in a place that is even harder to notice.
    isAdmin: widgetPrincipal.platformRole === "platform_admin",
    refusal: WIDGET_REFUSAL,
    runProducer,
    // The turn's PRODUCER — the server-verified principal this branch already
    // resolved (cinatra#2823 round 3), recorded on the turn row so a recovered
    // turn keeps its attribution.
    producerAssistantUserId: assistantUserId,
    // cinatra#2650 — the widget's container comes from the SERVER-VERIFIED
    // principal this branch already built (the CLOSED widget binding's reserved
    // built-in package + the canonical instance the dual-token sequence pinned).
    // Any `chatContainer` the embed asserts is IGNORED here: the embed is
    // cross-origin and its container is not its to name.
    container: {
      assistantPackage: binding.builtinPackageName,
      instanceId: widgetPrincipal.instanceId ?? null,
    },
    // Mint the DISTINCT run-bound resume token from the SAME server-verified
    // widget principal (userId/orgId/pinned instance/kind) — option A per the
    // #1221 owner ruling. The harness delivers it on the turn response so the
    // cross-origin embed can resume under broker auth; the chat-audience broker
    // token is NEVER accepted at the resume seam. A fresh per-run `jti`.
    mintResumeToken: (runId) =>
      issueWidgetChatResumeToken({
        userId: widgetPrincipal.userId,
        orgId: widgetPrincipal.orgId,
        instanceId: widgetPrincipal.instanceId,
        kind: widgetPrincipal.assistantHandle,
        runId,
        jti: randomUUID(),
        // cinatra#2684 + cinatra#2575 (epic #2564 S8b). The resume token names
        // the `cwu_` row this turn authenticated against and the site it was
        // authenticated for, so the resume seam can re-probe LIVE state instead
        // of trusting a ten-minute signature: sign the person out, suspend or
        // re-key the site, or remove their membership, and the next reconnect
        // stops. Read from the principal since #2687: the OBO token needs the
        // same handle, so it stopped being one credential's private business
        // and became a property of the turn.
        parentJti: widgetPrincipal.parentTokenJti,
        siteId: claims.siteId,
      }),
  });
  // Reflect CORS onto the streamed response so the cross-origin widget can read
  // it (the harness builds a same-origin Response; the widget surface needs the
  // Access-Control-* headers the preflight advertised).
  for (const [key, value] of Object.entries(corsHeaders)) {
    response.headers.set(key, value);
  }
  return response;
}

// ---------------------------------------------------------------------------
// Branch 1 — the cookie-session turn.
// ---------------------------------------------------------------------------
async function handleCookieSessionTurn(request: Request): Promise<Response> {
  const raw = (await request.json().catch(() => null)) as unknown;
  const parsed = assistantChatBodySchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid assistant chat request shape", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // cinatra#2932 (lifecycle-b W5a) — the bound-card claim, normalized ONCE.
  // Normalizing here rather than in the runtime keeps the WIRE shape
  // (`refs`/`focused`) a property of this route's schema and the runtime's input
  // a plain claim, so a second entry point cannot invent a third spelling.
  const boundCardClaim = parsed.data.boundCard
    ? {
        candidateRefs: parsed.data.boundCard.refs,
        focusedRef: parsed.data.boundCard.focused ?? null,
        ...(parsed.data.boundCard.screenRunIds
          ? { screenRunIds: parsed.data.boundCard.screenRunIds }
          : {}),
      }
    : null;
  const { threadId } = parsed.data;
  const messages: ChatRequestMessage[] = parsed.data.messages;

  const session = await getAuthSession();
  const userId = session?.user?.id;
  if (!userId) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const actorContext = await requireActorContext();
  const isAdmin = isPlatformAdmin(session);
  const platformRole: "platform_admin" | "member" = isAdmin ? "platform_admin" : "member";
  const sessionOrgId =
    (session?.session as { activeOrganizationId?: string | null } | undefined)
      ?.activeOrganizationId ?? null;

  const authz = authorizeThreadForTurn({
    threadId,
    callerId: userId,
    isAdmin,
    sessionOrgId,
  });
  if (!authz.ok) {
    return Response.json({ error: authz.error }, { status: authz.status });
  }

  // cinatra#2650 — resolve the thread's CONTAINER before anything is persisted.
  //
  // The asserted container is RE-RESOLVED through the caller's own
  // audience-filtered registry + per-instance authority (the exact authorities
  // the /chat page's route guard used to hand the client this value), and what
  // reaches the store is the REGISTRY entry's canonical package name — a
  // client-supplied string never becomes a binding. A refusal 404-hides in the
  // same shape and for the same reason a forged `assistant` selection does; it
  // is NOT quietly downgraded to the default, because a caller that names a
  // container it cannot have should be told nothing about it existing.
  //
  // ABSENT is the compatibility path, not a failure: a caller with no container
  // (an older client, a non-browser caller) homes its thread in the implicit
  // default — the same container an unbound row already lives in for the
  // client's own URL builder and for #2649's alias, so behaviour is unchanged
  // for every caller that does not assert one.
  //
  // A STORED CHAT HAS ITS HOME ALREADY (cinatra#7877): it is not resolved again, so
  // what the request says about it changes nothing, and "@cinatra" still answers where
  // the assistant of the chat is gone.
  const thread = getAssistantThread(threadId);
  const resolvedContainer = thread?.assistantPackage
    ? { ok: true as const, container: { assistantPackage: thread.assistantPackage, instanceId: thread.instanceId } }
    : await resolveChatContainerForCurrentActor(
        parsed.data.chatContainer
          ? {
              assistantPackage: parsed.data.chatContainer.assistantPackage,
              instanceId: parsed.data.chatContainer.instanceId ?? null,
            }
          : null,
      );
  if (!resolvedContainer.ok) {
    return Response.json({ error: "Assistant not found" }, { status: 404 });
  }
  const container = resolvedContainer.container;

  // cinatra#2094 F10 — THE EXACT-BINDING FAILURE HAS TO NAME THE PROVIDER HERE.
  //
  // This is the last gate before the durable stream exists, so it is where the S6
  // contract ("the assistant uses exactly the stored provider; unavailability is a
  // VISIBLE error, not a silent hop") is actually decided for the common case.
  // Under the shipped EXACT binding the resolver walks ONLY the stored provider,
  // so a stored default that is down fails HERE — and the old boolean guard
  // answered the fixed string "No LLM provider configured.", which is precisely
  // the useless generic `BoundDefaultProviderUnavailableError` was written to
  // replace. The producer's throwing resolver was never reached, so the naming
  // error class could not help: the guard SHADOWED it.
  //
  // WHY IT SITS AFTER AUTHENTICATION AND THREAD AUTHORIZATION (convergence round 1).
  // The pre-F10 guard ran before the session check, which was harmless while its
  // body was a constant. Naming the stored provider makes the body PRIVILEGED
  // configuration: run it any earlier and an unauthenticated caller could
  // enumerate which provider this instance is bound to and that it is down. The
  // DECISION is unchanged by the move (it reads no request input), so an
  // authorized caller sees exactly what it saw before, and everyone else gets
  // 401/403 first.
  //
  // `describeLlmRuntimeUnavailability()` makes the identical decision to the old
  // boolean guard (same scripted-provider seam, same order, same per-provider
  // resolution) and returns the error class's own wording, so the operator is
  // told WHICH provider to fix. The status stays 400; the `code` is the
  // machine-readable discriminant the chat client requires before it is willing
  // to surface a server-supplied reason at all.
  const runtimeUnavailable = await describeLlmRuntimeUnavailability();
  if (runtimeUnavailable) {
    return Response.json(
      { error: runtimeUnavailable, code: LLM_PROVIDER_UNAVAILABLE_CODE },
      { status: 400 },
    );
  }

  // Producer selection (cinatra#1823, epic #1037 P4.1). ABSENT `assistant` means that
  // the message names nobody: the assistant of the chat answers (cinatra#7877), looked up
  // among those this person may use, and where it is gone the turn is refused. One that
  // answers through an outside service is not told here yet: Cinatra answers in its chat,
  // as in a chat of its own and where "cinatra" is named (`runChatTurn`). A selector
  // resolves the target assistant's OWN runtime config from its PERSISTED sidecar
  // via the `assistant_user_id` link (the generalized resolution ladder) and
  // drives the SAME extracted runtime — so WordPress/Drupal (or any registered
  // assistant) are reachable here under the SAME authorization policy as @cinatra
  // (the thread-binding authz above is unchanged). An unknown handle or an
  // unresolvable/corrupt config fails CLOSED (404) — never a Cinatra fallback for
  // a non-built-in principal.
  let runProducer: Parameters<typeof streamAgUiChatTurn>[0]["runProducer"];
  // The turn's PRODUCER, when the selector named one — recorded on the turn row
  // so a recovered turn keeps its attribution (cinatra#2823 round 3). Stays null
  // on the historical @cinatra binding, which names no assistant principal.
  let producerAssistantUserId: string | null = null;
  const named = parsed.data.assistant?.trim().toLowerCase();
  const caller = sessionSelectorCaller(userId, sessionOrgId, platformRole);
  const ownPackageOf = (stored: typeof thread) =>
    ownAssistantPackageOfChat({ thread: stored, place: container.assistantPackage, actor: { userId, orgId: sessionOrgId } });
  const ownPackage = named === undefined ? ownPackageOf(thread) : null;
  const own = ownPackage ? await findVisibleAssistantByPackage(ownPackage, caller) : null;
  const answersHere = own?.delivery === "host-runtime" ? own : null;
  // Gone for this person, or paused in this chat: nobody answers in its place.
  const away = answersHere ? listPausedParticipants(threadId).includes(answersHere.assistantUserId ?? "") : !own;
  if (ownPackage && away) {
    return Response.json({ error: "Assistant not found" }, { status: 404 });
  }
  if (named === CINATRA_SELECTOR || (named === undefined && !answersHere)) {
    runProducer = (send, signal, turnIdentity) =>
      runChatTurn({
        messages,
        actorContext,
        userId,
        platformRole,
        sessionOrgId,
        send,
        signal,
        // cinatra#2240 — keys this turn's durable skill-delivery record.
        turnIdentity,
        // cinatra#2815 S3: the DURABLE thread identifier, so assigned-skill
        // delivery resolves this conversation's frozen assignment scopes. Without
        // it the runtime mints a per-turn binding, delivery finds no thread behind
        // that id, and every turn of every thread falls back to the narrowest
        // answer, losing the layers somebody granted the conversation.
        sessionId: threadId,
        // cinatra#2932 — the bound-card claim; re-checked inside the runtime.
        ...(boundCardClaim ? { boundCard: boundCardClaim } : {}),
      });
  } else {
    const handle = answersHere?.handle ?? named ?? "";
    const assistantUserId =
      answersHere?.assistantUserId ?? (await resolveAssistantHandles([handle])).get(handle);
    if (!assistantUserId) {
      return Response.json({ error: "Assistant not found" }, { status: 404 });
    }
    // AC#3 audience closure (cinatra#1875 W2). The picker surfaces the caller's
    // audience-visible set (the W1 reader); the chosen handle is re-resolved
    // actor+audience-scoped HERE so a forged out-of-audience selection 404-hides
    // instead of dispatching. The built-in @cinatra is always visible (the reader
    // unions it); an installed assistant is gated by its audience grants.
    if (!answersHere && !(await isSelectedAssistantVisible(assistantUserId, caller))) {
      return Response.json({ error: "Assistant not found" }, { status: 404 });
    }
    const resolved = await resolveAssistantRuntimeConfigByPrincipal({ assistantUserId, handle });
    if (!resolved.ok) {
      return Response.json({ error: "Assistant not found" }, { status: 404 });
    }
    producerAssistantUserId = assistantUserId;
    const runtimeConfig = resolved.runtimeConfig;
    runProducer = (send, signal, turnIdentity) =>
      runAssistantTurn(runtimeConfig, {
        messages,
        actorContext,
        userId,
        platformRole,
        sessionOrgId,
        send,
        signal,
        // cinatra#2240 — keys this turn's durable skill-delivery record.
        turnIdentity,
        // cinatra#2815 S3: the DURABLE thread identifier, so assigned-skill
        // delivery resolves this conversation's frozen assignment scopes. Without
        // it the runtime mints a per-turn binding, delivery finds no thread behind
        // that id, and every turn of every thread falls back to the narrowest
        // answer, losing the layers somebody granted the conversation.
        sessionId: threadId,
        // cinatra#2932 — the bound-card claim, as for @cinatra: a typed answer reaches
        // the waiting card whichever assistant answers it (cinatra#7877).
        ...(boundCardClaim ? { boundCard: boundCardClaim } : {}),
      });
  }

  // Another request gave the chat its home meanwhile, and that one has another assistant.
  // Nothing is awaited between this and the first write of the turn.
  if (named === undefined && !thread?.assistantPackage && ownPackageOf(getAssistantThread(threadId)) !== ownPackage) {
    return Response.json({ error: "Assistant not found" }, { status: 404 });
  }

  return streamAgUiChatTurn({
    request,
    threadId,
    // cinatra#2815 S3: the scopes a NEW conversation freezes, taken from the
    // actor this route already verified.
    scopeActor: actorContext,
    mirrorOrgId: authz.mirrorOrgId,
    needsStructuredRow: authz.needsStructuredRow,
    userId,
    isAdmin,
    runProducer,
    producerAssistantUserId,
    // The thread's HOME (cinatra#2650) — server-resolved above, never the
    // producer selected just below it.
    container,
  });
}
