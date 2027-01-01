"use client";

import { useNotify } from "@/context/notification-context";
import { clearDevelopmentLogEntriesAction } from "@/app/campaigns/actions";
import { saveDevelopmentLoggingAction } from "@/app/configuration/telemetry/actions";
import { DevelopmentLoggingSettingsPanel, type DevelopmentLoggingRow } from "@/components/development-logging-settings-panel";

type DevelopmentLoggingFormProps = {
  providers: DevelopmentLoggingRow[];
};

export function DevelopmentLoggingForm({ providers }: DevelopmentLoggingFormProps) {
  const { addNotification } = useNotify();

  async function handleSubmit(formData: FormData) {
    try {
      await saveDevelopmentLoggingAction(formData);
      addNotification({
        title: "Development logging saved",
        body: "Logging administration have been updated.",
        kind: "success",
      });
    } catch (error) {
      if (typeof (error as { digest?: unknown })?.digest === "string" && (error as { digest: string }).digest.startsWith("NEXT_REDIRECT")) {
        throw error;
      }
      addNotification({
        title: "Development logging save failed",
        body: "Unable to save development logging settings.",
        kind: "error",
      });
    }
  }

  return (
    <DevelopmentLoggingSettingsPanel
      providers={providers}
      action={handleSubmit}
      clearAction={clearDevelopmentLogEntriesAction}
    />
  );
}
