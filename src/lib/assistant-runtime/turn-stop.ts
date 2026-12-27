import "server-only";

// The one way to stop a running answer on purpose (cinatra#7836). Whoever runs
// a turn opens its stop and hands the signal to `runAssistantTurn`; whoever may
// stop it names the same key. The caller checks the access first.
//
// Held in this process: a stop reaches the turns of the process that runs them.
// On `globalThis`, because Next.js bundles a route and a server action apart.

type Entry = { controller: AbortController; early?: ReturnType<typeof setTimeout> };

/** How long a stop waits for a turn that has not opened yet. */
const EARLY_STOP_MS = 60_000;

const SLOT = Symbol.for("cinatra.assistant-turn-stops");
const registry = globalThis as unknown as Record<symbol, Map<string, Entry> | undefined>;
const stops = (registry[SLOT] ??= new Map<string, Entry>());

/** Open the stop of one turn. Call `close` when the turn has ended. */
export function openTurnStop(key: string): { signal: AbortSignal; close: () => void } {
  const entry = stops.get(key) ?? { controller: new AbortController() };
  clearTimeout(entry.early);
  stops.set(key, entry);
  return {
    signal: entry.controller.signal,
    close: () => {
      if (stops.get(key) === entry) stops.delete(key);
    },
  };
}

/** Stop the turn with this key. A stop that comes before its turn is kept for it. */
export function stopTurn(key: string): void {
  let entry = stops.get(key);
  if (!entry) {
    entry = { controller: new AbortController() };
    entry.early = setTimeout(() => stops.delete(key), EARLY_STOP_MS);
    entry.early.unref?.();
    stops.set(key, entry);
  }
  const reason = new Error("The answer was stopped.");
  reason.name = "AbortError";
  entry.controller.abort(reason);
}
