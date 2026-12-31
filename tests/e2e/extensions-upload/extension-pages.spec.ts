/**
 * The overview of the extension pages (cinatra#8894): both cards of
 * Configuration, Extensions are opened by their button and by every link, and
 * each address answers with the page it promises, the filter by kind it names on.
 */
import { test, expect, type Page } from "@playwright/test";

import { SUBMISSION_KINDS, submissionsHref } from "../../../src/lib/submission-kinds";
import { waitForHydration } from "../config/hydration";

const OVERVIEW = "/configuration/extensions";
const INSTALLATIONS = `${OVERVIEW}/installations`;

/**
 * The filter that is on: the kind of the submissions a link names. The instance of this suite has
 * no namespace, so the page Installations draws no list here; the view each of its links opens is
 * read in src/app/configuration/extensions/installations/__tests__/header.test.tsx.
 */
async function expectFilter(page: Page, filter: string | null) {
  if (filter === null) return;
  await expect(page.getByRole("radiogroup", { name: "Filter submissions by kind" }).getByRole("radio", { checked: true })).toHaveText([filter]);
}

const CARDS = [
  {
    card: "installations",
    links: [
      { name: "Manage", href: INSTALLATIONS, title: "Installations", filter: null },
      { name: "Installed", href: INSTALLATIONS, title: "Installations", filter: null },
      { name: "Archived", href: `${INSTALLATIONS}?tab=archived`, title: "Installations", filter: null },
      { name: "Upload", href: `${OVERVIEW}/upload`, title: "Upload Extension", filter: null },
    ],
  },
  {
    card: "submissions",
    links: [
      { name: "Manage", href: submissionsHref(), title: "Submissions", filter: "All" },
      ...SUBMISSION_KINDS.map(({ kind, plural }) => ({ name: plural, href: submissionsHref(kind), title: "Submissions", filter: plural })),
    ],
  },
];

for (const { card, links } of CARDS) {
  test(`the card ${card} opens every one of its links`, async ({ page }) => {
    for (const { name, href, title, filter } of links) {
      await page.goto(OVERVIEW);
      await waitForHydration(page);
      await page
        .locator(`[data-conformance-id="extensions-overview-${card}"]`)
        .getByRole("link", { name, exact: true })
        .click();
      await page.waitForURL((url) => url.pathname + url.search === href, { timeout: 60_000 });
      await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible({ timeout: 60_000 });
      await expectFilter(page, filter);
      if (href !== `${OVERVIEW}/upload`) {
        // The small line above the title names the overview, and so does the breadcrumb.
        await expect(page.locator("main p", { hasText: /^Extensions$/ }).first()).toBeVisible();
        await expect(
          page.getByRole("navigation", { name: /breadcrumb/i }).getByRole("link", { name: "Extensions", exact: true }),
        ).toHaveAttribute("href", OVERVIEW);
      }
    }
  });
}

test("the Configuration page leads to the installations and to the submissions of one kind and of all", async ({ page }) => {
  const opened = [
    { from: "/configuration/extensions", name: "Installations", href: INSTALLATIONS, filter: null },
    { from: "/configuration/extensions", name: "Submissions", href: submissionsHref(), filter: "All" },
    { from: "/agents", name: "Submissions", href: submissionsHref("agent"), filter: "Agents" },
    { from: "/configuration/skills", name: "Submissions", href: submissionsHref("skill"), filter: "Skills" },
    { from: "/configuration/artifacts", name: "Submissions", href: submissionsHref("artifact"), filter: "Artifacts" },
  ];
  for (const { from, name, href, filter } of opened) {
    await page.goto("/configuration");
    await waitForHydration(page);
    // The card is the one whose button "Manage" leads to `from`.
    const manage = page.locator(`a[href="${from}"]`, { hasText: /^Manage$/ });
    await page.locator('[data-slot="card"]').filter({ has: manage }).getByRole("link", { name, exact: true }).click();
    await page.waitForURL((url) => url.pathname + url.search === href, { timeout: 60_000 });
    await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible({ timeout: 60_000 });
    await expectFilter(page, filter);
  }
});
