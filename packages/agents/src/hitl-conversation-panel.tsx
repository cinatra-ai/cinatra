"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PromptField, type PromptFieldHandle } from "@cinatra-ai/sdk-ui";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";

import type { RunWindowSurface } from "./run-window-conversation-store";
import { renderRunWindowMarkdown } from "./run-window-markdown";

/**
 * ONE WINDOW, FIVE READINGS — the sentence in the empty field, per surface
 * (design `458fb7ffce6c`, `app-artifact-review.html` §X).
 *
 * §X, in its own words: "These are five readings of one window, never five
 * windows … One thing is read per surface — the sentence in the empty field,
 * which names what the window does where it stands. Nothing else about the
 * window changes from one reading to the next."
 *
 * WHY THE MAP AND NOT A PROP EACH MOUNT FILLS IN. The five sentences are the
 * drawing's, character for character, and they belong together where they can
 * be read against it. A mount declares WHICH READING it is — the surface it
 * already declares to the one controller — and never a wording of its own, so
 * no window can drift from the drawing on its own, and a sixth surface cannot
 * compile without a sentence for it.
 */
export const RUN_WINDOW_PLACEHOLDERS: Record<RunWindowSurface, string> = {
  /** The run page — a step waiting for its fields. */
  "run-page": "Ask Cinatra to fill the fields above, or ask about this step…",
  /** The step-by-step screen — one step of a multi-step run. */
  "step-by-step": "Ask Cinatra to fill this step's fields, or ask about the run…",
  /** The schedule screen — the scheduler form, in both of its states. */
  schedule: "Ask Cinatra to set the schedule above, or ask about it…",
  /**
   * The armed-trigger tab — the run's schedule as it stands.
   *
   * PLAN (A) §7.4 STEP 8'S OWN COPY, word for word: "You type into the prompt
   * window under the tab ('Ask Cinatra to suggest edits to the fields above…')".
   * A wording of this window's own stood here through four captures and was
   * graded against the drawing on every one of them.
   */
  "armed-trigger": "Ask Cinatra to suggest edits to the fields above…",
  /** The review page — under the decision bar. */
  review: "Ask Cinatra about this review, or ask for changes to the work…",
};

/**
 * WHERE THE WINDOW STANDS, per surface (design `458fb7ffce6c`,
 * `app-artifact-review.html` §VI and §IX).
 *
 * ONE READING ON ALL FIVE. §VI, in its own words: "BENEATH THE DECISION BAR the
 * run detail carries a conversational prompt window", and §IX asks that "the
 * decision bar and prompt window stay reachable at the foot of the run detail at
 * every width" — the foot of the RUN DETAIL, which is the column the step's work
 * is drawn in, never the foot of the page frame around it.
 *
 * The floating reading four of these windows carried was a consequence of the
 * old mount: three callers handed the shared panel the page's own frame element,
 * so the only way to keep the window near the work was to dock it across the
 * foot of the frame. cinatra#3188 item 3 fixed the mount itself — every window
 * now stands inside the run detail column, under the work it belongs to — and
 * with the mount fixed the dock is not a second reading of the drawing but a
 * different drawing, on the review page and on the four form-following windows
 * alike. So every surface stands in the flow.
 *
 * IT IS STILL A MAP FOR THE SAME REASON THE SENTENCES ARE. A mount declares
 * WHICH READING it is and never a placement of its own, so no window can drift
 * from the drawing on its own and a sixth surface cannot compile without a
 * placement.
 */
export const RUN_WINDOW_PLACEMENTS: Record<RunWindowSurface, "floating" | "in-flow"> = {
  "run-page": "in-flow",
  "step-by-step": "in-flow",
  schedule: "in-flow",
  "armed-trigger": "in-flow",
  /** §VI — beneath the decision bar, in the flow, never over it. */
  review: "in-flow",
};

/**
 * The send control's ACCESSIBLE NAME — ONE name across the five readings.
 *
 * FORWARD RESOLUTION (main merged): a per-surface name derived from each
 * reading's sentence stood here. The ratified drawing's §X, quoted in
 * `run-page-prompt-window-one-window.test.tsx`, names the send control among
 * the parts that do NOT change from one reading to the next — "One thing is
 * read per surface — the sentence in the empty field ... Nothing else about
 * the window changes from one reading to the next." A second per-surface part
 * is a departure from that sentence, so the shared name stands and the derived
 * one is left to the drawing to grant.
 */
export const RUN_WINDOW_SEND_LABEL = "Apply AI suggestion";

export type HitlConversationEntry = {
  id: number;
  role: "user" | "assistant";
  content: string;
};

export type HitlConversationPanelProps = {
  /**
   * Stable element to portal into — the mount the HOST renders where the
   * drawing puts the window, under the work it belongs to (cinatra#3188 item
   * 3). A host that hands over the page frame instead puts the window at the
   * END of the page rather than under anything in particular, which is the one
   * thing this prop must not be used for.
   */
  portalTarget: HTMLElement | null;
  /** Visibility gate set by the parent. */
  visible: boolean;
  /** Conversation entries owned by parent. */
  conversation: HitlConversationEntry[];
  /** True while the LLM request is in flight; renders the Thinking dot. */
  promptPending: boolean;
  /** Storage key for PromptField persistence (template + xRenderer scoped). */
  storageKey: string;
  /**
   * WHICH READING OF THE ONE WINDOW THIS IS (design `458fb7ffce6c`,
   * `app-artifact-review.html` §X).
   *
   * The window takes its sentence from the surface it is mounted on. The mount
   * names the surface — the same one it opens the run's conversation with —
   * and the panel reads the drawing's sentence for it out of
   * {@link RUN_WINDOW_PLACEHOLDERS}. Nothing else about the window changes
   * from one reading to the next.
   */
  surface: RunWindowSurface;
  /** Async submit callback — parent drives the fetch + conversation
   *  update. The optional second argument carries pending paperclip
   *  attachments uploaded inside the panel; back-compat-by-default
   *  (existing callers that omit the parameter keep their byte-identical
   *  behavior, and pendingAttachments is only populated when
   *  `enableAttachments` is true). */
  onSubmit: (
    prompt: string,
    attachments?: LlmAttachmentRef[],
  ) => Promise<void>;
  /** Opt-in: show the paperclip in this panel and run the
   *  chat-page-equivalent upload pipeline
   *  (POST /api/artifacts/upload + enriched filename/title/size). When
   *  undefined / false the paperclip is hidden and onSubmit is called
   *  with a single arg — byte-identical legacy behavior for callers
   *  that have not yet opted into HITL attachments. */
  enableAttachments?: boolean;
  /**
   * When this signal value changes (parent passes `currentXRenderer`), the panel
   * resets `convOpen` to false (closes the conversation overlay). Pass undefined
   * if the consumer does not need the reset.
   */
  resetSignal?: unknown;
};

/**
 * The panel owns interactions (open/close, scroll, focus, portal mount);
 * the parent retains the conversation array, promptPending flag, and fetch
 * logic.
 */
export function HitlConversationPanel({
  portalTarget,
  visible,
  conversation,
  promptPending,
  storageKey,
  surface,
  onSubmit,
  resetSignal,
  enableAttachments,
}: HitlConversationPanelProps) {
  // §X's one difference between the five readings, resolved here rather than at
  // any mount: the sentence in the empty field.
  const placeholder = RUN_WINDOW_PLACEHOLDERS[surface];
  // §VI's own placement for this reading, resolved here rather than at any
  // mount, exactly as the sentence is.
  const placement = RUN_WINDOW_PLACEMENTS[surface];
  const [convOpen, setConvOpen] = useState(false);
  const convContainerRef = useRef<HTMLDivElement>(null);
  const convScrollRef = useRef<HTMLDivElement>(null);
  const promptFieldRef = useRef<PromptFieldHandle>(null);

  // Auto-open when the parent appends an entry.
  useEffect(() => {
    if (conversation.length > 0) setConvOpen(true);
  }, [conversation.length]);

  // When the parent's `resetSignal` changes (e.g. the active xRenderer
  // transitions between HITL gates), close the conversation overlay so the
  // next gate starts fresh. Skipped on initial mount because `convOpen` is
  // already false (prevResetSignalRef is seeded with the initial signal value).
  const prevResetSignalRef = useRef<unknown>(resetSignal);
  useEffect(() => {
    if (prevResetSignalRef.current !== resetSignal) {
      prevResetSignalRef.current = resetSignal;
      setConvOpen(false);
    }
  }, [resetSignal]);

  // Close conversation panel when clicking outside the prompt+conv container.
  useEffect(() => {
    if (!convOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (
        convContainerRef.current &&
        !convContainerRef.current.contains(e.target as Node)
      ) {
        setConvOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [convOpen]);

  // THE PANEL HOLDS ITS NEWEST TURN IN VIEW (cinatra#2934, §IX: "The panel
  // scrolls at its own cap and holds itself at the bottom, so the newest turn
  // is the one in view"). The scroll area exists only while the panel is open,
  // and a panel that opens or opens again is a fresh area at its top, so the
  // area is brought to its end whenever it opens, when an entry is appended,
  // when the pending turn toggles and when the reading changes, before paint.
  // The reader's own scroll is no dependency: a re-render that adds nothing
  // leaves the area where the reader put it. The stored exchange numbers its
  // entries by position, so an exchange replaced by another of the same length
  // (another run's read-back on the same screen) is told by its newest words.
  const lastEntry = conversation[conversation.length - 1];
  const lastEntryId = lastEntry?.id;
  const lastEntryContent = lastEntry?.content;
  useLayoutEffect(() => {
    if (convScrollRef.current) {
      convScrollRef.current.scrollTop = convScrollRef.current.scrollHeight;
    }
  }, [convOpen, conversation.length, lastEntryId, lastEntryContent, promptPending, surface]);

  const handleFocus = useCallback(() => {
    if (conversation.length > 0) setConvOpen(true);
  }, [conversation.length]);

  // Paperclip-uploaded attachments pending inclusion on the NEXT submit;
  // cleared after the parent accepts them (mirrors chat-page behavior).
  const [pendingAttachments, setPendingAttachments] = useState<
    LlmAttachmentRef[]
  >([]);
  const handleAttachmentsSelected = useCallback(async (files: File[]) => {
    const refs: LlmAttachmentRef[] = [];
    for (const file of files) {
      try {
        const r = await fetch("/api/artifacts/upload", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": file.type || "application/octet-stream",
            "X-Artifact-Filename": file.name,
            "X-Artifact-Title": file.name,
          },
          body: file,
        });
        const j = (await r.json().catch(() => null)) as
          | { ok?: boolean; ref?: LlmAttachmentRef }
          | null;
        if (r.ok && j?.ok && j.ref) {
          // Enrich the bare ArtifactRef ({artifactId,
          // representationRevisionId, digest, mime, originKind}) with
          // the original File metadata so the downstream provider
          // upload can pass a real filename to OpenAI/Anthropic/Gemini
          // Files-API (otherwise it falls back to artifactId UUID and
          // loses the file extension). Same enrichment chat-page does
          // at packages/chat/src/chat-page.tsx:1789-1794.
          refs.push({
            ...j.ref,
            filename: file.name,
            title: file.name,
            size: file.size,
          });
        }
      } catch {
        // Network/parse failures are swallowed; the user can retry the
        // file (the chat-page pattern is identical here).
      }
    }
    if (refs.length > 0) {
      setPendingAttachments((prev) => [...prev, ...refs]);
    }
  }, []);

  const handleSubmit = useCallback(
    async (prompt: string) => {
      promptFieldRef.current?.clear();
      setConvOpen(true);
      // Consume + clear pending attachments atomically around the parent call
      // so a re-render between consume and clear cannot double-submit or lose
      // the refs (the same "snapshot then clear" sequencing chat-page uses).
      const attachmentsForThisSubmit = pendingAttachments;
      if (attachmentsForThisSubmit.length > 0) {
        setPendingAttachments([]);
      }
      // True byte-identical legacy when there are no pending
       // attachments: invoke onSubmit with EXACTLY one argument
      // (matters for callers/tests that use `arguments.length` /
      // strict toHaveBeenCalledWith(prompt)).
      if (attachmentsForThisSubmit.length > 0) {
        await onSubmit(prompt, attachmentsForThisSubmit);
      } else {
        await onSubmit(prompt);
      }
    },
    [onSubmit, pendingAttachments],
  );

  if (!visible || !portalTarget) return null;

  // THE WINDOW STANDS UNDER THE WORK, IT DOES NOT DOCK (cinatra#3188 item 3).
  // The ratified drawing puts it "below the scheduler, in the same column", and
  // has the gate's "decision bar and the run's prompt window ... fill the run
  // detail on the right" — a window fixed across the foot of the frame is
  // neither. So the dock goes (`sticky bottom-0 z-30`), and with it the fade
  // that existed only to soften the page passing UNDER a floating window;
  // nothing passes under it now. The inset it keeps is the window's own
  // breathing room inside the column it stands in.
  return createPortal(
    // THE WINDOW'S OWN ANCHOR (cinatra#3487). The ruling's conformance reading
    // is that the window's anchor is a descendant of the page chrome and never
    // of `[data-lifecycle-card-host]`; the anchor itself is the id the drawing
    // declares and the staged manifest carries, `review-prompt-window`,
    // so the anchor rides the window's own markup: it exists exactly when a
    // window is drawn, which is what makes "count the windows on this page" an
    // answerable question.
    <div
      data-conv-open={convOpen}
      data-conformance-id="review-prompt-window"
      data-run-window-placement={placement}
      className="px-5 pb-4 pt-6"
    >
      {/* THE RUN PAGE'S WINDOW ANCHOR (cinatra#3487 item 3). The drawing of the
          run page's own window (`app-artifact-review.html` §I.6) anchors it as
          `run-window`, inside the page chrome node. It rides the window itself —
          the field and the exchange above it, the node a click outside of closes
          — so it, too, exists exactly when a window is drawn. The outer
          `review-prompt-window` anchor stays: §VI's reading of the same window. */}
      <div ref={convContainerRef} data-conformance-id="run-window" className="mx-auto max-w-3xl">
        {(conversation.length > 0 || promptPending) && convOpen && (
          <div className="mb-3 rounded-panel border border-line bg-surface p-3 shadow-sm">
            <div
              ref={convScrollRef}
              data-run-window-scroll
              className="flex max-h-52 flex-col gap-2 overflow-y-auto"
            >
              {conversation.map((entry) => (
                <div
                  key={entry.id}
                  className={`flex ${entry.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  {entry.role === "user" ? (
                    /*
                     * THE PERSON'S OWN LINE STAYS THEIR OWN CHARACTERS. What
                     * they typed is not markup and is never read as any: a
                     * message that says `**not bold**` is shown with its
                     * asterisks, because the window is quoting them back.
                     */
                    <div
                      data-run-window-entry="person"
                      className="rounded-control px-3 py-2 text-sm max-w-[80%] whitespace-pre-wrap bg-primary text-primary-foreground"
                    >
                      {entry.content}
                    </div>
                  ) : (
                    /*
                     * THE ASSISTANT'S LINE IS DRAWN, NOT PRINTED (cinatra#2934).
                     * It is the same assistant /chat draws, through the same
                     * renderer — bold reads bold, a list reads as a list, a
                     * pipe table reads as a table. The markup is the shared
                     * core's, which escapes every value it writes and
                     * scheme-allowlists every URL, so untrusted model text
                     * cannot reach the DOM as live markup here either.
                     */
                    <div
                      data-run-window-entry="assistant"
                      className="rounded-control px-3 py-2 text-sm max-w-[80%] break-words bg-surface-muted text-foreground [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                      dangerouslySetInnerHTML={{
                        __html: renderRunWindowMarkdown(entry.content),
                      }}
                    />
                  )}
                </div>
              ))}
              {promptPending && (
                <div className="flex justify-start">
                  <div className="flex items-center gap-1.5 px-1 animate-pulse text-muted-foreground">
                    <span className="h-1.5 w-1.5 rounded-full bg-current" />
                    <span className="text-sm">Thinking…</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        {/* THE WINDOW'S OWN BORDERED FIELD, marked so the read-only reading of
            this window can draw the same block around its answer rather than a
            paragraph on the page ground (cinatra#2934, the fourth capture). */}
        <div data-run-window-field="" onFocus={handleFocus} onClick={handleFocus}>
          <PromptField
            ref={promptFieldRef}
            placeholder={placeholder}
            rows={1}
            storageKey={storageKey}
            onSubmit={handleSubmit}
            submitAriaLabel={RUN_WINDOW_SEND_LABEL}
            canSubmitEmpty={false}
            pending={promptPending}
            fieldClassName="border-line shadow-lg"
            // Paperclip surfaces only when the caller opts in via
            // `enableAttachments`. PromptField shows the paperclip iff
            // `onAttachmentsSelected` is defined; an undefined prop =
            // no paperclip = byte-identical legacy.
            onAttachmentsSelected={
              enableAttachments ? handleAttachmentsSelected : undefined
            }
          />
        </div>
      </div>
    </div>,
    portalTarget,
  );
}
