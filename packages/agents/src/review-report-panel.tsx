/**
 * cinatra#6309 — the review report and the proposed files of an agent creation
 * request, as the approval screen draws them.
 *
 * Built only from components the approved design already specifies (Card,
 * Alert, Badge, Accordion); the reading is
 * `readReviewReportView` (review-report-view.ts). The proposed files stay
 * available as formatted data, folded away until the administrator opens them.
 */
import { CircleX, Info, OctagonX, TriangleAlert } from "lucide-react";

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";

import type { ReviewFindingSeverity } from "./validate-agent-json";
import type { ReviewReportNotice, ReviewReportView } from "./review-report-view";

/**
 * An alert's status, as the design's Alert section draws it: the title stays
 * ink and the description stays muted, so the body reads as ordinary text; the
 * ground is tinted from the status colour, the border is the status colour at a
 * higher alpha, and the icon is drawn in the status colour. The stock alert in
 * its default variant draws the ink title and the muted description; the
 * ground, the border and the icon's colour are set here (the alert colours its
 * icons with the text colour, so the icon's colour is set as important).
 *
 * The tint is as strong as the muted description allows: on the tinted ground
 * of the light neutral pack the description keeps at least 4.5:1 and the icon
 * at least 3:1 (warning /2: description 4.54:1, icon 18.98:1; info /3: 4.54:1,
 * 5.91:1; destructive /2: 4.57:1, 4.60:1). A stronger tint takes the muted
 * description below 4.5:1.
 */
type Tone = "destructive" | "warning" | "info";

const TONE_CLASSES: Record<Tone, { alert: string; icon: string }> = {
  destructive: { alert: "bg-destructive/2 border-destructive/30", icon: "text-destructive!" },
  warning: { alert: "bg-warning/2 border-warning/30", icon: "text-warning!" },
  info: { alert: "bg-info/3 border-info/30", icon: "text-info!" },
};

const SEVERITY_TONE: Record<ReviewFindingSeverity, Tone> = {
  blocker: "destructive",
  warning: "warning",
  suggestion: "info",
};

const SEVERITY_ICON: Record<ReviewFindingSeverity, typeof Info> = {
  blocker: OctagonX,
  warning: TriangleAlert,
  suggestion: Info,
};

const NOTICE_TONE: Record<ReviewReportNotice["kind"], Tone> = {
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
        const tone = TONE_CLASSES[NOTICE_TONE[notice.kind]];
        return (
          <Alert key={notice.kind} className={tone.alert} data-review-notice={notice.kind}>
            <Icon className={tone.icon} />
            <AlertTitle>{notice.title}</AlertTitle>
            <AlertDescription>
              <p>{notice.text}</p>
            </AlertDescription>
          </Alert>
        );
      })}

      {reviewRan && view.groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">The review found nothing to report.</p>
      ) : null}

      {view.groups.map((group) => {
        const Icon = SEVERITY_ICON[group.severity];
        const tone = TONE_CLASSES[SEVERITY_TONE[group.severity]];
        return (
          <Alert
            key={group.severity}
            className={tone.alert}
            role="group"
            aria-label={group.title}
            data-review-severity={group.severity}
          >
            <Icon className={tone.icon} />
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
          </Alert>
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
