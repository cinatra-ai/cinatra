import { useEffect, useRef, type RefObject } from "react";
import type { PromptFieldHandle } from "@cinatra-ai/sdk-ui/prompt-field";

/**
 * The box takes the focus when a chat or the start page opens, and only then.
 * A chat left while it still answers keeps the box locked for a moment after
 * the next one has opened: that one then takes the focus once the box is free,
 * unless the person has moved the focus since. An answer that ends in the open
 * chat never moves the focus.
 *
 * `openKey` names what is open; `undefined` means the box is not on this surface.
 */
export function useFocusOnOpen(
  promptRef: RefObject<PromptFieldHandle | null>,
  openKey: string | null | undefined,
  locked: boolean,
): void {
  const lastRef = useRef<{ openKey: string | null | undefined; locked: boolean } | null>(null);
  const owedFromRef = useRef<Element | null>(null);
  useEffect(() => {
    const last = lastRef.current;
    lastRef.current = { openKey, locked };
    if (!last || last.openKey !== openKey) {
      const open = openKey !== undefined;
      owedFromRef.current = open && locked && last?.locked ? document.activeElement : null;
      if (open && !locked) promptRef.current?.focus();
      return;
    }
    if (locked || !owedFromRef.current) return;
    const focused = document.activeElement;
    if (focused === owedFromRef.current || focused === document.body) promptRef.current?.focus();
    owedFromRef.current = null;
  }, [openKey, locked, promptRef]);
}
