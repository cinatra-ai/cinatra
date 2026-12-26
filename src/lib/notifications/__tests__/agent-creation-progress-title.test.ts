import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { agentCreationProgressTitle } from "../../../../packages/notifications/src/service";

describe("agentCreationProgressTitle", () => {
  // red-first-expect: agentCreationProgressTitle is not a function
  it("gives a core step its fixed title", () => {
    expect(agentCreationProgressTitle("queued")).toBe("Queued");
    expect(agentCreationProgressTitle("syncing_skills")).toBe("Syncing skills");
    expect(agentCreationProgressTitle("validating")).toBe("Validating");
    expect(agentCreationProgressTitle("writing_files")).toBe("Writing files");
    expect(agentCreationProgressTitle("review_started")).toBe("Review started");
    expect(agentCreationProgressTitle("review_done")).toBe("Review done");
  });

  // red-first-expect: agentCreationProgressTitle is not a function
  it("reads the title of a declared reviewer lane off its milestone id", () => {
    expect(agentCreationProgressTitle("example_alpha_running")).toBe(
      "Example alpha running",
    );
    expect(agentCreationProgressTitle("planner_running")).toBe("Planner running");
    expect(agentCreationProgressTitle("code_review_running")).toBe(
      "Code review running",
    );
    expect(agentCreationProgressTitle("security_review_running")).toBe(
      "Security review running",
    );
  });
});
