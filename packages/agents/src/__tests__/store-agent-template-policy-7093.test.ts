/**
 * cinatra#7093: a write of an agent\x27s access that reaches no row is a failed write, so the save
 * that asked for it is not reported as saved.
 *
 * Real: the writer. Double: the database.
 */
import { describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => ({ written: [] as { id: string }[] }));
vi.mock("server-only", () => ({}));
vi.mock("../db", () => ({
  db: { update: () => ({ set: () => ({ where: () => ({ returning: async () => rows.written }) }) }) },
}));

import { updateAgentTemplateAuthPolicy } from "../store-agent-template-policy";

describe("the write of the access a start reads (cinatra#7093)", () => {
  it("fails when the agent is gone", async () => {
    rows.written = [];
    await expect(updateAgentTemplateAuthPolicy("tpl-gone", null)).rejects.toThrow("tpl-gone");
  });

  it("succeeds when the row is written", async () => {
    rows.written = [{ id: "tpl-1" }];
    await expect(updateAgentTemplateAuthPolicy("tpl-1", null)).resolves.toBeUndefined();
  });
});
