// cinatra#5378: the read of the agents that declare, in their own manifests,
// that they review a newly created agent. The generated list is replaced by
// made-up agents of scope example-org.

import { describe, it, expect, vi, beforeEach } from "vitest";

const generated = vi.hoisted(() => ({
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean }>,
}));

vi.mock("@/lib/generated/agent-bindings", () => ({
  GENERATED_AGENT_ROLE_BINDINGS: {},
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return generated.reviewers;
  },
}));

import * as agentRoles from "../agent-roles";

function read() {
  expect(agentRoles.declaredNewAgentReviewers).toBeTypeOf("function");
  return agentRoles.declaredNewAgentReviewers();
}

describe("declaredNewAgentReviewers", () => {
  beforeEach(() => {
    generated.reviewers = [];
  });

  it("returns an empty list when no agent declares it", () => {
    expect(read()).toEqual([]);
  });

  it("returns a declared agent with its lane and its one-step flag", () => {
    generated.reviewers = [
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true },
    ];
    expect(read()).toEqual([
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true },
    ]);
  });

  it("returns two declared agents, both, in the generated order", () => {
    generated.reviewers = [
      { lane: "cost-check", packageName: "@example-org/cost-check-agent", skipOneStepFlow: false },
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true },
    ];
    expect(read().map((r) => r.lane)).toEqual(["cost-check", "style-check"]);
    expect(read().map((r) => r.packageName)).toEqual([
      "@example-org/cost-check-agent",
      "@example-org/style-check-agent",
    ]);
  });

  it("returns a copy: a change to the result does not reach the next read", () => {
    generated.reviewers = [
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: false },
    ];
    const first = read();
    first[0]!.skipOneStepFlow = true;
    first.push({ lane: "cost-check", packageName: "@example-org/cost-check-agent", skipOneStepFlow: false });
    expect(read()).toEqual([
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: false },
    ]);
  });
});
