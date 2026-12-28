"use client";

// ---------------------------------------------------------------------------
// THE TICKED ROWS, CARD HALF (cinatra#7947).
//
// The island's host code (`src/app/lifecycle/review-island/island-ticked-rows.tsx`)
// posts which rows of the reviewed item are ticked. The card acts only on a message
// from its OWN frame's window, at this document's own origin, with exactly the three
// fields below. It keeps the keys until "Continue" and decides nothing by them: the
// server refuses another version than the reviewed one and a key that is no row of it.
// ---------------------------------------------------------------------------

import { createContext, useContext, useEffect, type RefObject } from "react";
import type { TickedRowsOfRevision } from "@/lib/artifacts/artifact-review-decision";

/** The island half of this literal lives in the island's `island-ticked-rows.tsx`. */
export const REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE = "cinatra.review-island.ticked-rows";

/** What the message says, or null when the card must not act on it. */
export function readIslandTickedRows(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  frame: HTMLIFrameElement | null,
  ownOrigin: string,
): TickedRowsOfRevision | null {
  if (event.origin !== ownOrigin) return null;
  if (!frame?.contentWindow || event.source !== frame.contentWindow) return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Object.keys(data).length !== 3) return null;
  const { type, item, rows } = data as { type?: unknown; item?: unknown; rows?: unknown };
  if (type !== REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE || typeof item !== "string") return null;
  if (!Array.isArray(rows) || !rows.every((row) => typeof row === "string")) return null;
  return { representationRevisionId: item, rows };
}

/** Where the island of a review hands its ticks; null outside a review. */
export const ReviewTickedRowsContext = createContext<((ticked: TickedRowsOfRevision) => void) | null>(null);

/** The card's listener for one frame. */
export function useIslandTickedRowsRoad(frameRef: RefObject<HTMLIFrameElement | null>): void {
  const onTicked = useContext(ReviewTickedRowsContext);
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
