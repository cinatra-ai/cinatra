import type { Metadata } from "next";

import { Main } from "@/components/layout/main";
import { PageContent } from "@/components/page-content";
import { PageHeader } from "@/components/page-header";
import { requireAdminSession } from "@/lib/auth-session";
import { emptyOperatorTheme } from "@/lib/theme/operator-theme";
import { readOperatorTheme } from "@/lib/theme/operator-theme-store";
import { measureOperatorTheme } from "@/lib/theme/validate-overrides";

import { AppearanceScreen } from "./appearance-screen";

export const metadata: Metadata = { title: "Appearance" };

/**
 * The appearance screen (cinatra#4730): the person's mode, the instance's pack,
 * the validated override diff on the pack, and the branding slot. Admin only;
 * the page re-enforces the gate like every sibling under /configuration.
 *
 * Minimal on purpose: the controls and the table are the ones the drawing
 * shows, in the existing primitives; the drawing's final look is Phase 0 work
 * in the design repository and lands with the neutral pack (#4728).
 */
export default async function AppearancePage() {
  await requireAdminSession();
  const stored = readOperatorTheme() ?? emptyOperatorTheme();
  const { measurements } = measureOperatorTheme(stored);

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Appearance"
        description="Mode, theme pack, the instance's validated overrides and the branding slot."
      />
      <PageContent className="flex flex-col gap-6 pb-8">
        <AppearanceScreen initialSet={stored} initialMeasurements={measurements} />
      </PageContent>
    </Main>
  );
}
