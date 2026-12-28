"use client";

// ---------------------------------------------------------------------------
// THE TICKED ROWS, CARD HALF (cinatra#7947).
//
// The island's host code (`src/app/lifecycle/review-island/island-ticked-rows.tsx`)
// posts which rows of the reviewed item are ticked. The card acts only on a message
// from its OWN frame's window, at this document's own origin, with exactly the four
// fields below. It keeps the keys until "Continue" and decides nothing by them: the
// server refuses another version than the reviewed one, a key that is no row of it, and
// ticks of a frame that was drawn for another person.
//
// THE TICKS BELONG TO THE DOCUMENT ON SCREEN. When the frame is replaced or removed, no
// row counts as ticked until the frame that stands then reports: the ticks of a document
// that is gone are never sent, and dropping them would let every row go on.
// ---------------------------------------------------------------------------

import { createContext, useContext, useEffect, useLayoutEffect, type RefObject } from "react";
import type { ReportedTickedRows } from "@/lib/artifacts/artifact-review-decision";

/** The island half of this literal lives in the island's `island-ticked-rows.tsx`. */
export const REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE = "cinatra.review-island.ticked-rows";

/** What the message says, or null when the card must not act on it. */
export function readIslandTickedRows(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  frame: HTMLIFrameElement | null,
  ownOrigin: string,
): ReportedTickedRows | null {
  if (event.origin !== ownOrigin) return null;
  if (!frame?.contentWindow || event.source !== frame.contentWindow) return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Object.keys(data).length !== 4) return null;
  const { type, item, rows, reader } = data as Record<string, unknown>;
  if (type !== REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE || typeof item !== "string" || typeof reader !== "string") return null;
  if (!Array.isArray(rows) || !rows.every((row) => typeof row === "string")) return null;
  return { representationRevisionId: item, rows, reader };
}

/** Where the island of a review hands its ticks, and null when its document is gone;
 *  no value outside a review. */
export const ReviewTickedRowsContext = createContext<((ticked: ReportedTickedRows | null) => void) | null>(null);

/** The card's listener for one frame. `document` is another value for each document the
 *  card puts into the frame. */
export function useIslandTickedRowsRoad(frameRef: RefObject<HTMLIFrameElement | null>, document: string | null): void {
  const onTicked = useContext(ReviewTickedRowsContext);
  // In the same commit that replaces the frame, before anything can be pressed.
  useLayoutEffect(() => () => onTicked?.(null), [document, onTicked]);
  useEffect(() => {
    if (!onTicked) return;
    const onMessage = (event: MessageEvent) => {
      const ticked = readIslandTickedRows(event, frameRef.current, window.location.origin);
      if (ticked) onTicked(ticked);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameRef, onTicked]);
}
