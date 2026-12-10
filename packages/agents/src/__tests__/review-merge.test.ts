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
  // red-first-expect: perLane.securityFindings is not iterable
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
});

describe("mergeReviewLanes with the route's three named lanes", () => {
  it("merges them as security, code, planner exactly as the old call did", () => {
    const lint = [finding("L1", "blocker", "agent-lint-policy")];
    const security = [
      finding("S1", "blocker", "agent-security-reviewer"),
      finding("S2", "suggestion", "agent-security-reviewer"),
    ];
    const code = [finding("C1", "warning", "agent-code-reviewer")];
    const planner = [finding("P1", "suggestion", "agent-planner")];

    const named = mergeReviewLanes({
      lintFindings: lint,
      securityFindings: security,
      codeFindings: code,
      plannerFindings: planner,
    });
    expect(named.findings.map((f) => f.code)).toEqual([
      "L1",
      "S1",
      "S2",
      "C1",
      "P1",
    ]);
    expect(named.blockers.map((f) => f.code)).toEqual(["L1"]);
    expect(named.warnings.map((f) => f.code)).toEqual(["S1", "C1"]);
    expect(named.suggestions.map((f) => f.code)).toEqual(["S2", "P1"]);

    const declared = mergeReviewLanes({
      lintFindings: lint,
      advisoryFindings: [security, code, planner],
    });
    expect(declared).toEqual(named);
  });

  it("refuses an input that passes both forms", () => {
    expect(() =>
      mergeReviewLanes({
        lintFindings: [],
        securityFindings: [],
        codeFindings: [],
        plannerFindings: [],
        advisoryFindings: [],
      } as never),
    ).toThrow(/not both/);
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
