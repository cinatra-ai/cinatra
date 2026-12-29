/**
 * Whether the user id of a request is the caller's own, or another user's id
 * that a service account or the local development fallback is recorded under.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import * as identity from "../actor-identity";

const bearer = (claims: Record<string, unknown>) =>
  `Bearer h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const own = (over: Partial<Parameters<typeof identity.resolvedUserIsCaller>[0]>) => {
  expect(typeof identity.resolvedUserIsCaller, "the check is exported").toBe("function");
  return identity.resolvedUserIsCaller({
    resolvedUserId: "user-1",
    delegatedUserId: undefined,
    sessionUserId: undefined,
    authHeader: null,
    bearerSignatureVerified: false,
    ...over,
  });
};

describe("resolvedUserIsCaller", () => {
  // Catches: marking a signed-in, delegated or token caller as a stand-in, which would take their role away.
  it("a signed-in person, a delegated person and a verified token's subject are the caller", () => {
    expect(own({ sessionUserId: "user-1" })).toBe(true);
    expect(own({ delegatedUserId: "user-1" })).toBe(true);
    expect(own({ authHeader: bearer({ sub: "user-1" }), bearerSignatureVerified: true })).toBe(true);
  });

  // Catches: taking the creator of a service account for the account itself.
  it("a service account's creator is not the caller", () => {
    expect(own({ authHeader: bearer({ azp: "client-1" }), bearerSignatureVerified: true })).toBe(false);
  });

  // Catches: trusting the subject of a token nobody verified.
  it("the development fallback and an unverified token's subject are not the caller", () => {
    expect(own({})).toBe(false);
    expect(own({ authHeader: bearer({ sub: "user-1" }) })).toBe(false);
  });

  // Catches: dropping the answer from the request store; the mount itself cannot be loaded here.
  it("the request store carries the answer", () => {
    const mount = readFileSync(new URL("../index.tsx", import.meta.url), "utf8");
    expect(mount.includes("userIsCaller: resolvedUserIsCaller({")).toBe(true);
  });
});

describe("resolvedOrgIsFilledIn", () => {
  const filledIn = (over: Partial<Parameters<typeof identity.resolvedOrgIsFilledIn>[0]>) =>
    identity.resolvedOrgIsFilledIn({ resolvedOrgId: "org-1", composedOrgId: "org-1", trustedDevAdminUserId: null, ...over });

  // red-first-expect: is not a function
  it("the organization of the caller is not, one of the development fallbacks is", () => {
    // A delegation, a session or a verified token gave it.
    expect(filledIn({})).toBe(false);
    // The oldest organization, where the call gave none.
    expect(filledIn({ composedOrgId: null })).toBe(true);
    // The one of the first administrator.
    expect(filledIn({ trustedDevAdminUserId: "user-admin" })).toBe(true);
    expect(filledIn({ resolvedOrgId: null, composedOrgId: null })).toBe(false);
  });

  it("the request store carries the answer", () => {
    const mount = readFileSync(new URL("../index.tsx", import.meta.url), "utf8");
    // red-first-expect: expected false to be true
    expect(mount.includes("orgIsFilledIn: resolvedOrgIsFilledIn({ resolvedOrgId, composedOrgId, trustedDevAdminUserId })")).toBe(true);
  });
});
