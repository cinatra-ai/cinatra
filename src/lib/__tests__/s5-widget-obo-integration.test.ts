/**
 * S5 (cinatra#1221) — WIDGET OBO END-TO-END INTEGRATION MATRIX (T1–T8).
 *
 * The per-module unit suites (widget-mcp-actor-token, delegated-widget-tool-
 * policy, route.widget-broker) each prove
 * ONE seam. THIS suite wires the REAL modules together across the package
 * boundary:
 *
 *   issueWidgetMcpActorToken            (src/lib, W1)
 *     → verifyWidgetMcpActorToken       (the MCP-boundary verifier, W1)
 *       → DelegatedMcpActor union        (packages/mcp-server request-context)
 *         → isDelegatedWidgetMcpToolAllowed  (the CLOSED policy, W2: DENIES)
 *
 * No content-edit dispatch stands behind the policy (cinatra#7789).
 *
 * The design's negative-test contract (S5-W1 §6.1) mapped to this file:
 *   T1 fail-closed token   — a malformed/expired/bad-HMAC widget token never
 *                            resolves a widget actor (→ machine-token deny).
 *   T2 instance pin        — the server-pinned `inst` rides the verified actor.
 *   T3 blast radius        — the verified actor's kind drives the CLOSED policy:
 *                            every non-editor primitive is DENIED.
 *   T4 kind binding        — a wordpress-verified actor cannot drive the drupal
 *                            editor primitive (and vice versa).
 *   T5 platform-admin floor— even a token smuggling prole:"platform_admin"
 *                            resolves platformRole:"member" through the whole
 *                            chain.
 *   T6 replay window       — a token past its 120 s TTL never resolves an actor;
 *                            the per-turn `jti` is surfaced for turn-binding.
 *   T7 no other road       — core has no content-edit dispatch a widget actor
 *                            could reach.
 *   T8 cross-type          — a chat / agent-run token never resolves under the
 *                            widget verifier (the cookie/chat path is proven
 *                            byte-identical in route.widget-broker T-cookie).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Canonical public MCP surface (mint/verify audience + issuer).
// ---------------------------------------------------------------------------
const PUBLIC_BASE_URL = "https://cinatra-test.tailnet000.ts.net";
const PUBLIC_MCP_URL = `${PUBLIC_BASE_URL}/api/mcp`;
const PUBLIC_AUTH_URL = `${PUBLIC_BASE_URL}/api/auth`;

vi.mock("@cinatra-ai/mcp-server/credentials", () => ({
  getLocalMcpServerUrl: (path: string) => `http://localhost:3000${path}`,
  getPublicMcpServerUrl: () => PUBLIC_MCP_URL,
}));

// ---- REAL modules under integration ----------------------------------------
import {
  issueWidgetMcpActorToken,
  verifyWidgetMcpActorToken,
  WIDGET_MCP_TOKEN_TYPE,
  type WidgetMcpActor,
  type WidgetMcpActorTokenInput,
} from "../widget-mcp-actor-token";
import { issueChatMcpActorToken } from "../chat-mcp-actor-token";
import { issueAgentRunMcpActorToken } from "../agent-run-mcp-actor-token";
import { isDelegatedWidgetMcpToolAllowed } from "@cinatra-ai/mcp-server/delegated-widget-tool-policy";

const WIDGET_INPUT: WidgetMcpActorTokenInput = {
  userId: "user-77",
  orgId: "org-9",
  instanceId: "inst-canonical",
  kind: "wordpress",
  jti: "turn-nonce-1",
  parentJti: "cwu-row-1",
  turnRunId: "run-of-this-turn",
};

const BEFORE_AUTH_SECRET = process.env.BETTER_AUTH_SECRET;
beforeAll(() => {
  process.env.BETTER_AUTH_SECRET = "s5-widget-obo-integration-secret";
});
afterAll(() => {
  if (BEFORE_AUTH_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = BEFORE_AUTH_SECRET;
});

/** Resolve a bearer through the REAL MCP-boundary widget verifier at the
 *  canonical public audience/issuer (exactly what the transport passes). */
function boundaryVerify(token: string): WidgetMcpActor | null {
  return verifyWidgetMcpActorToken({
    authHeader: `Bearer ${token}`,
    request: new Request(PUBLIC_MCP_URL),
    expectedAudience: PUBLIC_MCP_URL,
    expectedIssuer: PUBLIC_AUTH_URL,
  });
}

/** Hand-sign arbitrary claims under the live secret (the claim-shape attack:
 *  a valid HMAC must not defeat the fail-closed verifier). */
function signClaims(claims: Record<string, unknown>): string {
  const { createHmac } = require("node:crypto");
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
    "utf8",
  ).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = createHmac("sha256", process.env.BETTER_AUTH_SECRET!)
    .update(signingInput)
    .digest("base64url");
  return `${signingInput}.${signature}`;
}
const nowSec = () => Math.floor(Date.now() / 1000);
function baseClaims(overrides: Record<string, unknown> = {}) {
  const iat = nowSec();
  return {
    t: WIDGET_MCP_TOKEN_TYPE,
    sub: "user-77",
    org: "org-9",
    inst: "inst-canonical",
    knd: "wordpress",
    src: "public_site_widget",
    jti: "turn-nonce-1",
    pjti: "cwu-row-1",
    run: "run-of-this-turn",
    scope: "mcp:connect",
    aud: PUBLIC_MCP_URL,
    iss: PUBLIC_AUTH_URL,
    iat,
    exp: iat + 120,
    ...overrides,
  };
}

// ===========================================================================
// TOKEN TO POLICY.
// ===========================================================================
describe("S5 widget OBO — token to policy (mint → verify → policy)", () => {
  it("a fresh widget token resolves the end user's actor, and the policy DENIES it the connector's editor", () => {
    // 1. The seam mints the OBO token from the server-verified principal.
    const token = issueWidgetMcpActorToken(WIDGET_INPUT);

    // 2. The MCP boundary verifies it and reconstructs the delegated actor.
    const actor = boundaryVerify(token);
    expect(actor).toEqual<WidgetMcpActor>({
      delegation: "public_site_widget",
      userId: "user-77",
      orgId: "org-9",
      instanceId: "inst-canonical",
      kind: "wordpress",
      jti: "turn-nonce-1",
      parentJti: "cwu-row-1",
      turnRunId: "run-of-this-turn",
      // cinatra#2577 — no `lcr` claim was minted, so the grant reads false.
      lifecycleRead: false,
      platformRole: "member",
    });

    // 3. The CLOSED policy lets no connector tool register, the bound kind's own included.
    expect(isDelegatedWidgetMcpToolAllowed(actor!.kind, "wordpress_content_editor_run")).toBe(false);
  });
});

// ===========================================================================
// T1 — fail-closed token: no malformed credential resolves a widget actor.
// ===========================================================================
describe("T1 — fail-closed token (no fall-through to a widget actor)", () => {
  it("rejects missing/blank inst, missing/unknown knd, wrong t, bad HMAC, malformed", () => {
    // Each of these — even under a VALID signature — resolves NO actor, so the
    // MCP boundary falls back to the machine token (denied). It never yields an
    // un-pinned or un-kinded widget delegation.
    const { inst: _i, ...noInst } = baseClaims();
    const { knd: _k, ...noKnd } = baseClaims();
    expect(boundaryVerify(signClaims(noInst))).toBeNull();
    expect(boundaryVerify(signClaims(baseClaims({ inst: "" })))).toBeNull();
    // Whitespace-only identity/instance is treated as blank (fail closed).
    expect(boundaryVerify(signClaims(baseClaims({ inst: "   " })))).toBeNull();
    expect(boundaryVerify(signClaims(baseClaims({ org: " " })))).toBeNull();
    expect(boundaryVerify(signClaims(noKnd))).toBeNull();
    expect(boundaryVerify(signClaims(baseClaims({ knd: "shopify" })))).toBeNull();
    expect(boundaryVerify(signClaims(baseClaims({ t: "cinatra.chat.mcp-obo" })))).toBeNull();
    // Bad HMAC (tampered payload, original signature spliced back on).
    const good = issueWidgetMcpActorToken(WIDGET_INPUT);
    const [h, p, s] = good.split(".");
    const tampered = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    tampered.inst = "attacker-instance";
    const forged = Buffer.from(JSON.stringify(tampered), "utf8").toString("base64url");
    expect(boundaryVerify(`${h}.${forged}.${s}`)).toBeNull();
    // Non-canonical re-encoding of the valid signature is rejected.
    expect(boundaryVerify(`${h}.${p}.${s}=`)).toBeNull();
    expect(boundaryVerify("not-a-jwt")).toBeNull();
  });
});

// ===========================================================================
// T2 — instance pin: the server-pinned `inst` rides the verified actor.
// ===========================================================================
describe("T2 — instance pin (host half of the G3 origin re-pin)", () => {
  it("the verified actor carries the pinned instance", () => {
    const actor = boundaryVerify(issueWidgetMcpActorToken(WIDGET_INPUT));
    expect(actor!.instanceId).toBe("inst-canonical");
  });
});

// ===========================================================================
// T3 — blast radius: the verified kind drives the CLOSED policy.
// ===========================================================================
describe("T3 — blast radius (CLOSED delegated-widget policy)", () => {
  it("every primitive off the list is DENIED for the verified widget actor", () => {
    const actor = boundaryVerify(issueWidgetMcpActorToken(WIDGET_INPUT))!;
    for (const tool of [
      "agent_run",
      "objects_list",
      "wordpress_instances_list",
      "wordpress_post_update",
      "wordpress_media_upload",
      "wordpress_content_editor_run",
      "artifact_authoring_emit",
      "system_screen_lookup",
    ]) {
      expect(isDelegatedWidgetMcpToolAllowed(actor.kind, tool)).toBe(false);
    }
    // POSITIVE CONTROL: a listed host primitive is allowed for the same actor.
    expect(isDelegatedWidgetMcpToolAllowed(actor.kind, "schedule_proposal_render")).toBe(true);
  });
});

// ===========================================================================
// T4 — kind binding (G9): a kind can never drive the other kind's editor.
// ===========================================================================
describe("T4 — kind binding (G9)", () => {
  it("a wordpress-verified actor cannot drive drupal_content_editor_run (and vice versa)", () => {
    const wp = boundaryVerify(issueWidgetMcpActorToken({ ...WIDGET_INPUT, kind: "wordpress" }))!;
    const dr = boundaryVerify(issueWidgetMcpActorToken({ ...WIDGET_INPUT, kind: "drupal" }))!;
    expect(isDelegatedWidgetMcpToolAllowed(wp.kind, "drupal_content_editor_run")).toBe(false);
    expect(isDelegatedWidgetMcpToolAllowed(dr.kind, "wordpress_content_editor_run")).toBe(false);
    // Nor its own: the policy lists no connector tool for any kind.
    expect(isDelegatedWidgetMcpToolAllowed(wp.kind, "wordpress_content_editor_run")).toBe(false);
    expect(isDelegatedWidgetMcpToolAllowed(dr.kind, "drupal_content_editor_run")).toBe(false);
  });
});

// ===========================================================================
// T5 — the platform tier, end to end (G5; the floor removed by cinatra#2674).
// ===========================================================================
describe("T5 — the platform tier travels the whole chain (cinatra#2674)", () => {
  it("a token WITHOUT the claim resolves member end to end — nothing was widened", async () => {
    const ordinary = signClaims(baseClaims());
    expect(boundaryVerify(ordinary)!.platformRole).toBe("member");
  });

  it("a token carrying the SERVER-RESOLVED tier resolves platform_admin end to end", async () => {
    const elevated = signClaims(baseClaims({ prole: "platform_admin" }));
    const actor = boundaryVerify(elevated);
    expect(actor!.platformRole).toBe("platform_admin");
  });
});

// ===========================================================================
// T6 — replay window: TTL bound + both seals surfaced for the authorization
// layer to check (cinatra#2687 — until then the window WAS the containment).
// ===========================================================================
describe("T6 — replay window (120 s TTL; seals surfaced)", () => {
  it("a token past its 120 s TTL resolves NO actor", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-19T01:00:00Z"));
      const token = issueWidgetMcpActorToken(WIDGET_INPUT);
      vi.setSystemTime(new Date("2026-07-19T01:02:01Z")); // +121 s
      expect(boundaryVerify(token)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces the per-turn jti verbatim (the audit handle)", () => {
    const actor = boundaryVerify(issueWidgetMcpActorToken({ ...WIDGET_INPUT, jti: "nonce-xyz" }));
    expect(actor!.jti).toBe("nonce-xyz");
  });

  it("surfaces BOTH seals verbatim — the parent cwu_ row and the minting turn", () => {
    // The end-to-end proof that the seals survive the real mint → real verify
    // hop unchanged. What is DONE with them (refuse a dead sign-in, refuse a
    // finished turn) is the authorization layer's own suite; the containment
    // they enable is why this token no longer relies on its TTL alone.
    const actor = boundaryVerify(
      issueWidgetMcpActorToken({ ...WIDGET_INPUT, parentJti: "cwu-row-9", turnRunId: "run-9" }),
    );
    expect(actor!.parentJti).toBe("cwu-row-9");
    expect(actor!.turnRunId).toBe("run-9");
  });
});

// ===========================================================================
// T7 — no other road: nothing behind the policy starts a content edit.
// ===========================================================================
describe("T7 — no other road (cinatra#7789)", () => {
  it("core has no content-edit dispatch", () => {
    expect(existsSync(join(__dirname, "../host-content-editor-dispatch.ts"))).toBe(false);
  });
});

// ===========================================================================
// T8 — cross-type: a chat / agent-run token never resolves under the widget
// verifier (the cookie/chat path is byte-identical — route.widget-broker
// T-cookie proves the route half).
// ===========================================================================
describe("T8 — cross-type forgery protection", () => {
  it("a chat-typed token does NOT resolve under the widget verifier", () => {
    const chat = issueChatMcpActorToken({
      delegation: "chat",
      userId: "user-77",
      orgId: "org-9",
      platformRole: "member",
    });
    expect(boundaryVerify(chat)).toBeNull();
  });

  it("an agent-run-typed token does NOT resolve under the widget verifier", () => {
    const agentRun = issueAgentRunMcpActorToken({
      delegation: "agent_run",
      userId: "user-77",
      orgId: "org-9",
      runId: "run-1",
      platformRole: "member",
      oboCeiling: [
        { tier: "user", id: "user-77" },
        { tier: "organization", id: "org-9" },
      ],
    });
    expect(boundaryVerify(agentRun)).toBeNull();
  });
});
