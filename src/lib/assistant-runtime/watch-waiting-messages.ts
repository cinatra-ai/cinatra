import "server-only";
/**
 * Lets the server look at the messages that wait (cinatra#7965): when an answer has ended
 * here, after each action of a person, and every few seconds. The timer is for what nobody
 * here does: a server died, a page was closed in the middle of a change, or another server
 * had no listener yet. Nothing here decides anything, and the assistant with all its modules is
 * loaded only when something waits.
 *
 * A LOOK THAT DOES NOT COME BACK HOLDS NOBODY ELSE. It asks a provider and a database, and
 * a connection can go silent. The others wait for it a moment only, and the log names it.
 */
import { setTimeout as delay } from "node:timers/promises";

import { onAnswerEnded } from "@/lib/assistant-runtime/answer-run";
import { lanesOfAnswer, lanesToLookAt, type WaitingLane } from "@/lib/assistant-waiting-store";

/** How often each server looks. It is also the longest wait after an open card. */
const ROUND_MS = 5_000;
/** So many looks at the same time: one can wait for the connection to a provider. */
const LOOKS_AT_ONCE = 5;

/** So long the others wait for one look. It goes on, because it can be right and slow. */
const SLOW_MS = 5_000;
/** So long the timer does not look again at a conversation whose look has not come back. After
 *  that the look counts as lost. Two at the same time send a message once all the same. */
const LOST_MS = 60_000;

/** The looks of this server that have not come back, and since when. */
const open = new Map<string, { since: number }>();
const nameOf = ({ threadId, place }: WaitingLane) => JSON.stringify([threadId, place]);
const isOpen = (lane: WaitingLane) => (open.get(nameOf(lane))?.since ?? -Infinity) > performance.now() - LOST_MS;

/** Wait for a look, but not for ever. */
async function inTime(lane: WaitingLane, look: (lane: WaitingLane) => Promise<void>): Promise<void> {
  const name = nameOf(lane);
  const own = { since: performance.now() };
  open.set(name, own);
  const back = look(lane).then(() => {
    if (open.get(name) === own) open.delete(name);
    return true;
  });
  if (await Promise.race([back, delay(SLOW_MS, false, { ref: false })])) return;
  console.error(`[waiting-messages] the look at ${lane.threadId} has not come back after ${SLOW_MS / 1000} s. The others go on.`);
}

async function lookAtEach(lanes: Promise<WaitingLane[]>): Promise<void> {
  try {
    const found = await lanes;
    if (found.length === 0) return;
    const { lookAtWaiting } = await import("@/lib/assistant-runtime/waiting-messages");
    const next = found.values();
    await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, async () => {
      for (const lane of next) await inTime(lane, lookAtWaiting);
    }));
  } catch (err) {
    console.error("[waiting-messages] the server could not look:", err instanceof Error ? err.message : err);
  }
}

/** The lanes with a look for a person. True: the person did something after it had begun. */
const lookedAt = new Map<string, boolean>();
/** A person did something in this lane. The person does not wait for the look. A look reads the
 *  whole conversation, so ten clicks in a second make two looks and not ten. */
export function lookSoon(lane: WaitingLane): void {
  const name = nameOf(lane);
  if (lookedAt.has(name)) return void lookedAt.set(name, true);
  lookedAt.set(name, false);
  void lookAtEach(Promise.resolve([lane])).then(() => {
    const again = lookedAt.get(name);
    lookedAt.delete(name);
    if (again) lookSoon(lane);
  });
}

/** Called once, when the server starts. `signal` ends the timer. */
export function watchWaitingMessages(signal?: AbortSignal): void {
  onAnswerEnded((runId) => void lookAtEach(lanesOfAnswer(runId)));
  void (async () => {
    while (!signal?.aborted) {
      await delay(ROUND_MS, undefined, { ref: false });
      await lookAtEach(lanesToLookAt().then((lanes) => lanes.filter((lane) => !isOpen(lane))));
    }
  })();
}
