import { describe, expect, it } from "vitest";

import { mergeReviewLanes, restampLaneSource } from "../review-merge";
import type { ReviewFinding } from "../validate-agent-json";

function finding(
  code: string,
  severity: ReviewFinding["severity"],
  source: ReviewFinding["source"],
): ReviewFinding {
  return { code, severity, message: `message ${code}`, source };
}

describe("mergeReviewLanes", () => {
  it("lists lint findings first, then each advisory lane in the given order", () => {
    const lint = [
      finding("L1", "blocker", "agent-lint-policy"),
      finding("L2", "suggestion", "agent-lint-policy"),
    ];
    const laneA = [finding("A1", "warning", "agent-alpha")];
    const laneB = [
      finding("B1", "suggestion", "agent-beta"),
      finding("B2", "warning", "agent-beta"),
    ];

    const report = mergeReviewLanes({
      lintFindings: lint,
      advisoryFindings: [laneA, laneB],
    });
    expect(report.findings.map((f) => f.code)).toEqual([
      "L1",
      "L2",
      "A1",
      "B1",
      "B2",
    ]);

    const reversed = mergeReviewLanes({
      lintFindings: lint,
      advisoryFindings: [laneB, laneA],
    });
    expect(reversed.findings.map((f) => f.code)).toEqual([
      "L1",
      "L2",
      "B1",
      "B2",
      "A1",
    ]);
  });

  it("splits findings by severity and downgrades advisory blockers", () => {
    const report = mergeReviewLanes({
      lintFindings: [finding("L1", "blocker", "agent-lint-policy")],
      advisoryFindings: [
        [
          finding("A1", "blocker", "agent-alpha"),
          finding("A2", "suggestion", "agent-alpha"),
        ],
      ],
    });
    expect(report.blockers.map((f) => f.code)).toEqual(["L1"]);
    expect(report.warnings.map((f) => f.code)).toEqual(["A1"]);
    expect(report.suggestions.map((f) => f.code)).toEqual(["A2"]);
    expect(report.findings.find((f) => f.code === "A1")?.severity).toBe(
      "warning",
    );
  });

  it("returns the lint findings only when there are no advisory lanes", () => {
    const lint = [
      finding("L1", "blocker", "agent-lint-policy"),
      finding("L2", "warning", "agent-lint-policy"),
    ];
    const report = mergeReviewLanes({
      lintFindings: lint,
      advisoryFindings: [],
    });
    expect(report.findings).toEqual(lint);
    expect(report.blockers).toEqual([lint[0]]);
    expect(report.warnings).toEqual([lint[1]]);
    expect(report.suggestions).toEqual([]);
  });

  // red-first-expect: expected [Function] to throw an error
  it("reads only the declared advisoryFindings list, not per-reviewer named lanes", () => {
    // The form of the route's three former request fields. Each named lane
    // would have to be read by name; the merge takes the declared list only,
    // so a call that passes the named lanes instead of it is refused rather
    // than merged without their findings.
    const named = {
      lintFindings: [finding("L1", "suggestion", "agent-lint-policy")],
      securityFindings: [finding("S1", "warning", "agent-security-reviewer")],
      codeFindings: [finding("C1", "warning", "agent-code-reviewer")],
      plannerFindings: [finding("P1", "suggestion", "agent-planner")],
    };
    expect(() => mergeReviewLanes(named as never)).toThrow();
  });
});

describe("restampLaneSource", () => {
  it("overwrites the source of every finding", () => {
    const out = restampLaneSource(
      [finding("A1", "blocker", "agent-lint-policy")],
      "agent-alpha",
    );
    expect(out[0].source).toBe("agent-alpha");
  });
});
