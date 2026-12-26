/**
 * A cold load requests no font from a font host (cinatra#4729).
 *
 * The fonts come from files in this repository (src/app/fonts/), loaded with
 * `next/font/local` in the root layout (src/app/layout.tsx). The build copies
 * them under `/_next/static/media/` and the page asks for them from its own
 * origin. This spec proves that on the booted application, for each shipped
 * pack:
 *
 *   1. A fresh browser context for each load: an empty cache and no service
 *      worker. The only cookie selects the pack (tests/e2e/design/pack-state.ts).
 *   2. It opens `/sign-in` or `/` and records every request the context makes.
 *   3. No request goes to a font host (Google Fonts, Typekit, Bunny Fonts).
 *   4. Every font request is same-origin and under `/_next/static/media/`.
 *      The default pack's faces are preloaded on every page, so each load
 *      makes at least one font request: the check cannot pass on an empty list.
 *
 * The evidence is attached to the report: the request list as JSON, the HAR of
 * the context, and a screenshot of the first frame (taken at DOMContentLoaded,
 * before the fonts are awaited).
 */
import { expect, test, type Request } from "@playwright/test";

import { designSuitePackState } from "./pack-state";

const PACKS = ["neutral", "retro"] as const;
const PATHS = ["/sign-in", "/"] as const;

/** Hosts that serve web fonts. A request to one of them (or a subdomain) is a failure. */
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net", "fonts.bunny.net"];

/** The path prefix under which Next serves the files of `next/font/local`. */
const FONT_MEDIA_PREFIX = "/_next/static/media/";

type RecordedRequest = {
  url: string;
  resourceType: string;
  method: string;
};

function isFontHost(hostname: string): boolean {
  return FONT_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
}

function slug(path: string): string {
  return path === "/" ? "root" : path.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-");
}

test.describe("fonts: a cold load requests no font host (cinatra#4729)", () => {
  for (const pack of PACKS) {
    for (const path of PATHS) {
      test(`a cold load of ${path} in the ${pack} pack takes its fonts from its own origin only`, async ({
        browser,
        baseURL,
      }, testInfo) => {
        expect(baseURL, "the suite names its base URL").toBeTruthy();
        const origin = new URL(baseURL!).origin;
        const name = `${pack}-${slug(path)}`;
        const harPath = testInfo.outputPath(`fonts-cold-load-${name}.har`);

        // A new context for each load: an empty cache. Service workers are
        // blocked, so no worker can answer a request from a cache of its own.
        const context = await browser.newContext({
          baseURL,
          storageState: designSuitePackState(pack, baseURL!),
          serviceWorkers: "block",
          recordHar: { path: harPath, content: "omit" },
        });

        const recorded: RecordedRequest[] = [];
        context.on("request", (request: Request) => {
          recorded.push({ url: request.url(), resourceType: request.resourceType(), method: request.method() });
        });

        try {
          const page = await context.newPage();
          const response = await page.goto(path, { waitUntil: "domcontentloaded" });
          expect(response, `${path} answers`).not.toBeNull();
          expect(response!.status(), `${path} answers without an error`).toBeLessThan(400);

          await testInfo.attach(`first-frame-${name}`, { body: await page.screenshot(), contentType: "image/png" });

          expect(
            await page.evaluate(() => document.documentElement.getAttribute("data-theme")),
            `${path} runs the ${pack} pack`,
          ).toBe(pack);

          // Let the page finish: the load event, then every font face it uses.
          await page.waitForLoadState("load");
          await page.evaluate(async () => {
            await document.fonts.ready;
          });
        } finally {
          // The HAR is written when the context closes.
          await context.close();
        }

        await testInfo.attach(`requests-${name}.json`, {
          body: JSON.stringify(recorded, null, 2),
          contentType: "application/json",
        });
        await testInfo.attach(`fonts-cold-load-${name}.har`, { path: harPath, contentType: "application/json" });

        const fontHostRequests = recorded.filter((entry) => {
          try {
            return isFontHost(new URL(entry.url).hostname);
          } catch {
            return false;
          }
        });
        expect(fontHostRequests, "no request goes to a font host").toEqual([]);

        const fonts = recorded.filter((entry) => entry.resourceType === "font");
        expect(fonts.length, "the page requests the preloaded default faces").toBeGreaterThan(0);
        for (const font of fonts) {
          const url = new URL(font.url);
          expect(url.origin, `the font ${font.url} is same-origin`).toBe(origin);
          expect(url.pathname.startsWith(FONT_MEDIA_PREFIX), `the font ${font.url} is under ${FONT_MEDIA_PREFIX}`).toBe(
            true,
          );
        }
      });
    }
  }
});
