import { AsyncLocalStorage } from "node:async_hooks";

const phase = new AsyncLocalStorage<{ active: boolean }>();

export function inBootPhase() {
  return phase.getStore()?.active === true;
}

export async function duringBootPhase<T>(run: () => T | Promise<T>) {
  const scope = { active: true };
  try {
    return await phase.run(scope, run);
  } finally {
    // Background services started here must not inherit startup waits forever.
    scope.active = false;
  }
}
