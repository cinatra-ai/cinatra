/**
 * App-shell conformance guard (cinatra#1112).
 *
 * Locks in two shipped app-shell behaviours that previously had NO automated
 * coverage (each verified once by a manual live boot), driven on the real
 * AppShell that already wraps `/design-fixtures`:
 *
 *   1. Sidebar group LABEL-click expansion (from cinatra#819). Clicking a
 *      sidebar group's label — not just its chevron — toggles that group's
 *      sub-items, uniformly across every collapsible group INCLUDING Chat
 *      (whose label is a `<Link href="/chat">` wired to toggle in
 *      `handleChatLinkClick`, a hand-rolled parity with the whole-button
 *      `CollapsibleTrigger` of the generic NavGroup collapsibles). A
 *      regression back to chevron-only toggling for Chat would otherwise ship
 *      green.
 *
 *   2. Side-sheet top offset under the fixed app bar (from cinatra#833).
 *      Left/right sheets anchor at `top-16` (= the 64px sticky app-bar height)
 *      so the sheet header clears the bar. A regression to `top-0` would hide
 *      the drawer title behind the app bar again (the original defect).
 *
 *   3. Top-bar edge anchoring (from cinatra#1284, reverses #1091 / PR #1153).
 *      The top-bar control row spans the full available width (the SidebarInset
 *      area = viewport minus the persistent sidebar) with only the standard edge
 *      gutters (px-5 → sm:px-8): the FIRST element (the sidebar toggle, the
 *      breadcrumb directly behind it) anchors flush to the far-left available
 *      edge + gutter and the RIGHT element flush to the far-right edge
 *      − gutter, independent of the `max-w-7xl` content cap. A regression back to
 *      the centred `mx-auto max-w-7xl` stage (the #1091 behaviour) pulls both
 *      elements IN toward the content column on any viewport wider than the cap —
 *      this guard asserts, at a wide 1920px viewport, that they sit at the edge
 *      gutters and NOT at the content-cap edges, so that regression fails red.
 *
 *   4. The centre of a dialog (cinatra#7866). A dialog and an alert dialog stand
 *      in the middle of the dimmed area: below the app bar and beside the
 *      sidebar, open and folded, and on the full width of a phone.
 *
 * Assertion-based (no pixel baselines) — pixel-diff + axe stay owned by
 * design-fixtures.spec.ts. Runs in the `design-fixtures-chromium` project of
 * tests/e2e/config/design.config.ts, which boots the app with
 * CINATRA_E2E_SETUP_BYPASS=true so the full shell (sidebar + app bar) renders
 * on the otherwise-static `/design-fixtures` route.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { cn } from "../../../src/lib/utils";
import { openInPack } from "./pack-state";

// Graded in the retro pack before the suite switched to the default pack; it
// keeps that pack until it has a reading in the default pack (cinatra#5614).
openInPack(test, "retro");

const FIXTURE_PATH = "/design-fixtures";

/**
 * Land on the fixture route and confirm the real app shell (not the
 * setup-redirect fallback) rendered. If this fails, the dev/standalone server
 * was booted without CINATRA_E2E_SETUP_BYPASS=true — the shell short-circuits
 * to "Redirecting to setup…" and neither the sidebar nor the app bar exist.
 */
async function gotoShell(page: Page): Promise<void> {
  await page.goto(FIXTURE_PATH, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByTestId("app-shell-topbar"),
    "the AppShell app bar must render — boot the server with CINATRA_E2E_SETUP_BYPASS=true",
  ).toBeVisible();
}

/**
 * Idempotent, hydration-robust expander. A click that lands before the sidebar
 * hydrates is silently swallowed (observed on the production standalone build),
 * so retry until the sub-items are visible — but only click while they are
 * still hidden, so a successful toggle is never accidentally reversed.
 */
async function expandViaLabel(label: Locator, subItems: Locator): Promise<void> {
  await expect(async () => {
    if (await subItems.isHidden()) await label.click();
    await expect(subItems).toBeVisible({ timeout: 1_500 });
  }).toPass({ timeout: 20_000 });
}

/**
 * Deterministically stop a sidebar `<Link>` anchor (identified by testid) from
 * performing its DEFAULT navigation, while leaving every React click handler on
 * it fully intact.
 *
 * A capture-phase document listener runs before Next's Link click handler and
 * calls `preventDefault()`. Because `preventDefault()` does NOT stop
 * propagation, the component's own onClick still fires (e.g.
 * `handleChatLinkClick`'s unconditional `setOpen((prev) => !prev)` toggle), and
 * Next's `<Link>` — which only navigates when the click was not
 * default-prevented — becomes a no-op. This isolates the #819 label-toggle
 * behaviour under test from the ORTHOGONAL /chat navigation, with no dependence
 * on `window.location` (which the App Router re-syncs to the canonical URL
 * between clicks). Document-level + testid-scoped via `closest()` so it survives
 * any React re-render/remount of the anchor and never touches other links.
 */
async function neutralizeLinkNav(page: Page, testId: string): Promise<void> {
  await page.evaluate((id) => {
    document.addEventListener(
      "click",
      (e) => {
        const target = e.target;
        if (target instanceof Element && target.closest(`[data-testid="${CSS.escape(id)}"]`)) {
          e.preventDefault();
        }
      },
      { capture: true },
    );
  }, testId);
}

type CollapsibleGroup = {
  name: string;
  labelTestId: string;
  subItemsTestId: string;
  sampleSubItem: string;
  /**
   * Chat's label is a real `<Link href="/chat">` (the generic NavGroup
   * collapsibles toggle a plain CollapsibleTrigger button and never navigate, so
   * they need no guard). `handleChatLinkClick` toggles the collapsible
   * UNCONDITIONALLY, then only calls `e.preventDefault()` when the browser is
   * already on a /chat route (it reads `window.location.pathname`). This static
   * `/design-fixtures` harness cannot host the /chat route, and the App Router
   * owns `window.history`: a `replaceState("/chat")` to coax the in-place branch
   * is re-synced back to the canonical `/design-fixtures` URL between clicks, so
   * a later click navigates for real and unmounts the shell (the original
   * cinatra#1112 flake). When set, `neutralizeLinkNav` deterministically stops
   * the anchor's default navigation at the capture phase instead — the toggle
   * still fires, the navigation never does.
   */
  suppressLinkNav?: boolean;
};

// The retired "Data" group used to fill the generic-NavGroup-collapsible slot
// here; #1431 / PR #1582 folded it into the consolidated /artifacts surface, so
// its sidebar entry and `sidebar-collapsible-label-data` testid no longer exist.
// Nothing shipped replaces it ON THIS ROUTE: /design-fixtures renders the shell
// UNAUTHENTICATED, and the only remaining generic collapsible — Analytics — is
// admin-tier (metric.read), so the root layout pushes it onto hiddenNavTitles
// for a null session (src/app/layout.tsx) and AppSidebar filters it out. Chat is
// therefore the only collapsible group the fixture renders, and its label-click
// toggle is the hand-rolled handleChatLinkClick parity (#819) under guard.
const COLLAPSIBLE_GROUPS: CollapsibleGroup[] = [
  {
    // Chat — label-click toggle is hand-rolled in handleChatLinkClick (#819).
    name: "Chat",
    labelTestId: "sidebar-chat-label",
    subItemsTestId: "sidebar-chat-subitems",
    sampleSubItem: "Threads",
    suppressLinkNav: true,
  },
];

test.describe("sidebar group label-click expansion (cinatra#819)", () => {
  for (const group of COLLAPSIBLE_GROUPS) {
    test(`${group.name}: clicking the group label toggles its sub-items`, async ({ page }) => {
      await gotoShell(page);

      if (group.suppressLinkNav) {
        // Chat's label is a real <Link href="/chat">. Neutralise its default
        // navigation deterministically (capture-phase preventDefault) so each
        // click only exercises the handleChatLinkClick toggle and never
        // navigates away from the harness — see the suppressLinkNav docs.
        await neutralizeLinkNav(page, group.labelTestId);
      }

      const label = page.getByTestId(group.labelTestId);
      await expect(label).toBeVisible();
      const subItems = page.getByTestId(group.subItemsTestId);

      // /design-fixtures is not any group's active route, so every collapsible
      // starts closed (its sub-menu is unmounted).
      await expect(subItems).toBeHidden();

      // Label click EXPANDS (the #819 behaviour, and the Chat regression guard:
      // with chevron-only toggling this click would never open the sub-items).
      await expandViaLabel(label, subItems);
      await expect(subItems.getByText(group.sampleSubItem, { exact: true })).toBeVisible();

      // Now hydrated — a second label click COLLAPSES, and a third re-EXPANDS,
      // proving the label toggles both directions.
      await label.click();
      await expect(subItems).toBeHidden();
      await label.click();
      await expect(subItems).toBeVisible();
    });
  }

  test("Chat: the chevron action still toggles independently of the label", async ({ page }) => {
    await gotoShell(page);
    const chevron = page.getByTestId("sidebar-chat-chevron");
    const subItems = page.getByTestId("sidebar-chat-subitems");
    await expect(chevron).toBeVisible();

    await expect(subItems).toBeHidden();
    // The chevron is a plain CollapsibleTrigger button (no navigation), so it
    // toggles with no URL guard — the label-click parity is additive, never a
    // replacement for the chevron.
    await expect(async () => {
      if (await subItems.isHidden()) await chevron.click();
      await expect(subItems).toBeVisible({ timeout: 1_500 });
    }).toPass({ timeout: 20_000 });
    await chevron.click();
    await expect(subItems).toBeHidden();
  });
});

test.describe("side-sheet top offset under the fixed app bar (cinatra#833)", () => {
  test("right-side sheet starts at the app-bar height and its title clears the bar", async ({
    page,
  }) => {
    await gotoShell(page);

    const topbar = page.getByTestId("app-shell-topbar");
    const trigger = page.getByTestId("sheet-fixture-open");
    const content = page.locator('[data-slot="sheet-content"][data-side="right"]');

    // Open the sheet (hydration-robust: retry the trigger until it mounts).
    await expect(async () => {
      if (!(await content.isVisible())) await trigger.click();
      await expect(content).toBeVisible({ timeout: 1_500 });
    }).toPass({ timeout: 20_000 });

    const title = content.locator('[data-slot="sheet-title"]');
    await expect(title).toBeVisible();
    await expect(title).toHaveText("Run inspector");

    // The sheet slides in along X (slide-in-from-right); wait until its right
    // edge reaches the viewport so geometry is measured on the settled panel.
    // The vertical offset (top-16) is not animated, but settling avoids any
    // mid-animation flake.
    await expect(async () => {
      const right = await content.evaluate((el) => el.getBoundingClientRect().right);
      expect(Math.abs(right - page.viewportSize()!.width)).toBeLessThan(1);
    }).toPass({ timeout: 5_000 });

    const bar = await topbar.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    });
    const box = await content.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, right: r.right };
    });
    const titleBox = await title.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    });

    // The sticky app bar is a 64px (h-16) band pinned to the viewport top
    // (no impersonation banner on /design-fixtures).
    expect(bar.top).toBeCloseTo(0, 0);
    expect(bar.height).toBeCloseTo(64, 0);

    // THE fix: the right sheet's box starts at the app-bar height (top-16 =
    // 64px) and never underneath the bar. A regression to top-0 makes box.top
    // 0 and fails both assertions.
    expect(box.top).toBeCloseTo(64, 0);
    expect(box.top).toBeGreaterThanOrEqual(bar.bottom - 1);

    // Right-anchored: the sheet hugs the right viewport edge.
    expect(box.right).toBeCloseTo(page.viewportSize()!.width, 0);

    // The SheetTitle sits fully below the app bar — not occluded (the original
    // #833 defect hid it behind the bar) — and has real height on screen.
    expect(titleBox.top).toBeGreaterThanOrEqual(bar.bottom - 1);
    expect(titleBox.bottom).toBeGreaterThan(titleBox.top);
  });
});

test.describe("top-bar edge anchoring (cinatra#1284, reverses #1091)", () => {
  // A viewport wide enough that the AVAILABLE area (viewport minus the ~256px
  // persistent sidebar) meaningfully exceeds the max-w-7xl cap (80rem = 1280px),
  // so the centred-stage regression is observable. At 1600px the available area
  // (~1344px) is only ~64px over the cap, so the edge-anchored and content-cap
  // positions nearly coincide; 1920px leaves ~1664px available (~384px over the
  // cap) so the two layouts are unambiguously distinguishable.
  const WIDE_WIDTH = 1920;
  // sm:px-8 = 2rem = 32px at this width (>= the sm breakpoint of 640px).
  const GUTTER = 32;
  const CONTENT_CAP = 1280; // max-w-7xl

  test("left/right elements anchor at the available-area edges, not the content cap", async ({
    page,
  }) => {
    await page.setViewportSize({ width: WIDE_WIDTH, height: 900 });
    await gotoShell(page);

    const row = page.getByTestId("app-shell-topbar-row");
    const left = page.getByTestId("app-shell-topbar-left");
    const right = page.getByTestId("app-shell-topbar-right");
    await expect(row).toBeVisible();
    await expect(left).toBeVisible();
    await expect(right).toBeVisible();

    const rect = (l: Locator) =>
      l.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width };
      });

    const rowBox = await rect(row);
    const leftBox = await rect(left);
    const rightBox = await rect(right);

    // The row is the available area: it starts at the SidebarInset's left edge
    // (the persistent sidebar's inner edge when shown; otherwise viewport x=0)
    // and must be WIDER than the content cap at this viewport — proving we are
    // testing above the cap where the regression is visible.
    expect(rowBox.width).toBeGreaterThan(CONTENT_CAP);

    // Where the OLD centred `mx-auto max-w-7xl` stage would have placed each
    // element: the cap is centred in the available row, so its inner edges pull
    // IN by (rowWidth − cap) / 2 on each side.
    const capInset = (rowBox.width - CONTENT_CAP) / 2;
    const contentCapLeft = rowBox.left + capInset;
    const contentCapRight = rowBox.right - capInset;

    // THE fix: the row's first element sits at the available-area left edge +
    // gutter, NOT at the centred content-cap left edge. That first element is
    // the sidebar toggle; the breadcrumb follows it directly (owner's decision
    // of 2026-11-26: the toggle stands in front of the breadcrumb).
    const toggleBox = await rect(row.locator('[data-slot="sidebar-trigger"]'));
    expect(toggleBox.left).toBeCloseTo(rowBox.left + GUTTER, 0);
    expect(leftBox.left).toBeGreaterThanOrEqual(toggleBox.right);
    expect(leftBox.left - toggleBox.right).toBeLessThanOrEqual(GUTTER);
    // …and demonstrably to the LEFT of where the content-cap stage would place
    // it (a regression to #1091 makes leftBox.left ≈ contentCapLeft and fails).
    expect(leftBox.left).toBeLessThan(contentCapLeft - GUTTER);

    // THE fix: the right element sits at the available-area right edge − gutter,
    // NOT at the centred content-cap right edge.
    expect(rightBox.right).toBeCloseTo(rowBox.right - GUTTER, 0);
    // …and demonstrably to the RIGHT of the content-cap stage's right edge.
    expect(rightBox.right).toBeGreaterThan(contentCapRight + GUTTER);

    // The header itself stays full-bleed (border edge to edge): the header spans
    // the whole available area, matching the row — only the inner anchoring
    // changed, per AC #2.
    const header = await rect(page.getByTestId("app-shell-topbar"));
    expect(header.left).toBeCloseTo(rowBox.left, 0);
    expect(header.right).toBeCloseTo(rowBox.right, 0);
  });
});

type Edges = { left: number; right: number; top: number; bottom: number };

/** The laid-out box without the zoom of an opening dialog. */
async function edges(target: Locator): Promise<Edges> {
  return target.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((a) => a.finished));
    const { left, right, top, bottom } = el.getBoundingClientRect();
    return { left, right, top, bottom };
  });
}

const middle = (from: number, to: number) => (from + to) / 2;

/** The content part of the window, read from the app bar and the sidebar, not from the ground. */
async function contentPart(page: Page): Promise<Edges> {
  const bar = await edges(page.getByTestId("app-shell-topbar"));
  const { width, height } = page.viewportSize()!;
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const left = (await sidebar.isVisible()) ? (await edges(sidebar)).right : 0;
  return { left, right: width, top: bar.bottom, bottom: height };
}

/** Open a dialog; a click before hydration has no effect, so try again until it stands. */
async function openDialog(page: Page, slot: string, act: () => Promise<void>): Promise<Locator> {
  const dialog = page.locator(`[data-slot="${slot}-content"]`);
  await expect(async () => {
    if (!(await dialog.isVisible())) await act();
    await expect(dialog).toBeVisible({ timeout: 1_500 });
  }).toPass({ timeout: 20_000 });
  return dialog;
}

/** Wait until the sidebar has the state and its edge stands still. */
async function sidebarState(page: Page, state: "expanded" | "collapsed"): Promise<void> {
  const sidebar = page.locator('[data-slot="sidebar"][data-state]');
  await expect(async () => {
    if ((await sidebar.getAttribute("data-state")) !== state) await page.keyboard.press("Control+b");
    await expect(sidebar).toHaveAttribute("data-state", state, { timeout: 1_500 });
  }).toPass({ timeout: 20_000 });
  await edges(page.locator('[data-slot="sidebar-container"]'));
}

/** The ground covers the content part, and the dialog stands in the middle of it. */
async function expectCentred(page: Page, slot: string, vertical = true): Promise<void> {
  await expect(async () => {
    const part = await contentPart(page);
    const ground = await edges(page.locator(`[data-slot="${slot}-overlay"]`));
    const dialog = await edges(page.locator(`[data-slot="${slot}-content"]`));
    for (const edge of ["left", "right", "top", "bottom"] as const) {
      expect(Math.abs(ground[edge] - part[edge]), `${edge} edge of the ground`).toBeLessThanOrEqual(1);
    }
    const across = middle(dialog.left, dialog.right) - middle(part.left, part.right);
    expect(Math.abs(across), "the dialog's centre from left to right").toBeLessThanOrEqual(1);
    if (vertical) {
      const down = middle(dialog.top, dialog.bottom) - middle(part.top, part.bottom);
      expect(Math.abs(down), "the dialog's centre from top to bottom").toBeLessThanOrEqual(1);
    }
  }).toPass({ timeout: 5_000 });
}

/**
 * The dialogs with a height limit of their own, and that limit in a 900px high
 * window. Each stands behind a sign-in or a connection, so its classes are read
 * from its file and go on the fixture's dialog.
 */
const OWN_LIMITS = [
  { file: "packages/mcp-server/src/components/mcp-client-manager.tsx", limit: 804 },
  { file: "packages/mcp-server/src/components/mcp-check-result-modal.tsx", limit: 765 },
  { file: "packages/sdk-ui/src/connector-settings-dialog.tsx", limit: 804 },
  { file: "src/components/list-controls.tsx", limit: 792 },
  { file: "src/components/dashboards/add-dashboard-dialog.tsx", limit: 765 },
] as const;

/**
 * Give the open dialog the classes of the dialog in `file`, merged as the
 * component merges them, and content of `height`.
 */
async function dressAs(dialog: Locator, file: string, height: number): Promise<void> {
  const source = readFileSync(path.join(__dirname, "../../..", file), "utf8");
  const classes = [...source.matchAll(/className="([^"]*max-h-\[[^"]*v?h[^"]*)"/g)].map((match) => match[1]);
  expect(classes, `the dialog's classes in ${file}`).toHaveLength(1);
  const merged = cn(await dialog.getAttribute("class"), classes[0]);
  await dialog.evaluate(
    (el, { className, content }) => {
      el.setAttribute("class", className);
      const block = document.createElement("div");
      block.style.cssText = `height: ${content}px; flex: none;`;
      el.append(block);
    },
    { className: merged, content: height },
  );
}

const DIALOGS = [
  { slot: "dialog", path: "/design-fixtures/conformance", trigger: '[data-wave-open="dialog"]' },
  { slot: "alert-dialog", path: "/design-fixtures/conformance", trigger: '[data-wave-open="alert-dialog"]' },
] as const;

test.describe("a dialog stands in the middle of the dimmed area (cinatra#7866)", () => {
  async function shell(page: Page, path: string): Promise<void> {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("app-shell-topbar")).toBeVisible();
  }

  for (const { slot, path, trigger } of DIALOGS) {
    for (const theme of ["cinatra", "dark"]) {
      for (const pack of ["retro", "neutral"] as const) {
        test.describe(`${slot}, ${theme}, ${pack}`, () => {
          openInPack(test, pack);
          test.beforeEach(async ({ page }) => {
            await page.addInitScript((value) => window.localStorage.setItem("theme", value), theme);
          });

          test("beside the sidebar, open and folded, and it follows a change", async ({ page }) => {
            await shell(page, path);
            await openDialog(page, slot, () => page.locator(trigger).click());
            await sidebarState(page, "expanded");
            await expectCentred(page, slot);
            await sidebarState(page, "collapsed");
            await expectCentred(page, slot);
            await sidebarState(page, "expanded");
            await expectCentred(page, slot);
          });

          test("on a phone, on the full width below the app bar", async ({ page }) => {
            await page.setViewportSize({ width: 390, height: 844 });
            await shell(page, path);
            await openDialog(page, slot, () => page.locator(trigger).click());
            expect((await contentPart(page)).left).toBe(0);
            await expectCentred(page, slot);
          });
        });
      }
    }

    test(`${slot}: below the impersonation banner when that is on`, async ({ page }) => {
      await shell(page, path);
      await openDialog(page, slot, () => page.locator(trigger).click());
      const before = await edges(page.locator(`[data-slot="${slot}-content"]`));
      await page.evaluate(() => document.documentElement.style.setProperty("--banner-height", "40px"));
      // The fixture page draws no banner, so the app bar keeps its place: the
      // ground starts 40px lower and the dialog's centre moves by half of it.
      await expect(async () => {
        const ground = await edges(page.locator(`[data-slot="${slot}-overlay"]`));
        const after = await edges(page.locator(`[data-slot="${slot}-content"]`));
        expect(ground.top).toBeCloseTo(104, 0);
        expect(middle(after.top, after.bottom)).toBeCloseTo(middle(ground.top, ground.bottom), 0);
        expect(after.top - before.top).toBeCloseTo(20, 0);
      }).toPass({ timeout: 5_000 });
    });
  }

  test("a dialog of the auth library is centred too: it writes the same centre as top-[50%]", async ({ page }) => {
    await shell(page, "/design-fixtures/conformance");
    const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
    // The library's dialogs stand on signed-in pages only, so the fixture's
    // dialog takes the library's own position classes.
    await dialog.evaluate((el) => {
      el.classList.remove("top-1/2", "left-1/2", "-translate-x-1/2", "-translate-y-1/2");
      el.classList.add("top-[50%]", "left-[50%]", "translate-x-[-50%]", "translate-y-[-50%]");
    });
    await expectCentred(page, "dialog");
  });

  test("a dialog as wide as the area stays inside it while the sidebar folds and opens", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await shell(page, "/design-fixtures/marketplace-detail-modal");
    await openDialog(page, "dialog", () =>
      page.getByTestId("modal-fixture-populated").getByRole("button", { name: "More details" }).click(),
    );
    await sidebarState(page, "expanded");
    await expectCentred(page, "dialog", false);
    for (const state of ["collapsed", "expanded"] as const) {
      // Read the boxes on each frame from the key press on, not only at rest.
      const frames = page.evaluate(async () => {
        const read = (slot: string) => document.querySelector(`[data-slot="${slot}"]`)!.getBoundingClientRect();
        const seen: { left: number; right: number; width: number }[] = [];
        const start = performance.now();
        while (performance.now() - start < 1_500) {
          await new Promise(requestAnimationFrame);
          const [dialog, ground] = [read("dialog-content"), read("dialog-overlay")];
          seen.push({ left: dialog.left - ground.left, right: ground.right - dialog.right, width: dialog.width });
        }
        return seen;
      });
      await page.keyboard.press("Control+b");
      const seen = await frames;
      await expect(page.locator('[data-slot="sidebar"][data-state]')).toHaveAttribute("data-state", state);
      // The dialog moved between two widths, and no frame let it leave the area.
      expect(new Set(seen.map(({ width }) => Math.round(width))).size).toBeGreaterThan(2);
      expect(Math.min(...seen.map(({ right }) => right)), `${state}: free space on the right`).toBeGreaterThanOrEqual(14);
      expect(Math.min(...seen.map(({ left }) => left)), `${state}: free space on the left`).toBeGreaterThanOrEqual(14);
    }
  });

  for (const { slot, path, trigger } of DIALOGS) {
    test(`${slot}: one that is higher than the area stays inside it and scrolls to its last button`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 600 });
      await shell(page, path);
      const dialog = await openDialog(page, slot, () => page.locator(trigger).click());
      await dialog.evaluate((el) => {
        const tall = document.createElement("div");
        tall.style.height = "700px";
        const last = document.createElement("button");
        last.textContent = "Last button";
        el.append(tall, last);
      });
      await expectCentred(page, slot);
      const part = await contentPart(page);
      const box = await edges(dialog);
      expect(box.top - part.top).toBeCloseTo(16, 0);
      expect(part.bottom - box.bottom).toBeCloseTo(16, 0);
      const last = dialog.getByRole("button", { name: "Last button" });
      await dialog.hover();
      await page.mouse.wheel(0, 2_000);
      await expect(async () => {
        const button = await edges(last);
        expect(button.top).toBeGreaterThanOrEqual(box.top);
        expect(button.bottom).toBeLessThanOrEqual(box.bottom);
      }).toPass({ timeout: 5_000 });
    });
  }

  test("a dialog without padding does not cut the focus ring of a button at its edge", async ({ page }) => {
    await shell(page, "/design-fixtures/conformance");
    const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
    // The classes of the marketplace dialog of the library upload and of its
    // tab strip (src/components/artifacts/library-upload.tsx).
    await dialog.evaluate((el) => {
      const strip = document.createElement("div");
      strip.className = "flex items-center gap-0 border-b border-line px-3.5";
      const tab = el.querySelector('[data-slot="dialog-close"]')!.cloneNode() as HTMLElement;
      tab.className = `${tab.className.replace(/(^|\s)absolute|top-4|right-4/g, "")} h-auto rounded-none border-0 py-2.5`;
      tab.textContent = "Installed";
      strip.append(tab);
      el.prepend(strip);
      el.classList.remove("p-6");
      el.classList.add("max-w-xl", "gap-0", "p-0");
    });
    const tab = dialog.getByRole("button", { name: "Installed" });
    await page.keyboard.press("Tab");
    await expect(async () => {
      if (!(await tab.evaluate((el) => el === document.activeElement))) await page.keyboard.press("Tab");
      await expect(tab).toBeFocused({ timeout: 500 });
    }).toPass({ timeout: 10_000 });
    await expect(async () => {
      const { ring, room } = await tab.evaluate((el) => {
        // The largest spread of the ring's shadow, and the free space above
        // the button up to the first box that cuts what stands out of it.
        const spreads = [...getComputedStyle(el).boxShadow.matchAll(/0px 0px 0px ([\d.]+)px/g)].map((m) => Number(m[1]));
        let room = Infinity;
        for (let box = el.parentElement; box; box = box.parentElement) {
          if (getComputedStyle(box).overflowY === "visible") continue;
          room = el.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop;
          break;
        }
        return { ring: Math.max(0, ...spreads), room };
      });
      expect(ring).toBeGreaterThan(0);
      expect(room, "the space for the focus ring above the button").toBeGreaterThanOrEqual(ring);
    }).toPass({ timeout: 5_000 });
  });

  // The marketplace detail opens on a fixture page of its own, so it is read as it is.
  const DETAIL = "packages/extensions/src/screens/marketplace-detail-modal.tsx";
  async function openFor(page: Page, file: string): Promise<Locator> {
    await shell(page, file === DETAIL ? "/design-fixtures/marketplace-detail-modal" : "/design-fixtures/conformance");
    return openDialog(page, "dialog", () =>
      (file === DETAIL
        ? page.getByTestId("modal-fixture-populated").getByRole("button", { name: "More details" })
        : page.locator('[data-wave-open="dialog"]')
      ).click(),
    );
  }
  /** Content that is higher than the window, in the dialog of `file`. */
  async function fill(dialog: Locator, file: string): Promise<void> {
    if (file !== DETAIL) return dressAs(dialog, file, 2_000);
    await dialog.locator('[data-slot="extension-readme"]').evaluate((el) => {
      el.style.height = "2000px";
    });
  }

  for (const file of [...OWN_LIMITS.map((entry) => entry.file), DETAIL]) {
    test(`${path.basename(file, ".tsx")}: with the banner on in a low window it stands 16px inside the area`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 600 });
      const dialog = await openFor(page, file);
      await page.evaluate(() => document.documentElement.style.setProperty("--banner-height", "40px"));
      await fill(dialog, file);
      const ground = await edges(page.locator('[data-slot="dialog-overlay"]'));
      const box = await edges(dialog);
      expect(ground.top).toBeCloseTo(104, 0);
      expect(ground.bottom - box.bottom, "below the dialog").toBeCloseTo(16, 0);
      expect(box.top - ground.top, "above the dialog").toBeCloseTo(16, 0);
    });
  }

  for (const { file, limit } of OWN_LIMITS) {
    const name = path.basename(file, ".tsx");

    // red-first-pin: where it fits it keeps its size
    test(`${name}: where it fits it keeps its size`, async ({ page }) => {
      await shell(page, "/design-fixtures/conformance");
      const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
      await dressAs(dialog, file, 2_000);
      const box = await edges(dialog);
      expect(box.bottom - box.top).toBeCloseTo(limit, 0);
    });
  }

  // The marketplace dialog of the library upload has no padding and does not
  // scroll itself. Below its tab strip the context bar and the list share one
  // scrolling area, so a bar of many lines takes no room from the list for good.
  const UPLOAD = "src/components/artifacts/library-upload.tsx";
  async function dressAsUpload(dialog: Locator, filename = "data.csv", refused = false): Promise<Locator> {
    const source = readFileSync(path.join(__dirname, "../../..", UPLOAD), "utf8");
    const only = (pattern: RegExp) => {
      const found = [...source.matchAll(pattern)].map((match) => match[1]);
      expect(found, `${pattern} in ${UPLOAD}`).toHaveLength(1);
      return found[0];
    };
    // The panel and the scrolling area may be without a class or absent; the rest is fixed.
    const panel = source.match(/<div\s+(?:className="([^"]*)"\s+)?data-conformance-id="artifacts-marketplace-tab"/);
    expect(panel, `the marketplace panel in ${UPLOAD}`).not.toBeNull();
    const button = cn(await dialog.getByRole("button").first().getAttribute("class"), "static");
    const classes = {
      filename,
      refused,
      panel: panel![1] ?? "",
      area: source.match(/<div className="(min-h-0 [^"]*)">\s*\{\/\* Context bar/)?.[1] ?? "",
      name: only(/<span className="([^"]*)">\s*typing \{contextName\}/g),
      dialog: cn(await dialog.getAttribute("class"), only(/<DialogContent className="([^"]*\bp-0\b[^"]*)"/g)),
      strip: only(/<div className="(flex items-center gap-0 border-b border-line px-3\.5)"/g),
      tab: only(/className="(-mb-px h-auto [^"]*text-primary)"/g),
      bar: only(/<div className="(flex items-center gap-2 border-b border-line bg-surface px-3\.5 py-2\.5)"/g),
      full: cn(button, "w-auto", only(/className="(ml-auto h-auto [^"]*)"\s+onClick=\{\(\) => router\.push\(refusalMarketplaceHref\)/g)),
      list: only(/<div className="(max-h-\[[^"]*overflow-y-auto)"/g),
    };
    await dialog.evaluate((el, given) => {
      const box = (className: string, ...children: (Node | string)[]) => {
        const div = document.createElement("div");
        div.className = className;
        div.append(...children);
        return div;
      };
      const rows = box("");
      rows.style.height = "2000px";
      const list = box(given.list, rows);
      list.dataset.testid = "upload-list";
      const name = document.createElement("span");
      name.className = given.name;
      name.textContent = `typing ${given.filename}`;
      const bar = box(given.bar, given.refused ? "browse artifact types" : "Back to picker", name);
      if (given.refused) bar.append(box(given.full, "Open full marketplace"));
      el.setAttribute("class", given.dialog);
      el.replaceChildren(box(given.panel, box(given.strip, box(given.tab, "Marketplace")), box(given.area, bar, list)));
    }, classes);
    return dialog.getByTestId("upload-list");
  }

  const LOW_UPLOADS = [
    { name: "a low window", width: 1280, height: 300, filename: "data.csv", refused: false },
    { name: "a file name of several lines", width: 360, height: 420, filename: `${"abcdefghijklmnopqrstuv ".repeat(9)}data.csv`, refused: false },
    { name: "a long refused file name", width: 320, height: 420, filename: `${"abcdefghij ".repeat(22)}x.pdf`, refused: true },
  ] as const;
  for (const { name, width, height, filename, refused } of LOW_UPLOADS) {
    test(`library-upload: with the banner on, ${name} leaves it inside the area and its list in reach`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await shell(page, "/design-fixtures/conformance");
      const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
      await page.evaluate(() => document.documentElement.style.setProperty("--banner-height", "40px"));
      const list = await dressAsUpload(dialog, filename, refused);
      const ground = await edges(page.locator('[data-slot="dialog-overlay"]'));
      const box = await edges(dialog);
      expect(ground.top).toBeCloseTo(104, 0);
      expect(ground.bottom - box.bottom, "below the dialog").toBeCloseTo(16, 0);
      expect(box.top - ground.top, "above the dialog").toBeCloseTo(16, 0);
      // Scroll as a person does, to the end of the area: the list shows there.
      await list.evaluate((el) => {
        el.parentElement!.scrollTop = el.parentElement!.scrollHeight;
      });
      const [area, rows] = [await edges(list.locator("..")), await edges(list)];
      expect(area.bottom, "the area ends inside the dialog").toBeLessThanOrEqual(box.bottom + 0.5);
      expect(rows.bottom, "the end of the list").toBeLessThanOrEqual(area.bottom + 0.5);
      expect(Math.min(rows.bottom, area.bottom) - Math.max(rows.top, area.top), "the list in reach").toBeGreaterThan(100);
    });
  }

  test("a long word stays in its column in a dialog that the sidebar makes narrower", async ({ page, baseURL }) => {
    // The row of an artifact type in the marketplace dialog of the library upload.
    const row = {
      item: "flex items-center gap-3 px-3.5 py-3 ",
      tile: "grid size-8 flex-none place-items-center rounded-lg bg-success/10 text-success",
      column: "min-w-0 flex-1",
      name: "font-sans text-sm font-semibold text-foreground",
    };
    const source = readFileSync(path.join(__dirname, "../../..", UPLOAD), "utf8");
    for (const className of Object.values(row)) expect(source).toContain(`"${className}"`);
    await page.context().addCookies([{ name: "cinatra-theme-pack", value: "retro", url: baseURL! }]);
    await page.setViewportSize({ width: 768, height: 900 });
    await shell(page, "/design-fixtures/conformance");
    await sidebarState(page, "expanded");
    const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
    await dressAsUpload(dialog);
    const read = await dialog.evaluate((el, given) => {
      const box = (tag: string, className: string, ...children: (Node | string)[]) => {
        const part = document.createElement(tag);
        part.className = className;
        part.append(...children);
        return part;
      };
      const name = box("span", given.name, "DocumentClassificationAndExtractionEngine");
      const button = box("div", "flex-none", "");
      button.style.cssText = "width: 112px; height: 32px;";
      const line = box("div", given.item, box("span", given.tile), box("div", given.column, name), button);
      el.querySelector('[data-testid="upload-list"]')!.replaceChildren(line);
      const text = document.createRange();
      text.selectNodeContents(name);
      return {
        width: el.getBoundingClientRect().width,
        name: text.getBoundingClientRect().right,
        button: button.getBoundingClientRect().left,
      };
    }, row);
    expect(read.width).toBeCloseTo(480, 0);
    expect(read.name, "the name ends before the button").toBeLessThanOrEqual(read.button);
  });

  test("a long word does not push the buttons out of a dialog that the sidebar makes narrower", async ({ page, baseURL }) => {
    // The type picker of the library upload: its frame (the command dialog's
    // classes and its own), its header, one row of its list, and its foot.
    const frame = [
      "top-1/3 translate-y-0 overflow-hidden rounded-3xl! p-0",
      "top-1/2 -translate-y-1/2 rounded-[8px]! max-w-xl gap-0",
    ];
    const parts = {
      header: "border-b border-line px-3.5 py-3 text-left",
      body: "px-3.5 py-3",
      foot: "mt-3.5 flex items-center justify-between gap-2.5",
    };
    const root = path.join(__dirname, "../../..");
    const source = readFileSync(path.join(root, UPLOAD), "utf8");
    expect(readFileSync(path.join(root, "src/components/ui/command.tsx"), "utf8")).toContain(`"${frame[0]}"`);
    for (const className of [frame[1], ...Object.values(parts)]) expect(source).toContain(`className="${className}"`);
    const column = source.match(/<span className="([^"]*\bflex-1 font-sans text-row-title[^"]*)">\s*\{t\.displayName\}/);
    expect(column, "the name of a type in the picker").not.toBeNull();
    await page.context().addCookies([{ name: "cinatra-theme-pack", value: "retro", url: baseURL! }]);
    await page.setViewportSize({ width: 768, height: 900 });
    await shell(page, "/design-fixtures/conformance");
    await sidebarState(page, "expanded");
    const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
    const className = cn(await dialog.getAttribute("class"), ...frame);
    const read = await dialog.evaluate(
      (el, given) => {
        const box = (tag: string, name: string, ...children: (Node | string)[]) => {
          const part = document.createElement(tag);
          part.className = name;
          part.append(...children);
          return part;
        };
        const sized = (width: number) => {
          const part = box("div", "flex-none");
          part.style.cssText = `width: ${width}px; height: 32px;`;
          return part;
        };
        const [confirm, label] = [sized(80), sized(60)];
        const word = `${"a".repeat(65)}.csv`;
        const text = box("p", "mt-0.5 text-xs text-muted-foreground", "Assert what ", box("b", "", word), " means.");
        const row = box("div", "flex items-center gap-2.5 px-3 py-2.5", box("span", given.column, word), label);
        el.setAttribute("class", given.className);
        el.replaceChildren(
          box("div", "", box("div", given.header, text), box("div", given.body, row, box("div", given.foot, sized(120), confirm))),
        );
        const edge = (part: Element) => part.getBoundingClientRect().right;
        return { width: el.getBoundingClientRect().width, dialog: edge(el), confirm: edge(confirm), label: edge(label) };
      },
      { ...parts, className, column: column![1] },
    );
    expect(read.width).toBeCloseTo(480, 0);
    expect.soft(read.confirm, "the last button ends inside the dialog").toBeLessThanOrEqual(read.dialog - 14);
    expect.soft(read.label, "the label of the row ends inside the dialog").toBeLessThanOrEqual(read.dialog - 14);
  });

  // A page that the app shell does not draw has no header and no sidebar. The
  // dialogs of such pages stand behind a sign-in or a provider's answer, so the
  // dialogs of the fixture page are read in the embedded mode, which draws no shell.
  const SHELLLESS = [
    ...DIALOGS.map(({ slot, path, trigger }) => ({ slot, path: `${path}?embed=1`, trigger })),
    { slot: "sheet", path: "/design-fixtures?embed=1", trigger: '[data-testid="sheet-fixture-open"]' },
  ];
  for (const { slot, path, trigger } of SHELLLESS) {
    for (const width of [1280, 390]) {
      test(`${slot}: on a page without a header the ground covers the whole page, at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(path, { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("app-shell-topbar")).toHaveCount(0);
        const dialog = await openDialog(page, slot, () => page.locator(trigger).click());
        for (const banner of [0, 24]) {
          await page.evaluate((height) => document.documentElement.style.setProperty("--banner-height", `${height}px`), banner);
          await expect(async () => {
            expect(await edges(page.locator(`[data-slot="${slot}-overlay"]`))).toEqual({ left: 0, right: width, top: banner, bottom: 800 });
            const box = await edges(dialog);
            if (slot === "sheet") return expect([box.top, box.bottom]).toEqual([banner, 800]);
            expect(middle(box.left, box.right)).toBeCloseTo(width / 2, 0);
            expect(middle(box.top, box.bottom)).toBeCloseTo(middle(banner, 800), 0);
          }).toPass({ timeout: 5_000 });
        }
        if (slot === "sheet") return;
        // A dialog that is higher than the page keeps 16px above and below too.
        await dialog.evaluate((el) => {
          const tall = document.createElement("div");
          tall.style.height = "1200px";
          el.append(tall);
        });
        await expect(async () => {
          const box = await edges(dialog);
          expect([box.top, box.bottom].map(Math.round)).toEqual([40, 784]);
        }).toPass({ timeout: 5_000 });
      });
    }
  }

  test("a side panel and its ground start below the impersonation banner when that is on", async ({ page }) => {
    await gotoShell(page);
    const panel = page.locator('[data-slot="sheet-content"][data-side="right"]');
    await expect(async () => {
      if (!(await panel.isVisible())) await page.getByTestId("sheet-fixture-open").click();
      await expect(panel).toBeVisible({ timeout: 1_500 });
    }).toPass({ timeout: 20_000 });
    await page.evaluate(() => document.documentElement.style.setProperty("--banner-height", "40px"));
    await expect(async () => {
      expect((await edges(page.locator('[data-slot="sheet-overlay"]'))).top, "the ground").toBeCloseTo(104, 0);
      expect((await edges(panel)).top, "the panel").toBeCloseTo(104, 0);
    }).toPass({ timeout: 5_000 });
  });

  test("a long version in the changelog of the marketplace detail stays inside", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await shell(page, "/design-fixtures/marketplace-detail-modal");
    await sidebarState(page, "expanded");
    const detail = await openDialog(page, "dialog", () =>
      page.getByTestId("modal-fixture-populated").getByRole("button", { name: "More details" }).click(),
    );
    await detail.getByRole("tab", { name: "Changelog" }).click();
    const version = detail.locator('[data-slot="marketplace-modal-changelog"] section span').first();
    await expect(version).toBeVisible();
    const read = await version.evaluate((el) => {
      el.textContent = `1.2.3+${"0123456789abcdef".repeat(4)}`;
      const text = document.createRange();
      text.selectNodeContents(el);
      const line = el.parentElement!.getBoundingClientRect();
      return { text: text.getBoundingClientRect().right, box: el.getBoundingClientRect().right, line: line.right };
    });
    expect(read.box, "the badge").toBeLessThanOrEqual(read.line + 0.5);
    expect(read.text, "its text").toBeLessThanOrEqual(read.line + 0.5);
  });

  // Rows of two texts in a dialog: a long word in one of them leaves the other
  // readable, and both stay inside. The classes are read from the files.
  const PAIRS = [
    {
      name: "the bar of a refused file",
      file: UPLOAD,
      row: /<div className="(flex items-center gap-2 border-b border-line bg-surface px-3\.5 py-2\.5)"/,
      first: /<span className="([^"]*)">\s*typing \{contextName\}/,
      second: null,
      texts: [`typing ${"a".repeat(64)}.pdf`, ""],
    },
    {
      name: "a type in the picker",
      file: UPLOAD,
      row: null,
      first: /<span className="([^"]*\bflex-1 font-sans text-row-title[^"]*)">\s*\{t\.displayName\}/,
      second: /<span className="([^"]*)">\s*\{t\.extensionLabel\}/,
      texts: ["Spreadsheet", "w".repeat(60)],
    },
    {
      name: "a line of the restore preview",
      file: "src/components/data-safety/restore-modal.tsx",
      row: /className="(flex items-start gap-2 text-foreground)"/,
      first: /<span className="([^"]*)">\s*\{line\.objectType\}/,
      second: /<span className="([^"]*)">\{line\.description\}/,
      texts: [`@acme/records:${"a".repeat(65)}`, "The title changes to another value"],
    },
  ] as const;
  for (const { name, file, row, first, second, texts } of PAIRS) {
    test(`${name}: a long word leaves both sides readable`, async ({ page, baseURL }) => {
      const source = readFileSync(path.join(__dirname, "../../..", file), "utf8");
      const read = (pattern: RegExp) => {
        const found = source.match(pattern)?.[1];
        expect(found, `${pattern} in ${file}`).toBeDefined();
        return found!;
      };
      const given = {
        row: row ? read(row) : "flex items-center gap-2.5 px-3 py-2.5",
        first: read(first),
        second: second ? read(second) : null,
        texts,
      };
      await page.context().addCookies([{ name: "cinatra-theme-pack", value: "retro", url: baseURL! }]);
      await page.setViewportSize({ width: 768, height: 900 });
      await shell(page, "/design-fixtures/conformance");
      await sidebarState(page, "expanded");
      const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
      const boxes = await dialog.evaluate((el, given) => {
        const part = (className: string, text: string) => {
          const span = document.createElement("span");
          span.className = className;
          span.textContent = text;
          return span;
        };
        const line = document.createElement("div");
        line.className = given.row;
        const second = part(given.second ?? "flex-none", given.texts[1]);
        // The admin's button beside the file name, by its width.
        if (given.second === null) second.style.cssText = "width: 140px; height: 20px; margin-left: auto;";
        line.append(part(given.first, given.texts[0]), second);
        el.replaceChildren(line);
        const { left, right } = el.getBoundingClientRect();
        return {
          left,
          right,
          parts: [...line.children].map((child) => {
            const box = child.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(child);
            return { right: Math.max(box.right, text.getBoundingClientRect().right), width: box.width };
          }),
        };
      }, given);
      for (const [index, part] of boxes.parts.entries()) {
        expect.soft(part.right, `part ${index + 1} ends inside the dialog`).toBeLessThanOrEqual(boxes.right);
        expect.soft(part.width, `part ${index + 1} is readable`).toBeGreaterThan(80);
      }
    });
  }

  // On a phone whose browser shows its bars, `vh` counts the height without the
  // bars, and a fixed box stands in the visible part. The body stands in for that
  // part here: with a transform it is the box that a fixed box is placed in.
  for (const file of [...OWN_LIMITS.map((entry) => entry.file), DETAIL, UPLOAD]) {
    test(`${path.basename(file, ".tsx")}: on a phone with its browser bars on it ends in the visible part`, async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 656 });
      const dialog = await openFor(page, file);
      await page.addStyleTag({
        content: "html { --banner-height: 24px } body { transform: translateZ(0); height: 600px !important; min-height: 0 !important; overflow: hidden !important }",
      });
      if (file === UPLOAD) await dressAsUpload(dialog, `${"abcdefghijklmnopqrstuv ".repeat(16)}data.csv`);
      else await fill(dialog, file);
      const [part, ground, box] = [
        await edges(page.locator("body")),
        await edges(page.locator('[data-slot="dialog-overlay"]')),
        await edges(dialog),
      ];
      expect(part.bottom - part.top, "the visible part").toBeCloseTo(600, 0);
      expect(ground.top - part.top).toBeCloseTo(88, 0);
      expect(ground.bottom - box.bottom, "below the dialog").toBeCloseTo(16, 0);
      expect(box.top - ground.top, "above the dialog").toBeCloseTo(16, 0);
    });
  }

  // red-first-pin: library-upload: where it fits its list keeps its size
  test("library-upload: where it fits its list keeps its size", async ({ page }) => {
    await shell(page, "/design-fixtures/conformance");
    const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
    const rows = await edges(await dressAsUpload(dialog));
    expect(rows.bottom - rows.top).toBeCloseTo(450, 0);
  });

  test("a dialog with a height limit of its own keeps it", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await shell(page, "/design-fixtures/conformance");
    const dialog = await openDialog(page, "dialog", () => page.locator('[data-wave-open="dialog"]').click());
    const own = await dialog.evaluate((el) => {
      el.classList.add("max-h-[90vh]");
      const { maxHeight, overflowY } = getComputedStyle(el);
      return { maxHeight, overflowY };
    });
    expect(own).toEqual({ maxHeight: "540px", overflowY: "visible" });
  });

  test("the command menu is centred beside the sidebar and keeps its own top edge", async ({ page }) => {
    await shell(page, "/design-fixtures/conformance");
    const menu = await openDialog(page, "dialog", () => page.keyboard.press("Control+k"));
    await expectCentred(page, "dialog", false);
    // One third of the window, as before the centre rule.
    expect((await edges(menu)).top).toBeCloseTo(page.viewportSize()!.height / 3, 0);
  });

  test("the command menu ends 16px inside a low window, and its last line is in reach", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 420 });
    await shell(page, "/design-fixtures/conformance");
    const menu = await openDialog(page, "dialog", () => page.keyboard.press("Control+k"));
    await expect(async () => {
      const box = await edges(menu);
      expect(box.top).toBeCloseTo(140, 0);
      expect(box.bottom).toBeCloseTo(404, 0);
    }).toPass({ timeout: 5_000 });
    const list = menu.locator('[data-slot="command-list"]');
    await menu.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    expect((await edges(list)).bottom).toBeLessThanOrEqual(404.5);
  });

  for (const width of [360, 768]) {
    test(`a long word in the title and the text of an alert dialog breaks, at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await shell(page, "/design-fixtures/conformance");
      const dialog = await openDialog(page, "alert-dialog", () => page.locator('[data-wave-open="alert-dialog"]').click());
      const read = await dialog.evaluate((el) => {
        const right = el.getBoundingClientRect().right;
        return ["title", "description"].map((part) => {
          const target = el.querySelector(`[data-slot="alert-dialog-${part}"]`)!;
          target.textContent = `Delete ${"a".repeat(90)}.csv`;
          const text = document.createRange();
          text.selectNodeContents(target);
          const box = text.getBoundingClientRect();
          return { left: box.left - el.getBoundingClientRect().left, right: right - box.right };
        });
      });
      for (const { left, right } of read) {
        expect(left).toBeGreaterThanOrEqual(16);
        expect(right).toBeGreaterThanOrEqual(16);
      }
    });
  }

  test("a wide table in the README of the marketplace detail scrolls sideways in its own box", async ({ page }) => {
    // The box is the one of the README renderer (marketplace-readme-section.test.tsx holds its output).
    const source = readFileSync(path.join(__dirname, "../../..", "src/components/marketplace-readme-section.tsx"), "utf8");
    const box = source.match(/<div class="([^"]*)"><table>/)?.[1] ?? "";
    await page.setViewportSize({ width: 800, height: 900 });
    const dialog = await openFor(page, DETAIL);
    await sidebarState(page, "expanded");
    await edges(dialog);
    const read = await dialog.locator('[data-slot="extension-readme"]').evaluate((el, className) => {
      const cells = (tag: string, text: string) => `<tr>${`<${tag}>${text}</${tag}>`.repeat(6)}</tr>`;
      el.innerHTML = `<div class="${className}"><table><thead>${cells("th", "Configuration")}</thead><tbody>${cells("td", "RESEARCH_ASSISTANT_KEY")}</tbody></table></div>`;
      const wrap = el.firstElementChild!;
      wrap.scrollLeft = wrap.scrollWidth;
      const last = el.querySelector("td:last-child")!.getBoundingClientRect();
      const frame = el.closest('[data-slot="dialog-content"]')!.getBoundingClientRect();
      return { scrolled: wrap.scrollLeft, last: last.right, frame: frame.right };
    }, box);
    expect(read.scrolled, "the table is wider than the dialog").toBeGreaterThan(0);
    expect(read.last, "the last column is in reach").toBeLessThanOrEqual(read.frame);
  });

  test("the marketplace detail is centred beside the sidebar, keeps its own top edge, and is not wider than the area", async ({
    page,
  }) => {
    await shell(page, "/design-fixtures/marketplace-detail-modal");
    const detail = await openDialog(page, "dialog", () =>
      page.getByTestId("modal-fixture-populated").getByRole("button", { name: "More details" }).click(),
    );
    await expectCentred(page, "dialog", false);
    const wide = await edges(detail);
    expect(wide.top).toBeCloseTo(80, 0);
    expect(wide.right - wide.left).toBeCloseTo(720, 0);

    // The area beside the open sidebar is now smaller than the dialog's 720px.
    await page.setViewportSize({ width: 800, height: 900 });
    await sidebarState(page, "expanded");
    await expectCentred(page, "dialog", false);
    const part = await contentPart(page);
    const narrow = await edges(detail);
    expect(narrow.top).toBeCloseTo(80, 0);
    expect(narrow.left - part.left).toBeCloseTo(16, 0);
    expect(part.right - narrow.right).toBeCloseTo(16, 0);
  });

  for (const pack of ["neutral", "retro"] as const) {
    test(`${pack}: the marketplace detail lays out its content for its own width, and its name stays clear of the price`, async ({ page, baseURL }) => {
      await page.context().addCookies([{ name: "cinatra-theme-pack", value: pack, url: baseURL! }]);
      await page.setViewportSize({ width: 1280, height: 900 });
      await shell(page, "/design-fixtures/marketplace-detail-modal");
      const detail = await openDialog(page, "dialog", () =>
        page.getByTestId("modal-fixture-populated").getByRole("button", { name: "More details" }).click(),
      );
      for (const { window, state, beside, columns } of [
        { window: 1280, state: "expanded", beside: true, columns: "row" },
        { window: 1000, state: "expanded", beside: true, columns: "row" },
        { window: 900, state: "expanded", beside: true, columns: "column" },
        { window: 800, state: "expanded", beside: false, columns: "column" },
        { window: 800, state: "collapsed", beside: true, columns: "row" },
      ] as const) {
        await page.setViewportSize({ width: window, height: 900 });
        await sidebarState(page, state);
        await edges(detail);
        for (const name of ["Research Assistant", "WorkflowOrchestrator", "WorkflowOrchestrationManager"]) {
          const at = `${name} at ${window}px, sidebar ${state}`;
          const read = await detail.evaluate((el, value) => {
            const heading = el.querySelector('[data-slot="marketplace-modal-name"]')!;
            heading.textContent = value;
            const text = document.createRange();
            text.selectNodeContents(heading);
            const [title, price] = [text, el.querySelector('[data-slot="marketplace-modal-price"]')!].map((part) => {
              const { top, right, bottom, left } = part.getBoundingClientRect();
              return { top, right, bottom, left };
            });
            return { title, price, columns: getComputedStyle(el.querySelector("dl")!.parentElement!).flexDirection };
          }, name);
          const clear = read.title.right <= read.price.left || read.title.bottom <= read.price.top;
          expect(clear, `${at}: the name does not run into the price`).toBe(true);
          expect(read.price.top < read.title.bottom, `${at}: the price beside the name`).toBe(beside);
          expect(read.columns, `${at}: the facts beside the text`).toBe(columns);
        }
      }
    });
  }
});

test.describe("the menu of a phone (cinatra#9078)", () => {
  for (const theme of ["cinatra", "dark"]) {
    for (const pack of ["retro", "neutral"] as const) {
      test.describe(`${theme}, ${pack}`, () => {
        openInPack(test, pack);
        test.beforeEach(async ({ page }) => {
          await page.addInitScript((value) => window.localStorage.setItem("theme", value), theme);
          await page.setViewportSize({ width: 390, height: 844 });
        });

        for (const banner of [0, 24]) {
          test(`stands in front of its dim ground, and each entry takes a tap, with a banner of ${banner}px`, async ({ page }) => {
            await page.goto("/design-fixtures/conformance", { waitUntil: "domcontentloaded" });
            const menu = page.locator('[data-mobile="true"]');
            await expect(async () => {
              if (!(await menu.isVisible())) await page.keyboard.press("Control+b");
              await expect(menu).toBeVisible({ timeout: 1_500 });
            }).toPass({ timeout: 20_000 });
            // The banner of an administrator who acts as another person lowers the header by this value.
            await page.evaluate((height) => document.documentElement.style.setProperty("--banner-height", `${height}px`), banner);

            const top = (selector: string) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().top);
            await expect(async () => {
              expect(await top('[data-mobile="true"]')).toBeCloseTo(await top('[data-slot="sheet-overlay"]'), 0);
              expect(await top('[data-mobile="true"]')).toBeCloseTo(64 + banner, 0);
              // The panel slides in from the left: read it at rest.
              expect(await menu.evaluate((el) => el.getBoundingClientRect().left)).toBeCloseTo(0, 0);
            }).toPass({ timeout: 5_000 });

            // Radix takes the pointer from the page under the panel, and the header
            // stands above both: give the header its pointer back, so that an entry
            // behind it is found too.
            await page.getByTestId("app-shell-topbar").evaluate((el) => (el.style.pointerEvents = "auto"));
            // The badge of the development server is not the product.
            await page.addStyleTag({ content: "nextjs-portal { display: none }" });
            for (const name of ["Chat", "Assistants", "Agents", "Personal", "Projects", "Teams", "Organizations", "Workspace", "Artifacts", "Skills", "Connectors"]) {
              await expect(menu.getByRole("link", { name, exact: true }), `the entry ${name}`).toBeVisible();
            }
            const covered = await menu.evaluate((el) =>
              [...el.querySelectorAll<HTMLElement>("a, button")]
                // The stock close button and rail are not drawn on a phone (display: none).
                .filter((entry) => entry.checkVisibility())
                .filter((entry) => {
                  entry.scrollIntoView({ block: "nearest" });
                  const box = entry.getBoundingClientRect();
                  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
                  return !entry.contains(hit);
                })
                .map((entry) => entry.textContent || entry.getAttribute("aria-label")),
            );
            expect(covered, "entries that a tap does not reach").toEqual([]);

            await menu.getByRole("link", { name: "Connectors", exact: true }).click({ timeout: 5_000 });
            // Nobody is signed in here, so the page may be the sign-in page that leads on to it.
            await expect
              .poll(() => new URL(page.url()).searchParams.get("next") ?? new URL(page.url()).pathname, { message: "the entry leads to its page", timeout: 60_000 })
              .toBe("/connectors");
          });
        }
      });
    }
  }
});
