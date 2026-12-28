import { vi } from "vitest";

vi.mock("../packages/agents/src/extension-lifecycle-database-lock", async (original) => ({
  ...await original<typeof import("../packages/agents/src/extension-lifecycle-database-lock")>(),
  withDatabaseLock: (_deadline: number, _timeout: Error, fn: () => Promise<unknown>) => fn(),
  assertExtensionLifecycleLockHeld: async () => {},
  bindToExtensionLifecycleLock: async () => {},
}));
