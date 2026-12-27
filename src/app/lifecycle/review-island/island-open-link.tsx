"use client";

// ---------------------------------------------------------------------------
// THE OPEN-IN-THE-CMS ROAD, ISLAND HALF (cinatra#3092).
//
// A display draws "Open in the CMS" as a new-tab link. The card frames this
// document in a sandbox that withholds popups, so the browser drops the click.
// The sandbox stays as it is: this host code takes the click and tells the card
// WHICH ITEM it was made under. It sends no address and reads none, not from the
// link and not from the content. The card opens the one address the server gave
// it for that item, or nothing.
//
// The item is the pinned revision the host's own wrapper names, and that wrapper
// is the OUTERMOST element with the attribute: everything a display draws is
// inside it, so a display that draws the attribute itself, nearer to the link,
// names no other item.
//
// Every other link is untouched. On the artifact page this listener is not
// there and the plain link works as it always has.
// ---------------------------------------------------------------------------

import { useEffect } from "react";

/** The one message this road posts. The card half of this literal lives in
 *  `packages/agents/src/review-island-open-record.ts`; both suites pin it. */
export const ISLAND_OPEN_IN_CMS_MESSAGE_TYPE = "cinatra.review-island.open-in-cms";

/** The host wrapper's attribute: the pinned revision of the item it holds. */
const ISLAND_TARGET_KEY_ATTRIBUTE = "data-island-target-key";

/** The link a display draws for leaving to the CMS, in both forms it is drawn
 *  in: marked for this road, or by the action the design names. */
const OPEN_IN_CMS_LINK = 'a[data-cms-open], a[data-action="open-in-cms -> cms-opened"]';

/** The item an element is drawn under, or null outside every item. */
export function itemOf(element: Element): string | null {
  let item: string | null = null;
  for (let node: Element | null = element; node; node = node.parentElement) {
    item = node.getAttribute(ISLAND_TARGET_KEY_ATTRIBUTE) ?? item;
  }
  return item;
}

function onClick(event: MouseEvent): void {
  const start = event.target as Node | null;
  const element = start?.nodeType === 1 ? (start as Element) : (start?.parentElement ?? null);
  const link = element?.closest(OPEN_IN_CMS_LINK) ?? null;
  const view = link?.ownerDocument.defaultView ?? null;
  // Not framed: nothing withholds the link.
  if (!link || !view || view.parent === view) return;
  const item = itemOf(link);
  if (item === null) return;
  event.preventDefault();
  view.parent.postMessage({ type: ISLAND_OPEN_IN_CMS_MESSAGE_TYPE, item }, view.location.origin);
}

/** Listens while the island document is mounted. Draws nothing. */
export function IslandOpenInCmsListener(): null {
  useEffect(() => {
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
  return null;
}
