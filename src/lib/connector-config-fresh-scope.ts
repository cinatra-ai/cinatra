import { AsyncLocalStorage } from "node:async_hooks";

// Server only. It imports nothing of the application, so that the database module can import it.

// The route opens the scope and the service registered at startup reads it from another module copy.
const FRESH_CONNECTOR_READS_KEY = Symbol.for("@cinatra-ai/host:fresh-connector-reads-als/v1");
const holder = globalThis as typeof globalThis & {
  [FRESH_CONNECTOR_READS_KEY]?: AsyncLocalStorage<boolean>;
};
const freshConnectorReads = (holder[FRESH_CONNECTOR_READS_KEY] ??= new AsyncLocalStorage<boolean>());

// Scope fresh reads to the caller, including connector calls after an await.
export function withFreshConnectorConfig<T>(read: () => T): T {
  return freshConnectorReads.run(true, read);
}

/** Whether the current call stands in such a scope. */
export function readsConnectorConfigFresh(): boolean {
  return freshConnectorReads.getStore() === true;
}
