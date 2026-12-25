/**
 * What removing the owner of a run answers (cinatra#6973). The conditions that
 * count are looked at behind a lock where the owner is taken off
 * (access-change-one-transaction.integration.test.ts); here: who that is asked
 * for, and that its refusal or its failure never becomes "removed".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = "user-owner";
const h = vi.hoisted(() => ({
  isAdmin: false,
  coOwners: [{ userId: "user-friend" }],
  clearRunOwner: vi.fn(),
}));

vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: OWNER }, session: {} }),
  isPlatformAdmin: () => h.isAdmin,
}));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {}, betterAuthUsers: {} }));
vi.mock("../store", () => ({
  readAgentRunById: async () => ({ id: "run-1", runBy: OWNER }),
  readRunCoOwners: async () => h.coOwners,
  clearRunOwner: h.clearRunOwner,
  clearRunRunBy: async () => {}, // the writer used before cinatra#6973
}));

import { removeRunOwner } from "../run-sharing-actions";

beforeEach(() => {
  h.isAdmin = false;
  h.clearRunOwner.mockReset().mockResolvedValue("cleared");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("removing the owner of a run", () => {
  it("is asked for the person who does it, and for nobody when a platform admin does", async () => {
    expect(await removeRunOwner("run-1")).toEqual({ ok: true });
    expect(h.clearRunOwner).toHaveBeenLastCalledWith("run-1", OWNER);
    h.isAdmin = true;
    expect(await removeRunOwner("run-1")).toEqual({ ok: true });
    expect(h.clearRunOwner).toHaveBeenLastCalledWith("run-1", undefined);
  });

  it("answers what was found behind the lock", async () => {
    h.clearRunOwner.mockResolvedValue("last_owner");
    expect(await removeRunOwner("run-1")).toEqual({ ok: false, error: "last_owner" });
    h.clearRunOwner.mockResolvedValue("forbidden");
    expect(await removeRunOwner("run-1")).toEqual({ ok: false, error: "forbidden" });
  });

  it("answers with a failure when it cannot be written, without the cause", async () => {
    h.clearRunOwner.mockRejectedValue(new Error("the database refused the connection"));
    expect(await removeRunOwner("run-1")).toEqual({ ok: false, error: "not_in_force" });
  });
});
