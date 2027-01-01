import type { Metadata } from "next";

import { ConfigurationSectionCard } from "@/components/configuration-section-card";
import { domainIcons } from "@/components/domain-icons";
import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";
import { PageHeader } from "@/components/page-header";
import { requireAdminSession } from "@/lib/auth-session";
import { SUBMISSION_KINDS, submissionsHref } from "@/lib/submission-kinds";

export const metadata: Metadata = { title: "Extensions" };

/** The overview of the two extension pages (cinatra#8894; design: app-extensions, section IX). */
export default async function ExtensionsPage() {
  await requireAdminSession();

  return (
    <Main className="min-h-screen">
      <PageHeader title="Extensions" description="Manage and approve extensions." />
      <PageContent className="pb-8">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" data-conformance-id="extensions-overview">
          <ConfigurationSectionCard
            conformanceId="extensions-overview-installations"
            section={{
              title: "Installations",
              description: "Manage installed extensions.",
              href: "/configuration/extensions/installations",
              icon: domainIcons.extensions,
              links: [
                { label: "Installed", href: "/configuration/extensions/installations" },
                { label: "Archived", href: "/configuration/extensions/installations?tab=archived" },
                { label: "Upload", href: "/configuration/extensions/upload" },
              ],
            }}
          />
          <ConfigurationSectionCard
            conformanceId="extensions-overview-submissions"
            section={{
              title: "Submissions",
              description: "Extensions built in the chat that wait for approval.",
              href: submissionsHref(),
              icon: domainIcons.approvals,
              links: SUBMISSION_KINDS.map(({ kind, plural }) => ({ label: plural, href: submissionsHref(kind) })),
            }}
          />
        </div>
      </PageContent>
    </Main>
  );
}
