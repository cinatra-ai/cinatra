// GET /embed/widget-theme.css: the colours of the instance theme for the
// chrome a host page draws around the embed frame (the launcher and the panel
// header of the CMS widget).
//
// PUBLIC BY INTENT. The body holds the resolved colours of the theme and
// nothing else; a visitor sees the same colours on every page of the instance.
// The path ends in `.css`, so the proxy matcher does not run for it: this
// handler sets each header itself.
//
// The handler reads no cookie, no header and no query parameter. Each caller
// gets the same body, so a shared cache can keep it. The body follows the
// instance pack and the operator overrides, never the choice of one person.
//
// A CMS reads this file from its own server, with a strict parser, and prints
// the values into its page. The format is the contract: see
// `src/lib/embed/widget-theme.ts`.

import { renderWidgetThemeCss } from "@/lib/embed/widget-theme";
import { readOperatorTheme } from "@/lib/theme/operator-theme-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Response {
  return new Response(renderWidgetThemeCss(readOperatorTheme()), {
    headers: {
      "Content-Type": "text/css; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
