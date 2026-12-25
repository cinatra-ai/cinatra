"use client";

import * as React from "react";

/**
 * The logo image of the listing banner tile. It renders the hosted image and
 * falls back to the kind emblem when the browser fails to load it, so the
 * tile never shows a blank or broken square. The mirror of the app's
 * ExtensionCardIconImage for its single-src form.
 */
export function ExtensionCardIconImage({
  src,
  emblem,
}: {
  src: string;
  emblem: React.ReactNode;
}) {
  const [failed, setFailed] = React.useState(false);
  if (failed) return <>{emblem}</>;
  return (
    // An arbitrary remote marketplace asset host; a sanitized hosted asset
    // (rasterized, never a raw SVG blob). Not a build-time-known image.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      className="h-full w-full object-cover"
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}
