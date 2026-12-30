import type { Metadata } from "next";
import { requireAdminSession } from "@/lib/auth-session";
import { readDevelopmentLogs } from "@/lib/development-logs";
import { Suspense } from "react";
import { PageHeader } from "@/components/page-header";
import { PageContent } from "@/components/page-content";
import { Main } from "@/components/layout/main";
import { SearchParamToast } from "@/components/search-param-toast";
import { SettingsTabNav } from "@/components/settings-tab-nav";
import { DevelopmentLoggingForm } from "@/app/configuration/development/development-logging-form";

export const metadata: Metadata = { title: "Telemetry" };

const TABS = [
  { value: "logs", label: "Logs" },
];

type Props = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function SettingsTelemetryPage({ searchParams }: Props) {
  // Platform-admin only (cinatra#2700, epic #2699) — `/configuration` is the
  // admin area throughout. The gate sits on the page, not on the segment
  // layout, because a layout is not re-rendered on a soft navigation.
  await requireAdminSession();
  const resolved = (await (searchParams ?? Promise.resolve({}))) as Record<string, string | string[] | undefined>;
  const tab = (Array.isArray(resolved.tab) ? resolved.tab[0] : resolved.tab) ?? "logs";

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Telemetry"
        description="Configure API request logging for debugging and observability."
        divider={false}
      />
      <PageContent className="flex flex-col gap-6 pb-8">
        <Suspense fallback={null}>
          <SearchParamToast
            toasts={[{ param: "logsCleared", value: "1", message: "All provider log entries were deleted." }]}
          />
        </Suspense>
        <SettingsTabNav tabs={TABS} activeTab={tab} />

        {tab === "logs" && (
          <>
            <DevelopmentLoggingForm providers={readDevelopmentLogs()} />
          </>
        )}
      </PageContent>
    </Main>
  );
}
