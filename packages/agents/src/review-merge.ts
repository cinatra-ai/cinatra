/**
 * Shared review-merge helper.
 *
 * Aggregates per-lane `ReviewFinding[]` arrays produced by the reviewer
 * lanes (lint-policy + the declared LLM advisors), runs
 * `normalizeReviewFindings` (downgrades any non-policy `blocker` to
 * `warning` so only lint policy can assert blocker authority), and buckets
 * the result.
 *
 * Two call sites consume this:
 *   1. `src/app/api/review/merge/route.ts` - the HTTP endpoint kept for
 *      paths that POST raw JSON findings strings, including callers outside
 *      the TS package.
 *   2. `packages/agents/src/agent-creation-review.ts` - the
 *      `agent_creation_review` MCP primitive that calls scanners + LLM
 *      reviewers in-process and feeds their findings here.
 *
 * Both paths converge on this helper so normalization + source identity
 * stamping is single-source-of-truth. The route still re-stamps lane source
 * BEFORE invoking this helper (it can't trust helper-reported source since
 * it parses arbitrary JSON from upstream callers). The MCP primitive
 * stamps source as it calls each lane, so by the time it reaches here the
 * findings are already trusted.
 */

import {
  BLOCKER_AUTHORIZED_SOURCES,
  normalizeReviewFindings,
  type ReviewFinding,
} from "./validate-agent-json";

/** A lane's stamped source: the fixed rule check or `agent-<lane>` of a
 * declared reviewer lane. */
export type ReviewLaneSource = "rule-check" | `agent-${string}`;

/**
 * The finding source a declared reviewer lane is stamped with:
 * `agent-<lane>`. The source is host-stamped, never read off the reviewer's
 * output.
 */
export function reviewerLaneSource(lane: string): `agent-${string}` {
  return `agent-${lane}`;
}

/** One findings array per advisory lane, in the caller's lane order. */
export type PerLaneFindings = {
  lintFindings: ReviewFinding[];
  advisoryFindings: ReviewFinding[][];
};

export type MergedReviewReport = {
  blockers: ReviewFinding[];
  warnings: ReviewFinding[];
  suggestions: ReviewFinding[];
  /** Canonical full list: lint first, then each advisory lane in order. */
  findings: ReviewFinding[];
};

/**
 * Stamp `source` on each finding per the lane it came from. Callers that
 * receive arbitrary JSON findings (the HTTP route) MUST re-stamp before
 * trusting source identity - a helper agent could otherwise claim
 * `source: "rule-check"` and survive the downgrade check. Callers
 * that synthesize findings in-process (the MCP primitive) can skip this
 * step and pass already-stamped findings.
 */
export function restampLaneSource(
  findings: ReviewFinding[],
  laneSource: ReviewLaneSource,
): ReviewFinding[] {
  return findings.map((f) => ({ ...f, source: laneSource }));
}

/**
 * Merge per-lane findings into a single bucketed report. Always runs the
 * normalizer (downgrades non-policy `blocker` to `warning`). The report
 * lists the lint findings first, then each advisory lane in the order given.
 */
export function mergeReviewLanes(perLane: PerLaneFindings): MergedReviewReport {
  const combined = [...perLane.lintFindings, ...perLane.advisoryFindings.flat()];
  const normalized = normalizeReviewFindings(combined);

  const blockers: ReviewFinding[] = [];
  const warnings: ReviewFinding[] = [];
  const suggestions: ReviewFinding[] = [];
  for (const f of normalized) {
    if (f.severity === "blocker") blockers.push(f);
    else if (f.severity === "warning") warnings.push(f);
    else suggestions.push(f);
  }

  return { blockers, warnings, suggestions, findings: normalized };
}

/**
 * cinatra#6302 — why the stored review report of an agent creation request
 * does not allow its approval, or null when it does.
 *
 * - `review_report_missing`: the request holds no report of a review that ran to
 *   its end. It is not approvable until one did. Propose and edit store no such
 *   request (`reviewFilingRefusal`).
 * - `review_blocked`: the report holds a blocker from the fixed rule check
 *   (a source in BLOCKER_AUTHORIZED_SOURCES). The finding source is read again
 *   here, so a blocker of a review agent never blocks; review agents give
 *   advice only.
 *
 * Pure: the caller reads the report of the snapshot it approves.
 */
export type ReviewApprovalRefusal =
  | { code: "review_report_missing"; error: string }
  | { code: "review_blocked"; error: string; blockers: ReviewFinding[] };

/** Whether a review ran to its end and left its report. */
function reviewRan(report: unknown): boolean {
  const r = report && typeof report === "object" ? (report as Record<string, unknown>) : null;
  return r !== null && r.reviewError === undefined && Array.isArray(r.blockers);
}

export function reviewApprovalRefusal(report: unknown): ReviewApprovalRefusal | null {
  if (!reviewRan(report)) {
    return {
      code: "review_report_missing",
      error:
        "This proposal cannot be approved: its review did not run, so there is no review report. " +
        "Reject it with a reason; the author can then edit and resubmit it, which runs the review again.",
    };
  }
  const blockers = fixedRuleBlockersOf(report);
  if (blockers.length === 0) return null;
  const named = blockers.map((b) => `${b.code}: ${b.message}`).join("; ");
  return {
    code: "review_blocked",
    error:
      `This proposal cannot be approved: the fixed rule check of its review found ` +
      `${blockers.length} blocker${blockers.length === 1 ? "" : "s"}: ${named}. ` +
      "Reject it with a reason; the author can then correct the agent and resubmit it.",
    blockers,
  };
}

/** The blockers of the fixed rule check in a review report; a review agent's
 *  finding is never one of them, whatever severity it names. */
function fixedRuleBlockersOf(report: unknown): ReviewFinding[] {
  const found = report && typeof report === "object" ? (report as { blockers?: unknown }).blockers : undefined;
  if (!Array.isArray(found)) return [];
  return found.filter(
    (f): f is ReviewFinding =>
      !!f &&
      typeof f === "object" &&
      (f as ReviewFinding).severity === "blocker" &&
      BLOCKER_AUTHORIZED_SOURCES.has((f as ReviewFinding).source),
  );
}

/**
 * cinatra#6341 — why a proposal or an edit is not filed: the review that ran
 * on it found a blocker of the fixed rule check, or did not finish. The approval
 * check above refuses a request without a report whatever an administrator does,
 * so it would only wait and count among the open submissions (cinatra#8895). Null
 * when it may be filed: warnings and the review agents' advice never stop the filing.
 *
 * Pure: the caller passes the report of the review it just ran, before it saves.
 */
export type ReviewFilingRefusal =
  | { code: "review_blocked"; error: string; blockers: ReviewFinding[] }
  | { code: "review_report_missing"; error: string };

export function reviewFilingRefusal(report: unknown, filing: "proposal" | "edit"): ReviewFilingRefusal | null {
  if (!reviewRan(report)) {
    return {
      code: "review_report_missing",
      error:
        filing === "proposal"
          ? "This agent was not sent for approval, because its automatic check did not finish. Send it again."
          : "This edit was not sent for approval, because its automatic check did not finish; the request stays rejected. Send the edit again.",
    };
  }
  const blockers = fixedRuleBlockersOf(report);
  if (blockers.length === 0) return null;
  const problems = blockers.map((b) => b.message).join("; ");
  const count = `${blockers.length} problem${blockers.length === 1 ? "" : "s"}`;
  return {
    code: "review_blocked",
    error:
      filing === "proposal"
        ? `This agent was not sent for approval. The fixed rule check found ${count} that must be corrected first: ` +
          `${problems}. Correct the agent and propose it again.`
        : `This edit was not sent for approval; the request stays rejected. The fixed rule check found ${count} ` +
          `that must be corrected first: ${problems}. Correct the agent and edit the request again.`,
    blockers,
  };
}
