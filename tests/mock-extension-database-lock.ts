import { vi } from "vitest";

vi.mock("@cinatra-ai/agents/extension-lifecycle-database-lock", async (original) => ({
  ...await original<typeof import("@cinatra-ai/agents/extension-lifecycle-database-lock")>(),
  withDatabaseLock: (_deadline: number, _timeout: Error, fn: () => Promise<unknown>) => fn(),
  assertExtensionLifecycleLockHeld: async () => {},
}));
