"use client";

// cinatra#6427 — client form wrapper for the agent proposal limits. Mirrors the
// established `Save*Form` + `useNotify` pattern of the other configuration
// screens.

import { startTransition, useRef, useState, type FormEvent } from "react";

import { useNotify } from "@/context/notification-context";
import { saveAgentProposalLimitsAction } from "@/app/configuration/agents/proposals/actions";

// Neither "saved" nor "not saved" would be true when the answer was lost.
const UNKNOWN = {
  title: "Not known whether the proposal limits were saved",
  body: "The answer was lost. Reload this page to see the limits that are stored now.",
  kind: "error",
} as const;

/**
 * Makes the saved values the form's own, so that no field shows a value typed
 * while the save ran. A later refresh of the page can still replace them.
 */
function showSaved(form: HTMLFormElement | null, saved: FormData) {
  if (!form) return;
  for (const field of form.querySelectorAll<HTMLInputElement>("input[name]")) {
    const value = saved.get(field.name);
    if (typeof value === "string") field.defaultValue = value;
  }
  form.reset();
}

export function SaveAgentProposalLimitsForm({
  children,
  notRead,
  className,
}: {
  /** The fields; null when the stored limits could not be read. */
  children: React.ReactNode;
  /** What stands in place of the form when there was nothing to show in it yet. */
  notRead: React.ReactNode;
  className?: string;
}) {
  const { addNotification } = useNotify();

  // A save refreshes the page. When the limits cannot be read then, the fields
  // stay, with what was typed.
  const [shown, setShown] = useState(children);
  if (children && children !== shown) setShown(children);

  const form = useRef<HTMLFormElement>(null);
  const saves = useRef(0);

  async function handleSubmit(formData: FormData) {
    const save = ++saves.current;
    try {
      const result = await saveAgentProposalLimitsAction(formData);
      if (result.ok) {
        // A later save that still runs has the fields: it may be refused.
        if (save === saves.current) showSaved(form.current, formData);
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

  // React empties a form to its first values when its action ends, also when
  // the save was refused. Submitted from here, the fields keep what was typed until a save is kept.
  // `action` stays for a submit before the page is ready.
  function submitAndKeepValues(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => handleSubmit(formData));
  }

  const fields = children || shown;
  if (!fields) return notRead;
  return (
    <form ref={form} action={handleSubmit} onSubmit={submitAndKeepValues} className={className}>
      {fields}
    </form>
  );
}
