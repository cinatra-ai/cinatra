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
// EVERY REPORT IS THE WHOLE STATE: all items that have ticks in the document at that
// moment, under the document's own address. A list that is taken away, or replaced by
// an error, is missing from the next report, so its rows are no longer ticked.
//
// An attribute that cannot be read, or a second one under the same item, counts as
// no ticked row, so the card does not go on with rows nobody chose. A document that
// never draws such an attribute posts nothing, and its item is reviewed as ever.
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

/** Reports while the island document is mounted. Draws nothing. `reader` is the mark of
 *  the person the server drew this document for. */
export function IslandTickedRowsReporter({ reader }: { reader: string }): null {
  useEffect(() => {
    // Not framed: there is no card to tell.
    if (window.parent === window) return;
    // Which document speaks: the card takes a report only from the one it shows now.
    const address = document.URL;
    let told = "[]";
    const tell = (items: Array<{ item: string; rows: string[] }>) => {
      const state = JSON.stringify(items);
      if (state === told) return;
      told = state;
      window.parent.postMessage({ type: ISLAND_TICKED_ROWS_MESSAGE_TYPE, address, items, reader }, window.location.origin);
    };
    const report = () => {
      const ticked = new Map<string, string[]>();
      for (const element of document.querySelectorAll(`[${TICKED_ROWS_ATTRIBUTE}]`)) {
        const item = itemOf(element);
        if (item !== null) ticked.set(item, ticked.has(item) ? [] : tickedRowsOf(element));
      }
      tell([...ticked].map(([item, rows]) => ({ item, rows })));
    };
    const observer = new MutationObserver(report);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [TICKED_ROWS_ATTRIBUTE],
    });
    // A document that reloads itself takes its ticks with it: until the next one
    // reports, no row is ticked. Then it says its ticks again if it comes back.
    const leave = () => tell([]);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", report);
    report();
    return () => {
      observer.disconnect();
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", report);
      leave();
    };
  }, [reader]);
  return null;
}
