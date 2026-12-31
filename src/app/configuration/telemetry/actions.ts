"use server";

// Apart from `src/app/campaigns/actions.ts`: the chat loads that file, and it needs nothing of the logs.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdminSession } from "@/lib/auth-session";
import { loggingFieldName, shownLogsField } from "@/lib/development-logging-field";
import { saveDevelopmentLogs } from "@/lib/development-logs";

export async function saveDevelopmentLoggingAction(formData: FormData) {
  // Platform-admin gate (cinatra#2700, epic #2699): this action serves a
  // `/configuration` surface, and server actions never pass through the
  // segment layout — so the gate is stated here, before any effect.
  await requireAdminSession();
  // Asks for a new drawing of the page, also when the save below fails.
  revalidatePath("/configuration/telemetry");
  // Only the boxes that were changed. So a connector whose box the form did not show keeps its setting.
  const changes = new Map<string, boolean>();
  for (const drawnTicked of [true, false]) {
    for (const logId of formData.getAll(shownLogsField(drawnTicked)).map(String)) {
      const ticked = formData.get(loggingFieldName(logId)) === "on";
      if (ticked !== drawnTicked) changes.set(logId, ticked);
    }
  }
  await saveDevelopmentLogs(changes);
  redirect("/configuration/development");
}
