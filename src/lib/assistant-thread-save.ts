import "server-only";

import { readChatThreadOwnershipById } from "@/lib/chat-thread-store";
import { upsertChatThreadInDatabase } from "@/lib/database";

/**
 * Save a chat for the owner and team this request was checked against. The write
 * fails when the stored chat has others by then (cinatra#7807); that answers
 * `false`, and every other failure is thrown on.
 */
export function saveForCheckedOwner(
  thread: Parameters<typeof upsertChatThreadInDatabase>[0],
  options?: Parameters<typeof upsertChatThreadInDatabase>[1],
): boolean {
  try {
    upsertChatThreadInDatabase(thread, options);
    return true;
  } catch (error) {
    const stored = readChatThreadOwnershipById(thread.id);
    const unchanged =
      !stored ||
      (stored.ownerUserId === (thread.ownerUserId ?? null) && stored.teamId === (thread.teamId ?? null));
    if (unchanged) throw error;
    return false;
  }
}
