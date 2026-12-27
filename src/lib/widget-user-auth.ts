import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  readConnectorConfigFromDatabase,
} from "@/lib/database";
import {
  getActiveConnectSiteById,
  type ConnectSiteRow,
} from "@/lib/connect-sites-store";
import { isValidCodeChallenge, verifyPkceS256 } from "@/lib/connect-provisioning";
import { resolveHandshakeSiteBinding } from "@/lib/embed/frame-ancestors.server";
import {
  validateConnectServerCredential,
  originMatchesSiteUrl,
  type ValidatedConnectCredential,
} from "@/lib/widget-stream-auth";
import { normalizeOriginStrict } from "@/lib/widget-token-broker";
import {
  formatGrantedScopesRecord,
  grantedExtensionScopesFromScopeColumn,
  grantedScopesRecordBindsCurrentConsent,
  isKnownWidgetExtensionScope,
  mintWidgetTokenAudience,
  mintWidgetTokenScope,
  tokenAudienceAdmits,
  tokenSetHas,
  WIDGET_SIGNIN_SCREEN_UNCLASSIFIED,
  widgetUserBaseScope,
  type WidgetExtensionScope,
  type WidgetScreenRecord,
} from "@/lib/widget-lifecycle-scope";
import {
  getPostgresConnectionString,
  postgresSchema,
} from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import {
  runPostgresQueriesSync,
  quotePostgresIdentifier,
} from "@/lib/postgres-sync";
import { WIDGET_BROKER_ROUTE_PATH } from "@/lib/widget-broker-route";
import {
  normalizeWidgetAuthSessionId,
  readWidgetAuthSessionLiveness,
  widgetAuthSessionIsLive,
  widgetMembershipIsLive,
  WIDGET_AUTH_SESSION_COLUMN,
} from "@/lib/widget-session-binding";

// ---------------------------------------------------------------------------
// cinatra#407 — hosted /widget-auth PKCE login + user-scoped widget token.
//
// This module is the SERVER-SIDE engine for the per-user widget login (Plan B,
// CHILD 2 of EPIC #406). It owns the three short-lived artifacts of the hosted
// authorization-code + PKCE flow and the OPAQUE user-scoped token they yield:
//
//   1. AUTH TRANSACTION (widget_auth_transactions) — created by the
//      site-token-authenticated POST /api/widget-auth/init. The CMS BACKEND
//      (holding the per-site `cnx_` credential) calls init; init PINS the
//      server-verified context {siteId, siteOrigin, client, agentSlug,
//      instanceId, codeChallenge, state} so the hosted page can never be driven
//      by a query string alone. The widget's PKCE code_challenge + a single-use
//      `state` are carried in (standard PKCE: the verifier stays widget-side).
//
//   2. AUTH CODE (widget_auth_codes) — issued by the hosted /widget-auth page
//      after the logged-in user (a verified MEMBER of the active organization)
//      explicitly consents. It carries the FULL user binding {userId, orgId,
//      siteOrigin, agentSlug, instanceId, client, codeChallenge}. The plaintext
//      code is postMessage'd to ONLY the verified opener origin.
//
//   3. USER TOKEN (widget_user_tokens) — minted by the site-token-authenticated
//      POST /api/widget-auth/token when the CMS BACKEND redeems the code (PKCE
//      verifier + the same `cnx_` whose site the code is bound to). It is
//      an OPAQUE `cwu_` bearer bound to {userId, orgId, siteOrigin, agentSlug,
//      instanceId, aud, scope, exp, jti, siteId}. NO refresh token. The
//      frame-owned flow RENEWS the bearer it holds (cinatra#4217,
//      renewUserWidgetToken below) up to a maximum session lifetime; after that,
//      or on any refusal, the widget re-runs the login flow.
//
// DESIGN — OPAQUE server-side-tracked artifacts (NOT JWTs), mirroring the
// site-scoped widget-token-broker.ts: single-issuer/single-verifier, instant
// revocation (row delete / site-revoke re-check), intrinsic jti/replay handling,
// hash-at-rest (only sha256(secret) is stored → a DB/log leak never yields a
// live credential), live consume-time binding re-checks. The plaintext code /
// token strings are the lookup SECRETS; the DB primary key is sha256(secret).
//
// SECURITY BOUNDARIES this module enforces (acceptance for #407):
//   • A code minted for site A cannot be redeemed via site B's `cnx_`: redeem
//     cross-checks the code's {siteId, siteOrigin, client} against the
//     site resolved from the presented `cnx_`.
//   • The write-target instanceId is SERVER-DERIVED from the verified origin at
//     init (strict canonical resolver; zero/multiple matches → deny). The
//     widget's claimed instanceId may only DISAMBIGUATE, never select another.
//   • The user token re-checks {agent, aud, scope, origin, site-still-active}
//     live at verify time (consumeUserWidgetToken — called by CHILD 3 stream).
//
// What this module does NOT do (separate issues): it does not wire the stream
// route's dual-token validation (CHILD 3) nor enforce per-user connector rights
// at the MCP handler (CHILD 4). It ships the mint + verify surface those issues
// consume, plus the hosted page + the two server-to-server routes.
// ---------------------------------------------------------------------------

// TTLs. The transaction + code are single-leg, short-lived (mirrors the connect
// AUTH_CODE_TTL_MS of 120s). The user token is the browser-held bearer: short
// (15m), no refresh token. cinatra#4217: the frame holding it may RENEW it — a
// successor with a fresh 15m life is written, and the presented bearer keeps at
// most USER_TOKEN_RENEW_GRACE_SECONDS for requests already sent with it — but
// never past USER_TOKEN_MAX_SESSION_SECONDS after the original sign-in; after
// that the person signs in again.
const TRANSACTION_TTL_SECONDS = 600; // 10 min — covers the interactive login
const CODE_TTL_SECONDS = 120; // 2 min — code→token redeem window
const USER_TOKEN_TTL_SECONDS = 15 * 60; // 15 min — browser-held bearer
const USER_TOKEN_MAX_SESSION_SECONDS = 8 * 60 * 60; // 8 h — one working day per sign-in
const USER_TOKEN_RENEW_GRACE_SECONDS = 30; // a renewed bearer's last half-minute

const USER_TOKEN_PREFIX = "cwu_";
const TOKEN_RANDOM_BYTES = 32;

const TXN_TABLE = "widget_auth_transactions";
const CODE_TABLE = "widget_auth_codes";
const USER_TOKEN_TABLE = "widget_user_tokens";

// ---------------------------------------------------------------------------
// Hash helpers — inputs are ALWAYS high-entropy (32-byte random codes/tokens
// or a 43-char base64url PKCE challenge), never a low-entropy human secret, so
// a fast SHA-256 is correct (a slow KDF would be wrong here).
// ---------------------------------------------------------------------------

/** sha256 → base64url. Used for the code hash (matches connect's code hashing). */
function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

/** sha256 → lowercase hex. Used for the user-token hash + txn-id key. */
function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function qTable(table: string): string {
  return `${quotePostgresIdentifier(postgresSchema)}.${quotePostgresIdentifier(table)}`;
}

// S5 (cinatra#1221) AUDIENCE RE-SCOPE — see widget-token-broker.ts. The `cwu_`
// per-user token's audience is the UNIFIED assistant chat route; it stays
// AGENT-BOUND via its `agent_slug` column + `scope` (`<agentSlug>.user`), only
// the `aud` moves so `/api/assistants/chat` consumes it. The mint site is
// unchanged; a legacy-route consume now fails `aud_mismatch` (designed cutover).
//
// cinatra#2574 (epic #2564 S8a) — `scope` and `aud` are now SETS (see
// widget-lifecycle-scope.ts). The chat route stays in every token's audience and
// the base `<agentSlug>.user` stays in every token's scope, so a token minted
// before this slice is byte-compatible at the chat route; a lifecycle grant is
// an ADDITIONAL member of both sets, present only when the user consented to it.
// The MINT of both sets now lives in the vocabulary module (mintWidgetTokenScope
// / mintWidgetTokenAudience) so a grant and the surface it unlocks have exactly
// one definition between them — which is why the old per-agent `streamRoutePath`
// helper is gone: it computed the audience a second time, and a second
// computation is how the two would eventually disagree.
function userTokenScope(agentSlug: string): string | null {
  return widgetUserBaseScope(agentSlug);
}

// ---------------------------------------------------------------------------
// Strict canonical instance resolver (codex convergence: do NOT reuse
// resolveContentEditorIdentityForInstance — that resolver intentionally falls
// back to a single-tenant identity, which is the wrong posture here). For
// #407's transaction binding the instanceId must be UNAMBIGUOUSLY derived from
// the verified origin; zero or multiple origin-matched rows → DENY.
//
// `instancesConfigKey` is the connector_config key holding `instances[]`
// (the agent's client: "wordpress" | "drupal"). A claimed `instanceId` may
// only DISAMBIGUATE among origin-matched rows, never select a different row.
//
// cinatra#3715 — THE HANDSHAKE'S IDENTITY, OPT-IN. A site connected through the
// handshake holds THIS APPLICATION'S OWN instance identity, not a connector
// instance id, and the frame gate already accepts it (cinatra#3328). A sign-in
// caller that names `connectSiteFallbackClient` (the client from the CLOSED host
// table) asks the gate's ONE handshake rule when the connector road has no
// answer: the claimed id must be that identity, the connector must hold no row
// for it, the client must have exactly one active site origin, and that origin
// must be the verified origin here. The pinned value is the identity as the
// SERVER read it. A caller that omits the field keeps the connector-only answer.
// ---------------------------------------------------------------------------

type StoredInstanceRow = { id?: unknown; siteUrl?: unknown };

export function resolveCanonicalInstanceForOrigin(input: {
  instancesConfigKey: string;
  origin: string;
  claimedInstanceId?: string | null;
  connectSiteFallbackClient?: string | null;
}): string | null {
  const fromConnector = resolveConnectorInstanceForOrigin(input);
  if (fromConnector) return fromConnector;

  const connectClient = String(input.connectSiteFallbackClient ?? "").trim();
  if (!connectClient) return null;
  const instancesConfigKey = String(input.instancesConfigKey ?? "").trim();
  const origin = normalizeOriginStrict(input.origin);
  const claimed =
    typeof input.claimedInstanceId === "string" ? input.claimedInstanceId.trim() : "";
  // The handshake road never picks an identity on its own: it only confirms one
  // that was presented, and only for the origin verified here.
  if (!instancesConfigKey || !origin || !claimed) return null;
  const handshake = resolveHandshakeSiteBinding({
    instancesConfigKey,
    connectClient,
    instanceId: claimed,
  });
  if (!handshake || normalizeOriginStrict(handshake.origin) !== origin) return null;
  return handshake.instanceId;
}

function resolveConnectorInstanceForOrigin(input: {
  instancesConfigKey: string;
  origin: string;
  claimedInstanceId?: string | null;
}): string | null {
  const instancesConfigKey = String(input.instancesConfigKey ?? "").trim();
  const origin = normalizeOriginStrict(input.origin);
  if (!instancesConfigKey || !origin) return null;

  const config = readConnectorConfigFromDatabase<{ instances?: unknown }>(
    instancesConfigKey,
    { instances: [] },
  );
  const instances: StoredInstanceRow[] = Array.isArray(config?.instances)
    ? (config.instances.filter((r) => r && typeof r === "object") as StoredInstanceRow[])
    : [];

  const originMatches = instances.filter(
    (r) =>
      typeof r.id === "string" &&
      r.id.trim().length > 0 &&
      originMatchesSiteUrl(origin, typeof r.siteUrl === "string" ? r.siteUrl : ""),
  );

  // Zero origin-matched rows → no binding → deny.
  if (originMatches.length === 0) return null;

  const claimed =
    typeof input.claimedInstanceId === "string" ? input.claimedInstanceId.trim() : "";
  if (claimed) {
    // The claim may only disambiguate AMONG origin-matched rows. A claim that
    // names a row outside the origin set is a forged target → deny (do NOT
    // silently fall back to an unambiguous origin row, since with a claim
    // present the intent is specific and a mismatch is suspicious).
    const exact = originMatches.find(
      (r) => typeof r.id === "string" && r.id.trim() === claimed,
    );
    return exact && typeof exact.id === "string" ? exact.id.trim() : null;
  }

  // No claim → require exactly one origin-matched row (multiple → ambiguous →
  // deny; the transaction must pin ONE canonical instance).
  if (originMatches.length !== 1) return null;
  const only = originMatches[0];
  return typeof only.id === "string" ? only.id.trim() : null;
}

// ---------------------------------------------------------------------------
// state validation
// ---------------------------------------------------------------------------

const STATE_RE = /^[A-Za-z0-9._~-]{8,256}$/;

/** Widget-supplied opaque `state` — base64url-ish, 8..256 chars. */
export function isValidState(value: unknown): value is string {
  return typeof value === "string" && STATE_RE.test(value);
}

// ---------------------------------------------------------------------------
// Site resolution from a presented cnx_ credential (server-to-server).
// Returns the verified, fully-bound site context (or null on any failure).
// ---------------------------------------------------------------------------

export type VerifiedSiteContext = {
  siteId: string;
  client: string;
  siteOrigin: string;
  /**
   * The `connect_sites` credential generation. Pinned into the minted user
   * token so a `cnx_` rotation (reconnect bumps this WITHOUT revoking the row)
   * invalidates outstanding `cwu_` tokens immediately — mirroring the
   * site-scoped broker's `token_key_fingerprint` re-check.
   */
  credentialVersion: number;
};

/**
 * Build the fully-bound, strictly-validated site context from a connect-site
 * binding. Shared by the consume-time live re-read (`ConnectSiteRow`) and the
 * mint-time single-read credential validation (`ValidatedConnectCredential`).
 * A site with no resolvable origin or a non-finite credential
 * generation cannot anchor a per-user authz transaction → null.
 */
function siteContextFromBinding(binding: {
  siteId: string;
  client: string;
  widgetOrigin: string;
  credentialVersion: number;
} | null): VerifiedSiteContext | null {
  if (!binding) return null;
  const siteOrigin = normalizeOriginStrict(binding.widgetOrigin);
  if (!siteOrigin) return null;
  const credentialVersion = Number(binding.credentialVersion);
  if (!Number.isFinite(credentialVersion)) return null;
  return { siteId: binding.siteId, client: binding.client, siteOrigin, credentialVersion };
}

function siteContextFromRow(row: ConnectSiteRow | null): VerifiedSiteContext | null {
  return siteContextFromBinding(row);
}

/**
 * Validate a presented `cnx_` site credential (server-to-server, paired to the
 * request Origin and the expected client) and resolve the fully-bound site
 * context. Returns null on any failure (unknown/revoked site, hash mismatch,
 * origin mismatch, client mismatch, or an incompletely-bound site row).
 *
 * ROTATION TOCTOU FIX (codex merge-time finding, #407): the context — and
 * crucially its `credentialVersion` — is derived from the SINGLE row that
 * `validateConnectServerCredential` constant-time hash-checked the presented
 * credential against. There is NO second `getActiveConnectSiteById` read here:
 * a concurrent `cnx_` rotation bumps `credential_version` WITHOUT revoking the
 * row, so a re-read could have handed an OLD (still-passing read #1) credential
 * the NEW version and pinned a stale-but-bumped generation into the minted
 * `cwu_`. Binding the version to the hash-checked credential closes that window;
 * the authoritative live re-check still runs at consume (`consumeUserWidgetToken`).
 */
export function resolveVerifiedSiteFromCredential(input: {
  credential: string;
  requestOrigin: string | null;
  expectedClient: string;
}): VerifiedSiteContext | null {
  const validated: ValidatedConnectCredential | null = validateConnectServerCredential({
    credential: input.credential,
    requestOrigin: input.requestOrigin,
    expectedClient: input.expectedClient,
    // enforcePairedOrigin defaults true — a blank/missing Origin rejects.
  });
  if (!validated) return null;
  // Single authoritative read: the version is the generation of the credential
  // that just authenticated, never a fresher row's.
  return siteContextFromBinding(validated);
}

// ---------------------------------------------------------------------------
// Schema sweep helpers
// ---------------------------------------------------------------------------

function sweepExpired(table: string): void {
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `DELETE FROM ${qTable(table)} WHERE expires_at < now()` }],
  });
}

// ---------------------------------------------------------------------------
// 1) AUTH TRANSACTION — created by the site-token-authenticated init route.
// ---------------------------------------------------------------------------

export type CreateTransactionInput = {
  site: VerifiedSiteContext;
  agentSlug: string;
  /** connector_config key for the agent's instances[] ("wordpress" | "drupal"). */
  instancesConfigKey: string;
  /** PKCE S256 code_challenge (widget-generated). */
  codeChallenge: string;
  /** Single-use opaque state (widget-generated). */
  state: string;
  /** Optional claimed instanceId — disambiguation only. */
  claimedInstanceId?: string | null;
};

export type CreateTransactionResult =
  | { ok: true; txnId: string; instanceId: string }
  | { ok: false; reason: TransactionRejectReason };

export type TransactionRejectReason =
  | "invalid_code_challenge"
  | "invalid_state"
  | "instance_unresolved";

/**
 * Pin the verified context to a new auth transaction. The verifier
 * (init route) has ALREADY validated the `cnx_` and resolved `site`. Here we
 * validate the PKCE challenge + state shape and SERVER-DERIVE the canonical
 * instanceId from the verified site origin (strict — zero/multiple → deny).
 */
export function createAuthTransaction(input: CreateTransactionInput): CreateTransactionResult {
  if (!isValidCodeChallenge(input.codeChallenge)) {
    return { ok: false, reason: "invalid_code_challenge" };
  }
  if (!isValidState(input.state)) {
    return { ok: false, reason: "invalid_state" };
  }

  const instanceId = resolveCanonicalInstanceForOrigin({
    instancesConfigKey: input.instancesConfigKey,
    origin: input.site.siteOrigin,
    claimedInstanceId: input.claimedInstanceId,
    // cinatra#3715 — the transaction accepts the handshake's identity under the
    // frame gate's own rule; the client is the one the CLOSED host table named.
    connectSiteFallbackClient: input.instancesConfigKey,
  });
  if (!instanceId) {
    return { ok: false, reason: "instance_unresolved" };
  }

  ensurePostgresSchema();
  const txnId = randomUUID();

  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      { text: `DELETE FROM ${qTable(TXN_TABLE)} WHERE expires_at < now()` },
      {
        text:
          `INSERT INTO ${qTable(TXN_TABLE)} (` +
          `txn_id, site_id, client, site_origin, agent_slug, instance_id, ` +
          `code_challenge, state, displayed_scopes, expires_at, created_at` +
          `) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(secs => $10), now())`,
        values: [
          txnId,
          input.site.siteId,
          input.site.client,
          input.site.siteOrigin,
          input.agentSlug,
          instanceId,
          input.codeChallenge,
          input.state,
          // cinatra#2631 — "nothing is known yet about what was displayed for
          // this transaction". NOT the no-screen sentinel: at creation the
          // server cannot know what will render, and stamping "no screen" here
          // would silently absorb a legacy signed-out page rendered by an older
          // node in between (rework round 3, finding 1). It fails CLOSED at the
          // grant, exactly like the pre-column NULL; the two knowable values are
          // written later, by whoever knows them.
          WIDGET_SIGNIN_SCREEN_UNCLASSIFIED,
          TRANSACTION_TTL_SECONDS,
        ],
      },
    ],
  });

  return { ok: true, txnId, instanceId };
}

export type LoadedTransaction = {
  txnId: string;
  siteId: string;
  client: string;
  siteOrigin: string;
  agentSlug: string;
  instanceId: string;
  codeChallenge: string;
  state: string;
  /**
   * What is KNOWN about what was displayed for this transaction: a real scope
   * set (a sign-in screen rendered and showed it), the NO-SCREEN sentinel (a
   * current node proved none rendered), the UNCLASSIFIED value (nothing is known
   * yet), or null (the transaction predates the column). Only the first two are
   * knowledge; the other two fail closed at the grant. cinatra#2631 — see
   * recordDisplayedScopesForTransaction.
   */
  displayedScopes: string | null;
  /**
   * WHOSE arrival the record above belongs to: the SHA-256 of the single-use
   * nonce the current node minted when it wrote that record, handed to that one
   * browser and to nothing else (cinatra#2631, rework round 7, finding 1). Null
   * on a transaction whose record predates this mechanism — which fails closed
   * at the grant exactly like the unclassified value.
   */
  screenNonceHash: string | null;
};

/**
 * Load an UNCONSUMED, UNEXPIRED transaction by id. Returns null if missing,
 * expired, or already consumed. Read-only (the hosted page calls this to
 * render the login context; consumption happens at code issuance).
 */
export function loadActiveTransaction(txnId: string): LoadedTransaction | null {
  if (!txnId || typeof txnId !== "string") return null;
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text:
          `SELECT txn_id, site_id, client, site_origin, agent_slug, instance_id, ` +
          `code_challenge, state, displayed_scopes, screen_nonce_hash ` +
          `FROM ${qTable(TXN_TABLE)} ` +
          `WHERE txn_id = $1 AND consumed_at IS NULL AND expires_at > now() LIMIT 1`,
        values: [txnId],
      },
    ],
  });
  sweepExpired(TXN_TABLE);
  const row = result?.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    txnId: String(row.txn_id ?? ""),
    siteId: String(row.site_id ?? ""),
    client: String(row.client ?? ""),
    siteOrigin: String(row.site_origin ?? ""),
    agentSlug: String(row.agent_slug ?? ""),
    instanceId: String(row.instance_id ?? ""),
    codeChallenge: String(row.code_challenge ?? ""),
    state: String(row.state ?? ""),
    displayedScopes:
      typeof row.displayed_scopes === "string" ? row.displayed_scopes : null,
    screenNonceHash:
      typeof row.screen_nonce_hash === "string" ? row.screen_nonce_hash : null,
  };
}

/**
 * Record, ON THE TRANSACTION, what is KNOWN about what was displayed for it —
 * the one authenticated statement about what this person was shown.
 *
 * TWO WRITERS, BOTH SERVER-SIDE, and the value distinguishes them:
 *   • the hosted sign-in screen writes the scope set it is about to DISPLAY;
 *   • a node that PROVED no screen rendered writes WIDGET_NO_SIGNIN_SCREEN (the
 *     observed session already existed when the transaction was created).
 * Everything else the grant may find — the UNCLASSIFIED value this column is
 * created with, or the pre-column NULL — is the absence of knowledge and fails
 * closed there (cinatra#2631, rework round 3, finding 1).
 *
 * AND IT RECORDS WHOSE ARRIVAL IT IS (rework round 7, finding 1). What was
 * displayed is not a property of the TRANSACTION but of the one arrival the
 * screen rendered for: two people can be walked through the same unconsumed
 * transaction during a rolling deploy, and the second one must not redeem the
 * first one's record. So the hash of a single-use nonce is written in THE SAME
 * STATEMENT as the record, and the plaintext goes to that browser alone (the
 * sign-in redirect URL). The two columns are therefore one fact: a record can
 * never exist without the arrival it belongs to, and the write-once guard names
 * both, so a record left by a node that predates this mechanism can never have a
 * nonce attached to it afterwards by somebody who did not display it.
 *
 * cinatra#2631 (codex rework round 1, finding 1). Carrying the displayed set
 * through the sign-in redirect in the URL was not enough: a party that controls
 * the popup's URL can STRIP the marker, and an absent marker used to be
 * admitted. Stripping therefore turned a mismatch back into the admitted case.
 * The server writes it here instead, where nothing in the browser can remove it,
 * and the action reads it off the row and nowhere else.
 *
 * FIRST WRITE WINS: the UPDATE may only replace the UNCLASSIFIED value, so
 * whichever writer knows something first is the record. A transaction is
 * single-use and short-lived, so the first sign-in screen rendered for it is the
 * one the person read; a later render by a build whose granted set differs does
 * not overwrite that, and a no-screen claim can never overwrite a screen that
 * really rendered.
 *
 * RETURNS THE AUTHORITATIVE STORED RECORD, not the values offered (codex rework
 * round 2, finding 1). A caller that assumed its own write had landed could
 * render one list of sentences while a different one stood recorded — the
 * mismatch the whole mechanism exists to prevent, reintroduced by optimism. The
 * caller compares BOTH halves and refuses to render when either differs: a
 * stored set that is not the one it offered means somebody else's screen, and a
 * stored nonce hash that is not the one it offered means somebody else's
 * arrival. Null means the transaction is no longer there to record anything
 * against, or the caller offered no usable arrival.
 *
 * Idempotent and NON-CONSUMING: re-rendering the sign-in screen writes nothing
 * new, and this never touches consumed_at. It is safe on a page render for
 * exactly that reason — unlike issuing a code, which is why THAT stays a POST.
 */
export function recordDisplayedScopesForTransaction(
  txnId: string,
  displayedScopes: string,
  screenNonceHash: string,
): WidgetScreenRecord | null {
  if (!txnId || typeof txnId !== "string" || typeof displayedScopes !== "string") {
    return null;
  }
  // A record with no arrival attached is one anybody could redeem, so a caller
  // that cannot name its own arrival writes nothing at all rather than a record
  // that is weaker than the one this function promises.
  if (!/^[a-f0-9]{64}$/.test(String(screenNonceHash ?? ""))) return null;
  ensurePostgresSchema();
  const [, read] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      {
        text:
          `UPDATE ${qTable(TXN_TABLE)} SET displayed_scopes = $2, screen_nonce_hash = $4 ` +
          `WHERE txn_id = $1 AND consumed_at IS NULL AND expires_at > now() ` +
          `AND displayed_scopes = $3 AND screen_nonce_hash IS NULL`,
        values: [txnId, displayedScopes, WIDGET_SIGNIN_SCREEN_UNCLASSIFIED, screenNonceHash],
      },
      {
        text:
          `SELECT displayed_scopes, screen_nonce_hash FROM ${qTable(TXN_TABLE)} ` +
          `WHERE txn_id = $1 AND consumed_at IS NULL AND expires_at > now() LIMIT 1`,
        values: [txnId],
      },
    ],
  });
  const row = read?.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    displayedScopes:
      typeof row.displayed_scopes === "string" ? row.displayed_scopes : null,
    screenNonceHash:
      typeof row.screen_nonce_hash === "string" ? row.screen_nonce_hash : null,
  };
}

/**
 * A fresh single-use screen nonce — 32 bytes of CSPRNG entropy, hex. It is the
 * one thing in this flow that lives only in the browser it was minted for: the
 * database keeps its {@link widgetScreenNonceHash} and never the value, exactly
 * as it keeps the authorization code and the `cwu_` token.
 */
export function mintWidgetScreenNonce(): string {
  return randomBytes(32).toString("hex");
}

/**
 * The stored form of a screen nonce. Plain SHA-256, unsalted and unstretched by
 * design and for the same reason the code/token hashes are: the input is 256
 * bits of server-minted entropy, so there is no dictionary to attack and nothing
 * a salt would defend. Empty for anything unusable, which every consumer reads
 * as "no proof".
 *
 * NOT NORMALIZED, deliberately. A presented value is accepted only if it is
 * EXACTLY what was minted — no trimming, no case folding. Normalizing a bearer
 * secret widens the set of strings that redeem it for no benefit; this one is
 * either presented as issued or it is not presented at all.
 */
export function widgetScreenNonceHash(nonce: unknown): string {
  const value = typeof nonce === "string" ? nonce : "";
  if (!/^[a-f0-9]{64}$/.test(value)) return "";
  return createHash("sha256").update(value).digest("hex");
}

/**
 * A stable, non-reversible name for ONE session row, for the no-screen token to
 * carry (cinatra#2631, rework round 5, finding 1). The token says "no screen
 * rendered for THIS arrival", so it has to name the arrival; it is hashed for
 * the same reason every other identifier this module persists is — the row is
 * read by more eyes than the flow that wrote it, and a session id is nobody
 * else's business. Empty for anything unusable, which every consumer reads as
 * "no token": a caller that cannot identify its session may not write one.
 */
export function widgetSessionFingerprint(sessionId: unknown): string {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!id) return "";
  return createHash("sha256").update(id).digest("hex").slice(0, 32);
}

/**
 * Better Auth's session table, and the app-owned column that records when the
 * DATABASE inserted each row. Same database, `public` schema — the same place
 * `teamMemberRoleColumnExists()` probes (src/lib/better-auth-db.ts). The column
 * is provisioned by the schema SSOT at every boot (src/lib/drizzle-store.ts).
 */
const AUTH_SESSION_TABLE = `"public"."session"`;
const AUTH_SESSION_DB_CREATED_AT = "cinatra_db_created_at";

/**
 * Was the SESSION row already in the database when the TRANSACTION row was
 * inserted? THE PROOF behind a no-screen token (cinatra#2631).
 *
 * WHY THIS QUESTION. The hosted flow renders a sign-in screen only when there is
 * no session, and signing in through one MINTS the session it lands with. So a
 * session that predates the transaction is one no screen of this flow produced —
 * which means no screen rendered for this transaction, including a legacy screen
 * on an older node that would have recorded nothing. A session that came AFTER
 * means a screen did render somewhere, and the transaction's own record is then
 * the only thing that may speak for it.
 *
 * ONE CLOCK, AND IT IS THE DATABASE'S (codex rework round 4, finding 1). Both
 * sides are stamped by Postgres DEFAULTs at INSERT: the transaction's
 * `created_at`, and the session's `cinatra_db_created_at`. Better Auth's own
 * `createdAt` is deliberately NOT used — it is written by whichever NODE minted
 * the session, with that node's own clock, and the node whose clock matters most
 * here is precisely the one we do not control: an OLD one still serving the
 * legacy sign-in screen. If its clock lagged the database by longer than the
 * sign-in takes, a session minted AFTER that screen would read as older than the
 * transaction and the sentinel would be written over a screen that really
 * rendered. A database default cannot lag: an old node inserts the row without
 * naming the column, and Postgres fills it.
 *
 * INSERT-TIME, AND IT STAYS THAT WAY (round 6). Better Auth UPDATEs a session
 * row on its `updateAge` refresh and on an org switch. Neither touches this
 * column — which is exactly why it is a column and not the row's `xmin`, whose
 * whole value a single refresh replaces. Reading a refreshed row's write id
 * would have failed the ORDINARY already-signed-in path, once per person per
 * day, for a session that genuinely predated everything.
 *
 * THE DATABASE DOES THE COMPARING, in one statement, so the two reads cannot
 * disagree and nothing is re-derived in JS. FAILS CLOSED, ALWAYS: a missing
 * session row, a missing transaction, a NULL either side, or any error at all
 * (a deployment whose auth tables are not in `public` would raise one) proves
 * nothing — and "proves nothing" must never write a value that grants.
 */
export function sessionRowPredatesTransaction(
  sessionId: string,
  txnId: string,
): boolean {
  if (!sessionId || typeof sessionId !== "string") return false;
  if (!txnId || typeof txnId !== "string") return false;
  ensurePostgresSchema();
  let result;
  try {
    [result] = runPostgresQueriesSync({
      connectionString: getPostgresConnectionString(),
      queries: [
        {
          text:
            `SELECT (` +
            `(SELECT ${quotePostgresIdentifier(AUTH_SESSION_DB_CREATED_AT)} ` +
            `FROM ${AUTH_SESSION_TABLE} WHERE id = $1) ` +
            `< ` +
            `(SELECT created_at FROM ${qTable(TXN_TABLE)} WHERE txn_id = $2)` +
            `) AS session_predates`,
          values: [sessionId, txnId],
        },
      ],
    });
  } catch {
    return false;
  }
  const row = result?.rows?.[0] as Record<string, unknown> | undefined;
  return row?.session_predates === true;
}

// ---------------------------------------------------------------------------
// 2) AUTH CODE — issued by the hosted page once the sign-in has authorized it.
// ---------------------------------------------------------------------------

export type IssueCodeResult =
  | { ok: true; code: string; state: string; siteOrigin: string }
  | { ok: false; reason: "txn_not_found" | "no_auth_session" | "not_org_member" };

/**
 * Atomically CONSUME the transaction (single-use) and issue a user auth code
 * bound to the now-known userId + the transaction's verified context. The
 * caller MUST have already verified there is a session and that the user is a
 * member of the active organization. Only the sha256 hash of the code is stored; the
 * plaintext is returned once (to be postMessage'd to the opener origin).
 *
 * The transaction consume is the single-use gate: a second concurrent issue for
 * the same transaction finds consumed_at already set → txn_not_found.
 *
 * cinatra#2574 — `grantedScopes` records WHAT THE SIGN-IN GRANTED on the code
 * itself, so the grant travels with the authorization rather than being
 * re-decided at redeem time. Unknown entries are dropped here (a code can only
 * ever carry a scope this build understands), and the column is nullable: a code
 * issued before this slice carries none, which is how an older authorization
 * fails closed on every lifecycle read (AC-1).
 *
 * cinatra#2684 — `authSessionId` NAMES THE SIGN-IN, and it is REQUIRED. The
 * authorization is the one act in this flow that a person performs while signed
 * in, so it is the only place the parent session is knowable; from here it is
 * carried, never re-derived. A caller that cannot name its session issues
 * nothing rather than an authorization no revocation could ever reach — the same
 * posture the transaction's own screen record takes, and the reason the column
 * can be trusted at every later read.
 */
export function issueUserAuthCode(input: {
  orgId: string;
  txnId: string;
  userId: string;
  /** The Better Auth session id of the sign-in that authorized this code. */
  authSessionId: string;
  grantedScopes?: readonly WidgetExtensionScope[];
}): IssueCodeResult {
  const orgId = input.orgId;
  if (!orgId?.trim()) return { ok: false, reason: "not_org_member" };
  const authSessionId = normalizeWidgetAuthSessionId(input.authSessionId);
  // Refuse BEFORE consuming the transaction: an unnameable session must not
  // also burn the single-use transaction the person would need to try again.
  if (!authSessionId) return { ok: false, reason: "no_auth_session" };
  ensurePostgresSchema();

  // Atomic single-use consume of the transaction → returns its bound context.
  const [consumed] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text:
          `UPDATE ${qTable(TXN_TABLE)} SET consumed_at = now() ` +
          `WHERE txn_id = $1 AND consumed_at IS NULL AND expires_at > now() ` +
          `RETURNING site_id, client, site_origin, agent_slug, instance_id, ` +
          `code_challenge, state`,
        values: [input.txnId],
      },
    ],
  });
  const txn = consumed?.rows?.[0] as Record<string, unknown> | undefined;
  if (!txn) return { ok: false, reason: "txn_not_found" };

  const code = randomBytes(TOKEN_RANDOM_BYTES).toString("base64url");
  const codeHash = sha256Base64Url(code);
  const siteOrigin = String(txn.site_origin ?? "");
  const state = String(txn.state ?? "");

  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      { text: `DELETE FROM ${qTable(CODE_TABLE)} WHERE expires_at < now()` },
      {
        text:
          `INSERT INTO ${qTable(CODE_TABLE)} (` +
          `code_hash, user_id, site_id, client, org_id, site_origin, agent_slug, ` +
          `instance_id, code_challenge, granted_scopes, ` +
          `${WIDGET_AUTH_SESSION_COLUMN}, expires_at, created_at` +
          `) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(secs => $12), now())`,
        values: [
          codeHash,
          input.userId,
          String(txn.site_id ?? ""),
          String(txn.client ?? ""),
          orgId,
          siteOrigin,
          String(txn.agent_slug ?? ""),
          String(txn.instance_id ?? ""),
          String(txn.code_challenge ?? ""),
          // cinatra#4150 -- with the consent member for this set, so a later build can tell what was consented to.
          formatGrantedScopesRecord(input.grantedScopes),
          authSessionId,
          CODE_TTL_SECONDS,
        ],
      },
    ],
  });

  return { ok: true, code, state, siteOrigin };
}

// ---------------------------------------------------------------------------
// 3) USER TOKEN — minted when the CMS backend redeems the code (server-to-server).
// ---------------------------------------------------------------------------

export type RedeemUserTokenResult =
  | {
      ok: true;
      token: string;
      orgId: string;
      tokenType: "Bearer";
      expiresIn: number;
      /** cinatra#4217 — the seconds to the new session's cap. The token row's
       *  created_at is the same now() its expiry counts from, so this is the
       *  whole maximum session lifetime. */
      sessionExpiresIn: number;
      scope: string;
    }
  | { ok: false; reason: RedeemRejectReason };

export type RedeemRejectReason =
  | "invalid_grant" // generic — covers not-found/expired/replayed/bad-verifier/site-mismatch
  | "site_mismatch";

/**
 * Redeem an auth code for an opaque short-lived user token. The caller (token
 * route) has ALREADY validated the presenting `cnx_` and resolved `site` from
 * it. Here we atomically consume the code (single-use), verify the PKCE
 * code_verifier against the stored challenge, and CROSS-CHECK that the code was
 * minted for the SAME site as the presenting credential (a code minted for site
 * A cannot be redeemed through site B's cnx_). Then mint + persist the token
 * (hash-at-rest) and return the plaintext once.
 *
 * Generic `invalid_grant` on every failure — no oracle leaks which check failed.
 */
export function redeemUserAuthCode(input: {
  code: string;
  codeVerifier: string;
  site: VerifiedSiteContext;
  issuerBaseUrl: string;
}): RedeemUserTokenResult {
  if (!input.code || typeof input.code !== "string") {
    return { ok: false, reason: "invalid_grant" };
  }
  ensurePostgresSchema();
  const codeHash = sha256Base64Url(input.code);

  // Atomic single-use consume: DELETE...RETURNING so a replay finds nothing.
  const [consumed] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text:
          `DELETE FROM ${qTable(CODE_TABLE)} WHERE code_hash = $1 AND expires_at > now() ` +
          `RETURNING user_id, site_id, client, org_id, site_origin, agent_slug, ` +
          `instance_id, code_challenge, granted_scopes, ` +
          WIDGET_AUTH_SESSION_COLUMN,
        values: [codeHash],
      },
    ],
  });
  sweepExpired(CODE_TABLE);
  const row = consumed?.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return { ok: false, reason: "invalid_grant" };

  const storedChallenge = String(row.code_challenge ?? "");
  if (!verifyPkceS256(input.codeVerifier, storedChallenge)) {
    return { ok: false, reason: "invalid_grant" };
  }

  // Cross-site binding: the code's site MUST be the credential's site. This is
  // the "code minted for site A cannot be redeemed by site B" gate. We compare
  // siteId (primary) AND the bound origin/client (defense in depth).
  const codeSiteId = String(row.site_id ?? "");
  const codeOrgId = String(row.org_id ?? "");
  const codeOrigin = normalizeOriginStrict(String(row.site_origin ?? ""));
  const codeClient = String(row.client ?? "");
  if (
    codeSiteId !== input.site.siteId ||
    !codeOrgId.trim() ||
    codeOrigin !== input.site.siteOrigin ||
    codeClient !== input.site.client
  ) {
    return { ok: false, reason: "site_mismatch" };
  }

  const userId = String(row.user_id ?? "");
  const agentSlug = String(row.agent_slug ?? "");
  const instanceId = String(row.instance_id ?? "");
  if (!userId || !agentSlug) return { ok: false, reason: "invalid_grant" };

  // cinatra#2684 — THE PARENT SESSION MUST STILL BE SIGNED IN (AC-6). The code
  // is already consumed at this point, so a revocation that landed between the
  // sign-in and the CMS backend's redeem can only be caught here. A code with no
  // named session (one issued before this slice) cannot prove a parent and is
  // refused for the same reason. Generic `invalid_grant` like every other redeem
  // failure — the presenter learns nothing about which check said no.
  const authSessionId = normalizeWidgetAuthSessionId(row[WIDGET_AUTH_SESSION_COLUMN]);
  // Membership can also end between consent and redemption.
  if (
    !authSessionId ||
    !widgetAuthSessionIsLive(authSessionId) ||
    !widgetMembershipIsLive(codeOrgId, userId)
  ) {
    return { ok: false, reason: "invalid_grant" };
  }

  const rawToken = USER_TOKEN_PREFIX + randomBytes(TOKEN_RANDOM_BYTES).toString("base64url");
  const tokenHash = sha256Hex(rawToken);
  const jti = randomUUID();
  // cinatra#2574 — the token inherits EXACTLY the grant the consent recorded on
  // the code, re-narrowed to the scopes this build knows. The audience set is
  // DERIVED from that same grant (never stored independently), so a scope and
  // the surface it unlocks cannot drift apart. A code with no recorded grant —
  // every code issued before this slice — mints the pre-#2574 pair: the base
  // scope and the chat audience, and nothing else.
  const grantedScopes = grantedExtensionScopesFromScopeColumn(
    String(row.granted_scopes ?? ""),
  );
  // An agent slug that cannot be expressed as ONE scope-set member would encode
  // a scope column meaning something other than what it says (codex round 0,
  // finding 3), so the mint refuses instead — generically, like every other
  // redeem failure.
  // cinatra#4150 -- the grant must also bind the CONSENT this build would grant on it. A code an older node issued
  // records the same names over an older audience mapping and sentence; deriving the current audiences from it would
  // widen what its person consented to. Refused generically; the widget asks the person to sign in again.
  if (!grantedScopesRecordBindsCurrentConsent(row.granted_scopes)) {
    return { ok: false, reason: "invalid_grant" };
  }
  const scope = mintWidgetTokenScope(agentSlug, grantedScopes);
  if (!scope) return { ok: false, reason: "invalid_grant" };
  const aud = mintWidgetTokenAudience(grantedScopes);

  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    transaction: true,
    queries: [
      { text: `DELETE FROM ${qTable(USER_TOKEN_TABLE)} WHERE expires_at < now()` },
      {
        text:
          `INSERT INTO ${qTable(USER_TOKEN_TABLE)} (` +
          `token_hash, jti, user_id, site_id, client, org_id, site_origin, agent_slug, ` +
          `instance_id, credential_version, aud, iss, scope, ` +
          `${WIDGET_AUTH_SESSION_COLUMN}, expires_at, created_at` +
          `) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now() + make_interval(secs => $15), now())`,
        values: [
          tokenHash,
          jti,
          userId,
          input.site.siteId,
          codeClient,
          codeOrgId,
          input.site.siteOrigin,
          agentSlug,
          instanceId,
          // Pin the credential generation that authenticated this redeem; a later
          // `cnx_` rotation (reconnect) makes this token's version stale → dead at
          // consume even though the site row stays active with the same origin.
          input.site.credentialVersion,
          aud,
          input.issuerBaseUrl,
          scope,
          // The parent the code carried, copied forward unchanged. The token is
          // bound to the session that authorized it and to no other — which is
          // what makes revoking ONE session precise (cinatra#2684, AC-5).
          authSessionId,
          USER_TOKEN_TTL_SECONDS,
        ],
      },
    ],
  });

  return {
    ok: true,
    token: rawToken,
    tokenType: "Bearer",
    orgId: codeOrgId,
    expiresIn: USER_TOKEN_TTL_SECONDS,
    sessionExpiresIn: USER_TOKEN_MAX_SESSION_SECONDS,
    scope,
  };
}

// ---------------------------------------------------------------------------
// USER TOKEN VERIFY — consumed by CHILD 3 (stream dual-token validation).
// Multi-use within TTL. Re-checks every binding against the STORED row + live
// site state, mirroring consumeWidgetStreamToken. CORS plays no part.
// ---------------------------------------------------------------------------

export type UserTokenClaims = {
  userId: string;
  orgId: string;
  siteId: string;
  client: string;
  siteOrigin: string;
  agentSlug: string;
  instanceId: string;
  jti: string;
  /**
   * The extension scopes this token actually carries (cinatra#2574) — known
   * entries only, so a caller can audit what was consented to without re-parsing
   * the column. Empty for every token minted before the vocabulary existed.
   */
  grantedScopes: WidgetExtensionScope[];
};

export type ConsumeUserTokenResult =
  | { ok: true; claims: UserTokenClaims }
  | { ok: false; reason: ConsumeUserTokenReason };

export type ConsumeUserTokenReason =
  | "not_cwu_token"
  | "not_found"
  | "expired"
  | "agent_mismatch"
  | "aud_mismatch"
  | "scope_mismatch"
  | "origin_mismatch"
  | "session_revoked"
  | "site_revoked";

/**
 * Validate a presented opaque user widget token for the stream route. Returns
 * the bound user claims on success. Re-checks, against the STORED row and live
 * state: not-expired (DB clock), agent_slug, aud (route path), scope, the
 * request Origin == bound siteOrigin, that the PARENT BETTER AUTH SESSION is
 * still signed in (cinatra#2684 — sign-out, an admin revoke or session expiry
 * kills the token at this turn), and that the bound connect-site is STILL
 * ACTIVE with the SAME origin (instant revoke: revoking/rotating the site,
 * or its origin re-binding, kills the token immediately).
 *
 * cinatra#2574 — `aud` and `scope` are SETS and both are checked by exact
 * MEMBERSHIP, never by equality: the presented `routePath` must be in the
 * token's audience, the base `<agentSlug>.user` must be in its scope, and every
 * scope in `requiredScopes` must be in its scope too. This is the ONE place the
 * lifecycle grant is evaluated — a caller asks for the capability it needs and
 * the single verifier decides, so no surface can grow a second copy of the rule.
 * A token whose consent predates a required scope fails `scope_mismatch` here
 * (and, for the lifecycle audience, `aud_mismatch` before it).
 */
export function consumeUserWidgetToken(input: {
  token: string;
  agentSlug: string;
  routePath: string;
  requestOrigin: string | null;
  /** Extension scopes the CALLING surface requires. Default: none (chat turn). */
  requiredScopes?: readonly WidgetExtensionScope[];
}): ConsumeUserTokenResult {
  if (!input.token || !input.token.startsWith(USER_TOKEN_PREFIX)) {
    return { ok: false, reason: "not_cwu_token" };
  }
  ensurePostgresSchema();
  const tokenHash = sha256Hex(input.token);

  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text:
          `SELECT jti, user_id, site_id, client, org_id, site_origin, agent_slug, ` +
          `instance_id, credential_version, aud, scope, ` +
          `${WIDGET_AUTH_SESSION_COLUMN}, ` +
          `(expires_at > now()) AS not_expired ` +
          `FROM ${qTable(USER_TOKEN_TABLE)} WHERE token_hash = $1 LIMIT 1`,
        values: [tokenHash],
      },
    ],
  });
  sweepExpired(USER_TOKEN_TABLE);

  const row = result?.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return { ok: false, reason: "not_found" };

  if (row.not_expired !== true) {
    runPostgresQueriesSync({
      connectionString: getPostgresConnectionString(),
      queries: [
        { text: `DELETE FROM ${qTable(USER_TOKEN_TABLE)} WHERE token_hash = $1`, values: [tokenHash] },
      ],
    });
    return { ok: false, reason: "expired" };
  }

  if (String(row.agent_slug ?? "") !== input.agentSlug) {
    return { ok: false, reason: "agent_mismatch" };
  }
  // Audience. Not raw membership: the route must be in the stored set AND be a
  // route this build can justify from the token's own scopes (the chat route
  // always; anything else only via a KNOWN scope the token carries). A token
  // minted before #2574 holds the single chat route and parses as a one-element
  // set, so the chat branch is unchanged.
  if (!tokenAudienceAdmits(row.scope, row.aud, input.routePath)) {
    return { ok: false, reason: "aud_mismatch" };
  }
  // Scope: the agent-bound base scope ALWAYS. An unknown entry in the column is
  // inert — it neither grants anything nor invalidates the entries beside it.
  const baseScope = userTokenScope(input.agentSlug);
  if (!baseScope || !tokenSetHas(row.scope, baseScope)) {
    return { ok: false, reason: "scope_mismatch" };
  }
  // Required scopes. A capability the CALLER names must be one this build
  // actually defines — an unrecognized requirement is refused rather than
  // matched against a raw column, so a stale caller and a tampered row cannot
  // meet in the middle on a name neither side understands.
  for (const required of input.requiredScopes ?? []) {
    if (!isKnownWidgetExtensionScope(required) || !tokenSetHas(row.scope, required)) {
      return { ok: false, reason: "scope_mismatch" };
    }
  }

  const storedOrigin = normalizeOriginStrict(String(row.site_origin ?? ""));
  const requestOriginNorm = normalizeOriginStrict(input.requestOrigin);
  if (!requestOriginNorm || requestOriginNorm !== storedOrigin) {
    return { ok: false, reason: "origin_mismatch" };
  }

  // cinatra#2684 — LIVE PARENT-SESSION re-check. The token was minted out of one
  // Cinatra sign-in; when that session is gone (sign-out, an admin revoke, or
  // its own expiry) the token is gone with it, at this turn and not at the end
  // of its TTL. A row that names no session at all — one minted before this
  // slice — cannot prove a live parent and fails the same way.
  //
  // The dead row is DELETED here, exactly as the expired branch above deletes
  // its own: the deletion is keyed on this token's hash, so it can never touch a
  // row bound to another still-live session (AC-5). It is tidiness, not the
  // decision — the decision was made by the read.
  //
  // It sits immediately before the live SITE re-check because the two are the
  // same kind of check (live external state, one indexed read each) and the
  // jti-keyed capture probe mirrors them in this order.
  //
  // THE ROW IS DELETED ONLY WHEN THE ANSWER IS A FACT (codex round 0, finding
  // 4). A liveness read that could not reach the store answers `unknown`, and
  // `unknown` still REFUSES this turn — but it must not also destroy a token
  // that was very likely still good, because that turns a two-second database
  // hiccup into a forced re-login for everyone mid-conversation. Refuse on both;
  // reap only on `dead`. The delete is guarded for the same reason: a failure to
  // tidy up must not become a 500 on a path whose answer is already decided.
  const liveness = readWidgetAuthSessionLiveness(row[WIDGET_AUTH_SESSION_COLUMN]);
  if (liveness !== "live") {
    if (liveness === "dead") {
      try {
        runPostgresQueriesSync({
          connectionString: getPostgresConnectionString(),
          queries: [
            { text: `DELETE FROM ${qTable(USER_TOKEN_TABLE)} WHERE token_hash = $1`, values: [tokenHash] },
          ],
        });
      } catch {
        /* the refusal above is the decision; the sweep gets the row later */
      }
    }
    return { ok: false, reason: "session_revoked" };
  }

  // Live site re-check: the bound connect-site must still be active AND still
  // carry the SAME origin + credential GENERATION the token was minted
  // against. A revoked / rotated / re-bound site kills outstanding user tokens
  // immediately. The credential_version comparison is the rotation gate: a
  // reconnect bumps the version on the still-active row (same origin), so
  // without this check an outstanding `cwu_` would survive the rotation for its
  // full TTL — this mirrors the site-scoped broker's token_key_fingerprint
  // re-check (widget-token-broker.ts:384).
  const siteId = String(row.site_id ?? "");
  const siteRow = siteId ? getActiveConnectSiteById(siteId) : null;
  const liveCtx = siteContextFromRow(siteRow);
  const tokenCredentialVersion = Number(row.credential_version);
  if (
    !liveCtx ||
    !String(row.org_id ?? "").trim() ||
    liveCtx.siteOrigin !== storedOrigin ||
    liveCtx.client !== String(row.client ?? "") ||
    !Number.isFinite(tokenCredentialVersion) ||
    liveCtx.credentialVersion !== tokenCredentialVersion
  ) {
    return { ok: false, reason: "site_revoked" };
  }

  return {
    ok: true,
    claims: {
      userId: String(row.user_id ?? ""),
      orgId: String(row.org_id ?? ""),
      siteId,
      client: String(row.client ?? ""),
      siteOrigin: storedOrigin,
      agentSlug: String(row.agent_slug ?? ""),
      instanceId: String(row.instance_id ?? ""),
      jti: String(row.jti ?? ""),
      grantedScopes: grantedExtensionScopesFromScopeColumn(row.scope),
    },
  };
}

// ---------------------------------------------------------------------------
// cinatra#4217 — USER TOKEN RENEWAL, for the frame-owned sign-in only.
//
// The frame that holds a `cwu_` presents it before it runs out and receives a
// successor. Three properties, each enforced in the DATABASE, not here:
//
//   • SINGLE CLAIM. ONE statement (a data-modifying CTE) deletes the presented
//     row, writes its successor, and writes the presented bearer back with at
//     most USER_TOKEN_RENEW_GRACE_SECONDS of life. Two renewals of the same
//     bearer cannot both succeed: the second waits on the row lock, finds the
//     row it read deleted, and claims nothing. The written-back row is never
//     renewable, because the claim demands more life than the grace window. It
//     NARROWS, and does not remove, the swap race: the frame builds its headers
//     when a request starts and a review decision has no retry, so a request
//     that left with the old bearer can still land only if the server verifies
//     it within the grace window after the renewal committed AND while the old
//     pair's transport token still lives (it may end first). One that reaches
//     the verifier later than either is refused as any expired bearer is,
//     although its bearer alone would have lived longer. The frame stays
//     signed in: a refused review decision shows the card's existing
//     "could not be recorded" text, and sending it again builds the request
//     with the renewed pair.
//   • SAME IDENTITY, SAME jti. Every column of the successor is copied from the
//     claimed row except its hash and expiry. The jti is kept on purpose: the
//     review island, the capture capability, the chat resume token, the MCP
//     actor token and the pending tool-call session are all sealed on it and
//     re-check it LIVE, so a fresh jti would kill each of them mid-flight at
//     every renewal. (The lent-action grants carry their own jti, not this
//     one.) Every renewal leaves the bearer it spent as one grace row of at
//     most the grace window, so a chain has its successor plus one grace row
//     for each of its renewals in the last USER_TOKEN_RENEW_GRACE_SECONDS, all
//     with identical claims; at most one of them, the successor, is renewable.
//     The two readers that select by jti and check expiry in code order by
//     expiry, so an expired predecessor that lingers is never the row they read.
//   • A HARD CAP. `created_at` is copied too, so it stays the time of the
//     original sign-in; the successor's expiry is the EARLIER of now + TTL and
//     created_at + USER_TOKEN_MAX_SESSION_SECONDS, and a chain already at its cap
//     is not claimed at all. A renewed session therefore ends no later than the
//     cap, however often the frame renews.
//
// Before the claim, the presented token passes the ONE verifier,
// consumeUserWidgetToken, against the chat audience every token carries and the
// SERVER-DERIVED site origin: expired, signed-out, revoked, rotated or foreign
// tokens are refused exactly as a chat turn refuses them, with the same reasons.
// The token must also belong to the site the frame's binding re-derived — a
// token minted for another site row is refused even when the origins agree.
// ---------------------------------------------------------------------------

export type RenewUserTokenReason =
  | ConsumeUserTokenReason
  /** The token is bound to a different site row than the frame's binding. */
  | "site_mismatch"
  | "not_org_member"
  /** Nothing was claimed: the chain reached its maximum lifetime, the token
   *  has no more than the grace window left, it was already renewed, or a
   *  concurrent renewal of the same bearer claimed it first. */
  | "not_renewable";

export type RenewUserTokenResult =
  | {
      ok: true;
      token: string;
      orgId: string;
      tokenType: "Bearer";
      expiresIn: number;
      /** cinatra#4217 — whole seconds left to the session cap, floored. */
      sessionExpiresIn: number;
      scope: string;
      /** The person the chain belongs to (the verified claim), for the audit
       *  line only. Never a token, a hash or a jti. */
      userId: string;
    }
  | { ok: false; reason: RenewUserTokenReason };

// cinatra#4217 — the renewal's ONE statement. $1 = the presented token's hash,
// $2 = the successor's hash, $3 = the maximum session lifetime, $4 = one token
// life, $5 = the grace window. Every column but the hash and the two times is
// copied from the claimed row. Kept as its own function so the real-database
// test runs this very text, two connections at once.
//
// THE STATEMENT READS clock_timestamp() AND NO now(). now() is the time the
// TRANSACTION began; READ COMMITTED takes the statement's snapshot later, and a
// transaction may begin long before its statement runs. Two guards depend on it:
//   • the LIFE guard. A second renewal of the same bearer whose transaction
//     began before the first one committed could SEE the first one's grace row
//     and still find it "more than the grace window" away from its own, earlier
//     now(): it would claim the grace row and fork the chain;
//   • the CAP guard. A transaction that began just before created_at + MAX and
//     ran its statement after it would still find the chain under its cap and
//     claim it, writing a successor whose cap is already past while expires_in,
//     reckoned from the stale now(), reads positive.
// clock_timestamp() is read while the statement runs, after the snapshot, so it
// is never earlier than a grace row the snapshot can see nor than the cap
// instant the statement acts at. The grace write, the successor's expiry and
// expires_in read the same clock, so every time the statement writes or
// advertises is reckoned from the instant it acts, not from a stale start.
//
// THE ADVERTISED LIVES ARE FLOORED (cinatra#4217 rebuild): `expires_in` (the
// successor's life) and `session_expires_in` (the time left to the session
// cap) are whole seconds rounded DOWN, so neither ever advertises more life
// than is left. The frame counts both from a clock reading taken before it
// sent the request, which keeps every renewal decision early, never late.
function renewClaimStatement(): string {
  const table = qTable(USER_TOKEN_TABLE);
  const copied =
    `jti, user_id, site_id, client, org_id, site_origin, agent_slug, instance_id, ` +
    `credential_version, aud, iss, scope, ${WIDGET_AUTH_SESSION_COLUMN}`;
  return (
    `WITH claimed AS (DELETE FROM ${table} WHERE token_hash = $1 ` +
    `AND expires_at > clock_timestamp() + make_interval(secs => $5) ` +
    `AND created_at + make_interval(secs => $3) > clock_timestamp() ` +
    `RETURNING ${copied}, expires_at, created_at), ` +
    `grace AS (INSERT INTO ${table} (token_hash, ${copied}, expires_at, created_at) ` +
    `SELECT $1, ${copied}, LEAST(expires_at, clock_timestamp() + make_interval(secs => $5)), created_at ` +
    `FROM claimed) ` +
    `INSERT INTO ${table} (token_hash, ${copied}, expires_at, created_at) ` +
    `SELECT $2, ${copied}, ` +
    `LEAST(clock_timestamp() + make_interval(secs => $4), created_at + make_interval(secs => $3)), ` +
    `created_at FROM claimed ` +
    `RETURNING jti, scope, ` +
    `FLOOR(EXTRACT(EPOCH FROM (expires_at - clock_timestamp())))::int AS expires_in, ` +
    `FLOOR(EXTRACT(EPOCH FROM (created_at + make_interval(secs => $3) - clock_timestamp())))::int AS session_expires_in`
  );
}

export function renewUserWidgetToken(input: {
  token: string;
  agentSlug: string;
  /** The site the frame's binding was RE-DERIVED to, server-side. */
  site: VerifiedSiteContext;
}): RenewUserTokenResult {
  const verdict = consumeUserWidgetToken({
    token: input.token,
    agentSlug: input.agentSlug,
    routePath: WIDGET_BROKER_ROUTE_PATH,
    requestOrigin: input.site.siteOrigin,
  });
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  if (verdict.claims.siteId !== input.site.siteId) {
    return { ok: false, reason: "site_mismatch" };
  }

  if (!widgetMembershipIsLive(verdict.claims.orgId, verdict.claims.userId)) {
    return { ok: false, reason: "not_org_member" };
  }

  const rawToken = USER_TOKEN_PREFIX + randomBytes(TOKEN_RANDOM_BYTES).toString("base64url");
  const [claimed] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: renewClaimStatement(),
        values: [
          sha256Hex(input.token),
          sha256Hex(rawToken),
          USER_TOKEN_MAX_SESSION_SECONDS,
          USER_TOKEN_TTL_SECONDS,
          USER_TOKEN_RENEW_GRACE_SECONDS,
        ],
      },
    ],
  });
  const row = claimed?.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return { ok: false, reason: "not_renewable" };
  const expiresIn = Number(row.expires_in);
  const sessionExpiresIn = Number(row.session_expires_in);
  return {
    ok: true,
    token: rawToken,
    tokenType: "Bearer",
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 0,
    sessionExpiresIn:
      Number.isFinite(sessionExpiresIn) && sessionExpiresIn > 0 ? sessionExpiresIn : 0,
    scope: String(row.scope ?? ""),
    userId: verdict.claims.userId,
    orgId: verdict.claims.orgId,
  };
}

export const __testing = {
  sha256Base64Url,
  sha256Hex,
  USER_TOKEN_PREFIX,
  USER_TOKEN_TTL_SECONDS,
  USER_TOKEN_MAX_SESSION_SECONDS,
  USER_TOKEN_RENEW_GRACE_SECONDS,
  renewClaimStatement,
  CODE_TTL_SECONDS,
  TRANSACTION_TTL_SECONDS,
  userTokenScope,
};
