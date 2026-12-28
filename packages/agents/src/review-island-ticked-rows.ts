"use client";

// ---------------------------------------------------------------------------
// THE TICKED ROWS, CARD HALF (cinatra#7947).
//
// The island's host code (`src/app/lifecycle/review-island/island-ticked-rows.tsx`)
// posts which rows of the reviewed item are ticked. The card acts only on a message
// from its OWN frame's window, at this document's own origin, with exactly the
// fields below. It keeps the keys until "Continue" and decides nothing by them: the
// server refuses another version than the reviewed one, a key that is no row of it, and
// ticks of a frame that was drawn for another person.
//
// THE TICKS BELONG TO THE DOCUMENT ON SCREEN. A report is the whole state of one
// document, and the card holds the last one and merges nothing. When the frame is
// replaced, removed or sent to another address, no row counts as ticked until the
// document that stands then reports. The earlier document can still speak while the next
// one loads, from the same frame window: its report ticks nothing. So the ticks of a
// document that is gone are never sent, and are not dropped either, which would let
// every row go on.
// ---------------------------------------------------------------------------

import { createContext, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { ReportedTickedRows } from "@/lib/artifacts/artifact-review-decision";

/** The island half of this literal lives in the island's `island-ticked-rows.tsx`. */
export const REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE = "cinatra.review-island.ticked-rows";

/** All ticks one document shows, by item, and the address it was loaded from. */
type IslandTicksReport = { address: string; items: Array<{ item: string; rows: string[] }>; reader: string };

function isItemTicks(entry: unknown): entry is { item: string; rows: string[] } {
  if (typeof entry !== "object" || entry === null || Object.keys(entry).length !== 2) return false;
  const { item, rows } = entry as Record<string, unknown>;
  return typeof item === "string" && Array.isArray(rows) && rows.every((row) => typeof row === "string");
}

/** What the message says, or null when the card must not act on it. */
export function readIslandTickedRows(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  frame: HTMLIFrameElement | null,
  ownOrigin: string,
): IslandTicksReport | null {
  if (event.origin !== ownOrigin) return null;
  if (!frame?.contentWindow || event.source !== frame.contentWindow) return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Object.keys(data).length !== 4) return null;
  const { type, address, items, reader } = data as Record<string, unknown>;
  if (type !== REVIEW_ISLAND_TICKED_ROWS_MESSAGE_TYPE || typeof address !== "string" || typeof reader !== "string") return null;
  if (!Array.isArray(items) || !items.every(isItemTicks)) return null;
  return { address, items, reader };
}

/** Where the island of a review hands its ticks, and null when its document is gone or
 *  shows none; no value outside a review. */
export const ReviewTickedRowsContext = createContext<((ticked: ReportedTickedRows | null) => void) | null>(null);

/** The card's listener for one frame. `document` is another value for each document the
 *  card puts into the frame. */
export function useIslandTickedRowsRoad(frameRef: RefObject<HTMLIFrameElement | null>, document: string | null): void {
  const onTicked = useContext(ReviewTickedRowsContext);
  // The document that stood in the frame when its address last changed. It stays there,
  // and can report, until the next one has loaded; going back to its address does not
  // make it the new one. The card and the frame share an origin, so it can be compared.
  const shown = useRef(document);
  const left = useRef<Document | null>(null);
  useLayoutEffect(() => {
    if (shown.current === document) return;
    shown.current = document;
    left.current = frameRef.current?.contentDocument ?? null;
  }, [document, frameRef]);
  // In the same commit that replaces the frame, before anything can be pressed.
  useLayoutEffect(() => () => onTicked?.(null), [document, onTicked]);
  useEffect(() => {
    if (!onTicked) return;
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      const report = readIslandTickedRows(event, frame, window.location.origin);
      if (!frame || !report) return;
      const { address, items, reader } = report;
      const current = address === frame.src && frame.contentDocument !== null && frame.contentDocument !== left.current;
      // Ticks count only on a review of one item; the server refuses any on another.
      const ticked = items.find(({ rows }) => rows.length > 0) ?? items[0];
      onTicked(ticked ? { representationRevisionId: ticked.item, rows: current ? ticked.rows : [], reader } : null);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameRef, onTicked]);
}
