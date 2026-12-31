import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

// When a line about an installed package is written (cinatra#7013). The dispatcher can still
// refuse a package when the pipeline has finished, so a line of the pipeline waits for it.
// The two can be in different copies of this module (the startup sets the hook between them),
// so the scope is held once for all copies.
const HELD_KEY = Symbol.for("@cinatra-ai/extensions:install-log-scope/v1");
const holder = globalThis as typeof globalThis & { [HELD_KEY]?: AsyncLocalStorage<Array<() => void>> };
const heldLogs = (holder[HELD_KEY] ??= new AsyncLocalStorage());

/** Runs one installation of one package. What is logged in it is written when it has succeeded, and dropped when it throws. */
export async function withInstallLogHeld<T>(install: () => Promise<T>): Promise<T> {
  const logs: Array<() => void> = [];
  const result = await heldLogs.run(logs, install);
  for (const log of logs) log();
  return result;
}

/** Logs at once, or when the installation around it has succeeded. */
export function logWhenInstalled(log: () => void): void {
  const held = heldLogs.getStore();
  if (held) held.push(log);
  else log();
}
