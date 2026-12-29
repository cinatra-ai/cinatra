"use client";

// cinatra#6427 — client form wrapper for the agent proposal limits. Mirrors the
// established `Save*Form` + `useNotify` pattern of the other configuration
// screens.

import { useNotify } from "@/context/notification-context";
import { saveAgentProposalLimitsAction } from "@/app/configuration/agents/proposals/actions";

// Neither "saved" nor "not saved" would be true when the answer was lost.
const UNKNOWN = {
  title: "Not known whether the proposal limits were saved",
  body: "The answer was lost. Reload this page to see the limits that are stored now.",
  kind: "error",
} as const;

export function SaveAgentProposalLimitsForm({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const { addNotification } = useNotify();

  async function handleSubmit(formData: FormData) {
    try {
      const result = await saveAgentProposalLimitsAction(formData);
      if (result.ok) {
        addNotification({
          title: "Proposal limits saved",
          body: "Every proposal and edit is checked against the new limits within ten seconds.",
          kind: "success",
        });
        return;
      }
      addNotification(
        "unknown" in result ? UNKNOWN : { title: "Proposal limits not saved", body: result.error, kind: "error" },
      );
    } catch (error) {
      if (
        typeof (error as { digest?: unknown })?.digest === "string" &&
        (error as { digest: string }).digest.startsWith("NEXT_REDIRECT")
      ) {
        throw error;
      }
      addNotification(UNKNOWN);
    }
  }

  return (
    <form action={handleSubmit} className={className}>
      {children}
    </form>
  );
}
