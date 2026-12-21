/**
 * cinatra#6309 — the review report and the proposed files of an agent creation
 * request, as the approval screen draws them.
 *
 * Built only from components the approved design already specifies (Card,
 * Alert in its status tones, Badge, Accordion); the reading is
 * `readReviewReportView` (review-report-view.ts). The proposed files stay
 * available as formatted data, folded away until the administrator opens them.
 */
import { CircleX, Info, OctagonX, TriangleAlert } from "lucide-react";

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { StatusAlert, type StatusAlertTone } from "@/components/status-alert";

import type { ReviewFindingSeverity } from "./validate-agent-json";
import type { ReviewReportNotice, ReviewReportView } from "./review-report-view";

const SEVERITY_TONE: Record<ReviewFindingSeverity, StatusAlertTone> = {
  blocker: "destructive",
  warning: "warning",
  suggestion: "info",
};

const SEVERITY_ICON: Record<ReviewFindingSeverity, typeof Info> = {
  blocker: OctagonX,
  warning: TriangleAlert,
  suggestion: Info,
};

const NOTICE_TONE: Record<ReviewReportNotice["kind"], StatusAlertTone> = {
  "review-error": "destructive",
  "review-blocked": "destructive",
  "name-collision": "warning",
};

const NOTICE_ICON: Record<ReviewReportNotice["kind"], typeof Info> = {
  "review-error": CircleX,
  "review-blocked": OctagonX,
  "name-collision": TriangleAlert,
};

export function ReviewReportPanel({ view }: { view: ReviewReportView }) {
  const reviewRan = !view.notices.some((n) => n.kind === "review-error");
  return (
    <section aria-label="Review report" className="soft-panel rounded-card px-6 py-4 flex flex-col gap-3">
      <h3 className="text-sm font-semibold">Review report</h3>
      {view.checkedBy ? <p className="text-sm text-muted-foreground">{view.checkedBy}</p> : null}

      {view.notices.map((notice) => {
        const Icon = NOTICE_ICON[notice.kind];
        return (
          <StatusAlert key={notice.kind} tone={NOTICE_TONE[notice.kind]} data-review-notice={notice.kind}>
            <Icon />
            <AlertTitle>{notice.title}</AlertTitle>
            <AlertDescription>
              <p>{notice.text}</p>
            </AlertDescription>
          </StatusAlert>
        );
      })}

      {reviewRan && view.groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">The review found nothing to report.</p>
      ) : null}

      {view.groups.map((group) => {
        const Icon = SEVERITY_ICON[group.severity];
        return (
          <StatusAlert
            key={group.severity}
            tone={SEVERITY_TONE[group.severity]}
            role="group"
            aria-label={group.title}
            data-review-severity={group.severity}
          >
            <Icon />
            <AlertTitle>
              {group.title} ({group.findings.length})
            </AlertTitle>
            <AlertDescription>
              <ul className="flex flex-col gap-2">
                {group.findings.map((finding, i) => (
                  <li key={`${finding.code}-${i}`} data-review-finding className="flex flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{finding.lane}</Badge>
                      <span>{finding.message}</span>
                    </span>
                    {finding.location ? (
                      <span className="font-mono text-xs text-muted-foreground">{finding.location}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </StatusAlert>
        );
      })}
    </section>
  );
}

/** The proposed flow file and package.json, folded away until opened. */
export function ProposalFilesPanel({ oas, packageJson }: { oas: unknown; packageJson: unknown }) {
  return (
    <section aria-label="Proposed files" className="soft-panel rounded-card px-6 py-4 flex flex-col gap-3">
      <h3 className="text-sm font-semibold">Proposed files</h3>
      <Accordion type="multiple">
        <AccordionItem value="oas">
          <AccordionTrigger>Flow file (oas.json)</AccordionTrigger>
          <AccordionContent>
            <pre className="text-xs overflow-auto whitespace-pre-wrap break-words text-muted-foreground max-h-96">
              {JSON.stringify(oas, null, 2)}
            </pre>
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="package-json">
          <AccordionTrigger>package.json</AccordionTrigger>
          <AccordionContent>
            <pre className="text-xs overflow-auto whitespace-pre-wrap break-words text-muted-foreground max-h-64">
              {JSON.stringify(packageJson, null, 2)}
            </pre>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  );
}
