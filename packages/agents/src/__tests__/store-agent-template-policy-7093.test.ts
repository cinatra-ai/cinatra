import { beforeEach, describe, expect, it, vi } from "vitest";
import * as templatePolicy from "../store-agent-template-policy";

const lock = vi.hoisted(() => vi.fn());
const execute = vi.hoisted(() => vi.fn());
const returning = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({
  db: {
    transaction: (work: (tx: unknown) => Promise<void>) => work({
      select: () => ({ from: () => ({ where: () => ({ for: lock }) }) }),
      execute,
      update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
    }),
  },
}));

const save = () => templatePolicy.writeAgentTemplateAccessPolicy("tpl-1", {
  runListVisibility: ["owner"],
  runDataVisibility: ["owner"],
  runExecuteVisibility: ["owner"],
  allowRunSharing: false,
}, "cinatra");

beforeEach(() => {
  expect(typeof templatePolicy.writeAgentTemplateAccessPolicy).toBe("function");
  vi.clearAllMocks();
  lock.mockResolvedValue([{ id: "tpl-1" }]);
  execute.mockResolvedValue({ rowCount: 1 });
  returning.mockResolvedValue([{ id: "tpl-1" }]);
});

describe("agent template access transaction (cinatra#7093)", () => {
  it("stops before the upsert if the template is gone", async () => {
    lock.mockResolvedValueOnce([]);
    await expect(save()).rejects.toThrow("tpl-1");
    expect(lock).toHaveBeenCalledWith("update");
    expect(execute).not.toHaveBeenCalled();
    expect(returning).not.toHaveBeenCalled();
  });

  it("rejects a suppressed policy upsert", async () => {
    execute.mockResolvedValueOnce({ rowCount: 0 });
    await expect(save()).rejects.toThrow("tpl-1");
    expect(returning).not.toHaveBeenCalled();
  });

  it("rejects a suppressed template update", async () => {
    returning.mockResolvedValueOnce([]);
    await expect(save()).rejects.toThrow("tpl-1");
  });

  it("locks before writing either record", async () => {
    await expect(save()).resolves.toBeUndefined();
    expect(lock).toHaveBeenCalledWith("update");
    expect(lock).toHaveBeenCalledBefore(execute);
    expect(execute).toHaveBeenCalledBefore(returning);
  });
});
