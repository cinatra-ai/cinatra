"use client";

// ---------------------------------------------------------------------------
// THE TICKED ROWS, CARD HALF (cinatra#7947).
//
// The island's host code (`src/app/lifecycle/review-island/island-ticked-rows.tsx`)
// posts which rows of an item are ticked. The card acts only on a message from its
// OWN frame's window, at this document's own origin, with exactly the three fields
// below, for an item drawn in that frame as far as the headers name them all. It keeps the keys until "Continue" and
// decides nothing by them: the server checks each key against the reviewed version.
// ---------------------------------------------------------------------------

import { createContext, useContext, useEffect, type RefObject } from "react";
import type { LifecycleTargetHeader } from "@cinatra-ai/agent-ui-protocol/renderable-views";

/** The island half of this literal lives in the island's `island-ticked-rows.tsx`. */
export const REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE = "cinatra.review-island.ticked-rows";

type TickedRowsMessage = { item: string; rows: string[] };

/** What the message names, or null when the card must not act on it. */
export function readIslandTickedRows(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  frame: HTMLIFrameElement | null,
  ownOrigin: string,
  headers: readonly Pick<LifecycleTargetHeader, "revisionId">[] | null,
  headersComplete: boolean,
): TickedRowsMessage | null {
  if (event.origin !== ownOrigin) return null;
  if (!frame?.contentWindow || event.source !== frame.contentWindow) return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Object.keys(data).length !== 3) return null;
  const { type, item, rows } = data as { type?: unknown; item?: unknown; rows?: unknown };
  if (type !== REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE || typeof item !== "string") return null;
  if (!Array.isArray(rows) || !rows.every((row) => typeof row === "string")) return null;
  // The headers can name fewer items than the frame draws. Then the card cannot tell
  // which item is missing and keeps the ticks: dropping them would let every row go
  // on. The server refuses an item the review does not hold.
  if (headers !== null && headersComplete && !headers.some((header) => header.revisionId === item)) return null;
  return { item, rows };
}

/** Where an island of a review hands its ticks; null outside a review. */
export const ReviewTickedRowsContext = createContext<((item: string, rows: string[]) => void) | null>(null);

/** The card's listener for one frame, over the headers drawn above it. */
export function useIslandTickedRowsRoad(
  frameRef: RefObject<HTMLIFrameElement | null>,
  headers: readonly Pick<LifecycleTargetHeader, "revisionId">[] | null,
  headersComplete: boolean,
): void {
  const onTicked = useContext(ReviewTickedRowsContext);
  useEffect(() => {
    if (!onTicked) return;
    const onMessage = (event: MessageEvent) => {
      const ticked = readIslandTickedRows(event, frameRef.current, window.location.origin, headers, headersComplete);
      if (ticked) onTicked(ticked.item, ticked.rows);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameRef, headers, headersComplete, onTicked]);
}
