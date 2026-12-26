"use client";

// The declared logo of a connector, drawn as the connector gives it: no filter,
// no mask, no recolouring (cinatra#4517).

import * as React from "react";

/** The declared logo; `fallback` when there is none or it does not load. */
export function ConnectorLogoPicture({ src, fallback }: { src?: string | null; fallback?: React.ReactNode }) {
  const [failed, setFailed] = React.useState<string | null>(null);
  if (!src || failed === src) return <>{fallback}</>;
  return (
    // cinatra#1482: `object-contain` letterboxes a mark that is not square.
    // eslint-disable-next-line @next/next/no-img-element -- bounded, sanitized inline data URI (no remote fetch); Next <Image> is unnecessary
    <img
      key={src}
      // A picture that failed before the page took over sends no second error event.
      ref={(img) => {
        if (img?.complete) img.decode?.().catch(() => setFailed(src));
      }}
      src={src}
      alt=""
      aria-hidden="true"
      className="size-5 object-contain"
      onError={() => setFailed(src)}
    />
  );
}
