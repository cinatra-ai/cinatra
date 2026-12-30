import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runBootPhase } from "@/lib/boot/boot-phase";

vi.unmock("../extension-lifecycle-database-lock");
const db = vi.hoisted(() => ({ calls: [] as string[], granted: true }));
vi.mock("pg", async (original) => ({
  ...await original<typeof import("pg")>(),
  Client: class {
    on() {}
    async connect() { db.calls.push("connect"); }
    async query(sql: string) {
      db.calls.push(sql.replace(/\s+/g, " "));
      return { rows: [{ granted: db.granted }] };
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

beforeEach(() => { db.calls = []; db.granted = true; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("pins one transaction and uses only local settings before acquisition", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  await withGlobalExtensionLifecycleLock(async () => { db.calls.push("work"); });
  expect(db.calls).toEqual([
    "connect", "BEGIN",
    "SELECT set_config(name, '0', true) FROM pg_settings WHERE name IN ('idle_in_transaction_session_timeout', 'statement_timeout', 'transaction_timeout')",
    "SET LOCAL tcp_keepalives_idle = 10; SET LOCAL tcp_keepalives_interval = 3; SET LOCAL tcp_keepalives_count = 3",
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS granted",
    "connect", "SELECT 1", "end",
    "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted AND objsubid = 1 AND (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)) AS granted",
    "work", "end",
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
  // The second attempt has the lock and tries a second connection before it starts.
  expect(db.calls.filter((call) => call === "connect" || call === "end")).toEqual(["connect", "end", "connect", "connect", "end", "end"]);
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

it.each([
  { answer: "too many clients", failure: Object.assign(new Error("too many clients"), { code: "53300" }), own: true },
  { answer: "another error", failure: new Error("wrong password"), own: false },
])("starts nothing when the second connection ends in $answer", async ({ failure, own }) => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const connect = Client.prototype.connect;
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce(connect).mockImplementationOnce(async () => { throw failure; });
  const run = vi.fn(async () => {});
  const error = await withDatabaseLock(Date.now() + 5000, new Error("deadline"), run).catch((reason: unknown) => reason);
  if (own) expect(error).toMatchObject({ code: "EXTENSION_CHANGE_NEEDS_SECOND_CONNECTION", cause: failure });
  else expect(error).toBe(failure);
  expect(log).toHaveBeenCalledTimes(own ? 1 : 0);
  expect(run).not.toHaveBeenCalled();
  expect(db.calls.filter((call) => call === "end")).toHaveLength(2);
});

it("starts nothing when the lock is lost before the start", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const listeners: Array<() => void> = [];
  vi.spyOn(Client.prototype, "on").mockImplementation(function (this: unknown, event: string, listener: () => void) {
    if (event === "end") listeners.push(listener);
    return this as never;
  } as never);
  const connect = Client.prototype.connect;
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce(connect).mockImplementationOnce(async () => { listeners[0]!(); });
  const run = vi.fn(async () => {});
  await expect(withDatabaseLock(Date.now() + 5000, new Error("deadline"), run)).rejects.toMatchObject({
    code: "EXTENSION_CHANGE_CONNECTION_LOST",
    message: "The change could not start: the connection to the database was lost. Try again.",
  });
  expect(log).toHaveBeenCalledWith("[extension-lifecycle] The database connection of the lock was lost.", "");
  expect(run).not.toHaveBeenCalled();
});

it.each(["error", "end"])("starts nothing when the lock is lost before its answer is read (%s)", async (event) => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  const failure = new Error("Connection terminated unexpectedly");
  const listeners: Array<(error?: Error) => void> = [];
  vi.spyOn(Client.prototype, "on").mockImplementation(function (this: unknown, name: string, listener: (error?: Error) => void) {
    if (name === event) listeners.push(listener);
    return this as never;
  } as never);
  const query = Client.prototype.query as unknown as (sql: string) => Promise<unknown>;
  vi.spyOn(Client.prototype, "query").mockImplementation((async (sql: string) => {
    // The database has given the lock, and the connection ends before the caller goes on.
    if (sql.includes("pg_try_advisory_xact_lock")) listeners[0]!(event === "error" ? failure : undefined);
    return query(sql);
  }) as never);
  const run = vi.fn(async () => {});
  const error = await withDatabaseLock(Date.now() + 5000, new Error("deadline"), run).catch((reason: unknown) => reason);
  expect(run).not.toHaveBeenCalled();
  expect(error).toMatchObject({
    code: "EXTENSION_CHANGE_CONNECTION_LOST",
    message: "The change could not start: the connection to the database was lost. Try again.",
  });
  expect((error as Error).cause).toBe(event === "error" ? failure : undefined);
});

it.each([
  { state: "gives no answer any more", answer: () => new Promise(() => {}) },
  { state: "answers with an error", answer: async () => { throw new Error("terminating connection"); } },
  { state: "has no lock any more", answer: async () => ({ rows: [{ granted: false }] }) },
])("starts nothing when the lock's own connection $state after the second one was tried", async ({ answer }) => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  vi.useFakeTimers();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const query = Client.prototype.query as unknown as (sql: string) => Promise<unknown>;
  vi.spyOn(Client.prototype, "query").mockImplementation((async (sql: string) =>
    sql.includes("pg_locks") ? answer() : query(sql)) as never);
  const run = vi.fn(async () => {});
  const result = withDatabaseLock(Date.now() + 60_000, new Error("deadline"), run).catch((reason: unknown) => reason);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(run).not.toHaveBeenCalled();
  expect(await result).toMatchObject({
    code: "EXTENSION_CHANGE_CONNECTION_LOST",
    message: "The change could not start: the connection to the database was lost. Try again.",
  });
  expect(log).toHaveBeenCalledOnce();
  expect(db.calls.filter((call) => call === "end")).toHaveLength(2);
});

it("counts the wait in this process and the wait for the database as one", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  vi.useFakeTimers();
  let release = () => {};
  const running = withGlobalExtensionLifecycleLock(() => new Promise<void>((resolve) => { release = resolve; }));
  await vi.advanceTimersByTimeAsync(0);
  let error: Error | undefined;
  const run = vi.fn(async () => {});
  const waiting = withGlobalExtensionLifecycleLock(run, 2000).catch((reason: Error) => { error = reason; });
  await vi.advanceTimersByTimeAsync(1500);
  // From here on another server has the turn.
  db.granted = false;
  release();
  await running;
  await vi.advanceTimersByTimeAsync(499);
  expect(error).toBeUndefined();
  // The holder's own attempt, and one of the request that waits.
  expect(db.calls.filter((call) => call.includes("pg_try_advisory_xact_lock"))).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(error).toMatchObject({ code: "EXTENSION_CHANGE_IN_PROGRESS" });
  await waiting;
  expect(run).not.toHaveBeenCalled();
});

it("names the lost lock when the second connection fails for the same reason", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const listeners: Array<() => void> = [];
  vi.spyOn(Client.prototype, "on").mockImplementation(function (this: unknown, event: string, listener: () => void) {
    if (event === "end") listeners.push(listener);
    return this as never;
  } as never);
  const connect = Client.prototype.connect;
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce(connect).mockImplementationOnce(async () => {
    listeners[0]!();
    throw new Error("connect ECONNREFUSED");
  });
  const run = vi.fn(async () => {});
  await expect(withDatabaseLock(Date.now() + 5000, new Error("deadline"), run)).rejects.toMatchObject({ code: "EXTENSION_CHANGE_CONNECTION_LOST" });
  expect(run).not.toHaveBeenCalled();
});

it("does not turn a database error into a refused attempt", async () => {
  const { withDatabaseLock } = await import("../extension-lifecycle-database-lock");
  const { Client } = await import("pg");
  const failure = Object.assign(new Error("statement failed"), { code: "55P03" });
  vi.spyOn(Client.prototype, "query").mockImplementationOnce(async () => { throw failure; });
  await expect(withDatabaseLock(Date.now() + 5000, new Error("deadline"), vi.fn())).rejects.toBe(failure);
  expect(db.calls).toEqual(["connect", "end"]);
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

it("gives work that outlives an operation a turn of its own, after the lock is given back", async () => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const { Client } = await import("pg");
  const closing = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const late = vi.fn(async () => { db.calls.push("late"); });
  let leftover: Promise<void> | undefined;
  const operation = withGlobalExtensionLifecycleLock(async () => {
    // The check of the second connection is closed by now, so the next close is the lock's.
    vi.spyOn(Client.prototype, "end").mockImplementationOnce(async () => {
      closing.resolve();
      await closed.promise;
      db.calls.push("lock given back");
    });
    leftover = closing.promise.then(() => withGlobalExtensionLifecycleLock(late));
  });
  await closing.promise;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(late).not.toHaveBeenCalled();
  closed.resolve();
  await operation;
  await leftover;
  expect(db.calls.filter((call) => ["connect", "end", "late", "lock given back"].includes(call))).toEqual([
    "connect", "connect", "end", "lock given back",
    "connect", "connect", "end", "late", "end",
  ]);
});

it.each([
  { how: "both end well", parentFails: false, nestedFails: false },
  { how: "the nested one fails", parentFails: false, nestedFails: true },
  { how: "the outer one fails first", parentFails: true, nestedFails: false },
])("keeps the lock until an operation started inside, which nobody waits for, has ended ($how)", async ({ parentFails, nestedFails }) => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const goOn = Promise.withResolvers<void>();
  const [outer, inner] = [new Error("outer failed"), new Error("inner failed")];
  let nested: Promise<unknown> | undefined;
  const operation = withGlobalExtensionLifecycleLock(async () => {
    nested = withGlobalExtensionLifecycleLock(async () => {
      await goOn.promise;
      db.calls.push("nested writes");
      // One more inside the first, started when the outer one has ended already.
      void withGlobalExtensionLifecycleLock(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        db.calls.push("innermost writes");
      });
      if (nestedFails) throw inner;
    }).catch((error: unknown) => error);
    db.calls.push("outer ends");
    if (parentFails) throw outer;
  }).catch((error: unknown) => error);
  const next = withGlobalExtensionLifecycleLock(async () => { db.calls.push("next"); });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(db.calls.at(-1)).toBe("outer ends");
  goOn.resolve();
  expect(await operation).toBe(parentFails ? outer : undefined);
  expect(await nested).toBe(nestedFails ? inner : undefined);
  await next;
  expect(db.calls.filter((call) => /writes|ends|^end$|next/.test(call))).toEqual([
    // The first "end" is the check of the second connection.
    "end", "outer ends", "nested writes", "innermost writes", "end", "end", "next", "end",
  ]);
});

it.each([
  { left: "the outer call", fromNested: false },
  { left: "a nested call that nobody waits for", fromNested: true },
])("work that $left left behind waits until the last call of the turn has ended", async ({ fromNested }) => {
  const { withGlobalExtensionLifecycleLock } = await import("../materialize-agent-package");
  const goOn = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const leaveTimer = () => {
    setTimeout(() => {
      db.calls.push("timer fires");
      void withGlobalExtensionLifecycleLock(async () => { db.calls.push("late change"); }).then(late.resolve, late.reject);
    }, 20);
  };
  const operation = withGlobalExtensionLifecycleLock(async () => {
    if (fromNested) void withGlobalExtensionLifecycleLock(async () => { leaveTimer(); });
    else leaveTimer();
    void withGlobalExtensionLifecycleLock(async () => {
      db.calls.push("child starts");
      await goOn.promise;
      // The child's own handle is open, although the outer call has ended.
      await withGlobalExtensionLifecycleLock(async () => { db.calls.push("grandchild"); });
      db.calls.push("child ends");
    });
  });
  await vi.waitFor(() => expect(db.calls).toContain("timer fires"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(db.calls).not.toContain("late change");
  goOn.resolve();
  await operation;
  await late.promise;
  expect(db.calls.filter((call) => /timer|late|child/.test(call))).toEqual([
    "child starts", "timer fires", "grandchild", "child ends", "late change",
  ]);
  // Two turns: the late change asked the database for one of its own.
  expect(db.calls.filter((call) => call === "BEGIN" || call.startsWith("BEGIN"))).toHaveLength(2);
});
