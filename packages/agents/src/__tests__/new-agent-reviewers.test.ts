// cinatra#5378: the read of the agents that declare, in their own manifests,
// that they review a newly created agent. The generated list is replaced by
// made-up agents of scope example-org.

import { describe, it, expect, vi, beforeEach } from "vitest";

const generated = vi.hoisted(() => ({
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean; kinds?: string[] }>,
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

// cinatra#6305: a declaration names the kinds of new package an agent reviews;
// one without kinds reviews new agents only.
describe("the kinds a declared reviewer reviews (cinatra#6305)", () => {
  beforeEach(() => {
    generated.reviewers = [];
  });

  function readKind(kind: "agent" | "artifact" | "skill") {
    expect(agentRoles.declaredCreationReviewers).toBeTypeOf("function");
    return agentRoles.declaredCreationReviewers(kind);
  }

  it("leaves a reviewer declared only for other kinds out of the new-agent reviewers", () => {
    generated.reviewers = [
      { lane: "cost-check", packageName: "@example-org/cost-check-agent", skipOneStepFlow: false, kinds: ["artifact", "skill"] },
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true },
      { lane: "tone-check", packageName: "@example-org/tone-check-agent", skipOneStepFlow: false, kinds: ["agent", "skill"] },
    ];
    expect(read()).toEqual([
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true },
      { lane: "tone-check", packageName: "@example-org/tone-check-agent", skipOneStepFlow: false },
    ]);
  });

  it("lists the reviewers of a kind, each with every kind it reviews", () => {
    generated.reviewers = [
      { lane: "cost-check", packageName: "@example-org/cost-check-agent", skipOneStepFlow: false, kinds: ["artifact", "skill"] },
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true },
      { lane: "tone-check", packageName: "@example-org/tone-check-agent", skipOneStepFlow: false, kinds: ["agent", "skill"] },
    ];
    expect(readKind("artifact")).toEqual([
      { lane: "cost-check", packageName: "@example-org/cost-check-agent", skipOneStepFlow: false, kinds: ["artifact", "skill"] },
    ]);
    expect(readKind("skill").map((r) => r.lane)).toEqual(["cost-check", "tone-check"]);
    expect(readKind("agent")).toEqual([
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: true, kinds: ["agent"] },
      { lane: "tone-check", packageName: "@example-org/tone-check-agent", skipOneStepFlow: false, kinds: ["agent", "skill"] },
    ]);
  });

  it("gives an empty list for a kind no reviewer declares", () => {
    generated.reviewers = [
      { lane: "style-check", packageName: "@example-org/style-check-agent", skipOneStepFlow: false },
    ];
    expect(readKind("artifact")).toEqual([]);
  });

  it("returns a copy: a change to the kinds of a result does not reach the next read", () => {
    generated.reviewers = [
      { lane: "cost-check", packageName: "@example-org/cost-check-agent", skipOneStepFlow: false, kinds: ["skill"] },
    ];
    readKind("skill")[0]!.kinds.push("agent");
    expect(readKind("skill")[0]!.kinds).toEqual(["skill"]);
    expect(generated.reviewers[0]!.kinds).toEqual(["skill"]);
  });
});
