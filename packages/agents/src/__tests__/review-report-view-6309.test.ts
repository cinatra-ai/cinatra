/**
 * cinatra#6309 — the approval screen reads the stored review report of a
 * proposed agent: findings grouped by severity with their lane, and a review
 * error, a refusing blocker and a taken package name as sentences.
 */
import { describe, expect, it } from "vitest";

import {
  FIXED_RULE_CHECK_LANE,
  groupReviewFindings,
  readReviewReportView,
  reviewFindingLane,
} from "../review-report-view";

const report = (findings: unknown[], extra: Record<string, unknown> = {}) => ({
  ok: true,
  blockers: findings.filter((f) => (f as { severity?: string }).severity === "blocker"),
  warnings: findings.filter((f) => (f as { severity?: string }).severity === "warning"),
  suggestions: findings.filter((f) => (f as { severity?: string }).severity === "suggestion"),
  findings,
  // As the review stores them: each lane by its source, `agent-<lane>`.
  ranAdvisoryAgents: ["agent-code-reviewer"],
  ranPolicyAgent: "@acme/example-policy-agent",
  ...extra,
});

describe("reviewFindingLane", () => {
  it("names the fixed rule check for its two sources", () => {
    expect(reviewFindingLane("rule-check")).toBe(FIXED_RULE_CHECK_LANE);
    expect(reviewFindingLane("deterministic")).toBe(FIXED_RULE_CHECK_LANE);
  });

  it("names the review agent of a declared lane", () => {
    expect(reviewFindingLane("agent-code-reviewer")).toBe("Review agent: code-reviewer");
  });

  it("names an absent source as unknown", () => {
    expect(reviewFindingLane(undefined)).toBe("Unknown lane");
  });
});

describe("groupReviewFindings", () => {
  it("groups a warning and a suggestion from two lanes by severity, each with its lane", () => {
    const groups = groupReviewFindings(
      report([
        { code: "S1", severity: "suggestion", message: "Name the step.", source: "agent-code-reviewer" },
        { code: "W1", severity: "warning", message: "The prompt is long.", source: "rule-check", location: "$.a" },
      ]),
    );
    expect(groups).toEqual([
      {
        severity: "warning",
        title: "Warnings",
        findings: [{ code: "W1", lane: FIXED_RULE_CHECK_LANE, message: "The prompt is long.", location: "$.a" }],
      },
      {
        severity: "suggestion",
        title: "Suggestions",
        findings: [{ code: "S1", lane: "Review agent: code-reviewer", message: "Name the step." }],
      },
    ]);
  });

  it("puts blockers first and keeps the report's order inside a group", () => {
    const groups = groupReviewFindings(
      report([
        { code: "W1", severity: "warning", message: "first", source: "rule-check" },
        { code: "B1", severity: "blocker", message: "blocked", source: "rule-check" },
        { code: "W2", severity: "warning", message: "second", source: "agent-security-reviewer" },
      ]),
    );
    expect(groups.map((g) => g.severity)).toEqual(["blocker", "warning"]);
    expect(groups[1].findings.map((f) => f.message)).toEqual(["first", "second"]);
  });

  it("reads a review agent's blocker as a warning", () => {
    const groups = groupReviewFindings(
      report([{ code: "X", severity: "blocker", message: "advice", source: "agent-code-reviewer" }]),
    );
    expect(groups).toEqual([
      { severity: "warning", title: "Warnings", findings: [{ code: "X", lane: "Review agent: code-reviewer", message: "advice" }] },
    ]);
  });

  it("reads the severity buckets when the report has no findings list", () => {
    const groups = groupReviewFindings({
      blockers: [],
      warnings: [{ code: "W", severity: "warning", message: "w", source: "rule-check" }],
      suggestions: [{ code: "S", severity: "suggestion", message: "s", source: "agent-code-reviewer" }],
    });
    expect(groups.map((g) => [g.severity, g.findings.length])).toEqual([
      ["warning", 1],
      ["suggestion", 1],
    ]);
  });

  it("leaves out an entry without a message, and reads no report as no groups", () => {
    expect(groupReviewFindings(report([{ code: "W", severity: "warning", source: "rule-check" }]))).toEqual([]);
    expect(groupReviewFindings(null)).toEqual([]);
  });
});

describe("readReviewReportView", () => {
  const opts = { packageName: "@acme/revenue-analyst" };

  it("names the lanes that ran and adds no notice for a report that allows the approval", () => {
    const view = readReviewReportView(
      report([{ code: "W1", severity: "warning", message: "w", source: "rule-check" }]),
      opts,
    );
    expect(view.notices).toEqual([]);
    expect(view.checkedBy).toBe("Checked by the fixed rule check and the review agent code-reviewer.");
  });

  it("says that the review did not run, as a sentence the administrator can act on", () => {
    const view = readReviewReportView({ reviewError: "socket hang up" }, opts);
    expect(view.notices).toHaveLength(1);
    expect(view.notices[0].kind).toBe("review-error");
    expect(view.notices[0].title).toBe("The review did not run");
    expect(view.notices[0].text).toMatch(/cannot be approved/);
    expect(view.notices[0].text).toMatch(/Reject it with a reason/);
    expect(view.notices[0].text).not.toContain("socket hang up");
    expect(view.checkedBy).toBeNull();
  });

  it("says that a blocker of the fixed rule check refuses the approval", () => {
    const view = readReviewReportView(
      report([{ code: "B1", severity: "blocker", message: "b", source: "rule-check" }]),
      opts,
    );
    expect(view.notices.map((n) => n.kind)).toEqual(["review-blocked"]);
    expect(view.notices[0].text).toMatch(/found 1 blocker, listed below/);
  });

  it("shows a stored blocker with the rule check's former source as the blocker that refuses the approval", () => {
    const stored = report([{ code: "B1", severity: "blocker", message: "b", source: "agent-lint-policy" }]);
    const view = readReviewReportView(stored, opts);
    expect(view.notices.map((n) => n.kind)).toEqual(["review-blocked"]);
    expect(groupReviewFindings(stored)).toEqual([
      { severity: "blocker", title: "Blockers", findings: [{ code: "B1", lane: FIXED_RULE_CHECK_LANE, message: "b" }] },
    ]);
  });

  it("names the review agents without the stored source prefix", () => {
    const view = readReviewReportView(
      report([], { ranAdvisoryAgents: ["agent-code-reviewer", "agent-security-reviewer"] }),
      opts,
    );
    expect(view.checkedBy).toBe(
      "Checked by the fixed rule check and the review agents code-reviewer, security-reviewer.",
    );
  });

  it("states the taken package name the review found and what the publish checks, without telling the administrator to reject", () => {
    const view = readReviewReportView(
      report([], { collisionWarning: "An agent_template with packageName 'x' already exists." }),
      opts,
    );
    expect(view.notices).toHaveLength(1);
    const notice = view.notices[0];
    expect(notice.kind).toBe("name-collision");
    expect(notice.title).toBe("An agent with this package name exists");
    expect(notice.text).toContain("an agent named @acme/revenue-analyst already existed on this instance");
    expect(notice.text).toContain("checks that name again");
    expect(notice.text).not.toMatch(/reject/i);
    expect(JSON.stringify(view)).not.toContain("agent_template");
  });
});
