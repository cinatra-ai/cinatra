"use client";

// cinatra#6427 — client form wrapper for the agent proposal limits. Mirrors the
// established `Save*Form` + `useNotify` pattern of the other configuration
// screens.

import { useNotify } from "@/context/notification-context";
import { saveAgentProposalLimitsAction } from "@/app/configuration/agents/proposals/actions";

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
          body: "The next proposal or edit is checked against the new limits.",
          kind: "success",
        });
        return;
      }
      addNotification({ title: "Proposal limits not saved", body: result.error, kind: "error" });
    } catch (error) {
      if (
        typeof (error as { digest?: unknown })?.digest === "string" &&
        (error as { digest: string }).digest.startsWith("NEXT_REDIRECT")
      ) {
        throw error;
      }
      addNotification({
        title: "Proposal limits not saved",
        body: error instanceof Error ? error.message : "Unable to save the proposal limits.",
        kind: "error",
      });
    }
  }

  return (
    <form action={handleSubmit} className={className}>
      {children}
    </form>
  );
}
