/**
 * Page-header SECTION-RULE conformance gate (design/specs/app.html — "Page
 * header" + §Dividers).
 *
 * Connector setup pages repeatedly shipped the WRONG rule beneath the page
 * title — a grey UA `<hr>`, a single grey hairline, or a two-tone bevel —
 * because the rule was only ever eyeballed against the spec, never asserted.
 * This gate mounts the REAL shared chrome the setup pages compose
 * (`/design-fixtures/header-rule`: `PageHeader` divider + `TabsListRow`, both
 * → `<Separator major>` → `.divider-etched`) and asserts, on the
 * production-equivalent boot, that every rule paints the spec's TWO full-navy
 * (`--line-strong` #15213A) 1px lines with a 5px gap — binding to the navy the
 * canonical app.html reference rule resolves to, not a bare literal.
 *
 * A wrong rule (grey / single line / two-tone / invisible) fails HERE,
 * mechanically, before it can reach a review.
 */
import { test, expect, type Page } from "@playwright/test";

import { contrastAgainst, parseCssColor } from "../../../../src/lib/color-contrast";

import { classifyEtchedRule, SPEC_NAVY, type RuleComputed } from "./etched-rule";
import { waitForHydration } from "../../config/hydration";
import { openInPack } from "../pack-state";

// Graded in the retro pack before the suite switched to the default pack; it
// keeps that pack until it has a reading in the default pack (cinatra#5614).
openInPack(test, "retro");

const FIXTURE = "/design-fixtures/header-rule";

/**
 * Land on the fixture IN one palette.
 *
 * The two palettes are EXCLUSIVE classes on the root element — `cinatra` and
 * `dark` — and `next-themes` owns that class: it writes the persisted theme
 * onto the root when it mounts. A test that merely ADDS `dark` beside the
 * mounted `cinatra` is overwritten the moment hydration lands, so it measures
 * the LIGHT palette while calling itself dark — which is why the dark-ink
 * assertion below could not fail whatever the token said. The theme is
 * therefore switched the way the pixel harness beside this one switches it,
 * and the way a reader switches it: the persisted `next-themes` key, then a
 * reload so the anti-flicker script settles the root class before paint — and
 * the root class is READ BACK, so a palette that did not take is a red here
 * rather than a silent pass.
 */
async function visitInTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.goto(FIXTURE, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => {
    window.localStorage.setItem("theme", t === "dark" ? "dark" : "cinatra");
  }, theme);
  await page.reload({ waitUntil: "load" });
  await waitForHydration(page, { selectors: ['[data-testid="fixture-page-header"]'] });
  await page.evaluate(() => document.fonts?.ready ?? Promise.resolve());
  const root = await page.evaluate(() => document.documentElement.getAttribute("data-mode"));
  expect(root, `the root carries data-mode="${root}" rather than the ${theme} mode`).toBe(theme === "dark" ? "dark" : "light");
}

/** Pull the computed-style subset the predicate needs from a live element. */
async function ruleComputed(
  locator: import("@playwright/test").Locator,
): Promise<RuleComputed> {
  return locator.evaluate((el) => {
    const cs = getComputedStyle(el as Element);
    return {
      height: cs.height,
      backgroundImage: cs.backgroundImage,
      backgroundColor: cs.backgroundColor,
      borderTopWidth: cs.borderTopWidth,
      borderTopStyle: cs.borderTopStyle,
      borderTopColor: cs.borderTopColor,
      borderBottomWidth: cs.borderBottomWidth,
      borderBottomStyle: cs.borderBottomStyle,
      borderBottomColor: cs.borderBottomColor,
    };
  });
}

test.describe("page-header section rule — app.html conformance", () => {
  test("the app.html spec-reference rule resolves --line-strong to full navy", async ({
    page,
  }) => {
    await page.goto(FIXTURE);
    const ref = page.getByTestId("spec-reference-rule");
    await expect(ref).toBeVisible();
    const cs = await ruleComputed(ref);
    // The canonical paint the whole gate binds to.
    expect(cs.borderTopColor, "spec --line-strong must be #15213A navy").toBe(
      SPEC_NAVY,
    );
    const verdict = classifyEtchedRule(cs, cs.borderTopColor);
    expect(verdict.ok, `spec reference rule: ${verdict.reason}`).toBe(true);
    expect(verdict.form).toBe("border-pair");
  });

  for (const { name, wrapper } of [
    { name: "PageHeader divider", wrapper: "fixture-page-header" },
    { name: "TabsListRow (under-header tab row)", wrapper: "fixture-tabs-row" },
  ]) {
    test(`${name} paints the spec etched paired-line, not grey/single/two-tone`, async ({
      page,
    }) => {
      await page.goto(FIXTURE);

      // Bind the assertion to the navy the canonical spec-reference rule
      // resolves to (not just the literal), so a token drift is caught too.
      const specNavy = await page
        .getByTestId("spec-reference-rule")
        .evaluate((el) => getComputedStyle(el as Element).borderTopColor);
      expect(specNavy).toBe(SPEC_NAVY);

      const rule = page
        .getByTestId(wrapper)
        .locator('[data-slot="separator"][data-major]');
      await expect(
        rule,
        `${name}: the shared chrome must render exactly one <Separator major> etched rule`,
      ).toHaveCount(1);

      const cs = await ruleComputed(rule);
      const verdict = classifyEtchedRule(cs, specNavy);

      expect(
        verdict.ok,
        `${name} renders a NON-CONFORMANT header rule — ${verdict.reason}. ` +
          `Spec (design/specs/app.html): two full-navy ${specNavy} 1px lines, ` +
          `5px gap; never a grey, single, or two-tone divider. Computed: ${JSON.stringify(cs)}`,
      ).toBe(true);
    });
  }
});

/**
 * POSITION (cinatra#3106). The assertions above pin the rule's colour and its
 * paired-line shape, and pinned nothing about WHERE it sits — which is how the
 * tab row's trailing rule came to float eleven pixels above the row baseline,
 * reading as a second horizontal mark over the active tab's underline instead
 * of continuing it. `TabsListRow` drops the plain list's own `border-b`, which
 * paints on the list's bottom edge, so its replacement rule has to close the
 * row on that same edge.
 */
test.describe("tab-row rule position — the rule closes the row on its baseline", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`the trailing rule sits on the tab row's baseline (${theme} theme)`, async ({
      page,
    }) => {
      await visitInTheme(page, theme);

      const row = page.getByTestId("fixture-tabs-row");
      const rule = row.locator('[data-slot="separator"][data-major]');
      const list = row.locator('[data-slot="tabs-list"]');
      const activeTab = row.locator('[data-slot="tabs-trigger"][data-state="active"]');

      await expect(rule).toBeVisible();
      const ruleBox = await rule.boundingBox();
      const listBox = await list.boundingBox();
      const tabBox = await activeTab.boundingBox();
      expect(ruleBox && listBox && tabBox, "the tab row must be laid out").toBeTruthy();

      const ruleBaseline = ruleBox!.y + ruleBox!.height;
      const rowBaseline = listBox!.y + listBox!.height;
      const tabBaseline = tabBox!.y + tabBox!.height;

      expect(
        Math.abs(ruleBaseline - rowBaseline),
        `the trailing rule ends at y=${ruleBaseline} while the tab row ends at ` +
          `y=${rowBaseline} — a visible step where the tabs end and the rule begins`,
      ).toBeLessThanOrEqual(1);

      expect(
        Math.abs(ruleBaseline - tabBaseline),
        `the trailing rule ends at y=${ruleBaseline} while the active tab's underline ` +
          `sits on y=${tabBaseline} — the two must read as one continuous line`,
      ).toBeLessThanOrEqual(1);
    });
  }
});

/**
 * BOTH PALETTES (cinatra#3142 acceptance 6). The assertions above pin the
 * rule's colour in the palette a review is written in — the light one — and its
 * position in both. Nothing pinned the INK in dark, which is how the rule came
 * to keep its light-palette navy there: `--line-strong` was never declared for
 * the dark palette, so the token cascaded in at `#15213a` and the paired band
 * measured grey 32 of 255 in BOTH themes on twelve frames, while the hairlines
 * beside it read 224 in light and 23 in dark.
 *
 * These assertions guard #3106's fix and the drawing's pairing while the ink
 * changes underneath them: the trailing rule stays the paired etched band — two
 * 1px lines with the drawing's 5px gap — painted in ONE ink that is the
 * palette's own, reaching the content gutter, in light and in dark.
 */
test.describe("tab-row rule — the paired etched band in both palettes", () => {
  /** The gradient's opaque colour stops, as the browser serializes them. */
  async function inkStops(
    locator: import("@playwright/test").Locator,
  ): Promise<string[]> {
    return locator.evaluate((el) => {
      const image = getComputedStyle(el as Element).backgroundImage;
      const stops =
        image.match(
          /(rgba?\([^)]*\)|oklch\([^)]*\)|lab\([^)]*\)|color\([^)]*\)|#[0-9a-fA-F]{3,8})/g,
        ) ?? [];
      return stops.filter((stop) => !/,\s*0\s*\)$/.test(stop) && !/\/\s*0\s*\)$/.test(stop));
    });
  }


  for (const theme of ["light", "dark"] as const) {
    test(`the trailing rule is the paired etched band in one palette ink (${theme} theme)`, async ({
      page,
    }) => {
      await visitInTheme(page, theme);

      const row = page.getByTestId("fixture-tabs-row");
      const rule = row.locator('[data-slot="separator"][data-major]');
      await expect(rule).toBeVisible();

      const stops = await inkStops(rule);
      expect(
        stops.length,
        `the ${theme} rule paints no opaque stops — it is invisible, not a rule`,
      ).toBeGreaterThan(0);
      expect(
        new Set(stops).size,
        `the ${theme} rule paints ${stops.join(", ")} — a two-tone bevel, not one ink`,
      ).toBe(1);

      const ink = stops[0];

      const cs = await ruleComputed(rule);
      const verdict = classifyEtchedRule(cs, ink);
      expect(
        verdict.ok,
        `the ${theme} tab-row rule is no longer the paired etched band — ` +
          `${verdict.reason}. Spec: two 1px lines of one ink with a 5px gap. ` +
          `Computed: ${JSON.stringify(cs)}`,
      ).toBe(true);
      expect(verdict.form).toBe("gradient");

      if (theme === "light") {
        expect(
          ink,
          "the light palette's section rule must stay the drawing's full navy",
        ).toBe(SPEC_NAVY);
      } else {
        expect(
          ink,
          "the dark palette paints the section rule in the light palette's full " +
            "navy — the token is inherited, not declared, and the rule all but " +
            "vanishes on a dark ground",
        ).not.toBe(SPEC_NAVY);
        const foreground = await rule.evaluate(el => getComputedStyle(el).color);
        expect(parseCssColor(ink)).toEqual(parseCssColor(foreground));
      }
    });

    test(`the trailing rule reaches the content gutter (${theme} theme)`, async ({
      page,
    }) => {
      await visitInTheme(page, theme);

      const row = page.getByTestId("fixture-tabs-row");
      const rule = row.locator('[data-slot="separator"][data-major]');
      await expect(rule).toBeVisible();

      const ruleBox = await rule.boundingBox();
      const rowBox = await row.boundingBox();
      expect(ruleBox && rowBox, "the tab row must be laid out").toBeTruthy();

      const ruleRight = ruleBox!.x + ruleBox!.width;
      const rowRight = rowBox!.x + rowBox!.width;
      expect(
        Math.abs(ruleRight - rowRight),
        `the trailing rule ends at x=${ruleRight} while the content gutter is at ` +
          `x=${rowRight} — the rule stops short of the edge it is drawn to reach`,
      ).toBeLessThanOrEqual(1);
      expect(
        ruleBox!.width,
        "the trailing rule must span the room left of the last tab, not a sliver",
      ).toBeGreaterThan(0);
    });
  }
});

/**
 * cinatra#3216 — the trailing rule starts IMMEDIATELY to the right of the last
 * tab.
 *
 * The ratified drawing pins the horizontal start of the rule as firmly as
 * cinatra#3106 pinned its vertical one. Dividers: "If a tablist is present in
 * the same row, the rule starts immediately to the right of the last tab and
 * runs to the page edge — never overlap a tablist with the rule, and never
 * stack them." Tabs: "the tablist takes the left portion of the row, the rule
 * the right." Neither section allows a gap.
 *
 * The row was laid out with a 28 px grid gap between the tablist column and the
 * rule column, so the row read as two separate marks with a hole punched
 * between them instead of one continuous line. Class-level coverage lives in
 * src/components/ui/__tests__/tabs-list-row-rule-gap.test.tsx; the rendered
 * distance is only measurable here, on the real boot.
 */
test.describe("tab-row rule start — the rule begins immediately right of the last tab", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`no gap between the last tab and the start of the rule (${theme} theme)`, async ({
      page,
    }) => {
      await page.goto(FIXTURE);
      await page.evaluate((t) => {
        document.documentElement.setAttribute("data-mode", t === "dark" ? "dark" : "light");
      }, theme);

      const row = page.getByTestId("fixture-tabs-row");
      const rule = row.locator('[data-slot="separator"][data-major]');
      const tabs = row.locator('[data-slot="tabs-trigger"]');

      await expect(rule).toBeVisible();
      const tabCount = await tabs.count();
      expect(tabCount, "the fixture row must render tabs").toBeGreaterThan(0);

      const ruleBox = await rule.boundingBox();
      const lastTabBox = await tabs.nth(tabCount - 1).boundingBox();
      expect(ruleBox && lastTabBox, "the tab row must be laid out").toBeTruthy();

      const lastTabRight = lastTabBox!.x + lastTabBox!.width;
      const gap = ruleBox!.x - lastTabRight;

      expect(
        Math.abs(gap),
        `the rule starts at x=${ruleBox!.x} while the last tab ends at x=${lastTabRight} — ` +
          `${gap} px of blank between them; the drawing has the rule start immediately beside the tab`,
      ).toBeLessThanOrEqual(1);

      // …and it must not have closed the gap by sliding UNDER the tablist.
      expect(
        gap,
        "the rule must not overlap the tablist — it begins where the tabs end",
      ).toBeGreaterThanOrEqual(-1);

      // It still runs on to the edge of the content column.
      const rowBox = await row.boundingBox();
      expect(
        Math.abs(rowBox!.x + rowBox!.width - (ruleBox!.x + ruleBox!.width)),
        "the rule must run from the last tab to the edge of the content column",
      ).toBeLessThanOrEqual(1);
    });
  }
});


// Same named tolerance as the token-source regression. These readings are
// browser-computed paint over the actual opaque ancestor ground, not raw vars.
const PARITY_TOLERANCE = 1.5;
const NON_TEXT_FLOOR = 3;

test("the computed dark section-rule contrast matches the light reading", async ({ page }) => {
  const readings: Array<{ ink: string; ground: string; ratio: number }> = [];
  for (const theme of ["light", "dark"] as const) {
    await visitInTheme(page, theme);
    const rule = page.getByTestId("fixture-tabs-row").locator('[data-slot="separator"][data-major]');
    await expect(rule).toBeVisible();
    const paint = await rule.evaluate(el => {
      const cs = getComputedStyle(el);
      const colors = cs.backgroundImage.match(/(?:rgba?|oklch|oklab|lab|color)\([^)]*\)/g) ?? [];
      const ink = colors.find(value => !/[,/]\s*0\s*\)$/.test(value));
      if (!ink) throw new Error("section rule paints no color stop");
      let ancestor: Element | null = el.parentElement;
      while (ancestor) {
        const ground = getComputedStyle(ancestor).backgroundColor;
        if (ground !== "transparent" && ground !== "rgba(0, 0, 0, 0)") return { ink, ground };
        ancestor = ancestor.parentElement;
      }
      throw new Error("section rule has no measurable ancestor ground");
    });
    // Use the browser's real color conversion for computed modern colors.
    // Read alpha separately before canvas conversion: 8-bit alpha would admit .999.
    const normalized = await page.evaluate(({ ink, ground }) => {
      const normalize = (color: string) => {
        if (!CSS.supports("color", color)) throw new Error(`unreadable color: ${color}`);
        const modern = color.trim().match(/^(lab|oklab|oklch)\(([^()]*)\)$/i);
        if (!modern) return color;
        const parts = modern[2].split("/");
        if (parts.length > 2) throw new Error(`unreadable color: ${color}`);
        const number = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?";
        const rawAlpha = parts[1]?.trim();
        if (rawAlpha !== undefined && !new RegExp(`^${number}%?$`, "i").test(rawAlpha)) throw new Error(`unreadable alpha: ${color}`);
        const alpha = rawAlpha === undefined ? 1 : Number.parseFloat(rawAlpha) / (rawAlpha.endsWith("%") ? 100 : 1);
        if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) throw new Error(`unreadable alpha: ${color}`);
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("color conversion context is unavailable");
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      };
      return { ink: normalize(ink), ground: normalize(ground) };
    }, paint);
    paint.ink = normalized.ink;
    paint.ground = normalized.ground;
    expect(parseCssColor(paint.ink), `${theme}: rule ink must parse`).not.toBeNull();
    expect(parseCssColor(paint.ground)?.a, `${theme}: measured ground must be opaque`).toBe(1);
    const ratio = contrastAgainst(paint.ink, paint.ground);
    expect(ratio, `${theme}: ${paint.ink} against ${paint.ground}`).toBeGreaterThanOrEqual(NON_TEXT_FLOOR);
    readings.push({ ...paint, ratio });
  }
  expect(parseCssColor(readings[1].ink)).not.toEqual(parseCssColor(readings[0].ink));
  expect(readings[1].ratio, JSON.stringify(readings)).toBeGreaterThanOrEqual(readings[0].ratio - PARITY_TOLERANCE);
});

test.describe("scope and Agents tabs", () => {
  async function openRows(page: Page, width: number) {
    await page.setViewportSize({ width, height: 900 });
    await visitInTheme(page, "light");
    const agentsTab = page.getByTestId("fixture-scope-agents-tab");
    const settingsTab = page.getByTestId("fixture-scope-settings-tab");
    const scope = settingsTab.getByRole("tablist");
    const scroller = settingsTab.locator(".overflow-x-auto");
    const settings = scope.getByRole("tab", { name: "Settings", selected: true });
    const inside = async (tab: typeof settings) => {
      const bounds = await scroller.boundingBox();
      const rect = await tab.boundingBox();
      return !!bounds && !!rect && rect.x >= bounds.x - 1 &&
        rect.x + rect.width <= bounds.x + bounds.width + 1;
    };
    const leftOf = (list: import("@playwright/test").Locator) => list.evaluate(el => el.getBoundingClientRect().left);
    const aligned = async () =>
      (await leftOf(agentsTab.getByRole("tablist").first())) ===
      (await leftOf(agentsTab.locator('[data-slot="agents-tab-nav"]').getByRole("tablist")));
    return { scope, scroller, settings, inside, aligned };
  }

  const pageOverflow = (page: Page) =>
    page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

  test("at 360px the row contains the selection and follows keyboard focus", async ({ page }) => {
    const { scope, settings, inside, aligned } = await openRows(page, 360);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);

    const first = scope.getByRole("tab", { name: "Dashboards" });
    await expect.poll(() => inside(settings)).toBe(true);
    await settings.press("Home");
    await expect(first).toBeFocused();
    await expect.poll(() => inside(first)).toBe(true);
    await expect.poll(aligned).toBe(true);
  });

  test("in the retro look the row leaves room for the focus ring at both ends", async ({ page }) => {
    const { scope, scroller } = await openRows(page, 360);
    // The retro look takes the padding off the list; its ring is 2px wide.
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "retro"));
    for (const name of ["Dashboards", "Settings"]) {
      const tab = scope.getByRole("tab", { name });
      await tab.focus();
      await expect
        .poll(async () => {
          const area = (await scroller.boundingBox())!;
          const box = (await tab.boundingBox())!;
          return Math.min(box.x - area.x, area.x + area.width - (box.x + box.width));
        })
        .toBeGreaterThanOrEqual(2);
    }
  });

  test("a window that narrows keeps the chosen tab inside the row", async ({ page }) => {
    const { scroller, settings, inside } = await openRows(page, 1280);
    await page.setViewportSize({ width: 360, height: 900 });
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    await expect.poll(() => inside(settings)).toBe(true);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
  });

  test("a row that narrows step by step keeps the chosen tab inside it", async ({ page }) => {
    const { scroller, settings, inside } = await openRows(page, 1280);
    const stepsLeft = await scroller.evaluate(el => new Promise<number>(done => {
      const section = el.closest<HTMLElement>("[data-testid]")!;
      const widths = [340, 320, 300, 280, 260, 240, 220];
      // Each next width comes after a report of the size and before the next
      // frame, as while a window edge is dragged. This observer is newer than
      // the row's own, so the row has placed its tab when the width changes.
      const observer = new ResizeObserver(() => {
        const next = widths.shift();
        if (next) setTimeout(() => { section.style.width = `${next}px`; }, 0);
        else {
          observer.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(() => done(widths.length)));
        }
      });
      observer.observe(el);
    }));
    // Every step of the width was taken.
    expect(stepsLeft).toBe(0);
    await expect.poll(() => inside(settings)).toBe(true);
  });

  test("a row moved away from the chosen tab stays there when the window narrows again", async ({ page }) => {
    const { scroller } = await openRows(page, 360);
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    // The scroll event is what tells the row that it was moved, so wait for it.
    await scroller.evaluate(el => new Promise<void>(done => {
      el.addEventListener("scroll", () => done(), { once: true });
      el.scrollLeft = 0;
    }));
    await page.setViewportSize({ width: 340, height: 900 });
    // Two frames: the new size is reported after layout and before paint.
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await scroller.evaluate(el => el.scrollLeft)).toBe(0);
  });

  test("at 1280px the lists align without horizontal scrolling", async ({ page }) => {
    const { scroller, aligned } = await openRows(page, 1280);
    // The area that scrolls reaches no further right than the place of the row,
    // so a page with no side room stays as wide as the window.
    expect(await scroller.evaluate(el => el.getBoundingClientRect().right - el.parentElement!.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
    expect(await aligned()).toBe(true);
    expect(await scroller.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  });
});
