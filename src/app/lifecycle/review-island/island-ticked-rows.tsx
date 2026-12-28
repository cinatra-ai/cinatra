"use client";

// ---------------------------------------------------------------------------
// THE TICKED ROWS, ISLAND HALF (cinatra#7947).
//
// A view whose item is a list may let the person tick its rows. It names the
// ticked rows on ONE element of its own, as a JSON array of row keys:
//
//   <div data-ticked-rows='["row-1","row-2"]'>
//
// and keeps that attribute current. This host code reads it and tells the card
// which item it belongs to and which keys are ticked, never a value of a row. The
// item is the one the host's own wrapper names (see `island-open-link.tsx`).
//
// AN ATTRIBUTE, NOT AN EVENT: a view may be on screen before this listener is, and
// a state that stands in the document is read whenever the listener arrives.
//
// An attribute that cannot be read, or a second one under the same item, counts as
// no ticked row, so the card does not go on with rows nobody chose. A view that
// draws no such attribute posts nothing, and its item is reviewed as ever.
// ---------------------------------------------------------------------------

import { useEffect } from "react";

import { itemOf } from "./island-open-link";

/** The one message this road posts. The card half of this literal lives in
 *  `packages/agents/src/review-island-ticked-rows.ts`; both suites pin it. */
export const ISLAND_TICKED_ROWS_MESSAGE_TYPE = "cinatra.review-island.ticked-rows";

const TICKED_ROWS_ATTRIBUTE = "data-ticked-rows";

function tickedRowsOf(element: Element): string[] {
  try {
    const rows: unknown = JSON.parse(element.getAttribute(TICKED_ROWS_ATTRIBUTE) ?? "");
    return Array.isArray(rows) && rows.every((row) => typeof row === "string") ? rows : [];
  } catch {
    return [];
  }
}

/** Reports while the island document is mounted. Draws nothing. */
export function IslandTickedRowsReporter(): null {
  useEffect(() => {
    // Not framed: there is no card to tell.
    if (window.parent === window) return;
    const told = new Map<string, string>();
    const report = () => {
      const ticked = new Map<string, string[]>();
      for (const element of document.querySelectorAll(`[${TICKED_ROWS_ATTRIBUTE}]`)) {
        const item = itemOf(element);
        if (item !== null) ticked.set(item, ticked.has(item) ? [] : tickedRowsOf(element));
      }
      for (const [item, rows] of ticked) {
        const state = JSON.stringify(rows);
        if (told.get(item) === state) continue;
        told.set(item, state);
        window.parent.postMessage({ type: ISLAND_TICKED_ROWS_MESSAGE_TYPE, item, rows }, window.location.origin);
      }
    };
    const observer = new MutationObserver(report);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [TICKED_ROWS_ATTRIBUTE],
    });
    report();
    return () => observer.disconnect();
  }, []);
  return null;
}
