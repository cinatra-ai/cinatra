import { AsyncLocalStorage } from "node:async_hooks";
import type { CanonicalTransaction } from "./canonical-store";

type Hold = {
  tx: CanonicalTransaction;
  open: boolean;
  signals: Array<() => void>;
};

// The store and lifecycle primitive can come from different bundles.
const key = Symbol.for("cinatra.held-installed-row");
const shared = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Hold> };
const storage = (shared[key] ??= new AsyncLocalStorage<Hold>());

function currentHold() {
  const hold = storage.getStore();
  return hold?.open ? hold : undefined;
}

export function heldTransaction() {
  return currentHold()?.tx;
}

export function deferUntilRowReleased(signal: () => void): boolean {
  const hold = currentHold();
  if (!hold) return false;
  hold.signals.push(signal);
  return true;
}

export async function runHeldTransaction<T>(
  db: Pick<CanonicalTransaction, "transaction">,
  run: (tx: CanonicalTransaction) => Promise<T>,
): Promise<T> {
  const parent = currentHold();
  const signals = parent?.signals ?? [];
  try {
    return await db.transaction(async (tx) => {
      const hold = { tx, open: true, signals };
      try {
        return await storage.run(hold, run, tx);
      } finally {
        // Detached work inherits this object even after the connection returns.
        hold.open = false;
      }
    });
  } finally {
    // A savepoint leaves the outer transaction in charge of delivery.
    if (!parent) for (const signal of signals) signal();
  }
}
