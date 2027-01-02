/**
 * THE TWO CONTENT AGENTS ON A RUNNING INSTANCE (cinatra#7458): what a person
 * allows on the publish card is saved on the site, and what a person refuses is
 * not.
 *
 * IT IS OPT-IN, and CI never runs it. It needs a standing instance with a working
 * model provider and a connected test site, so it skips itself unless every
 * parameter is given:
 *
 *   E2E_PUBLISH_CARD_RUNS_BASE_URL=http://localhost:3000   the instance
 *   E2E_PUBLISH_CARD_RUNS_SITE_KIND=wordpress              or drupal
 *   E2E_PUBLISH_CARD_RUNS_SITE_URL=http://localhost:8080   the test site
 *   E2E_PUBLISH_CARD_RUNS_PROVIDER=1                       the instance has a working model provider
 *   E2E_PUBLISH_CARD_RUNS_SITE_CONTAINER=...               optional: the site's container
 *   pnpm exec playwright test -c tests/e2e/config/publish-card-runs.config.ts
 *
 * AN INSTANCE WITH NO ACCOUNT ONLY. It signs up the instance's first account, which the application makes its
 * administrator and the owner of its organization; both cases of a run use that account. It refuses an instance that
 * is not on a loopback address. It reads no account, password, key, database or environment file of the instance.
 *
 * The WordPress agent changes a published post, the Drupal agent a draft node. A change to a published Drupal page
 * is not covered here.
 */
import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { expect, test, type Page } from "@playwright/test";

import { driveHitlScreen, startAgentRun, waitForRunCompletion } from "../agents-run/hitl-actions";
import { runRightAfterSetup } from "../extensions-upload/agent-run-steps";
import type { AgentFixture } from "../agents-run/fixtures";
import { testSite, type SiteKind } from "./test-site";

const BASE_URL = process.env.E2E_PUBLISH_CARD_RUNS_BASE_URL ?? "";
const SITE_KIND = process.env.E2E_PUBLISH_CARD_RUNS_SITE_KIND ?? "";
const SITE_URL = process.env.E2E_PUBLISH_CARD_RUNS_SITE_URL ?? "";
const CONTAINER = process.env.E2E_PUBLISH_CARD_RUNS_SITE_CONTAINER;
// One account for the whole run: the config draws it once, so that a restarted worker signs in to it again. The
// password is drawn on its own, so that the address does not give it away.
const ACCOUNT = process.env.E2E_PUBLISH_CARD_RUNS_ACCOUNT ?? randomUUID();
const PASSWORD = process.env.E2E_PUBLISH_CARD_RUNS_PASSWORD ?? `Pc-${randomUUID()}`;
// Stated by the caller: the application answers for its whole setup, not for the model provider alone.
const HAS_PROVIDER = process.env.E2E_PUBLISH_CARD_RUNS_PROVIDER === "1";

const READY = BASE_URL !== "" && SITE_URL !== "" && HAS_PROVIDER && (SITE_KIND === "wordpress" || SITE_KIND === "drupal");

const NOT_GIVEN =
  "opt-in: set E2E_PUBLISH_CARD_RUNS_BASE_URL, E2E_PUBLISH_CARD_RUNS_SITE_KIND (wordpress or drupal), " +
  "E2E_PUBLISH_CARD_RUNS_SITE_URL and, for an instance with a working model provider, E2E_PUBLISH_CARD_RUNS_PROVIDER=1";
if (!READY) console.log(`[publish-card-runs] skipped: ${NOT_GIVEN}`);

test.skip(!READY, NOT_GIVEN);

/** Whether the address stands on this machine: the name, the IPv6 loopback or the IPv4 loopback block. */
const isLoopback = (url: string) => {
  const host = new URL(url).hostname;
  return host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
};

/**
 * Sign in as the instance's first account, and sign it up where it does not stand yet. The application makes the first
 * account, and no later one, its administrator and the owner of the organization that holds the installed agents.
 */
async function signInAsFirstAccount(page: Page): Promise<void> {
  const headers = { Origin: new URL(BASE_URL).origin };
  const email = `publish-card-runs-${ACCOUNT}@local.test`;
  const password = PASSWORD;
  const needsEmpty = "this spec needs an instance with no account";
  // The second case finds the account of the first one: its sign-up is refused and its sign-in succeeds.
  const signUp = await page.request.post("/api/auth/sign-up/email", {
    data: { email, password, name: "Publish card runs" },
    headers,
    timeout: 240_000,
  });
  const signIn = await page.request.post("/api/auth/sign-in/email", { data: { email, password }, headers, timeout: 240_000 });
  expect(signIn.ok(), `${needsEmpty}: sign-up answered HTTP ${signUp.status()}, sign-in HTTP ${signIn.status()}`).toBe(true);
  // The application gives the first account its rights when that account opens a page.
  await page.goto("/", { timeout: 240_000 });
  const session = (await (await page.request.get("/api/auth/get-session", { headers })).json()) as {
    user?: { role?: string | null };
  };
  expect(String(session.user?.role ?? "").split(","), `${needsEmpty}: this one is not its administrator`).toContain("admin");
  const list = await page.request.get("/api/auth/organization/list", { headers });
  expect(list.ok(), `the organizations could not be read (HTTP ${list.status()})`).toBe(true);
  const organizations = (await list.json()) as Array<{ id: string }>;
  expect(organizations, "the first account has no single organization").toHaveLength(1);
  const active = await page.request.post("/api/auth/organization/set-active", { data: { organizationId: organizations[0]!.id }, headers });
  expect(active.ok(), `the organization could not be made active (HTTP ${active.status()})`).toBe(true);
}

const DECISIONS = [
  { name: "an allowed change is saved", action: "approve-publish -> released", saved: true },
  { name: "a refused change is not saved", action: "decline-publish -> declined", saved: false },
] as const;

for (const decision of DECISIONS) {
  test(`publish card runs :: ${SITE_KIND || "no site"} :: ${decision.name}`, async ({ page, browser }) => {
    expect(isLoopback(BASE_URL), "this spec signs up an administrator: it runs only against an instance on a loopback address").toBe(true);
    const site = testSite(SITE_KIND as SiteKind, CONTAINER);
    const agentPackage = `@cinatra-ai/${site.agentSlug}`;

    await signInAsFirstAccount(page);
    // Until the setup is complete, the product routes lead to /setup: that is a fault of the instance, not a skip.
    const gate = (await (await page.request.get("/api/app/route-guard-status", { timeout: 240_000 })).json()) as {
      setupGate?: string;
    };
    expect(gate.setupGate, "the setup of the instance is not complete").toBe("complete");

    const marker = randomUUID().slice(0, 8);
    const before = { title: `Card run ${marker}`, body: "A made-up entry about spring gardening.", published: site.startsPublished };
    const after = `Card run ${marker} changed`;
    const entryId = site.create(before.title, before.body, before.published);
    const instanceId = site.instanceId();
    expect(instanceId, "the test site is not connected to the instance").not.toBe("");

    const fixture: AgentFixture = {
      packageName: agentPackage,
      vendor: "cinatra-ai",
      slug: site.agentSlug,
      classification: "LIVE-RUNNABLE",
      startInputs: {},
      hitlScreens: [],
      expectedTerminalStatus: "completed",
    };
    const runId = await startAgentRun(page, fixture);
    const runPath = new URL(page.url()).pathname;
    // An agent that a skill matches asks first which skills the run applies (the Skills step); the inputs follow it.
    const firstInput = page.locator('[id="field-instanceId"]');
    await expect(firstInput.or(page.locator("[data-skills-step-checkbox]")).first()).toBeVisible({ timeout: 240_000 });
    if (!(await firstInput.isVisible())) await page.getByRole("button", { name: "Continue", exact: true }).click();
    // The run asks for its three required inputs one after the other, in this order.
    const inputs: Array<[string, string]> = [
      ["instanceId", instanceId],
      [site.entryField, entryId],
      ["instructions", `Set the title to exactly "${after}". Change nothing else.`],
    ];
    for (const [field, value] of inputs) {
      await expect(page.locator(`[id="field-${field}"]`)).toBeVisible({ timeout: 240_000 });
      await driveHitlScreen(page, {
        kind: "custom-renderer",
        xRenderer: "@cinatra-ai/agent-builder:schema-field-fallback",
        action: { [field]: value },
      });
    }

    // A run started this way then asks when it should run.
    await runRightAfterSetup(page, runId, runPath);

    // First the review of the composed page, then the publish card in front of the write.
    const reviewed = page.locator('[data-action="continue-review -> resolved"]');
    await expect(reviewed).toBeEnabled({ timeout: 600_000 });
    await reviewed.click();
    const card = page.locator('[data-lifecycle-card="publish_decision"]');
    await expect(card).toBeVisible({ timeout: 300_000 });
    // The card draws its controls after it has read the decision, and Allow stays disabled until its items are shown.
    await expect(card.locator('[data-action="approve-publish -> released"]')).toBeEnabled({ timeout: 300_000 });
    // The card shows the reviewed page with the asked title, so that what is allowed or refused is this change. The header of
    // the item stands in the same frame and can carry the title too, so only the drawn page counts.
    await expect(card.frameLocator('iframe[title="Review target"]').first().locator("[data-review-representation-slot]").getByText(after, { exact: true }).first()).toBeVisible();
    // The site is unchanged while the card waits for its answer.
    expect(site.read(entryId)).toEqual(before);
    await card.locator(`[data-action="${decision.action}"]`).click();

    const status = await waitForRunCompletion(page.request, runId, { timeoutMs: 600_000 });
    const entry = site.read(entryId);
    if (decision.saved) {
      expect(status).toBe("completed");
      expect(entry.title).toBe(after);
      expect(entry.body).toBe(before.body);
      // The post or node keeps its status: a published one stays published, a draft stays a draft.
      expect(entry.published).toBe(before.published);
    } else {
      // "Do not allow" stops the run.
      expect(status).toBe("stopped");
      expect(entry).toEqual(before);
    }
    // What a visitor of the site gets, without any sign-in: a published entry under its heading, and no draft.
    const visitor = await browser.newPage();
    // The path stands below the site's address, which may have a path of its own.
    const visit = (id: string) => visitor.goto(new URL(site.publicPath(id), `${SITE_URL.replace(/\/+$/, "")}/`).toString());
    try {
      if (before.published) {
        expect((await visit(entryId))?.status()).toBe(200);
        // The visitor stands on the post's own page and not on a list that shows it: WordPress says so on the body.
        await expect(visitor.locator(`body.single-post.postid-${Number(entryId)}`)).toHaveCount(1);
        // The heading of a WordPress post in a block theme and in a classic theme: a hidden element has no role, and
        // the inner text leaves out what a hidden part of it says.
        const heading = visitor.locator(".wp-block-post-title, .entry-title").and(visitor.getByRole("heading")).first();
        await expect(heading).toBeVisible();
        await expect(heading).toHaveText(decision.saved ? after : before.title, { useInnerText: true });
      } else {
        // A published node made for this check shows that the address reaches this site: a wrong address would
        // refuse or not find the draft too.
        const control = `Control ${marker}`;
        expect((await visit(site.create(control, before.body, true)))?.status()).toBe(200);
        await expect(visitor.getByRole("heading", { name: control })).toBeVisible();
        expect((await visit(entryId))?.status()).toBe(403);
      }
    } finally {
      await visitor.close();
    }
  });
}
