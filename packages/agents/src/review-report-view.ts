/**
 * cinatra#6309 — the review report of a proposed agent, read for the approval
 * screen.
 *
 * The stored report (`agent_creation_request.review_report`) is what the
 * creation review returned at propose or edit time, plus `collisionWarning`
 * when the package name was taken, or `reviewError` when the review did not
 * run. The approval screen draws it from this reading, never as raw data:
 *
 *   - every finding grouped by severity (blockers, warnings, suggestions),
 *     each with its lane (the fixed rule check, or the review agent of a
 *     declared reviewer lane) and its message;
 *   - a review that did not run and a blocker that refuses the approval, each
 *     as a sentence the administrator can act on, and a package name the
 *     proposal found taken, as what the review found.
 *
 * The stored report is data, so it is read defensively: a finding that claims
 * a blocker from a review agent is read as a warning (as the merge does; a
 * review agent's advice never blocks), and an entry without a message is left
 * out. The approval refusal reads the same report through
 * `reviewApprovalRefusal`, so the screen and the server never disagree on
 * whether a report allows the approval.
 *
 * Pure: no I/O, no React.
 */
import { isStoredRuleBlocker, reviewApprovalRefusal } from "./review-merge";
import { BLOCKER_AUTHORIZED_SOURCES, type ReviewFindingSeverity, type ReviewFindingSource } from "./validate-agent-json";

export type ReviewFindingView = {
  code: string;
  /** The lane the finding came from, as the screen names it. */
  lane: string;
  message: string;
  location?: string;
};

export type ReviewSeverityGroup = {
  severity: ReviewFindingSeverity;
  title: string;
  findings: ReviewFindingView[];
};

export type ReviewReportNotice = {
  kind: "review-error" | "review-blocked" | "name-collision";
  title: string;
  text: string;
};

export type ReviewReportView = {
  notices: ReviewReportNotice[];
  /** Only the severities that have findings, blockers first. */
  groups: ReviewSeverityGroup[];
  /** Which lanes ran, as one sentence; null when the review did not run. */
  checkedBy: string | null;
};

const SEVERITY_ORDER: ReadonlyArray<{ severity: ReviewFindingSeverity; title: string }> = [
  { severity: "blocker", title: "Blockers" },
  { severity: "warning", title: "Warnings" },
  { severity: "suggestion", title: "Suggestions" },
];

export const FIXED_RULE_CHECK_LANE = "Fixed rule check";

/** The lane of a finding as the screen names it: the fixed rule check, or the
 *  review agent of the declared lane its host-stamped source names. */
export function reviewFindingLane(source: unknown): string {
  if (typeof source !== "string" || source === "") return "Unknown lane";
  if (BLOCKER_AUTHORIZED_SOURCES.has(source as ReviewFindingSource)) return FIXED_RULE_CHECK_LANE;
  if (source.startsWith("agent-") && source.length > "agent-".length) {
    return `Review agent: ${source.slice("agent-".length)}`;
  }
  return source;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The findings of a stored report: its canonical `findings` list, or, for a
 *  report without one, its three severity buckets. */
function findingsOf(report: Record<string, unknown>): unknown[] {
  if (Array.isArray(report.findings)) return report.findings;
  return [report.blockers, report.warnings, report.suggestions].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );
}

function severityOf(finding: Record<string, unknown>): ReviewFindingSeverity {
  const severity = finding.severity;
  if (severity === "blocker") {
    // Only the fixed rule check may block; a review agent's blocker is advice.
    return isStoredRuleBlocker(finding) ? "blocker" : "warning";
  }
  if (severity === "suggestion") return "suggestion";
  return "warning";
}

/** Groups the findings of a stored report by severity, blockers first. */
export function groupReviewFindings(report: unknown): ReviewSeverityGroup[] {
  if (!isRecord(report)) return [];
  const buckets = new Map<ReviewFindingSeverity, ReviewFindingView[]>();
  for (const entry of findingsOf(report)) {
    if (!isRecord(entry) || typeof entry.message !== "string" || entry.message.trim() === "") continue;
    const severity = severityOf(entry);
    const view: ReviewFindingView = {
      code: typeof entry.code === "string" ? entry.code : "",
      lane: severity === "blocker" ? FIXED_RULE_CHECK_LANE : reviewFindingLane(entry.source),
      message: entry.message,
      ...(typeof entry.location === "string" && entry.location !== "" ? { location: entry.location } : {}),
    };
    const list = buckets.get(severity) ?? [];
    list.push(view);
    buckets.set(severity, list);
  }
  return SEVERITY_ORDER.flatMap(({ severity, title }) => {
    const findings = buckets.get(severity);
    return findings && findings.length > 0 ? [{ severity, title, findings }] : [];
  });
}

function checkedByOf(report: Record<string, unknown>): string {
  // The report stores each lane by its host-stamped source, `agent-<lane>`.
  const agents = Array.isArray(report.ranAdvisoryAgents)
    ? report.ranAdvisoryAgents
        .filter((a): a is string => typeof a === "string" && a !== "")
        .map((a) => (a.startsWith("agent-") && a.length > "agent-".length ? a.slice("agent-".length) : a))
    : [];
  if (agents.length === 0) return "Checked by the fixed rule check; no review agent ran.";
  const named = agents.length === 1 ? `the review agent ${agents[0]}` : `the review agents ${agents.join(", ")}`;
  return `Checked by the fixed rule check and ${named}.`;
}

/** The approval screen's reading of a stored review report. */
export function readReviewReportView(report: unknown, opts: { packageName: string }): ReviewReportView {
  const notices: ReviewReportNotice[] = [];
  const refusal = reviewApprovalRefusal(report);
  if (refusal?.code === "review_report_missing") {
    notices.push({ kind: "review-error", title: "The review did not run", text: refusal.error });
  } else if (refusal?.code === "review_blocked") {
    const n = refusal.blockers.length;
    notices.push({
      kind: "review-blocked",
      title: "This proposal cannot be approved",
      text:
        `The fixed rule check found ${n} blocker${n === 1 ? "" : "s"}, listed below. ` +
        "Reject the proposal with a reason; the author can then correct the agent and resubmit it.",
    });
  }
  const r = isRecord(report) ? report : null;
  if (r && typeof r.collisionWarning === "string" && r.collisionWarning.trim() !== "") {
    // The proposal checked the package name it was filed with; the approval
    // publishes under this instance's own scope and checks that name again
    // then. So this states what the review found, not that the publish fails.
    notices.push({
      kind: "name-collision",
      title: "An agent with this package name exists",
      text:
        `When the proposal was filed, an agent named ${opts.packageName} already existed on this instance. ` +
        "Approving publishes the agent under this instance's scope and checks that name again; " +
        "the approval is refused then if the name is taken.",
    });
  }
  return {
    notices,
    groups: groupReviewFindings(report),
    checkedBy: r && refusal?.code !== "review_report_missing" ? checkedByOf(r) : null,
  };
}
