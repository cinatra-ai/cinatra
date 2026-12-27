/**
 * THE TIMEZONE CONTROL, ON THE REAL BOOT (cinatra#3142 §1, acceptance 1 and 3).
 *
 * The jsdom suite beside the component (packages/agents/src/__tests__/
 * timezone-control-never-empty.test.tsx) drives the schedule step's own wiring:
 * the two controls, the applied suggestion, the form the zone is submitted
 * from. It cannot read a colour, because jsdom resolves no token — so the one
 * sentence of the drawing that is a COLOUR claim, "the current value carries an
 * indigo check", was left asserted as a class name.
 *
 * This is the other half, on the production-equivalent boot, where the palette
 * actually resolves: the same render the product ships (`TimezoneField`, driven
 * by `resolveTimezoneField`) mounted by the header-rule fixture’s timezone mode in
 * the three conditions the issue names. Ink and tint are measured against the
 * drawing's fixed indigo, independently of the application's primary token.
 */
import { test, expect, type Page } from "@playwright/test";
import { waitForHydration } from "../../config/hydration";
import { openInPack } from "../pack-state";

// Graded in the retro pack before the suite switched to the default pack; it
// keeps that pack until it has a reading in the default pack (cinatra#5614).
openInPack(test, "retro");

const FIXTURE = "/design-fixtures/header-rule?controls=timezones";
const CONTROLS = ["timezone-scheduled", "timezone-recurring"] as const;

/**
 * Switch the palette the way a reader switches it, and the way the pixel
 * harness beside this one switches it.
 *
 * The two palettes are EXCLUSIVE classes on the root element -- `cinatra` and
 * `dark` -- and `next-themes` owns that class: it writes the persisted theme
 * onto the root when it mounts. A helper that merely ADDS `dark` beside the
 * mounted `cinatra` is overwritten the moment hydration lands, so it measures
 * the LIGHT palette in both passes while calling one of them dark -- and the
 * dark half of every claim below could not fail whatever the token said. So
 * the theme is persisted and the page reloaded, letting the anti-flicker
 * script settle the root class before paint, and the root class is READ BACK:
 * a palette that did not take is a red here rather than a silent pass.
 */
async function visitInTheme(
  page: Page,
  theme: "light" | "dark",
  url: string = FIXTURE,
): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.evaluate((t) => {
    window.localStorage.setItem("theme", t === "dark" ? "dark" : "cinatra");
  }, theme);
  await page.reload({ waitUntil: "load" });
  await page.evaluate(() => document.fonts?.ready ?? Promise.resolve());
  const root = await page.evaluate(() => document.documentElement.getAttribute("data-mode"));
  expect(root, `the root carries data-mode="${root}" rather than the ${theme} mode`).toBe(theme === "dark" ? "dark" : "light");
}

async function open(
  page: Page,
  theme: "light" | "dark",
  condition: "ordinary" | "degraded" | "blank" = "ordinary",
) {
  await visitInTheme(page, theme, `${FIXTURE}&condition=${condition}`);
  await expect(page.locator("#timezone-scheduled")).toBeVisible();
  await waitForHydration(page, { selectors: ["#timezone-scheduled"] });
}

/**
 * The text a reader sees in the closed control.
 *
 * Read through a RETRYING expectation rather than once: a Select trigger is
 * filled from its ITEMS, which register a tick after mount, so a single-shot
 * read can catch the trigger in the gap between first paint and registration
 * and report an emptiness the control never settles on. The claim these tests
 * make is about what the control SETTLES on, so the wait belongs here — and a
 * control that never settles still fails, with the same message.
 */
async function triggerText(page: Page, id: string): Promise<string> {
  const control = page.locator(`#${id}`);
  // The combobox is a text field and shows the zone as its value; the plain
  // select of the degraded case shows it as the text of its trigger.
  if ((await control.evaluate((el) => el.tagName)) === "INPUT") {
    await expect(control).not.toHaveValue("", { timeout: 15_000 });
    return (await control.inputValue()).replace(/\s+/g, " ").trim();
  }
  await expect(control).not.toHaveText("", { timeout: 15_000 });
  return (await control.innerText()).replace(/\s+/g, " ").trim();
}

for (const theme of ["light", "dark"] as const) {
  test.describe(`the schedule step's Timezone control — ${theme} theme`, () => {
    test("neither control draws empty in the ordinary case", async ({ page }) => {
      await open(page, theme);
      for (const id of CONTROLS) {
        expect(
          await triggerText(page, id),
          `${id} draws nothing a reader can read`,
        ).toContain("Europe/Berlin");
      }
    });

    test("neither control draws empty when the platform's zone list cannot be read", async ({
      page,
    }) => {
      await open(page, theme, "degraded");
      for (const id of CONTROLS) {
        expect(await triggerText(page, id)).not.toBe("");
      }
      // And the degrade is SAID rather than swallowed — beside each control.
      await expect(page.locator('[data-slot="timezone-degraded"]')).toHaveCount(
        CONTROLS.length,
      );
    });

    test("neither control draws empty, or merely its placeholder, when the bound zone is the empty string", async ({
      page,
    }) => {
      await open(page, theme, "blank");
      for (const id of CONTROLS) {
        const text = await triggerText(page, id);
        expect(text).not.toBe("");
        expect(
          text,
          `${id} fell back to the placeholder rather than to a zone`,
        ).not.toContain("Select a time zone");
      }
      await expect(page.locator('[data-slot="timezone-degraded"]')).toHaveCount(0);
    });

    test('"Reach for it over Select whenever the option count passes ~8" — the full zone set opens a type-to-filter list', async ({
      page,
    }) => {
      await open(page, theme);
      const field = page.locator("#timezone-scheduled");
      await expect(field).toHaveAttribute("role", "combobox");
      // The registry combobox: the field is the control of the stock input group.
      await expect(field).toHaveAttribute("data-slot", "input-group-control");

      await field.click();
      const list = page.locator('[data-slot="combobox-list"]');
      await expect(list).toBeVisible();
      await expect(list.getByText("Asia/Tokyo", { exact: true })).toBeVisible();

      await field.fill("Berl");
      await expect(list.getByText("Europe/Berlin", { exact: true })).toBeVisible();
      await expect(
        list.getByText("Asia/Tokyo", { exact: true }),
        "typing did not filter the list: every zone is still offered",
      ).toHaveCount(0);
    });

    test("typing a zone and pressing Enter commits the first match", async ({ page }) => {
      await open(page, theme);
      const field = page.locator("#timezone-scheduled");
      await field.click();
      await field.fill("Tokyo");
      const list = page.locator('[data-slot="combobox-list"]');
      await expect(
        list.locator('[data-slot="combobox-item"][data-highlighted]'),
        "the field highlights the first match while the reader types",
      ).toHaveText("Asia/Tokyo");
      await field.press("Enter");
      await expect(list).toHaveCount(0);
      expect(await triggerText(page, "timezone-scheduled")).toBe("Asia/Tokyo");
    });

    test("the current value carries the check, and the check moves with the choice", async ({
      page,
    }) => {
      await open(page, theme);
      const field = page.locator("#timezone-scheduled");
      await field.click();
      const list = page.locator('[data-slot="combobox-list"]');
      await expect(list).toBeVisible();

      const checked = list.locator('[data-slot="combobox-item"][aria-selected="true"]');
      await expect(
        checked,
        "exactly one row, the current value, carries the check",
      ).toHaveCount(1);
      await expect(checked).toContainText("Europe/Berlin");
      await expect(checked.locator("svg")).toBeVisible();
      await expect(
        list.locator('[data-slot="combobox-item"][aria-selected="false"] svg'),
        "no other row draws a check",
      ).toHaveCount(0);

      // The check is on the CURRENT value: choosing another zone moves it.
      await list.getByText("Asia/Tokyo", { exact: true }).click();
      expect(await triggerText(page, "timezone-scheduled")).toContain("Asia/Tokyo");
      await field.click();
      await expect(list.locator('[data-slot="combobox-item"][aria-selected="true"]')).toContainText(
        "Asia/Tokyo",
      );
    });
  });
}
