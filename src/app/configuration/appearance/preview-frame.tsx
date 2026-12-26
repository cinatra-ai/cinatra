"use client";

// THE PREVIEW FRAME (cinatra#4731): the design fixtures page in a frame, with
// the DRAFT palette painted into it, so the operator sees the draft on real
// components before a save. New on this screen: the drawing of the appearance
// screen shows no preview frame; the issue's item "Preview" asks for one.
//
// The frame loads the admin-only, chromeless route APPEARANCE_PREVIEW_PATH on
// this origin. The screen paints the draft into the frame's document on every
// load and on every change of the draft or the mode (src/lib/theme/preview-frame.ts);
// nothing goes to the server and nothing is stored. The mode choice is the
// pressed-button row of the Mode card: one frame, light or dark.

import { useCallback, useEffect, useRef, useState } from "react";
import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { OperatorThemeSet } from "@/lib/theme/operator-theme";
import { APPEARANCE_PREVIEW_PATH, paintPreviewDocument, watchPreviewDocument } from "@/lib/theme/preview-frame";

const FRAME_MODES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: Mode; label: string }[];

type Props = {
  /** The draft of the operator layer, as the screen holds it. */
  set: OperatorThemeSet;
  /** The mode the frame opens in: the mode the person sees the screen in. */
  initialMode: Mode;
};

export function PreviewFrame({ set, initialMode }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [mode, setMode] = useState<Mode>(initialMode);
  // The latest draft and mode, for the paint that a load or the watch starts.
  const latest = useRef({ set, mode });
  const stopWatch = useRef<() => void>(() => {});

  const paint = useCallback(() => {
    // Same origin, so the document is readable; a frame that left the origin gives null.
    const doc = frame.current?.contentDocument;
    if (doc) paintPreviewDocument(doc, latest.current.set, latest.current.mode);
  }, []);

  /** A new document in the frame (the first load, a reload, a link inside it): paint it and watch it. */
  const onLoad = useCallback(() => {
    stopWatch.current();
    const doc = frame.current?.contentDocument;
    if (!doc) return;
    paint();
    stopWatch.current = watchPreviewDocument(doc, paint);
  }, [paint]);

  useEffect(() => {
    latest.current = { set, mode };
    paint();
  }, [set, mode, paint]);

  // The frame can finish its load before this component hydrates, and then
  // React never sees the load event: paint a document that is already there.
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (doc && doc.readyState !== "loading" && doc.location.pathname === APPEARANCE_PREVIEW_PATH) onLoad();
    return () => stopWatch.current();
  }, [onLoad]);

  return (
    <Card data-testid="appearance-preview">
      <CardHeader>
        <CardTitle>Preview</CardTitle>
        <CardDescription>
          The design fixtures page with the draft palette, before you save. It follows the draft as you edit it, also a value
          that the checks refuse, so you can see the problem. Nothing is stored here.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Mode of the preview">
          {FRAME_MODES.map((choice) => (
            <Button
              key={choice.value}
              type="button"
              variant={mode === choice.value ? "default" : "outline"}
              aria-pressed={mode === choice.value}
              onClick={() => setMode(choice.value)}
            >
              {choice.label}
            </Button>
          ))}
          <span className="ml-2 text-sm text-muted-foreground">The mode of the preview only. Your own mode stays.</span>
        </div>
        <iframe
          ref={frame}
          src={APPEARANCE_PREVIEW_PATH}
          title="Preview of the draft palette on the design fixtures page"
          data-testid="appearance-preview-frame"
          data-preview-mode={mode}
          loading="lazy"
          // Scripts run (the components hydrate) and the screen reads the frame
          // (same origin). No form, popup or top navigation leaves the frame.
          sandbox="allow-same-origin allow-scripts"
          onLoad={onLoad}
          className="h-[640px] w-full rounded-panel border border-line bg-background"
        />
      </CardContent>
    </Card>
  );
}
