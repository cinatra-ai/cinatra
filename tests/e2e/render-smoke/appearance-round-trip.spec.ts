/**
 * The theme builder round trip on the real appearance screen (cinatra#4731).
 *
 * Under the same platform-admin session as the all-routes render-smoke
 * (auth.setup.ts), one test drives the operator layer from the screen:
 *
 *   1. An override the checks refuse: `--accent-soft` (the accent's soft
 *      ground) set dark in light mode, so the accent ink cannot be read on it.
 *      The refusal shows at its row of the overrides table, Save is disabled,
 *      and the preview frame already shows the draft.
 *   2. The fix: the same token set light. The row passes, Save is enabled, and
 *      the preview frame shows the fixed value on its components.
 *   3. Save. The PUT stores the set.
 *   4. The next request renders the saved value: the layout's operator style
 *      carries it, and a probe that reads the token computes it.
 *
 * Why this pair: the validator refuses a write only under the error floor of
 * the two body text roles (4.5:1). The accent ink on the accent's soft ground
 * is one of the pairs of the body text role, so an accent value can fail it.
 * A fill colour (for example `--primary`) only warns.
 *
 * The instance's appearance is reset before and after the test, so the other
 * specs of this suite see the shipped look.
 */
import { test, expect, type Frame, type Page } from "@playwright/test";

import { waitForHydration } from "../config/hydration";

const APPEARANCE = "/configuration/appearance";
const TOKEN = "--accent-soft";
/** The accent ink (near black in light) reaches about 2:1 on it: under 4.5:1, refused. */
const REFUSED_VALUE = "#444444";
/** The accent ink reaches about 17:1 on it: passes. */
const PASSING_VALUE = "#e0f2fe";
const PASSING_RGB = "rgb(224, 242, 254)";
/** The style element the root layout renders the stored set into (OPERATOR_THEME_STYLE_ID). */
const STORED_STYLE_ID = "cinatra-operator-theme";
/** The style element the screen paints the draft into, inside the frame (PREVIEW_THEME_STYLE_ID). */
const PREVIEW_STYLE_ID = "cinatra-operator-theme-preview";

test.describe.configure({ mode: "serial" });

async function resetAppearance(page: Page): Promise<void> {
  const response = await page.request.delete("/api/admin/appearance");
  expect(response.status(), await response.text()).toBe(200);
}

/** What `background: var(<token>)` computes to on a probe in the document. */
function computedToken(token: string): string {
  const probe = document.createElement("div");
  probe.style.background = `var(${token})`;
  document.body.appendChild(probe);
  const value = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return value;
}

async function previewFrame(page: Page): Promise<Frame> {
  const element = page.getByTestId("appearance-preview-frame");
  // The frame loads lazily: bring it into view so it loads.
  await element.scrollIntoViewIfNeeded();
  const handle = await element.elementHandle();
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error("the preview frame has no document");
  return frame;
}

async function addOverride(page: Page, value: string): Promise<void> {
  await page.locator("#appearance-token").fill(TOKEN);
  await page.locator("#appearance-scope").selectOption("light");
  await page.locator("#appearance-value").fill(value);
  await page.getByRole("button", { name: "Add to diff" }).click();
}

test.beforeEach(async ({ page }) => {
  await resetAppearance(page);
});

test.afterEach(async ({ page }) => {
  await resetAppearance(page);
});

test("a refused override disables Save; the fixed value saves and renders on the next request", async ({ page }) => {
  const response = await page.goto(APPEARANCE, { waitUntil: "domcontentloaded" });
  expect(response?.status()).toBe(200);
  await waitForHydration(page, { selectors: ['[data-testid="brand-builder"]'] });

  // The person's mode: light, so the light value is the one the page shows.
  // The Mode card is the first card; the preview card has its own Light button.
  await page.getByRole("button", { name: "Light", exact: true }).first().click();

  const save = page.getByRole("button", { name: /^Save appearance/ });
  await expect(save).toBeEnabled();
  const row = page.locator(`tr[data-token="${TOKEN}"]`);

  // 1. The refused value: the message at its row, Save disabled.
  await addOverride(page, REFUSED_VALUE);
  await expect(row).toHaveAttribute("data-state", "refused");
  await expect(row.getByTestId("row-refusals")).toContainText(TOKEN);
  await expect(row.getByTestId("row-refusals")).toContainText("the floor is 4.5:1");
  await expect(save).toBeDisabled();
  await expect(save).toContainText("open");

  // The preview frame shows the draft before any save.
  const frame = await previewFrame(page);
  await expect
    .poll(() => frame.evaluate((id) => document.getElementById(id)?.textContent ?? "", PREVIEW_STYLE_ID))
    .toContain(`${TOKEN}:${REFUSED_VALUE}`);

  // 2. The fix: the same token, a value the ink reads on.
  await addOverride(page, PASSING_VALUE);
  await expect(row).toHaveAttribute("data-state", /^(ok|warning)$/);
  await expect(row.getByTestId("row-refusals")).toHaveCount(0);
  await expect(save).toBeEnabled();
  await expect.poll(() => frame.evaluate(computedToken, TOKEN)).toBe(PASSING_RGB);
  expect(await frame.evaluate(() => document.documentElement.getAttribute("data-mode"))).toBe("light");

  // 3. Save.
  const put = page.waitForResponse(
    (r) => r.request().method() === "PUT" && new URL(r.url()).pathname === "/api/admin/appearance",
  );
  await save.click();
  expect((await put).status()).toBe(200);

  // 4. The next request renders the saved value.
  const next = await page.goto(APPEARANCE, { waitUntil: "domcontentloaded" });
  expect(next?.status()).toBe(200);
  await expect
    .poll(() => page.evaluate((id) => document.getElementById(id)?.textContent ?? "", STORED_STYLE_ID))
    .toContain(`${TOKEN}:${PASSING_VALUE}`);
  expect(await page.evaluate(computedToken, TOKEN)).toBe(PASSING_RGB);
  await expect(row).toHaveAttribute("data-state", /^(ok|warning)$/);
});
