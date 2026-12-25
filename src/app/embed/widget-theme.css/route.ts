// GET /embed/widget-theme.css: the colours of the instance theme for the
// chrome a host page draws around the embed frame (the launcher and the panel
// header of the CMS widget).
//
// PUBLIC BY INTENT. The body holds the resolved colours of the theme and
// nothing else; a visitor sees the same colours on every page of the instance.
// The path ends in `.css`, so the proxy matcher does not run for it: this
// handler sets each header itself.
//
// The handler reads no cookie and no header. It reads one query parameter,
// `format`: the version of the format the consumer reads (see
// `negotiateWidgetThemeFormat`). A request without it gets format 1, so the
// plugins released before format 2 read the same body as before. Each caller
// of one URL gets the same body, so a shared cache can keep it: a cache keys
// on the whole URL, the query included. The body follows the instance pack
// and the operator overrides, never the choice of one person.
//
// A CMS reads this file from its own server, with a strict parser, and prints
// the values into its page. The format is the contract: see
// `src/lib/embed/widget-theme.ts`.

import { negotiateWidgetThemeFormat, renderWidgetThemeCss } from "@/lib/embed/widget-theme";
import { readOperatorTheme } from "@/lib/theme/operator-theme-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const format = negotiateWidgetThemeFormat(new URL(request.url).searchParams.get("format"));
  return new Response(renderWidgetThemeCss(readOperatorTheme(), format), {
    headers: {
      "Content-Type": "text/css; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
