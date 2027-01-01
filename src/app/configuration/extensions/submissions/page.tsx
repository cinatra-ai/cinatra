import type { Metadata } from "next";
import Link from "next/link";

import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";
import { PageHeader } from "@/components/page-header";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requireAdminSession } from "@/lib/auth-session";
import { SUBMISSION_KINDS } from "@/lib/submission-kinds";

import { readOpenSubmissions, type OpenSubmission } from "./read-open-submissions";
import { SubmissionsKindFilter } from "./submissions-kind-filter";

export const metadata: Metadata = { title: "Submissions" };

// The open submissions are read on every load.
export const dynamic = "force-dynamic";

/**
 * Every open submission of an extension built in the chat, of all kinds, with a
 * filter by kind (cinatra#8895; design: app-extensions, section IX).
 */
export default async function SubmissionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireAdminSession();
  const { kind } = await searchParams;
  const filter = SUBMISSION_KINDS.find((entry) => entry.kind === kind);
  const submissions = await readOpenSubmissions(
    session.session?.activeOrganizationId ?? "",
    filter ? [filter] : SUBMISSION_KINDS,
  );

  return (
    <Main className="min-h-screen">
      <PageHeader
        label="Extensions"
        title="Submissions"
        description="Extensions built in the chat that wait for approval."
        divider={false}
        descriptionWraps
      />
      <PageContent className="flex flex-col gap-6 pb-8">
        <SubmissionsKindFilter kinds={SUBMISSION_KINDS} value={filter?.kind ?? null} />
        {submissions.length === 0 ? (
          <Empty data-conformance-id="submissions-list">
            <EmptyHeader>
              <EmptyTitle>No submissions waiting.</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <SubmissionsTable submissions={submissions} />
        )}
      </PageContent>
    </Main>
  );
}

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function SubmissionsTable({ submissions }: { submissions: OpenSubmission[] }) {
  return (
    <Table data-conformance-id="submissions-list">
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Kind</TableHead>
          <TableHead>Person</TableHead>
          <TableHead className="text-right">Date</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {submissions.map((submission) => (
          <TableRow key={submission.id}>
            <TableCell className="font-medium max-sm:whitespace-normal" data-field="name=submission.name">
              {submission.href ? (
                <Link href={submission.href} data-action="open-submission -> submission-screen">
                  {submission.name}
                </Link>
              ) : (
                submission.name
              )}
            </TableCell>
            <TableCell className="max-sm:whitespace-normal" data-field="kind=submission.kind">
              {submission.kindLabel}
            </TableCell>
            <TableCell className="max-sm:whitespace-normal" data-field="person=submission.person">
              {submission.person ?? "—"}
            </TableCell>
            <TableCell className="text-right tabular-nums" data-field="date=submission.date">
              {dateFormat.format(new Date(submission.createdAt))}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
