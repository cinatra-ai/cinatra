"use client";

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Plus, Paperclip, ExternalLink } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { Button } from "./ui/button";
import { Command, CommandItem, CommandList } from "./ui/command";
import { Input } from "./ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Label } from "./ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { overlayCollisionPadding } from "./lib/overlay-collision";
import { Switch } from "./ui/switch";
import { cn } from "./lib/utils";
import { avatarAccentProps, userAvatarAccent, userInitials } from "./lib/user-avatar";
import { LoadingSpinner } from "./loading-spinner";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type PromptFieldHandle = {
  /** Clears the current value and removes it from localStorage. */
  clear: () => void;
  /**
   * Seeds the editor with `text` programmatically (badge prefills, @-mention
   * seeds, workflow handoffs). This is a seed, not a saved draft, so it is
   * deliberately NOT persisted to localStorage — only genuine user input
   * (typed into the editor) is persisted. This keeps a fresh mount empty
   * unless the user actually authored a draft.
   */
  setValue: (text: string) => void;
  /** Focuses the editor. */
  focus: () => void;
};

export type PromptFieldAutosave = {
  /** Whether autosave is currently enabled for this field. */
  enabled: boolean;
  /** Whether the user can toggle it (vs. read-only indicator). */
  canToggle: boolean;
  /** Called when the user toggles the autosave switch. */
  onToggle?: (enabled: boolean) => void;
};

export type Mentionable = {
  id: string;
  /** ASCII handle used in @-mentions, e.g. "peer_hartleben" (GitLab/GitHub convention). */
  handle: string;
  /** Display name as stored in Better Auth, e.g. "Peer Hartleben". */
  displayName: string;
  type?: "assistant" | "user";
  image?: string | null;
  /** A person's persisted avatar accent (`user.accent_color`), when the host has it. */
  accentColor?: string | null;
  /**
   * A person's display name from the directory, when the host has it. It gives
   * a user row's avatar initials ("Grace Hopper" draws "GH"); the chat sets
   * `displayName` to the handle, so the row's label is unchanged.
   */
  name?: string | null;
};

export type PromptFieldProps = {
  /** Label text rendered above the editor. Omit to suppress the label row. */
  label?: string;
  placeholder?: string;
  /** Number of rows (minimum height). Ignored when `minHeight` is set. Default: 1. */
  rows?: number;
  /** CSS min-height value (e.g. "8rem"). When set, overrides `rows`. */
  minHeight?: string;
  /** Value seeded into the editor if nothing is stored under `storageKey`. */
  defaultValue?: string;
  /**
   * Optional predicate evaluated once at mount against the value stored under
   * `storageKey`. Return true to DISCARD that stored value (it is removed from
   * localStorage and the editor falls back to `defaultValue`) instead of
   * restoring it. Used to evict programmatic seeds that an older build
   * persisted. Keep it pure and exact-match so genuine drafts are preserved.
   */
  shouldDiscardStoredValue?: (stored: string) => boolean;
  /**
   * localStorage key. User-authored input typed into the editor is persisted
   * here so unsubmitted drafts survive navigation. Programmatic seeds applied
   * via the `setValue` handle are NOT persisted (see
   * `PromptFieldHandle.setValue`).
   */
  storageKey: string;
  /**
   * Optional data-testid placed on the contenteditable editor div. Used by
   * e2e tests to target the chat prompt deterministically. Omitted by
   * default — no DOM change in prod.
   */
  editorTestId?: string;

  /**
   * Called when the user submits. Receives the current text value
   * (mention chips are serialized as @handle).
   */
  onSubmit: (value: string) => void;
  submitAriaLabel?: string;
  /**
   * Called whenever the editor value changes.
   * Does NOT fire during the localStorage hydration effect.
   */
  onChange?: (value: string) => void;
  /**
   * When false, the submit button is disabled while the editor is empty.
   * Default: true.
   */
  canSubmitEmpty?: boolean;

  /** Called when the user clicks the stop button while `pending` is true. */
  onStop?: () => void;
  stopAriaLabel?: string;

  /** When true, shows the stop-square icon and disables the editor. */
  pending?: boolean;
  /**
   * While `pending` is true, the editor stays open, so a person can write the next
   * message (cinatra#7966). The button is Stop as long as there is no text, and Send as
   * soon as there is some. Without `pending` it changes nothing. Default: false.
   */
  openWhilePending?: boolean;
  disabled?: boolean;

  /** Text rendered below the editor. */
  statusMessage?: string;
  /**
   * Controls whether the status message area below the editor can appear.
   * Default: true.
   */
  showStatusMessage?: boolean;

  /**
   * When provided, shows a Skill autosave row inside the Plus-icon flyout.
   * The flyout also surfaces if `onAttachmentsSelected` is set (the "Upload
   * files" row lives in the same menu).
   */
  autosave?: PromptFieldAutosave;

  /** Extra CSS classes appended to the field container (the bordered box). */
  fieldClassName?: string;

  /**
   * §I INPUT HIERARCHY — OPT-IN. Draws this field as the conversation's ONE
   * PRIMARY input: the filled field primitive (the input fill, no visible edge
   * at rest, the ring colour while the text box has the focus) with its send
   * affordance. A card's subordinate note field gives the fill up, so it can
   * never read as its peer. The retro pack draws this field on its own raised
   * ground: `packages/design/src/retro.css`, slot `prompt-field-primary`.
   *
   * Opt-in, never a default. `PromptField` also backs the run panel's
   * field-assist input, which sits on a surface the §I drawing does not
   * promote; a field that says nothing keeps the ordinary `line` edge, exactly
   * as it did before this prop existed.
   */
  primary?: boolean;

  /**
   * Optional `data-conformance-id` for the field container (the bordered box),
   * so a host can name the role this field plays in its surface's drawing.
   * Omitted by default — no attribute, and no DOM change for any consumer that
   * does not ask for one.
   */
  conformanceId?: string;

  /**
   * Entities that can be @-mentioned. When provided and non-empty,
   * typing '@' at a word boundary opens a flyout. Selecting an entry inserts
   * an inline chip showing the user's avatar and display name; the underlying
   * text value uses the ASCII handle (@handle).
   */
  mentionables?: ReadonlyArray<Mentionable>;
  /**
   * Prop-gated attachment picker. When this callback is provided, the
   * Plus-icon flyout renders an "Upload files" row that opens a native
   * file picker; selected File objects are forwarded to the consumer
   * (which uploads them via /api/artifacts/upload and tracks the
   * resulting refs in its own state). Consumers that do NOT pass this
   * prop see no upload row.
   *
   * The Plus flyout consolidates "things you can add to a prompt" behind
   * a single trigger.
   */
  onAttachmentsSelected?: (files: File[]) => void;

  /**
   * "Remote chat" jump-out entry (cinatra#1878 W3, AC#5). When provided, the
   * Plus-icon flyout renders a row (with the ExternalLink icon) linking to the
   * bound remote-capable assistant's connected site. Server-sourced from the
   * bound assistant's first-party remote-target resolver for the authorized
   * instance; shown ONLY for a remote-capable bound thread. Consumers that do
   * NOT pass this see no remote-chat row.
   */
  remoteChat?: { label: string; href: string };
};

const MAX_AUTO_HEIGHT_PX = 240;
const LINE_HEIGHT_PX = 24; // leading-6 = 1.5rem = 24px
const PADDING_Y_PX = 24;   // py-3 = 0.75rem top + 0.75rem bottom

// ---------------------------------------------------------------------------
// Contenteditable DOM helpers (imperative — React does not manage content)
// ---------------------------------------------------------------------------

/** Serialize editor DOM → plain text. Mention chip spans → @handle. */
function serializeEditor(el: HTMLElement): string {
  let text = "";
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? "";
    } else if (node instanceof HTMLElement) {
      const handle = node.dataset.mentionHandle;
      if (handle) {
        text += `@${handle}`;
      } else if (node.tagName === "BR") {
        text += "\n";
      } else if (node.tagName === "DIV" || node.tagName === "P") {
        // Browsers wrap new lines in block elements in some contenteditable modes
        text += "\n" + serializeEditor(node);
      } else {
        text += serializeEditor(node);
      }
    }
  }
  return text;
}

/** Get serialized text before the caret inside a contenteditable element. */
function getTextBeforeCaret(el: HTMLElement): string {
  if (typeof window === "undefined") return "";
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return "";
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer)) return "";
  const pre = range.cloneRange();
  pre.selectNodeContents(el);
  pre.setEnd(range.startContainer, range.startOffset);
  return pre.toString();
}

/**
 * Find an active @-mention token at the end of `textBefore`.
 * Returns the query string (text after @, may contain spaces for multi-word names) or null.
 * @ must be preceded by whitespace, comma, or start of string.
 */
function detectMentionToken(textBefore: string): string | null {
  // Normalize NBSP → regular space (contenteditable inserts NBSP to prevent whitespace collapsing).
  const normalized = textBefore.replace(/\u00a0/g, " ");
  const match = normalized.match(/(?:^|[\s,])@([a-zA-Z0-9_.][a-zA-Z0-9_. -]*)?$/);
  if (!match) return null;
  return match[1] ?? "";
}

/** Create a mention chip span (contenteditable=false). */
function createChipElement(m: Mentionable): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.mentionHandle = m.handle;
  chip.className =
    "mention-chip inline-flex items-center gap-1 " +
    "bg-surface-muted border border-line rounded-full pl-0.5 pr-1.5 py-0.5 " +
    "text-xs leading-none select-none cursor-default mx-1";
  // Explicit style keeps the chip vertically centered without inflating the line height.
  chip.style.cssText = "vertical-align: middle; line-height: 0;";

  // Avatar circle
  const av = document.createElement("span");
  av.className =
    "size-[1.1rem] rounded-full overflow-hidden inline-flex shrink-0 " +
    "items-center justify-center bg-muted text-muted-foreground text-[8px] font-semibold";
  if (m.image) {
    const img = document.createElement("img");
    img.src = m.image;
    img.alt = "";
    img.className = "size-full object-cover";
    av.appendChild(img);
  } else {
    av.textContent = m.displayName.charAt(0).toUpperCase();
  }
  chip.appendChild(av);

  const label = document.createElement("span");
  label.textContent = m.displayName;
  chip.appendChild(label);

  return chip;
}

/**
 * Set editor DOM from plain text.
 * Known @handle patterns are replaced with chip elements.
 * Called imperatively — not via React rendering.
 */
function setEditorContent(
  el: HTMLDivElement,
  text: string,
  mentionables: ReadonlyArray<Mentionable>,
): void {
  el.innerHTML = "";
  if (!text) return;

  const handleMap = new Map(mentionables.map((m) => [m.handle, m]));
  const parts = text.split(/(@[a-zA-Z0-9_.\-]+)/g);

  for (const part of parts) {
    if (part.startsWith("@")) {
      const handle = part.slice(1);
      const m = handleMap.get(handle);
      if (m) {
        el.appendChild(createChipElement(m));
        continue;
      }
    }
    if (part) {
      const lines = part.split("\n");
      lines.forEach((line, i) => {
        if (i > 0) el.appendChild(document.createElement("br"));
        if (line) el.appendChild(document.createTextNode(line));
      });
    }
  }
}

// ---------------------------------------------------------------------------
// AttachmentMenu sub-component
// ---------------------------------------------------------------------------

type AttachmentMenuProps = {
  autosave?: PromptFieldAutosave;
  /** When provided, renders an "Upload files" row that calls this on click. */
  onUploadClick?: () => void;
  /** Disables the upload row (e.g. while a submission is pending). */
  uploadDisabled?: boolean;
  /** "Remote chat" jump-out row (cinatra#1878 W3, AC#5). */
  remoteChat?: { label: string; href: string };
};

function AttachmentMenu({ autosave, onUploadClick, uploadDisabled = false, remoteChat }: AttachmentMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* The prompt field intentionally omits the ghost-button background;
            the leading reset block strips the <Button> ghost/icon chrome
            (rounding, border, the ghost hover AND aria-expanded background +
            foreground recolor) so the trigger stays chrome-less and flush.
            State color uses semantic tokens: hover/focus/open all resolve to
            text-primary (data-[state=open] + aria-expanded both come from the
            radix trigger). */}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Prompt options"
          className={cn(
            "rounded-none border-0 shadow-none hover:bg-transparent aria-expanded:bg-transparent",
            "flex items-center justify-center bg-transparent outline-none transition",
            "text-muted-foreground hover:text-primary focus-visible:text-primary aria-expanded:text-primary data-[state=open]:text-primary",
          )}
        >
          <Plus className="size-4" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={12}
        collisionPadding={overlayCollisionPadding()}
        className="w-56"
      >
        <DropdownMenuGroup>
          {onUploadClick && (
            <DropdownMenuItem onSelect={() => onUploadClick()} disabled={uploadDisabled}>
              <Paperclip />
              Upload files
            </DropdownMenuItem>
          )}
          {remoteChat && (
            <DropdownMenuItem asChild>
              <Link href={remoteChat.href} target="_blank" rel="noreferrer noopener">
                <ExternalLink />
                {remoteChat.label}
              </Link>
            </DropdownMenuItem>
          )}
          {autosave && (
            <DropdownMenuCheckboxItem
              checked={autosave.enabled}
              onCheckedChange={(checked) => autosave.onToggle?.(checked === true)}
              onSelect={(e) => e.preventDefault()}
              disabled={!autosave.canToggle || !autosave.onToggle}
              // pl-8: the words start in line with the words beside an icon in the rows above.
              className="pr-1.5 pl-8 [&_[data-slot='dropdown-menu-checkbox-item-indicator']]:hidden"
            >
              {/* An immediate-effect setting draws a switch, not a checkbox
                  (cinatra#4297). The row itself is the control: the switch is
                  its visual only, so it is hidden from the tab order and from
                  assistive technology, which reads the row's aria-checked. */}
              Skills autosave
              <Switch checked={autosave.enabled} tabIndex={-1} aria-hidden="true" className="ml-auto" />
            </DropdownMenuCheckboxItem>
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// PromptField
// ---------------------------------------------------------------------------

export const PromptField = forwardRef<PromptFieldHandle, PromptFieldProps>(function PromptField(
  {
    label,
    placeholder,
    rows = 1,
    minHeight,
    defaultValue = "",
    shouldDiscardStoredValue,
    storageKey,
    editorTestId,
    onSubmit,
    onChange,
    submitAriaLabel = "Submit prompt",
    canSubmitEmpty = false,
    onStop,
    stopAriaLabel = "Stop",
    pending = false,
    openWhilePending = false,
    disabled = false,
    statusMessage,
    showStatusMessage = true,
    autosave,
    fieldClassName,
    primary = false,
    conformanceId,
    mentionables,
    onAttachmentsSelected,
    remoteChat,
  },
  ref,
) {
  const editorRef = useRef<HTMLDivElement>(null);
  // Hidden file input ref for the prop-gated attachment picker.
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Uncontrolled: valueRef is the source of truth; no React state for content.
  const valueRef = useRef<string>(defaultValue);
  const [isEmpty, setIsEmpty] = useState(defaultValue.trim().length === 0);
  const [mounted, setMounted] = useState(false);

  // ---------------------------------------------------------------------------
  // @-mention state
  // ---------------------------------------------------------------------------
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionHighlight, setMentionHighlight] = useState(0);

  // ---------------------------------------------------------------------------
  // Hydrate from localStorage on mount
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const stored = window.localStorage.getItem(storageKey);
    // Evict a stored value the consumer rejects (e.g. a programmatic seed that
    // an older build persisted) before it can hydrate the editor.
    const discardStored = stored !== null && (shouldDiscardStoredValue?.(stored) ?? false);
    if (discardStored) window.localStorage.removeItem(storageKey);
    const text = stored !== null && !discardStored ? stored : defaultValue;
    valueRef.current = text;
    setEditorContent(el, text, mentionables ?? []);
    setIsEmpty(text.trim().length === 0);
    setMounted(true);
    // intentionally excludes mentionables (may not be loaded yet) and
    // shouldDiscardStoredValue (a pure predicate read once on mount)
  }, [storageKey]);

  // When mentionables first become available, re-render stored @handle text as chips.
  const mentionablesRenderedRef = useRef(false);
  useEffect(() => {
    if (!mentionables || mentionables.length === 0) return;
    if (!mounted) return;
    if (mentionablesRenderedRef.current) return;
    mentionablesRenderedRef.current = true;
    const el = editorRef.current;
    if (!el || !valueRef.current.includes("@")) return;
    const hadFocus = el === document.activeElement;
    setEditorContent(el, valueRef.current, mentionables);
    if (hadFocus) {
      el.focus();
      // Re-rendering chips replaces text nodes — place caret at end so it
      // lands after the chip(s) rather than at the start of the element.
      requestAnimationFrame(() => {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      });
    }
  }, [mentionables, mounted]);

  // Persist to localStorage after hydration
  const persistValue = useCallback(
    (text: string) => {
      if (!mounted) return;
      window.localStorage.setItem(storageKey, text);
    },
    [storageKey, mounted],
  );

  // ---------------------------------------------------------------------------
  // Imperative handle
  // ---------------------------------------------------------------------------
  useImperativeHandle(
    ref,
    () => ({
      clear() {
        const el = editorRef.current;
        if (el) el.innerHTML = "";
        valueRef.current = "";
        setIsEmpty(true);
        onChange?.("");
        if (typeof window !== "undefined") window.localStorage.removeItem(storageKey);
      },
      setValue(text: string) {
        const el = editorRef.current;
        if (el) {
          setEditorContent(el, text, mentionables ?? []);
          // Focus first so the element owns the selection, then defer caret
          // placement to the next animation frame — calling focus() after
          // addRange() would reset the browser's selection.
          el.focus();
          requestAnimationFrame(() => {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          });
        }
        valueRef.current = text;
        setIsEmpty(text.trim().length === 0);
        onChange?.(text);
        // Intentionally NOT persisted: setValue seeds the editor (badge
        // prefill, @-mention, workflow handoff). Persisting a seed makes it
        // survive reloads and reappear on a fresh mount. Only user-typed
        // input (handleInput) is persisted as a draft.
      },
      focus() {
        editorRef.current?.focus();
      },
    }),
    [storageKey, onChange, mentionables],
  );

  // ---------------------------------------------------------------------------
  // Filtered mentionables
  // ---------------------------------------------------------------------------
  const filteredMentionables = useMemo(() => {
    if (!mentionables || mentionables.length === 0) return [];
    if (!mentionOpen) return [];
    const q = mentionQuery.toLowerCase().trim();
    if (!q) return mentionables as Mentionable[];
    return (mentionables as Mentionable[])
      .filter(
        (m) =>
          m.handle.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q),
      )
      .sort((a, b) => {
        const aPrefix =
          a.handle.toLowerCase().startsWith(q) || a.displayName.toLowerCase().startsWith(q) ? 0 : 1;
        const bPrefix =
          b.handle.toLowerCase().startsWith(q) || b.displayName.toLowerCase().startsWith(q) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
        return a.displayName.localeCompare(b.displayName);
      });
  }, [mentionables, mentionOpen, mentionQuery]);

  useEffect(() => {
    if (filteredMentionables.length > 0) {
      setMentionHighlight((h) => Math.min(h, filteredMentionables.length - 1));
    }
  }, [filteredMentionables.length]);

  // ---------------------------------------------------------------------------
  // Recompute mention state from caret position
  // ---------------------------------------------------------------------------
  const recomputeMentionState = useCallback(() => {
    const el = editorRef.current;
    if (!el || !mentionables || mentionables.length === 0) return;
    const textBefore = getTextBeforeCaret(el);
    const query = detectMentionToken(textBefore);
    if (query !== null) {
      setMentionQuery(query);
      setMentionHighlight(0);
      setMentionOpen(true);
    } else {
      setMentionOpen(false);
    }
  }, [mentionables]);

  // ---------------------------------------------------------------------------
  // Insert mention chip at caret
  // ---------------------------------------------------------------------------
  const insertMention = useCallback(
    (m: Mentionable) => {
      const el = editorRef.current;
      if (!el) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);

      if (range.startContainer.nodeType === Node.TEXT_NODE) {
        const textNode = range.startContainer as Text;
        const caretOffset = range.startOffset;
        // atOffset: position of the @ character in this text node
        const atOffset = caretOffset - mentionQuery.length - 1;
        if (atOffset >= 0) {
          const replaceRange = document.createRange();
          replaceRange.setStart(textNode, atOffset);
          replaceRange.setEnd(textNode, caretOffset);
          replaceRange.deleteContents();

          const chip = createChipElement(m);
          const space = document.createTextNode(" ");
          const frag = document.createDocumentFragment();
          frag.appendChild(chip);
          frag.appendChild(space);
          replaceRange.insertNode(frag);

          // Move caret after the space
          const finalRange = document.createRange();
          finalRange.setStartAfter(space);
          finalRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(finalRange);
        }
      } else {
        // Fallback: append chip at end (shouldn't happen in normal flow)
        el.appendChild(createChipElement(m));
        el.appendChild(document.createTextNode(" "));
      }

      const newText = serializeEditor(el);
      valueRef.current = newText;
      persistValue(newText);
      onChange?.(newText);
      setIsEmpty(newText.trim().length === 0);
      setMentionOpen(false);
      setMentionQuery("");
    },
    [mentionQuery, onChange, persistValue],
  );

  // ---------------------------------------------------------------------------
  // Event handlers
  // ---------------------------------------------------------------------------
  const locked = pending && !openWhilePending;
  const isDisabled = disabled || locked;
  const canSubmit = canSubmitEmpty || !isEmpty;
  // The button and its icon: Stop or Send. Spaces are no text. A field that takes no text keeps
  // Stop also with a text in it: nobody can clear that text to get Stop back.
  const stops = pending && (isDisabled || isEmpty);

  function handleSubmit() {
    if (stops) {
      onStop?.();
    } else if (canSubmit) {
      onSubmit(valueRef.current);
    }
  }

  function handleInput() {
    const el = editorRef.current;
    if (!el) return;
    const text = serializeEditor(el);
    valueRef.current = text;
    persistValue(text);
    onChange?.(text);
    setIsEmpty(text.trim().length === 0);
    recomputeMentionState();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    // A word is still being composed, for example in Japanese: every key belongs to that, and
    // Enter confirms the word. Safari ends the word before this Enter and marks it with 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    // @-mention flyout keyboard navigation — intercept before submit logic
    if (mentionOpen && filteredMentionables.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionHighlight((h) => (h + 1) % filteredMentionables.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionHighlight((h) => (h - 1 + filteredMentionables.length) % filteredMentionables.length);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        insertMention(filteredMentionables[mentionHighlight]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionOpen(false);
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey && !locked) {
      event.preventDefault();
      if (canSubmit && !stops && !disabled) onSubmit(valueRef.current);
    }
  }

  function handlePaste(event: React.ClipboardEvent<HTMLDivElement>) {
    // Strip HTML — insert as plain text only
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain");
    if (!text) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    handleInput();
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------
  const minHeightValue = minHeight ?? `${rows * LINE_HEIGHT_PX + PADDING_Y_PX}px`;
  const editorStyle: React.CSSProperties = {
    minHeight: minHeightValue,
    maxHeight: `${MAX_AUTO_HEIGHT_PX}px`,
  };

  const hasLeftMenu =
    Boolean(autosave?.canToggle) || Boolean(onAttachmentsSelected) || Boolean(remoteChat);

  const field = (
    <div
      {...(conformanceId ? { "data-conformance-id": conformanceId } : {})}
      {...(primary ? { "data-slot": "prompt-field-primary" } : {})}
      className={`relative flex items-end gap-1 ${primary ? "rounded-2xl border border-transparent bg-input/50 has-[[role=textbox]:focus-visible]:border-ring has-[[role=textbox]:focus-visible]:ring-3 has-[[role=textbox]:focus-visible]:ring-ring/30" : "rounded-control border border-line bg-surface-strong shadow-sm focus-within:border-border focus-within:shadow-md"} transition-shadow ${fieldClassName ?? ""}`}
    >
      {/* @-mention flyout — anchored inside the field container */}
      <Popover open={mentionOpen && filteredMentionables.length > 0} onOpenChange={setMentionOpen}>
        <PopoverTrigger asChild>
          <span aria-hidden="true" className="pointer-events-none absolute left-4 top-0 h-0 w-0" />
        </PopoverTrigger>
        <PopoverContent
          side="top"
          collisionPadding={overlayCollisionPadding()}
          align="start"
          sideOffset={8}
          className="w-64 max-w-[calc(100vw-2rem)] p-1"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {/* The registry command list draws the rows. The editor keeps the
              focus and the keys; this list only shows the highlight. */}
          <Command
            shouldFilter={false}
            value={filteredMentionables[mentionHighlight]?.id ?? ""}
            onValueChange={(id) => {
              const idx = filteredMentionables.findIndex((m) => m.id === id);
              if (idx >= 0) setMentionHighlight(idx);
            }}
          >
            <CommandList>
              {filteredMentionables.map((m) => (
                <CommandItem
                  key={m.id}
                  value={m.id}
                  // The press must not take the caret from the editor.
                  onMouseDown={(e) => e.preventDefault()}
                  onSelect={() => insertMention(m)}
                >
                  <Avatar data-size="sm" className="shrink-0">
                    {m.image && <AvatarImage src={m.image} alt={m.displayName} />}
                    {m.type === "user" ? (
                      <AvatarFallback {...avatarAccentProps(userAvatarAccent({ id: m.id, accentColor: m.accentColor }))}>
                        {/* A row carries no e-mail; its handle ("ada_lovelace") reads
                            like an e-mail's local part, so it stands in for one. */}
                        {userInitials({ name: m.name || m.displayName, email: m.handle })}
                      </AvatarFallback>
                    ) : (
                      <AvatarFallback>{m.displayName.charAt(0).toUpperCase()}</AvatarFallback>
                    )}
                  </Avatar>
                  <span className="truncate">{m.displayName}</span>
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>

      {hasLeftMenu && (
        <div className="shrink-0 self-end pb-2 pl-2">
          <AttachmentMenu
            autosave={autosave}
            remoteChat={remoteChat}
            onUploadClick={onAttachmentsSelected ? () => fileInputRef.current?.click() : undefined}
            uploadDisabled={isDisabled}
          />
        </div>
      )}

      {/* Editor area: the contenteditable box and the empty field's sentence,
          STACKED IN ONE GRID CELL (cinatra#3222 item 3, fix leg 9).

          The sentence used to float over the box, out of the flow, so it
          contributed no height: the box's own min-height came from the `rows`
          prop alone and the drawing's longest sentence — the review reading's,
          "the sentence in the empty field" of the one prompt window — wrapped to
          a second line that fell about 5px past the field's bottom border onto
          the card ground. The fifth proof round measured it in both palettes.

          Stacked, the sentence is IN the flow of its own grid cell, so the cell
          — and the field around it — is as tall as the taller of the two, and
          the sentence is inside the field's box on every line by construction,
          for a sentence of any length and at any width the field is drawn at.
          Nothing about the sentence itself is shortened or clipped, which is the
          whole point: the drawing gives the window one field and one sentence,
          and the field is what accommodates it.

          The box is the LATER child, so it still paints over the sentence and
          keeps the caret, the selection and the pointer; the sentence keeps
          `pointer-events-none` and `select-none` and stays out of the
          accessibility tree. */}
      <div className="relative grid min-w-0 flex-1">
        {isEmpty && placeholder && (
          <span
            aria-hidden="true"
            // THE SENTENCE CLEARS THE SEND CONTROL'S CORNER (cinatra#3222 item
            // 3). The editable box below reserves that corner with `pr-14`; this
            // floating sentence reserved the LEFT inset only, so a reading whose
            // sentence is long enough to wrap — the review reading's, the longest
            // of the drawing's five — ran its last line under the round control.
            // The drawing gives the window "the same field, the same send
            // control, in the same place": the control stands BESIDE the
            // sentence, never on it, so the sentence's box is the editable box's
            // box on BOTH sides.
            className={cn(
              // ONE CELL WITH THE BOX BELOW IT (cinatra#3222 item 3, fix leg 9):
              // in the flow of that cell, so the field's box grows to hold the
              // sentence's every line instead of the sentence spilling past it.
              // The left inset is now the box's own padding rather than an
              // offset, which is the same measurement stated the same way on
              // both, and `pr-14` keeps reserving the send control's corner.
              "pointer-events-none col-start-1 row-start-1 min-w-0 py-3 pr-14 text-sm leading-6 text-muted-foreground select-none",
              hasLeftMenu ? "pl-1" : "pl-4",
            )}
          >
            {placeholder}
          </span>
        )}
        <div
          ref={editorRef}
          {...(editorTestId ? { "data-testid": editorTestId } : {})}
          contentEditable={isDisabled ? "false" : "true"}
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="false"
          aria-label={submitAriaLabel}
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onKeyUp={(e) => {
            // Skip recompute for navigation keys — they don't change the @-query,
            // and recomputeMentionState resets mentionHighlight to 0, undoing arrow navigation.
            if (mentionOpen && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === "Tab" || e.key === "Escape")) return;
            recomputeMentionState();
          }}
          onClick={recomputeMentionState}
          onPaste={handlePaste}
          style={editorStyle}
          className={cn(
            // The second half of the stack (cinatra#3222 item 3, fix leg 9) —
            // the same cell the sentence above takes, so the two are read as one
            // box and the taller of them sizes it.
            "col-start-1 row-start-1 block w-full min-w-0 overflow-y-auto py-3 pr-14 text-sm leading-6 text-foreground outline-none transition",
            hasLeftMenu ? "pl-1" : "pl-4",
            isDisabled && "cursor-not-allowed opacity-50",
          )}
        />
      </div>

      {/* Prop-gated attachment picker. The hidden <input> is opened by
          the "Upload files" row inside the Plus flyout (AttachmentMenu);
          selected files are forwarded to the consumer callback. */}
      {/* Visually hidden native file picker driven programmatically via ref.
          className="hidden" (display:none) out-specifies every default chrome
          class the <Input> wrapper carries, so the wrapped control renders
          identically to the prior raw <input> — no shadcn chrome reaches a
          display:none element. */}
      {onAttachmentsSelected && (
        <Input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          aria-hidden="true"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) onAttachmentsSelected(files);
            // Reset so re-picking the SAME file still fires onChange.
            e.target.value = "";
          }}
        />
      )}

      <Button
        type="button"
        variant="default"
        size="icon"
        onClick={handleSubmit}
        disabled={stops ? !onStop : !canSubmit || disabled}
        aria-label={stops ? stopAriaLabel : submitAriaLabel}
        className={cn(
          "absolute bottom-2 right-2 flex h-8 w-8 items-center justify-center rounded-full transition",
          (stops ? !!onStop : canSubmit && !disabled)
            ? "bg-primary text-primary-foreground hover:bg-primary/[0.8] cursor-pointer"
            : "cursor-not-allowed bg-surface-muted text-muted-foreground",
        )}
      >
        {stops ? (
          <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
            <rect x="6.5" y="6.5" width="11" height="11" rx="2" />
          </svg>
        ) : (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-3.5 w-3.5"
          >
            <path d="M12 19V5" />
            <path d="m5 12 7-7 7 7" />
          </svg>
        )}
      </Button>
    </div>
  );

  return (
    <div>
      {label ? (
        <Label className="grid gap-2 text-sm font-medium leading-normal">
          <span>{label}</span>
          {field}
        </Label>
      ) : (
        field
      )}
      {showStatusMessage && statusMessage ? (
        <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          {pending ? <LoadingSpinner className="h-4 w-4 shrink-0 text-muted-foreground" /> : null}
          <p>{statusMessage}</p>
        </div>
      ) : null}
    </div>
  );
});
