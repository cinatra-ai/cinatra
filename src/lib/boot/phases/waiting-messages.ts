// The messages that wait in the chat (cinatra#7965): from here on this process sends them.
//
// AFTER the extensions are activated and the provider is configured: an answer needs both.
// `retryable`: without it the messages wait, and another server sends them.
//
// Deliberately NOT importing "server-only": unit tests import the phase list.

import type { BootPhase } from "@/lib/boot/boot-phase";

export function waitingMessagesPhases(): BootPhase[] {
  return [
    {
      name: "waiting-messages",
      policy: "retryable",
      run: async () => {
        const { watchWaitingMessages } = await import("@/lib/assistant-runtime/watch-waiting-messages");
        watchWaitingMessages();
      },
    },
  ];
}
