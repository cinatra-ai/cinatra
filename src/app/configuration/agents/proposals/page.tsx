import type { Metadata } from "next";

import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { requireAdminSession } from "@/lib/auth-session";
import {
  AGENT_CREATION_LIMIT_KEYS,
  readAgentCreationLimitsOverview,
  type AgentCreationLimits,
  type AgentCreationLimitsOverview,
} from "@cinatra-ai/agents/agent-creation-limits";
import { SaveAgentProposalLimitsForm } from "@/app/configuration/agents/proposals/save-agent-proposal-limits-form";

// cinatra#6427 — the administration page for agent proposals: the limits on
// open proposals and on creation reviews (cinatra#6318), how much of each this
// organization uses now, and the form that changes them. A composition of the
// specified settings components (page header, card, field, input, button).

export const metadata: Metadata = { title: "Agent proposals" };

// The current use is read on every load.
export const dynamic = "force-dynamic";

const LIMIT_COPY: Record<
  keyof AgentCreationLimits,
  { label: string; use: (o: AgentCreationLimitsOverview) => string }
> = {
  maxOpenProposalsPerAuthor: {
    label: "Open proposals per person",
    use: (o) =>
      `The most one person may have waiting for a decision. In use now: ${o.use.mostOpenByOneAuthor} by the person with the most.`,
  },
  maxOpenProposalsPerOrganization: {
    label: "Open proposals in this organization",
    use: (o) =>
      `The most the organization may have waiting for a decision. In use now: ${o.use.openInOrganization}.`,
  },
  maxReviewsPerAuthorPerWindow: {
    label: "Creation reviews per person",
    use: (o) =>
      `The most creation reviews one person may run in the review window; each proposal and each edit runs one. In use now: ${o.use.mostReviewsByOneAuthorInWindow} by the person with the most.`,
  },
  reviewWindowMinutes: {
    label: "Review window in minutes",
    use: () => "The time over which creation reviews are counted. 1440 minutes is one day.",
  },
};

export default async function ConfigurationAgentProposalsPage() {
  const session = await requireAdminSession();
  const overview = readAgentCreationLimitsOverview(session.session?.activeOrganizationId ?? null);

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Agent proposals"
        description="Limits on the agent proposals people file from the chat, and on the creation reviews they run."
        divider={false}
      />
      <PageContent className="flex flex-col gap-6 pb-8">
        <SaveAgentProposalLimitsForm className="flex flex-col gap-4">
          <Card className="max-w-3xl border-line bg-surface backdrop-blur-none">
            <CardHeader>
              <CardTitle>Limits</CardTitle>
              <CardDescription className="leading-6">
                A proposal or an edit over a limit is refused before its review runs, and the refusal names the
                limit. A proposal frees its place when an administrator approves or rejects it, or when its author
                withdraws it.
              </CardDescription>
            </CardHeader>
            <CardContent className="pb-4">
              <FieldGroup>
                {AGENT_CREATION_LIMIT_KEYS.map((key) => (
                  <Field key={key}>
                    <FieldLabel htmlFor={key}>{LIMIT_COPY[key].label}</FieldLabel>
                    <Input
                      id={key}
                      name={key}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={overview.ceilings[key]}
                      step={1}
                      required
                      defaultValue={overview.limits[key]}
                    />
                    <FieldDescription>
                      {LIMIT_COPY[key].use(overview)} Default {overview.defaults[key]}, at most{" "}
                      {overview.ceilings[key]}.
                    </FieldDescription>
                  </Field>
                ))}
              </FieldGroup>
            </CardContent>
            <CardFooter>
              <Button type="submit">Save limits</Button>
            </CardFooter>
          </Card>
        </SaveAgentProposalLimitsForm>
      </PageContent>
    </Main>
  );
}
