"use client";

// ---------------------------------------------------------------------------
// THE OPEN-IN-THE-CMS ROAD, CARD HALF (cinatra#3092).
//
// The island frame's sandbox withholds popups on purpose, so a display's
// "Open in the CMS" link did nothing in the card. The sandbox is not widened.
// The island's host code (`src/app/lifecycle/review-island/island-open-link.tsx`)
// posts WHICH ITEM the click was made under, and this card, which is not
// sandboxed, opens the address the SERVER gave it on that item's header
// (`LifecycleTargetHeader.recordAddress`).
//
// The message carries no address, so nothing a display draws can choose one.
// The card acts only on a message from its OWN frame's window, at this
// document's own origin, with exactly the two fields below, for an item that
// names exactly ONE of the headers drawn over that frame. An item without an
// address opens nothing.
//
// The click inside the frame activates this window too (the HTML user
// activation rules extend it to every ancestor), so the tab opens with
// transient activation. `noopener,noreferrer`: the new tab gets no handle on
// the app and no referrer.
// ---------------------------------------------------------------------------

import { useEffect, type RefObject } from "react";
import type { LifecycleTargetHeader } from "@cinatra-ai/agent-ui-protocol/renderable-views";

/** The island half of this literal lives in the island's `island-open-link.tsx`. */
export const REVIEW_ISLAND_OPEN_IN_CMS_MESSAGE_TYPE = "cinatra.review-island.open-in-cms";

type ItemAddress = Pick<LifecycleTargetHeader, "revisionId" | "recordAddress">;

/** The item a message names, or null when it is not exactly this road's message. */
function requestedItem(data: unknown): string | null {
  if (typeof data !== "object" || data === null || Object.keys(data).length !== 2) return null;
  const { type, item } = data as { type?: unknown; item?: unknown };
  return type === REVIEW_ISLAND_OPEN_IN_CMS_MESSAGE_TYPE && typeof item === "string" ? item : null;
}

/** The server's address in the form the server composes: an http or https URL,
 *  parsed, without a user name or password. Anything else is not opened. */
function openable(address: string | undefined): string | null {
  if (address === undefined) return null;
  try {
    const url = new URL(address);
    const web = url.protocol === "http:" || url.protocol === "https:";
    return web && url.username === "" && url.password === "" && url.href === address ? address : null;
  } catch {
    return null;
  }
}

/** Opens the record of the item a message names, and answers whether it did. */
export function openIslandRecord(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  frame: HTMLIFrameElement | null,
  ownOrigin: string,
  headers: readonly ItemAddress[] | null,
  open: (url: string, target: string, features: string) => unknown,
): boolean {
  if (event.origin !== ownOrigin) return false;
  if (!frame?.contentWindow || event.source !== frame.contentWindow) return false;
  const item = requestedItem(event.data);
  if (item === null) return false;
  const named = (headers ?? []).filter((header) => header.revisionId === item);
  const address = named.length === 1 ? openable(named[0].recordAddress) : null;
  if (address === null) return false;
  open(address, "_blank", "noopener,noreferrer");
  return true;
}

/** The card's listener for its own frame, over the headers drawn above it. */
export function useIslandOpenRecordRoad(
  frameRef: RefObject<HTMLIFrameElement | null>,
  headers: readonly ItemAddress[] | null,
): void {
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      openIslandRecord(event, frameRef.current, window.location.origin, headers, (url, target, features) =>
        window.open(url, target, features),
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameRef, headers]);
}
