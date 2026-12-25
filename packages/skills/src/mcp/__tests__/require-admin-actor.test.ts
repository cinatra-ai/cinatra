/**
 * `requireAdminActor` lets a stated administrator through without a further
 * read, and refuses a caller whose own role is not `platform_admin`.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: vi.fn(() => false),
}));
vi.mock("@cinatra-ai/agents/auth-policy", () => ({
  actorContextFromMcpRequest: vi.fn(async () => ({ platformRole: undefined })),
}));

import { requireAdminActor } from "../auth";

describe("requireAdminActor trusted-hint early-exit", () => {
  it("returns immediately when actor.platformRole='platform_admin'", async () => {
    await expect(
      requireAdminActor({ platformRole: "platform_admin" } as never),
    ).resolves.toBeUndefined();
  });

  it("rejects when no platformRole hint AND no session admin", async () => {
    await expect(
      requireAdminActor({} as never),
    ).rejects.toMatchObject({ code: "not_admin" });
  });

  it("rejects when actor.platformRole='member'", async () => {
    await expect(
      requireAdminActor({ platformRole: "member" } as never),
    ).rejects.toMatchObject({ code: "not_admin" });
  });
});
