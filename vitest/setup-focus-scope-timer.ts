import { afterEach, vi } from "vitest";

const realSetTimeout = setTimeout;

async function waitForFocusScopeUnmount() {
  if (typeof window === "undefined") return;

  // Radix defers unmount autofocus until after cleanup and still needs jsdom's CustomEvent.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
}

afterEach(waitForFocusScopeUnmount);
