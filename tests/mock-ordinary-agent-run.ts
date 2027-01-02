import { vi } from "vitest";

// The run of a unit test is an ordinary one (cinatra#6310): without a database the real look limits every run. A test
// of the limits gives this stand-in another answer.
vi.mock("../src/lib/authz/test-agent-run", async (original) => ({
  ...await original<typeof import("../src/lib/authz/test-agent-run")>(),
  isTestAgentRun: vi.fn(async () => false),
}));
