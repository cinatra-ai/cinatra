import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";

const policy = (value: "owner" | "workspace"): AgentAuthPolicy => ({
  runListVisibility: [value],
  runDataVisibility: [value],
  runExecuteVisibility: [value],
  allowRunSharing: false,
});

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthUsers: { id: "id", userType: "userType" },
  betterAuthDb: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "target" }] }) }) }),
  },
}));
const actor = vi.hoisted(() => ({ principalType: "HumanUser", principalId: "user-1", platformRole: "member" }));
vi.mock("@/lib/auth-session", () => ({
  getActorContext: async () => actor,
  requireAuthSession: async () => ({ user: { id: actor.principalId } }),
}));

const writePolicy = vi.hoisted(() => vi.fn());
vi.mock("../permissions-store", () => ({
  writeExtensionAccessPolicy: writePolicy,
  readExtensionInstalledBy: async () => null,
  readExtensionCoOwners: async () => [{ userId: "co-owner" }],
  addExtensionCoOwner: vi.fn(async () => ({ ok: true })),
  setExtensionInstalledBy: vi.fn(async () => false),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateById: vi.fn(async () => ({ id: "tpl-1", creatorId: "user-1" })),
}));

async function save(value: AgentAuthPolicy) {
  const { saveExtensionAccessPolicy } = await import("../permissions-actions");
  return saveExtensionAccessPolicy("agent_template", "tpl-1", value);
}

beforeEach(() => {
  actor.principalId = "user-1";
  actor.platformRole = "member";
  writePolicy.mockReset();
  vi.clearAllMocks();
});

describe("agent templates without a primary owner", () => {
  it.each([
    ["user-1", "member", true],
    ["co-owner", "member", true],
    ["admin", "platform_admin", true],
    ["other", "member", false],
  ] as const)("checks access edits and sharing for %s", async (id, role, allowed) => {
    actor.principalId = id;
    actor.platformRole = role;
    const { addExtensionCoOwner } = await import("../permissions-actions");
    const store = await import("../permissions-store");
    const expected = allowed ? { ok: true } : { ok: false, error: "forbidden" };
    expect(await save(policy("owner"))).toEqual(expected);
    expect(await addExtensionCoOwner("agent_template", "tpl-1", "target")).toEqual(expected);
    expect(writePolicy).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(store.addExtensionCoOwner).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it("reports missing access on assignment and allows clearing an absent owner", async () => {
    actor.platformRole = "platform_admin";
    const { setExtensionInstaller } = await import("../permissions-actions");
    expect(await setExtensionInstaller("agent_template", "tpl-1", "target")).toEqual({
      ok: false, error: "access_not_saved",
    });
    expect(await setExtensionInstaller("agent_template", "tpl-1", null)).toEqual({ ok: true });
  });
});

describe("agent access saves (cinatra#7093)", () => {
  it("reports a rejected transaction without refreshing the page", async () => {
    const { revalidatePath } = await import("next/cache");
    writePolicy.mockRejectedValueOnce(new Error("transaction rolled back"));
    await expect(save(policy("owner"))).resolves.toEqual({ ok: false, error: "access_not_saved" });
    expect(writePolicy).toHaveBeenCalledWith("agent_template", "tpl-1", policy("owner"));
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("submits a fresh transaction on retry and refreshes after success", async () => {
    const { revalidatePath } = await import("next/cache");
    writePolicy.mockRejectedValueOnce(new Error("transaction rolled back"));
    await expect(save(policy("owner"))).resolves.toEqual({ ok: false, error: "access_not_saved" });
    expect(await save(policy("workspace"))).toEqual({ ok: true });
    expect(writePolicy).toHaveBeenCalledTimes(2);
    expect(writePolicy).toHaveBeenLastCalledWith("agent_template", "tpl-1", policy("workspace"));
    expect(revalidatePath).toHaveBeenCalled();
  });
});
