// @vitest-environment jsdom
/**
 * cinatra#6309 — the approval screen's review report panel draws the findings
 * by severity and lane, never the raw report, and keeps the proposed files
 * folded until they are opened.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import { ProposalFilesPanel, ReviewReportPanel } from "../review-report-panel";
import { readReviewReportView } from "../review-report-view";

afterEach(cleanup);

const storedReport = {
  ok: true,
  blockers: [],
  warnings: [{ code: "W1", severity: "warning", message: "The system prompt is long.", source: "rule-check" }],
  suggestions: [{ code: "S1", severity: "suggestion", message: "Name the second step.", source: "agent-code-reviewer" }],
  findings: [
    { code: "W1", severity: "warning", message: "The system prompt is long.", source: "rule-check" },
    { code: "S1", severity: "suggestion", message: "Name the second step.", source: "agent-code-reviewer" },
  ],
  ranAdvisoryAgents: ["agent-code-reviewer"],
  ranPolicyAgent: "@acme/example-policy-agent",
};

describe("ReviewReportPanel", () => {
  // red-first-expect: Unable to find an element with the text: Fixed rule check
  it("shows a warning and a suggestion from two lanes by severity and lane, with no raw report", () => {
    const { container } = render(
      <ReviewReportPanel view={readReviewReportView(storedReport, { packageName: "@acme/x" })} />,
    );
    const warnings = screen.getByRole("group", { name: "Warnings" });
    expect(within(warnings).getByText("Fixed rule check")).toBeTruthy();
    expect(within(warnings).getByText("The system prompt is long.")).toBeTruthy();
    const suggestions = screen.getByRole("group", { name: "Suggestions" });
    expect(within(suggestions).getByText("Review agent: code-reviewer")).toBeTruthy();
    expect(within(suggestions).getByText("Name the second step.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Blockers" })).toBeNull();
    expect(container.textContent).not.toContain('"severity"');
    expect(container.querySelector("pre")).toBeNull();
  });

  it("draws a warning and a suggestion as the stock alert, with no colour of its own", () => {
    const { container } = render(
      <ReviewReportPanel view={readReviewReportView(storedReport, { packageName: "@acme/x" })} />,
    );
    // No status colour on the ground, the border, the text or the icon.
    const colour = /(bg|border|text|fill|stroke)-(warning|info|destructive|mustard)/;
    for (const name of ["Warnings", "Suggestions"]) {
      const alert = screen.getByRole("group", { name });
      for (const element of [alert, ...alert.querySelectorAll('svg, [data-slot^="alert-"]')]) {
        expect(element.getAttribute("class")).not.toMatch(colour);
      }
      expect(alert.className).toMatch(/(^|\s)bg-card(\s|$)/);
      expect(alert.className).toContain("text-card-foreground");
      expect(alert.querySelector('[data-slot="alert-description"]')!.getAttribute("class")).toContain(
        "text-muted-foreground",
      );
      expect(alert.querySelector("svg")).not.toBeNull();
    }
    expect(container.querySelector('[data-tone]')).toBeNull();
  });

  it("shows a review error as a sentence and no empty-report line", () => {
    const { container } = render(
      <ReviewReportPanel view={readReviewReportView({ reviewError: "boom" }, { packageName: "@acme/x" })} />,
    );
    expect(screen.getByText("The review did not run")).toBeTruthy();
    const notice = container.querySelector('[data-review-notice="review-error"]')!;
    expect(notice.className).toMatch(/(^|\s)bg-destructive\/2(\s|$)/);
    expect(notice.className).toContain("border-destructive/30");
    expect(screen.queryByText("The review found nothing to report.")).toBeNull();
  });
});

describe("ProposalFilesPanel", () => {
  it("keeps the flow file folded until it is opened", () => {
    const { container } = render(
      <ProposalFilesPanel oas={{ marker: "flow-file-body" }} packageJson={{ name: "@acme/x" }} />,
    );
    expect(container.textContent).not.toContain("flow-file-body");
    fireEvent.click(screen.getByRole("button", { name: "Flow file (oas.json)" }));
    expect(container.textContent).toContain("flow-file-body");
  });
});
