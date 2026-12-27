import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runBootPhase } from "@/lib/boot/boot-phase";

vi.unmock("../extension-lifecycle-database-lock");
const db = vi.hoisted(() => ({ calls: [] as string[], end: () => {} }));
vi.mock("pg", async (original) => ({
  ...await original<typeof import("pg")>(),
  Client: class {
    on(event: string, listener: () => void) {
      if (event === "end") db.end = listener;
    }
    async connect() { db.calls.push("connect"); }
    async query(sql: string) { db.calls.push(sql.replace(/\s+/g, " ")); }
    async end() { db.calls.push("end"); }
  },
}));

async function change() {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const run = vi.fn(async () => {});
  const error = await withGlobalExtensionLifecycleLock(run).then(() => null, (err: Error) => err.message);
  return { error, ran: run.mock.calls.length };
}

beforeEach(() => { db.calls = []; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("pins one transaction and uses only local settings before acquisition", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const { assertExtensionLifecycleLockHeld } = await import("../extension-lifecycle-database-lock");
  await withGlobalExtensionLifecycleLock(assertExtensionLifecycleLockHeld);
  expect(db.calls).toEqual([
    "connect", "BEGIN",
    "SELECT set_config(name, '0', true) FROM pg_settings WHERE name IN ('idle_in_transaction_session_timeout', 'statement_timeout', 'transaction_timeout')",
    "SET LOCAL tcp_keepalives_idle = 10; SET LOCAL tcp_keepalives_interval = 3; SET LOCAL tcp_keepalives_count = 3",
    expect.stringMatching(/^SET LOCAL lock_timeout = [1-9]\d*$/),
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", "SELECT 1", "end",
  ]);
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
