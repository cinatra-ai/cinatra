import "server-only";
/**
 * Lets the server look at the messages that wait (cinatra#7965): when an answer has ended
 * here, and every few seconds. The timer is for what no answer of this process ends: its
 * server died, a page was closed in the middle of a change, or another server had no
 * listener yet. Nothing here decides anything, and the assistant with all its modules is
 * loaded only when something waits.
 */
import { setTimeout as delay } from "node:timers/promises";

import { onAnswerEnded } from "@/lib/assistant-runtime/answer-run";
import { lanesOfAnswer, lanesToLookAt, type WaitingLane } from "@/lib/assistant-waiting-store";
import { outsideRequests } from "@/lib/outside-requests";

/** How often each server looks. It is also the longest wait after an open card. */
const ROUND_MS = 5_000;
/** So many looks at the same time: one can wait for the connection to a provider. */
const LOOKS_AT_ONCE = 5;

async function lookAtEach(lanes: Promise<WaitingLane[]>): Promise<void> {
  try {
    const found = await lanes;
    if (found.length === 0) return;
    const { lookAtWaiting } = await import("@/lib/assistant-runtime/waiting-messages");
    const next = found.values();
    await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, async () => {
      for (const lane of next) await lookAtWaiting(lane);
    }));
  } catch (err) {
    console.error("[waiting-messages] the server could not look:", err instanceof Error ? err.message : err);
  }
}

/** Called once, when the server starts. `signal` ends the timer. */
export function watchWaitingMessages(signal?: AbortSignal): void {
  // The request in which an answer ends belongs to one person. Nothing of it goes on here.
  onAnswerEnded((runId) => void outsideRequests(() => lookAtEach(lanesOfAnswer(runId))));
  void (async () => {
    while (!signal?.aborted) {
      await delay(ROUND_MS, undefined, { ref: false });
      await lookAtEach(lanesToLookAt());
    }
  })();
}
