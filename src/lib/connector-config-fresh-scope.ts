import { AsyncLocalStorage } from "node:async_hooks";

// Server only. It imports nothing of the application, so that the database module can import it.

// The route opens the scope and the service registered at startup reads it from another module copy.
/** Fresh at every read, or what the first read of each connector's config gave. */
type Scope = "each read" | Map<string, unknown>;
const FRESH_CONNECTOR_READS_KEY = Symbol.for("@cinatra-ai/host:fresh-connector-reads-als/v1");
const holder = globalThis as typeof globalThis & {
  [FRESH_CONNECTOR_READS_KEY]?: AsyncLocalStorage<Scope>;
};
const freshConnectorReads = (holder[FRESH_CONNECTOR_READS_KEY] ??= new AsyncLocalStorage<Scope>());

// Scope fresh reads to the caller, including connector calls after an await.
export function withFreshConnectorConfig<T>(read: () => T): T {
  return freshConnectorReads.run("each read", read);
}

/**
 * One reading for a decision: each connector's config is read as it is stored now, once, and every further read in the
 * call gets the same. A call inside such a call shares its reading.
 */
export function withOneConnectorConfigReading<T>(decide: () => T): T {
  return freshConnectorReads.getStore() instanceof Map ? decide() : freshConnectorReads.run(new Map(), decide);
}

/** What a read in the current scope gets, with `readStored` for the stored value; nothing outside such a scope. */
export function readConnectorConfigInScope<T>(key: string, readStored: () => T): { value: T } | undefined {
  const scope = freshConnectorReads.getStore();
  if (!(scope instanceof Map)) return scope && { value: readStored() };
  if (!scope.has(key)) scope.set(key, readStored());
  return { value: scope.get(key) as T };
}
