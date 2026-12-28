// Agent ROLE resolution (cinatra#151 Stage 5b) — activation + fail-loud pins.
//
// The host-required roles are claimed by cinatra.systemExtensions
// members (present in EVERY universe by the required lock), so the committed
// generated bindings MUST resolve all of them — and an unknown role must
// fail LOUD with the descriptive regeneration message, never a silent
// fallback.

import { describe, it, expect } from "vitest";
import { requireAgentRole, agentRoleDirSlug, type KnownAgentRole } from "../agent-roles";
import { GENERATED_AGENT_ROLE_BINDINGS } from "@/lib/generated/agent-bindings";
import * as agentBindings from "@/lib/generated/agent-bindings";
import * as agentRoles from "../agent-roles";

// red-first-expect: no package claims the role "new-agent-rule-check"
const REQUIRED_ROLES: KnownAgentRole[] = ["agent-author", "new-agent-rule-check"];

describe("requireAgentRole — activation", () => {
  it.each(REQUIRED_ROLES)("%s resolves from the committed generated bindings", (role) => {
    const pkg = requireAgentRole(role);
    expect(pkg).toMatch(/^@[\w-]+\/[\w-]+$/);
    expect(GENERATED_AGENT_ROLE_BINDINGS[role]).toBe(pkg);
  });

  it("every required role has EXACTLY ONE claimant (uniqueness held at generation)", () => {
    const claimants = REQUIRED_ROLES.map((r) => requireAgentRole(r));
    expect(new Set(claimants).size).toBe(claimants.length);
  });

  it("the reviewer lane packages are the declared new-agent reviewers, in lane order", async () => {
    const { REVIEWER_LANE_PACKAGES } = await import("../agent-creation-review");
    expect(REVIEWER_LANE_PACKAGES).toEqual(
      agentRoles.declaredNewAgentReviewers().map((r) => r.packageName),
    );
    expect(REVIEWER_LANE_PACKAGES.length).toBeGreaterThan(0);
  });
});

describe("requireAgentRole — fail-loud", () => {
  it("throws a descriptive error naming the role and the regeneration step", () => {
    expect(() => requireAgentRole("agent-nonexistent" as KnownAgentRole)).toThrow(
      /no package claims the role "agent-nonexistent"[\s\S]*generate-extension-manifest/,
    );
  });
});

describe("agentRoleDirSlug", () => {
  it.each(REQUIRED_ROLES)("derives the install-dir slug from the %s package name", (role) => {
    expect(agentRoleDirSlug(role)).toBe(requireAgentRole(role).split("/")[1]);
  });
});

describe("declaredNewAgentReviewers — the committed generated list (cinatra#5378)", () => {
  it("returns exactly what the generator wrote", () => {
    expect(agentRoles.declaredNewAgentReviewers).toBeTypeOf("function");
    expect(Array.isArray(agentBindings.GENERATED_NEW_AGENT_REVIEWERS)).toBe(true);
    // A declaration without kinds reviews agents only (cinatra#6305).
    const reviewersOfAgents = agentBindings.GENERATED_NEW_AGENT_REVIEWERS.filter((r) =>
      (r.kinds ?? ["agent"]).includes("agent"),
    ).map(({ lane, packageName, skipOneStepFlow }) => ({ lane, packageName, skipOneStepFlow }));
    expect(agentRoles.declaredNewAgentReviewers()).toEqual(reviewersOfAgents);
  });

  it.each(["artifact", "skill"] as const)("names a reviewer for a proposed %s (cinatra#6305)", (kind) => {
    expect(agentRoles.declaredCreationReviewers(kind).length).toBeGreaterThan(0);
  });
});
