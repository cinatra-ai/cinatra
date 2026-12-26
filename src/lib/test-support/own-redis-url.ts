export function hasOwnRedisUrl(): boolean {
  return Boolean(process.env.REDIS_URL?.trim());
}

export function requireOwnRedisUrl(suite: string): void {
  if (!hasOwnRedisUrl()) {
    throw new Error(`Set REDIS_URL to a dedicated Redis instance for ${suite}.`);
  }
}

export function scheduleCleanup() {
  const failures: string[] = [];

  async function attempt(name: string, action: () => unknown) {
    try {
      await action();
    } catch {
      // Driver errors can include connection details.
      failures.push(name);
    }
  }

  async function finish() {
    const runtime = globalThis.__cinatraBackgroundJobRuntime;
    if (runtime) {
      const { worker, queue } = runtime;
      // BullMQ borrows both Redis clients from the runtime.
      if (worker) {
        await attempt("worker", () => worker.close());
        await attempt("worker Redis client", () =>
          (worker.opts.connection as { disconnect(): void }).disconnect(),
        );
      }
      await attempt("queue", () => queue.close());
      await attempt("queue Redis client", () =>
        (queue.opts.connection as { disconnect(): void }).disconnect(),
      );
      globalThis.__cinatraBackgroundJobRuntime = undefined;
    }
    if (failures.length) {
      throw new Error(`Cleanup failed for ${failures.join(", ")}.`);
    }
  }

  return { attempt, finish };
}
