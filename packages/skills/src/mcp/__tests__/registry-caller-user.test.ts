/**
 * The skills actor of a caller recorded under another user's id (a service
 * account, the local development fallback) states `member`.
 *
 * red-first-pin: a person's own verified token states no role
 */
import { describe, expect, it } from "vitest";
import { buildActorFromMcpContextWithStore } from "../build-actor-from-context";

const build = (ctx: Record<string, unknown>) =>
  buildActorFromMcpContextWithStore(ctx as Parameters<typeof buildActorFromMcpContextWithStore>[0]).platformRole;

describe("the actor of a skills tool call", () => {
  // Catches: forwarding the borrowed user id without a role.
  it("a caller recorded under another user's id states member", () => {
    expect(build({ userId: "user-admin", orgId: "org-1", userIsCaller: false })).toBe("member");
  });

  it("a person's own verified token states no role", () => {
    expect(build({ userId: "user-admin", orgId: "org-1", userIsCaller: true })).toBeUndefined();
  });
});
