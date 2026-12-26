/**
 * cinatra#7093: a start of an agent reads the access column of its template. A save that does
 * not write that column is a failed save, and saving again writes both.
 *
 * Real: the save action and the hooks of the kinds. Doubles: the stores and the signed-in
 * person. All people are made up.
 */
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

const stored = vi.hoisted(() => ({ page: null as unknown, column: null as unknown }));
const updateColumn = vi.hoisted(() => vi.fn());
const writePage = vi.hoisted(() => vi.fn());
vi.mock("../permissions-store", () => ({
  writeExtensionAccessPolicy: writePage,
  readExtensionAccessPolicy: vi.fn(async () => stored.page),
  readExtensionCoOwners: vi.fn(async () => []),
  readExtensionInstalledBy: vi.fn(async () => "user-1"),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateById: vi.fn(async () => ({ id: "tpl-1", creatorId: "user-1" })),
  updateAgentTemplateAuthPolicy: updateColumn,
}));

async function save(value: AgentAuthPolicy) {
  const { saveExtensionAccessPolicy } = await import("../permissions-actions");
  return saveExtensionAccessPolicy("agent_template", "tpl-1", value);
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  Object.assign(stored, { page: null, column: policy("workspace") });
  writePage.mockReset().mockImplementation(async (_kind: string, _id: string, value: unknown) => {
    stored.page = value;
  });
  updateColumn.mockReset().mockImplementation(async (_id: string, value: unknown) => {
    stored.column = value;
  });
});

describe("a failed write of the column a start reads is a failed save (cinatra#7093)", () => {
  it("reports the save as failed and leaves the access set before in force", async () => {
    updateColumn.mockRejectedValueOnce(new Error("no answer"));
    expect(await save(policy("owner"))).toEqual({ ok: false, error: "start_access_not_saved" });
    expect(updateColumn).toHaveBeenCalledWith("tpl-1", policy("owner"));
    expect(stored.column).toEqual(policy("workspace"));
  });

  it("writes both when the person saves again", async () => {
    updateColumn.mockRejectedValueOnce(new Error("no answer"));
    await save(policy("owner"));
    writePage.mockClear();
    updateColumn.mockClear();
    expect(await save(policy("owner"))).toEqual({ ok: true });
    expect(writePage).toHaveBeenCalledWith("agent_template", "tpl-1", policy("owner"));
    expect(updateColumn).toHaveBeenCalledWith("tpl-1", policy("owner"));
    expect(stored.page).toEqual(policy("owner"));
    expect(stored.column).toEqual(policy("owner"));
  });
});
