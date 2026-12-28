import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runBootPhase } from "@/lib/boot/boot-phase";

vi.unmock("../extension-lifecycle-database-lock");
const db = vi.hoisted(() => ({ calls: [] as string[], granted: true, ended: true, end: () => {} }));
vi.mock("pg", async (original) => ({
  ...await original<typeof import("pg")>(),
  Client: class {
    on(event: string, listener: () => void) {
      if (event === "end") db.end = listener;
    }
    async connect() { db.calls.push("connect"); }
    async query(sql: string) {
      db.calls.push(sql.replace(/\s+/g, " "));
      return { rows: [{ granted: db.granted, ended: db.ended }] };
    }
    async end() { db.calls.push("end"); }
  },
}));

async function change() {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const run = vi.fn(async () => {});
  const error = await withGlobalExtensionLifecycleLock(run).then(() => null, (err: Error) => err.message);
  return { error, ran: run.mock.calls.length };
}

beforeEach(() => { db.calls = []; db.granted = true; db.ended = true; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("pins one transaction and uses only local settings before acquisition", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const { assertExtensionLifecycleLockHeld } = await import("../extension-lifecycle-database-lock");
  await withGlobalExtensionLifecycleLock(assertExtensionLifecycleLockHeld);
  expect(db.calls).toEqual([
    "connect", "BEGIN",
    "SELECT set_config(name, '0', true) FROM pg_settings WHERE name IN ('idle_in_transaction_session_timeout', 'statement_timeout', 'transaction_timeout')",
    "SET LOCAL tcp_keepalives_idle = 10; SET LOCAL tcp_keepalives_interval = 3; SET LOCAL tcp_keepalives_count = 3",
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS granted",
    "SAVEPOINT writers", "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ended",
    "ROLLBACK TO SAVEPOINT writers", "SELECT 1", "end",
  ]);
});

it("closes a refused attempt before waiting a second and connecting again", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  vi.useFakeTimers();
  db.granted = false;
  const run = vi.fn(async () => true);
  const pending = withDatabaseLock(Date.now() + 3000, new Error("deadline"), run);
  await vi.advanceTimersByTimeAsync(999);
  expect(db.calls.at(-1)).toBe("end");
  expect(db.calls.filter((call) => call === "connect")).toHaveLength(1);
  expect(run).not.toHaveBeenCalled();
  db.granted = true;
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toBe(true);
  expect(db.calls.filter((call) => call === "connect" || call === "end")).toEqual(["connect", "end", "connect", "end"]);
});

it("starts only after the open transactions of an earlier holder have ended", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  vi.useFakeTimers();
  db.ended = false;
  const run = vi.fn(async () => true);
  const pending = withDatabaseLock(Date.now() + 3000, new Error("deadline"), run);
  await vi.advanceTimersByTimeAsync(999);
  expect(run).not.toHaveBeenCalled();
  expect(db.calls.at(-1)).toBe("end");
  db.ended = true;
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toBe(true);
});

it("ties a transaction to the lock first and asks for the lock afterwards", async () => {
  // red-first-expect: bindToExtensionLifecycleLock is not a function
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const { bindToExtensionLifecycleLock, ExtensionLockLost } = await import("../extension-lifecycle-database-lock");
  const tx = vi.fn(async (_text: string) => { db.calls.push("tie"); });
  await bindToExtensionLifecycleLock(tx);
  expect(tx).not.toHaveBeenCalled();
  await withGlobalExtensionLifecycleLock(() => bindToExtensionLifecycleLock(tx));
  expect(tx.mock.calls[0]![0]).toContain("pg_advisory_xact_lock_shared");
  expect(db.calls.slice(-3)).toEqual(["tie", "SELECT 1", "end"]);
  await expect(withGlobalExtensionLifecycleLock(async () => {
    db.end();
    await bindToExtensionLifecycleLock(tx);
  })).rejects.toBeInstanceOf(ExtensionLockLost);
});

it("closes a connection that misses the deadline before starting a transaction", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  vi.useFakeTimers();
  const connecting = Promise.withResolvers<void>();
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce(() => connecting.promise);
  const timeout = new Error("deadline");
  const result = expect(withDatabaseLock(Date.now() + 50, timeout, vi.fn())).rejects.toBe(timeout);
  await vi.advanceTimersByTimeAsync(51);
  await result;
  connecting.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(db.calls).toEqual(["end"]);
});

it("does not turn a database error into a refused attempt", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  const failure = Object.assign(new Error("statement failed"), { code: "55P03" });
  vi.spyOn(Client.prototype, "query").mockImplementationOnce(async () => { throw failure; });
  await expect(withDatabaseLock(Date.now() + 5000, new Error("deadline"), vi.fn())).rejects.toBe(failure);
  expect(db.calls).toEqual(["connect", "end"]);
});

it("detects an idle disconnect before the next write", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const { assertExtensionLifecycleLockHeld, ExtensionLockLost } = await import("../extension-lifecycle-database-lock");
  const write = vi.fn();
  await expect(withGlobalExtensionLifecycleLock(async () => {
    db.end();
    await assertExtensionLifecycleLockHeld();
    write();
  })).rejects.toBeInstanceOf(ExtensionLockLost);
  expect(write).not.toHaveBeenCalled();
  await assertExtensionLifecycleLockHeld();
});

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

it("reports a loss that the work swallowed", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const { assertExtensionLifecycleLockHeld, ExtensionLockLost } = await import("../extension-lifecycle-database-lock");
  const write = vi.fn();
  await expect(withGlobalExtensionLifecycleLock(async () => {
    db.end();
    for (let step = 0; step < 2; step++) {
      try {
        await assertExtensionLifecycleLockHeld();
        write();
      } catch { /* a best-effort step */ }
    }
    return "done";
  })).rejects.toMatchObject({
    constructor: ExtensionLockLost, message: "This was interrupted. Try again.",
  });
  expect(write).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledOnce();
  expect(log.mock.calls[0]![0]).toContain("database connection of the lock was lost");
});
