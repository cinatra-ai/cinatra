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

  function finish() {
    if (failures.length) {
      throw new Error(`Cleanup failed for ${failures.join(", ")}.`);
    }
  }

  return { attempt, finish };
}
