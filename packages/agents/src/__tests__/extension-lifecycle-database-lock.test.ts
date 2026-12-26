import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runBootPhase } from "@/lib/boot/boot-phase";

vi.unmock("../extension-lifecycle-database-lock");
const message = "Extensions need a direct database connection or a session pooler.";
const PID = "select pg_backend_pid() as pid";

// The first two connections ask whether the first one keeps its backend.
const db = vi.hoisted(() => ({
  opened: 0,
  ended: [] as string[],
  calls: [] as string[],
  second: async () => 41,
}));
vi.mock("pg", async (original) => ({
  ...await original<typeof import("pg")>(),
  Client: class {
    name = "ab"[db.opened++] ?? "lock";
    asked = 0;
    on() {}
    async connect() { db.calls.push(`connect ${this.name}`); }
    async query(sql: string) {
      if (this.name !== "lock") db.calls.push(`${this.name}: ${sql}`);
      return { rows: [{ pid: sql === PID && ++this.asked > 1 ? await db.second() : 41 }] };
    }
    async end() { db.ended.push(this.name); }
  },
}));

async function change() {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const run = vi.fn(async () => {});
  const error = await withGlobalExtensionLifecycleLock(run).then(() => null, (err: Error) => err.message);
  return { error, ran: run.mock.calls.length };
}

beforeEach(() => {
  delete (globalThis as { __cinatraExtensionSessionCheck?: unknown }).__cinatraExtensionSessionCheck;
  Object.assign(db, { opened: 0, ended: [], calls: [], second: async () => 41 });
});
afterEach(() => { vi.useRealTimers(); });

it("checks session affinity while a second connection holds a transaction", async () => {
  expect(await change()).toEqual({ error: null, ran: 1 });
  expect(db.calls).toEqual(["connect a", `a: ${PID}`, "connect b", "b: BEGIN", `a: ${PID}`, "connect lock"]);
  expect(db.ended).toEqual(["a", "b", "lock"]);
});

it("refuses a different backend", async () => {
  db.second = async () => 42;
  expect(await change()).toEqual({ error: message, ran: 0 });
});

it("refuses a pooler that leaves the first connection waiting for the second", async () => {
  db.second = () => new Promise<number>(() => {});
  expect(await change()).toEqual({ error: message, ran: 0 });
  expect(db.ended).toEqual(["a", "b"]);
}, 15_000);

it("lets a start step wait longer than a person's change", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  vi.useFakeTimers();
  let release = () => {};
  const running = withGlobalExtensionLifecycleLock(() => new Promise<void>((resolve) => { release = resolve; }));
  await vi.advanceTimersByTimeAsync(0);
  const person = change();
  const step = vi.fn(async () => {});
  const start = runBootPhase(
    { name: "step", policy: "retryable", run: () => withGlobalExtensionLifecycleLock(step) },
    { record: () => {} },
  );
  await vi.advanceTimersByTimeAsync(61_000);
  release();
  await running;
  expect(await person).toEqual({ error: "Another installation is running. Try again in a moment.", ran: 0 });
  expect(await start).toMatchObject({ status: "ok" });
  expect(step).toHaveBeenCalledOnce();
});
