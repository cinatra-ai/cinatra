import Link from "next/link";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { buildAgentWorkspacePath } from "@/lib/agent-url";

// ---------------------------------------------------------------------------
// cinatra#6310 — the test run of a proposed agent on the approval screen
// (maintainer decision of 2026-12-18). The proposal's published version is
// installed privately for its creator and the administrators; the button opens
// the ordinary run start of that install, where the administrator gives the
// inputs, and the ordinary run page shows its steps and its result. Writes to
// outside systems wait for a person's release there, as in every run.
//
// Composed only of specified components (card, badge, button, alert).
// ---------------------------------------------------------------------------

/** What the card draws: the test install in place, or none. */
export type ProposalTestRunView =
  | { kind: "installed"; packageName: string; packageVersion: string; runHref: string }
  | { kind: "none" };

/** The view of the test install of one request (pure: the caller reads the record of an install in place). */
export function proposalTestRunView(
  request: { id: string; orgId: string },
  record: { requestId: string; orgId: string; packageName: string; packageVersion: string } | null,
): ProposalTestRunView {
  if (!record || record.requestId !== request.id || record.orgId !== request.orgId) return { kind: "none" };
  return {
    kind: "installed",
    packageName: record.packageName,
    packageVersion: record.packageVersion,
    runHref: buildAgentWorkspacePath(record.packageName),
  };
}

export function ProposalTestRunPanel({ view }: { view: ProposalTestRunView }) {
  if (view.kind === "none") {
    return (
      <Alert>
        <AlertTitle>No test install</AlertTitle>
        <AlertDescription>
          This proposal is not installed for a test, so it cannot be run before the decision.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Test run</CardTitle>
        <CardDescription>
          Version {view.packageVersion} is installed for its creator and the administrators only. Writes to
          outside systems in a run wait until a person releases them.
        </CardDescription>
        <CardAction>
          <Badge variant="secondary">Private test install</Badge>
        </CardAction>
      </CardHeader>
      <CardFooter>
        <Button asChild>
          <Link href={view.runHref}>Start a test run</Link>
        </Button>
      </CardFooter>
    </Card>
  );
}

/** The card of one pending request: reads its test install, and only one that is really in place counts. */
export async function ProposalTestRunCard({
  request,
}: {
  request: { id: string; orgId: string; publishResult?: unknown };
}) {
  const packageName = (request.publishResult as { packageName?: unknown } | null | undefined)?.packageName;
  let record: Parameters<typeof proposalTestRunView>[1] = null;
  if (typeof packageName === "string" && packageName.length > 0) {
    try {
      const { readProposalTestInstallInPlace } = await import("@/lib/extension-install-batch");
      record = await readProposalTestInstallInPlace(packageName);
    } catch {
      record = null;
    }
  }
  return <ProposalTestRunPanel view={proposalTestRunView(request, record)} />;
}
