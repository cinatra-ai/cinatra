"use client";

import type { ChangeEventHandler } from "react";
import { Textarea } from "@/components/ui/textarea";
import { useComposerFocusStore, useInsideConversation, useLifecycleCardHost } from "./lifecycle-card-runtime";

/** Whether a chat box stands beside this card: then a field of the card is drawn subordinate to it
 *  (app-lifecycle-cards I). `runWindowShown`: the run page draws its own window under the card. */
function useHasPrimaryChatInput(runWindowShown = false): boolean {
  const insideConversation = useInsideConversation();
  const host = useLifecycleCardHost();
  const composer = useComposerFocusStore();
  return insideConversation || host === "site_widget" || composer !== null || runWindowShown;
}

/** The one note field of the decision cards: a ruled line beside a chat box, a box where it is the only input. */
export function DecisionNoteTextarea({
  id, testId, hint, runWindowShown, className, ...field
}: {
  id: string;
  testId: string;
  hint: string;
  runWindowShown?: boolean;
  className?: string;
  value: string;
  onChange: ChangeEventHandler<HTMLTextAreaElement>;
  placeholder: string;
  maxLength?: number;
  disabled: boolean;
}) {
  const hasPrimaryChatInput = useHasPrimaryChatInput(runWindowShown);
  return (
    <div data-conformance-id={hasPrimaryChatInput ? "review-note-field-subordinate" : undefined} className={className}>
      <label
        htmlFor={id}
        className="mb-1.5 block font-mono text-badge-2xs uppercase tracking-widest text-muted-foreground"
      >
        Note{" "}
        <span className="normal-case tracking-normal">{hint}</span>
      </label>
      <Textarea
        id={id}
        data-testid={testId}
        {...field}
        className={hasPrimaryChatInput
          ? "min-h-[44px] rounded-none border-0 border-b border-dashed border-line bg-transparent px-0 text-xs text-muted-foreground shadow-none focus-visible:ring-0 disabled:bg-transparent md:text-xs dark:bg-transparent dark:disabled:bg-transparent"
          : "min-h-[44px] rounded-[7px] border border-line bg-surface px-[11px] py-[9px] text-reading shadow-none md:text-reading dark:bg-surface"}
      />
    </div>
  );
}
