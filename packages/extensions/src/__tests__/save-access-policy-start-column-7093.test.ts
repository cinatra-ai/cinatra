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
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { execute: vi.fn() }, betterAuthUsers: {} }));
vi.mock("@/lib/auth-session", () => ({
  getActorContext: vi.fn(async () => ({ principalType: "HumanUser", principalId: "user-1", platformRole: "member" })),
  requireAuthSession: vi.fn(async () => ({ user: { id: "user-1" } })),
}));

const writePolicy = vi.hoisted(() => vi.fn());
vi.mock("../permissions-store", () => ({
  writeExtensionAccessPolicy: writePolicy,
  readExtensionAccessPolicy: vi.fn(async () => null),
  readExtensionInstalledBy: vi.fn(async () => "user-1"),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateById: vi.fn(async () => ({ id: "tpl-1", creatorId: "user-1" })),
}));

async function save(value: AgentAuthPolicy) {
  const { saveExtensionAccessPolicy } = await import("../permissions-actions");
  return saveExtensionAccessPolicy("agent_template", "tpl-1", value);
}

beforeEach(() => {
  writePolicy.mockReset();
  vi.clearAllMocks();
});

describe("agent access saves (cinatra#7093)", () => {
  it("reports a rejected transaction without refreshing the page", async () => {
    const { revalidatePath } = await import("next/cache");
    writePolicy.mockRejectedValueOnce(new Error("transaction rolled back"));
    // red-first-expect: promise rejected "Error: [vitest] No
    await expect(save(policy("owner"))).resolves.toEqual({ ok: false, error: "access_not_saved" });
    expect(writePolicy).toHaveBeenCalledWith("agent_template", "tpl-1", policy("owner"));
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("submits a fresh transaction on retry and refreshes after success", async () => {
    const { revalidatePath } = await import("next/cache");
    writePolicy.mockRejectedValueOnce(new Error("transaction rolled back"));
    // red-first-expect: promise rejected "Error: [vitest] No
    await expect(save(policy("owner"))).resolves.toEqual({ ok: false, error: "access_not_saved" });
    expect(await save(policy("workspace"))).toEqual({ ok: true });
    expect(writePolicy).toHaveBeenCalledTimes(2);
    expect(writePolicy).toHaveBeenLastCalledWith("agent_template", "tpl-1", policy("workspace"));
    expect(revalidatePath).toHaveBeenCalled();
  });
});
