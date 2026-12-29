/**
 * The page on a small screen, MEASURED in the browser: the actions of an
 * approval and the page numbers stay inside the page, at 320 and 360. A class
 * check would not see a part that is wider than the screen.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import { gotoFeed } from "./spec-utils";
import { reseedMainViewer } from "./reseed";
import {
  cleanupApprovalFixtures,
  cleanupNotificationFixtures,
  clearPaginationThresholdFixtures,
  clearPromotionFixture,
  PROMOTION_TITLE,
  seedPaginationThresholdFixtures,
  seedPromotionFixture,
} from "./seed";
import { DATABASE_URL, SCHEMA, ensureOrganizationByDirectInsert } from "./setup-helpers";

const EMAIL = process.env.E2E_NOTIF_USER_EMAIL ?? "notif-uat@local.test";
const VIEWER = { email: EMAIL, databaseUrl: DATABASE_URL, schema: SCHEMA };
/** Someone else's request, which this viewer decides, and the viewer's own. */
const TO_DECIDE = "Quarterly Revenue Analyst";
const OWN = "Personal Inbox Triage Bot";

test.describe.configure({ timeout: 120_000 });

type Box = { left: number; right: number; top: number; bottom: number };
const boxOf = (part: Locator): Promise<Box> =>
  part.evaluate((el) => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    return { left, right, top, bottom };
  });

/** Every drawn part lies inside `outer`; half a pixel is the rounding of the browser. */
async function expectInside(outer: Box, parts: Locator, what: string) {
  for (const [i, part] of (await parts.all()).entries()) {
    const box = await boxOf(part);
    expect(box.left, `${what} ${i} starts inside`).toBeGreaterThanOrEqual(outer.left - 0.5);
    expect(box.right, `${what} ${i} ends inside`).toBeLessThanOrEqual(outer.right + 0.5);
    expect(box.top, `${what} ${i} starts below the upper edge`).toBeGreaterThanOrEqual(outer.top - 0.5);
    expect(box.bottom, `${what} ${i} ends above the lower edge`).toBeLessThanOrEqual(outer.bottom + 0.5);
  }
}

async function openAt(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await gotoFeed(page);
}

const cardOf = (page: Page, title: string) =>
  page.locator('[data-conformance-id="approval-row"]').filter({ hasText: title });
const actionsOf = (card: Locator) => card.locator('[data-action="decide-approval -> decided"]');

/** The card fits the screen, and its actions fit the card. */
async function expectCardFits(card: Locator, width: number) {
  await expect(card).toHaveCount(1);
  const box = await boxOf(card);
  expect(box.left, "the card starts on the screen").toBeGreaterThanOrEqual(0);
  expect(box.right, "the card ends on the screen").toBeLessThanOrEqual(width);
  const actions = actionsOf(card);
  await expect(actions).toBeVisible();
  await expectInside(box, actions, "the actions");
  await expectInside(box, actions.locator("button, a, input:not([type=hidden]), textarea, span"), "action");
  return box;
}

test.describe("the actions of an approval", () => {
  test.beforeEach(async () => {
    await reseedMainViewer();
    const orgId = await ensureOrganizationByDirectInsert(EMAIL);
    await seedPromotionFixture({ databaseUrl: DATABASE_URL, schema: SCHEMA, orgId });
  });
  test.afterEach(() => clearPromotionFixture({ databaseUrl: DATABASE_URL, schema: SCHEMA }));

  for (const width of [320, 360]) {
    test(`at ${width} they lie inside the card, below the text they do not fit beside`, async ({ page }) => {
      await openAt(page, width);
      const card = cardOf(page, TO_DECIDE);
      await expectCardFits(card, width);
      for (const name of ["Approve", "Reject"]) {
        await expect(actionsOf(card).getByRole("button", { name })).toBeVisible();
      }
      const text = await boxOf(card.locator('[data-slot="feed-meta"]'));
      expect((await boxOf(actionsOf(card))).top, "the actions stand below the text").toBeGreaterThanOrEqual(text.bottom);
      await expectCardFits(cardOf(page, OWN), width);
      await expectCardFits(cardOf(page, PROMOTION_TITLE), width);
    });

    for (const [title, confirm] of [[TO_DECIDE, "Confirm rejection"], [PROMOTION_TITLE, "Confirm reject"]]) {
      test(`at ${width} the open form for a rejection lies inside the card: ${title}`, async ({ page }) => {
        await openAt(page, width);
        const card = cardOf(page, title);
        await card.getByRole("button", { name: "Reject" }).click();
        await expect(card.getByLabel("Reason for rejection")).toBeVisible();
        await expect(card.getByRole("button", { name: confirm })).toBeVisible();
        await expectCardFits(card, width);
      });
    }
  }

  test("at 1280 they stand beside the text", async ({ page }) => {
    await openAt(page, 1280);
    const card = cardOf(page, TO_DECIDE);
    await expectCardFits(card, 1280);
    const text = await boxOf(card.locator('[data-slot="feed-meta"]'));
    const actions = await boxOf(actionsOf(card));
    expect(actions.top, "the actions start above the end of the text").toBeLessThan(text.bottom);
    expect(actions.left, "the actions follow the text").toBeGreaterThanOrEqual(text.right);
  });
});

test.describe("seven pages", () => {
  test.beforeEach(async () => {
    const orgId = await ensureOrganizationByDirectInsert(EMAIL);
    await cleanupNotificationFixtures(VIEWER);
    await cleanupApprovalFixtures({ databaseUrl: DATABASE_URL, schema: SCHEMA, orgId });
    await seedPaginationThresholdFixtures(VIEWER, 7 * 25);
  });
  test.afterEach(async () => {
    await clearPaginationThresholdFixtures(VIEWER);
    await reseedMainViewer();
  });

  for (const width of [320, 360]) {
    test(`at ${width} every page number lies inside the width of the list`, async ({ page }) => {
      await openAt(page, width);
      const pager = page.locator('[data-conformance-id="notifications-list-pager"]');
      await expect(pager).toContainText("Page 1 of 7");
      const controls = pager.locator('button, [aria-current="page"]');
      await expect(controls).toHaveText(["‹", "1", "2", "3", "4", "5", "6", "7", "›"]);
      // The page numbers stand below the list: its width counts here, not its height.
      const { left, right } = await boxOf(page.locator('[data-conformance-id="notifications-list"]'));
      await expectInside({ ...(await boxOf(pager)), left, right }, controls, "control");
    });
  }
});
