import { expect, it, vi } from "vitest";
import { probeExtensionSessions } from "../extension-lifecycle-database-lock";

const message = "Extensions need a direct database connection or a session pooler.";

function clients(second: () => Promise<number>) {
  const calls: string[] = [];
  function client(name: string) {
    return {
      connect: async () => { calls.push(name); },
      query: async (sql: string) => {
        calls.push(sql);
        const pid = name === "a" && calls.length > 2 ? await second() : 41;
        return { rows: [{ pid }] };
      },
      end: vi.fn(async () => {}),
    };
  }
  return { a: client("a"), b: client("b"), calls };
}

it("checks session affinity while B holds a transaction", async () => {
  const { a, b, calls } = clients(async () => 41);
  await probeExtensionSessions(a, b);
  const pid = "select pg_backend_pid() as pid";
  expect(calls).toEqual(["a", pid, "b", "BEGIN", pid]);
  expect(a.end).toHaveBeenCalledOnce();
  expect(b.end).toHaveBeenCalledOnce();
});

it("refuses a different backend", async () => {
  const { a, b } = clients(async () => 42);
  await expect(probeExtensionSessions(a, b)).rejects.toThrow(message);
});

it("refuses a pooler that leaves A waiting for B", async () => {
  const { a, b } = clients(() => new Promise<number>(() => {}));
  await expect(probeExtensionSessions(a, b, 25)).rejects.toThrow(message);
  expect(a.end).toHaveBeenCalledOnce();
  expect(b.end).toHaveBeenCalledOnce();
});
