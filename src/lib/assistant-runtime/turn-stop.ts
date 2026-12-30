import "server-only";

// The one way to stop a running answer on purpose (cinatra#7836). Whoever runs
// a turn opens its stop and hands the signal to `runAssistantTurn` as its
// `stopSignal`; whoever may stop it names the same key. Both check the access
// first.
//
// A stop reaches the turns that are open now, in this process. It is not kept
// for a turn that opens later, and `stopTurn` says whether there was one.
// On `globalThis`, because Next.js bundles a route and a server action apart.

const SLOT = Symbol.for("cinatra.assistant-turn-stops");
const registry = globalThis as unknown as Record<symbol, Map<string, Set<AbortController>> | undefined>;
const open = (registry[SLOT] ??= new Map<string, Set<AbortController>>());

/** Open the stop of one turn. Call `close` when the turn has ended. Turns under
 *  one key (a message that was sent twice) each have a stop of their own. */
export function openTurnStop(key: string): { signal: AbortSignal; close: () => void } {
  const controller = new AbortController();
  const turns = open.get(key) ?? new Set<AbortController>();
  open.set(key, turns.add(controller));
  return {
    signal: controller.signal,
    close: () => {
      turns.delete(controller);
      if (turns.size === 0 && open.get(key) === turns) open.delete(key);
    },
  };
}

/** Stop every open turn with this key. False when none is open. */
export function stopTurn(key: string): boolean {
  const turns = open.get(key);
  if (!turns) return false;
  const reason = new Error("The answer was stopped.");
  reason.name = "AbortError";
  for (const controller of turns) controller.abort(reason);
  return true;
}
