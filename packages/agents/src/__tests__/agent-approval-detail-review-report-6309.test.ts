/**
 * cinatra#6309 — the approval detail screen draws the stored review report
 * through its readable panel and passes the report's approval refusal to the
 * approve button of a pending request.
 *
 * Source-invariant assertions scoped to the AgentApprovalDetailScreen body, as
 * the sibling access and error-surface tests do: the async server screen can't
 * be imported in isolation (its module graph reaches the generated extension
 * wiring). The panel and the form are tested on their own
 * (review-report-panel-6309.test.tsx, the decision form test); the browser test
 * opens a refused proposal and sees approve disabled with the reason.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

function detailScreen(): string {
  const src = readFileSync(path.resolve(__dirname, "..", "screens.tsx"), "utf8");
  const start = src.indexOf("export async function AgentApprovalDetailScreen");
  expect(start).toBeGreaterThanOrEqual(0);
  const next = src.indexOf("export interface ResolveDetailReadConfigOptions", start);
  expect(next).toBeGreaterThan(start);
  return src.slice(start, next);
}

describe("AgentApprovalDetailScreen review report (#6309)", () => {
  it("reads the approval refusal from the stored report and passes it to the pending request's approve form", () => {
    const body = detailScreen();
    expect(body).toMatch(/const approveRefusal = reviewApprovalRefusal\(req\.reviewReport\);/);
    expect(body).toMatch(
      /\{isAdmin && isPending \? \(\s*<ApprovalDecisionForm\s+requestId=\{req\.id\}\s+snapshotHash=\{req\.snapshotHash\}\s+approveRefusal=\{approveRefusal\?\.error\}\s*\/>/,
    );
  });

  it("draws the stored report through the readable panel, never as formatted JSON", () => {
    const body = detailScreen();
    expect(body).toMatch(/readReviewReportView\(req\.reviewReport, \{ packageName: req\.packageName \}\)/);
    expect(body).toMatch(/<ReviewReportPanel view=\{reviewView\} \/>/);
    expect(body).not.toMatch(/JSON\.stringify\(req\.reviewReport/);
  });
});
