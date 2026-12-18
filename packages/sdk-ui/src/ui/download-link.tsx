import type { ReactElement, ReactNode } from "react";

import { Button } from "./button";

/**
 * The download control: the registry button (outline, small) with the words
 * alone (the design draws the floor's "Download PDF" with no glyph), for the
 * never-blank floors that offer a document instead of drawing it (the shared
 * pdf shell is the first).
 *
 * It is a composite, not a registry component: the registry holds no download
 * control. It draws with the registry button of this directory and adds only
 * the download action. Every caller takes THIS component, not an anchor of
 * its own.
 *
 * NO ROUTER, NO ICON. A display shipped by an extension can use it without a
 * framework router. Same-origin href only - the host builds the address as an
 * authorized, access-checked one.
 */
/**
 * The design draws this control as a real button (specs/app-lifecycle-cards.html,
 * specs/app-artifact-review.html) so a keyboard reaches it and Enter or Space
 * presses it; its action anchor is the design's exact string. The press starts
 * the same download the anchor did: the same address, the same empty `download`
 * file-name hint (the host's Content-Disposition names the file).
 */
const DOWNLOAD_ACTION = "download-artifact -> file-downloaded";

function startDownload(href: string): void {
  const anchor = document.createElement("a");
  anchor.setAttribute("href", href);
  anchor.setAttribute("download", "");
  anchor.click();
}

export function DownloadLink({
  href,
  children,
}: {
  readonly href: string;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-action={DOWNLOAD_ACTION}
      data-href={href}
      onClick={() => startDownload(href)}
    >
      {children}
    </Button>
  );
}
