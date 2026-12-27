import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import {
  getLocalMcpServerUrl,
  getPublicMcpServerUrl,
} from "@cinatra-ai/mcp-server/credentials";

// ---------------------------------------------------------------------------
// Chat → MCP delegated on-behalf-of (OBO) actor token.
//
// The chat surface is authenticated as a real human (better-auth session).
// When the chat dispatches an agent via native `type: "mcp"` injection,
// OpenAI's hosted MCP infra relays the call back to /api/mcp from OpenAI's
// servers — there is no cookie session, and the only auth would otherwise
// be the machine `client_credentials` token, which resolves to an anonymous
// machine actor (userId=null, no platformRole). That breaks Cinatra's
// human-user-centric authz (`run_by` ownership, platformRole, org scoping):
// chat-launched agent_run lands with run_by=null and the chat's follow-up
// agent_run_get is denied by enforceRunAccess.
//
// This module issues a HMAC-signed JWT that carries the CHAT USER's identity
// (the human using the chat — NOT the chat as its own identity, NOT a service
// account). The MCP transport accepts it as an alternate bearer and resolves
// the actor to that human. No new account, no new permission grant — pure
// identity propagation across the hosted-MCP boundary. Aligned with RFC 8693
// token-exchange semantics, simplified to a first-party signed token until
// full token-exchange is warranted.
// ---------------------------------------------------------------------------

export type ChatMcpPlatformRole = "platform_admin" | "member";

export type ChatMcpActor = {
  /**
   * Discriminator for the DelegatedMcpActor union. Always `"chat"` for
   * tokens minted/verified by this module. The matching `"agent_run"`
   * branch lives in `agent-run-mcp-actor-token.ts`.
   *
   * IMPORTANT: this field is REQUIRED. The token format is unchanged
   * (the `t` payload claim still distinguishes types over the wire);
   * `delegation` is the in-memory discriminator that downstream code
   * (MCP transport, audit log) reads to apply the correct policy.
   */
  delegation: "chat";
  userId: string;
  orgId: string | null;
  platformRole: ChatMcpPlatformRole;
};

type ChatMcpActorTokenClaims = {
  t: "cinatra.chat.mcp-obo";
  sub: string;
  org: string | null;
  prole: ChatMcpPlatformRole;
  scope: "mcp:connect";
  /** The run of the answer that this token was made for (cinatra#7964). */
  run?: string;
  aud: string;
  iss: string;
  iat: number;
  exp: number;
};

const TOKEN_TYPE = "cinatra.chat.mcp-obo";
const TOKEN_SCOPE = "mcp:connect";
// TTL must outlast a single chat turn — the bearer is minted once per turn
// in runner.ts and OpenAI's hosted MCP relay reuses it as a static header for
// every `mcp_call` in that turn (there is no refresh path). A 60s value was
// too tight: multi-validate turns and agent-registry lookups routinely take
// 60-90s, so the final tool call landed with `exp < now` and the verifier
// fell through to OAuth, returning 401. 30 minutes comfortably outlasts any
// realistic turn while still bounding stale claims (a demoted admin / removed
// user / changed-org membership keeps the token's stale claims only this
// long). The actual authz surface is bounded server-side by
// `delegated-chat-tool-policy.ts`, not by the token TTL.
const TOKEN_TTL_SECONDS = 30 * 60;
/**
 * The MINT CLOCK is quantized (cinatra#2771 lever 2).
 *
 * THE PROBLEM. This token is not only an Authorization header — it is a VALUE
 * INSIDE THE REQUEST PREFIX. The chat turn hands the provider one hosted MCP
 * reference, that reference carries `headers.Authorization`, and it is the
 * FIRST entry of the turn's tool array. Providers cache the longest matching
 * request prefix, so a token whose bytes change re-bills every byte after it —
 * which, for the first tool, is the whole tool catalog. With a second-resolution
 * `iat`/`exp` the bytes changed on essentially every turn, so a ~24k-token
 * prefix was billed cold each time no matter how close together the turns were.
 *
 * THE FIX. Floor `iat` to a bucket. Every turn that starts inside one bucket
 * mints a BYTE-IDENTICAL token, so the prefix is reusable; a turn in the next
 * bucket mints a new one. The bucket is 5 minutes, matching the provider cache
 * window this is meant to land inside.
 *
 * WHY THIS DOES NOT WIDEN ANYTHING. `exp` is derived from the SAME floored
 * value, so the token's lifetime is exactly `TOKEN_TTL_SECONDS` as before and
 * its wall-clock expiry is never LATER than an unquantized mint's would be —
 * at worst it is one bucket EARLIER. Worst-case remaining validity at mint is
 * therefore 25 minutes, still an order of magnitude beyond the 120 s turn
 * ceiling. Nothing about the claims, the signature, or the verifier changes.
 *
 * WHAT IT DOES NOT DO, STATED PLAINLY. Quantization is not a guarantee, it is a
 * bound. Two turns 2 s apart that straddle a bucket boundary still get different
 * bytes, so at most ONE turn per bucket can miss on this account instead of
 * essentially every turn. Any quantization has that boundary — a longer bucket
 * moves it, it does not remove it — and removing it entirely would mean taking
 * the rotating credential out of the cache-sensitive part of the request, which
 * is a provider-transport question, not a mint-clock one. The honest claim is
 * therefore: a large reduction in avoidable misses, not "caching is now on".
 *
 * SINCE cinatra#7964 THE TOKEN OF AN ANSWER NAMES ITS RUN, so each answer has its
 * own bytes; only tokens without a run still repeat. The one measurement there is
 * (cinatra#2847) says that this costs nothing at OpenAI: both builds it compared
 * made a new token every second, and 9,600 of 9,893 input tokens were still read
 * from the cache. The Anthropic adapter sends the token beside the tools, in
 * `mcp_servers`; no measurement exists there.
 */
const TOKEN_ISSUE_BUCKET_SECONDS = 5 * 60;
const AUTH_BASE_PATH = "/api/auth";
const MCP_BASE_PATH = "/api/mcp";

function getSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error(
      "Missing BETTER_AUTH_SECRET. Cannot issue chat MCP actor token.",
    );
  }
  return secret;
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function sign(input: string): string {
  return createHmac("sha256", getSecret()).update(input).digest("base64url");
}

function deriveOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.replace(/\/+$/, "");
  }
}

function issueAudience(): string {
  return getPublicMcpServerUrl() ?? getLocalMcpServerUrl(MCP_BASE_PATH);
}

function issueIssuer(audience: string): string {
  // Bind iss to the SAME origin as aud so the verifier's exact
  // origin-derived expectedIssuer matches.
  const origin = deriveOrigin(audience);
  return `${origin}${AUTH_BASE_PATH}`;
}

/**
 * Mint options.
 *
 * `audience` names the MCP URL the token is sent to, when the caller calls a
 * URL other than the default one. The scripted self-MCP dispatch calls the
 * LOCAL MCP URL; the default audience is the PUBLIC one when a public base URL
 * is stored, and the transport binds a delegated token to the request origin
 * exactly, so without this the dispatch gets 401. `iss` follows the same
 * origin. The token is still checked by the same verifier against THIS
 * request's own origin: an override cannot make a token valid anywhere other
 * than the URL it names, and the claims that carry authority are unchanged.
 * The real-model path keeps the default audience.
 *
 * `turnRunId` names the run of the answer that makes the token. Pass it only for a
 * run that has an answer row: the token of any other run is refused.
 */
export type ChatMcpActorTokenOptions = { audience?: string; turnRunId?: string };

/**
 * The floored mint instant, in whole seconds. Exported so the byte-stability
 * test can state the bucket boundary it exercises instead of guessing it.
 */
export function chatMcpActorTokenIssuedAt(nowMs: number): number {
  const nowSeconds = Math.floor(nowMs / 1000);
  return nowSeconds - (nowSeconds % TOKEN_ISSUE_BUCKET_SECONDS);
}

export function issueChatMcpActorToken(
  input: ChatMcpActor,
  options: ChatMcpActorTokenOptions = {},
): string {
  // Quantized, not raw: see TOKEN_ISSUE_BUCKET_SECONDS. Two turns inside one
  // bucket produce the same bytes, so the provider can reuse the prefix that
  // carries this header.
  const issuedAt = chatMcpActorTokenIssuedAt(Date.now());
  const audience = options.audience ?? issueAudience();
  const header = { alg: "HS256", typ: "JWT" };
  const payload: ChatMcpActorTokenClaims = {
    t: TOKEN_TYPE,
    sub: input.userId,
    org: input.orgId,
    prole: input.platformRole,
    scope: TOKEN_SCOPE,
    ...(options.turnRunId !== undefined ? { run: options.turnRunId } : {}),
    aud: audience,
    iss: issueIssuer(audience),
    iat: issuedAt,
    exp: issuedAt + TOKEN_TTL_SECONDS,
  };

  const signingInput = `${base64urlJson(header)}.${base64urlJson(payload)}`;
  return `${signingInput}.${sign(signingInput)}`;
}

function readBearer(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function parseJsonPart(part: string): Record<string, unknown> | null {
  try {
    return JSON.parse(
      Buffer.from(part, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function signatureMatches(
  signingInput: string,
  receivedSignature: string,
): boolean {
  try {
    const expected = Buffer.from(sign(signingInput), "base64url");
    const received = Buffer.from(receivedSignature, "base64url");
    return (
      expected.length === received.length &&
      timingSafeEqual(expected, received)
    );
  } catch {
    return false;
  }
}

function isPlatformRole(value: unknown): value is ChatMcpPlatformRole {
  return value === "platform_admin" || value === "member";
}

/** Signature and claims only. Whether the answer of `turnRunId` still runs is asked
 *  by the one caller, `chat-mcp-actor-authorization.ts`. */
export function verifyChatMcpActorToken(input: {
  authHeader: string | null;
  request: Request;
  expectedAudience: string;
  expectedIssuer: string;
}): (ChatMcpActor & { turnRunId?: string }) | null {
  try {
    const { authHeader, expectedAudience, expectedIssuer } = input;
    const token = readBearer(authHeader);
    if (!token) return null;

    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSignature) return null;

    const header = parseJsonPart(encodedHeader);
    if (header?.alg !== "HS256" || header?.typ !== "JWT") return null;

    const signingInput = `${encodedHeader}.${encodedPayload}`;
    if (!signatureMatches(signingInput, encodedSignature)) return null;

    const payload = parseJsonPart(encodedPayload);
    if (!payload) return null;

    const now = Math.floor(Date.now() / 1000);
    if (payload.t !== TOKEN_TYPE) return null;
    if (payload.scope !== TOKEN_SCOPE) return null;
    if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;
    if (!(typeof payload.org === "string" || payload.org === null)) return null;
    if (!isPlatformRole(payload.prole)) return null;
    // A run that is there but names nothing is a defect, and no token from before.
    if (payload.run !== undefined && (typeof payload.run !== "string" || !payload.run)) return null;
    // Exact aud + iss binding to THIS request's canonical
    // origin (passed by the MCP transport). Membership-in-trusted-set is
    // NOT enough: it would let a token minted for the public funnel URL be
    // replayed against localhost (or another instance sharing the secret).
    if (typeof payload.aud !== "string" || payload.aud !== expectedAudience) {
      return null;
    }
    if (typeof payload.iss !== "string" || payload.iss !== expectedIssuer) {
      return null;
    }
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
      return null;
    }
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return null;
    }
    if (payload.exp < now) return null;

    return {
      // Discriminator for the DelegatedMcpActor union — distinguishes
      // chat-OBO tokens from agent-run-OBO tokens at the MCP transport.
      // Chat tokens stay restricted to the chat tool-policy allowlist;
      // agent-run tokens are unrestricted at registration time. See
      // `src/lib/agent-run-mcp-actor-token.ts` for the matching agent
      // path and `packages/mcp-server/src/index.tsx` `DelegatedMcpActor`
      // for the union definition.
      delegation: "chat",
      userId: payload.sub,
      orgId: payload.org,
      platformRole: payload.prole,
      ...(payload.run !== undefined ? { turnRunId: payload.run } : {}),
    };
  } catch {
    return null;
  }
}
