// cinatra#7965: from the start of the server on, messages that wait are sent. This is the
// only caller in production, so without the phase they would wait for ever.
import { expect, it, vi } from "vitest";

const watchWaitingMessages = vi.hoisted(() => vi.fn());
vi.mock("@/lib/assistant-runtime/watch-waiting-messages", () => ({ watchWaitingMessages }));

it("starts to look at the messages that wait, and never keeps a server from starting", async () => {
  const { waitingMessagesPhases } = (await import("@/lib/boot/phases/waiting-messages").catch(() => ({}))) as
    Partial<typeof import("@/lib/boot/phases/waiting-messages")>;
  expect(waitingMessagesPhases, "the start has a phase for them").toBeTypeOf("function");
  const phases = waitingMessagesPhases!();
  expect(phases.map(({ name, policy }) => [name, policy])).toEqual([["waiting-messages", "retryable"]]);
  await phases[0]!.run();
  expect(watchWaitingMessages).toHaveBeenCalledExactlyOnceWith();
});
