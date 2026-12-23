/**
 * The operator theme is in the SERVER response, before first paint (cinatra#4730).
 *
 * The root layout reads the stored operator theme on every request and writes
 * it as one inline <style> in <head> (src/app/layout.tsx,
 * src/lib/theme/render-operator-theme.ts). The unit tests prove the renderer
 * and the admin route each on their own. This spec proves the chain on the
 * booted application:
 *
 *   1. A fresh default pack: the admin record is the empty set on the neutral
 *      pack, and the raw HTML carries no operator style element.
 *   2. An admin saves one valid override through the real admin API
 *      (PUT /api/admin/appearance).
 *   3. A plain HTTP request, with no browser and no script, receives the style
 *      element with the operator id inside <head>, and its text is exactly what
 *      the renderer makes from the saved set.
 *   4. The first frame: a browser with JavaScript disabled opens the page, and
 *      the root already computes the override value. No client code ran, so
 *      the value can only come from the server response.
 *   5. The admin removes the override, and the raw HTML is the default again.
 *
 * The visitor carries no cookie: the page then runs the instance's stored pack,
 * which is the pack of the saved set. (The suite's other pages open in the
 * retro pack through a cookie, design.config.ts. The override here is written
 * under the neutral pack's selector, so it cannot change a retro page.)
 *
 * The admin account follows the platform-admin sign-in of the other suites
 * (tests/e2e/render-smoke/auth.setup.ts, tests/e2e/marketplace-install/auth.setup.ts):
 * open registration, sign up, promote in the database BEFORE the sign-in that
 * mints the session, sign in. This spec then closes registration again, which
 * is the posture of a fresh instance.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { expect, test, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";

import { closeRegistrationForFixtures, openRegistrationForFixtures } from "../open-registration";
import { DEFAULT_THEME_PACK } from "../../../src/lib/mode";
import { emptyOperatorTheme, type OperatorThemeSet } from "../../../src/lib/theme/operator-theme";
import { OPERATOR_THEME_STYLE_ID, renderOperatorThemeCss } from "../../../src/lib/theme/render-operator-theme";

const PAGE_PATH = "/design-fixtures";
const APPEARANCE_PATH = "/api/admin/appearance";

/** The override: the action colour in light mode, a value the validator admits
 *  on the neutral pack (the admin route test stores the same value). */
const TOKEN = "--primary";
const VALUE = "#2559c9";
const VALUE_RGB = "rgb(37, 89, 201)";

/** No cookie: the page runs the instance's stored pack, not the suite's retro cookie. */
const NO_COOKIES = { cookies: [], origins: [] };

function readEnvLocal(): Record<string, string> {
  try {
    const raw = readFileSync(resolve(process.cwd(), ".env.local"), "utf-8");
    const out: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    }
    return out;
  } catch {
    return {};
  }
}

const ENV_LOCAL = readEnvLocal();
const EMAIL = process.env.E2E_OPERATOR_THEME_USER_EMAIL ?? "operator-theme-admin@local.test";
const PASSWORD = process.env.E2E_OPERATOR_THEME_USER_PASSWORD ?? "OperatorThemeAdmin!2026";
const DATABASE_URL =
  process.env.SUPABASE_DB_URL ?? ENV_LOCAL.SUPABASE_DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:5434/postgres";

async function userIdByEmail(c: Client, email: string): Promise<string | null> {
  const r = await c.query<{ id: string }>(`SELECT id FROM public."user" WHERE email = $1 LIMIT 1`, [email]);
  return r.rowCount && r.rowCount > 0 ? r.rows[0]!.id : null;
}

/** Append "admin" to the Better Auth role string, as the other suites do. */
async function promoteToPlatformAdmin(c: Client, userId: string): Promise<void> {
  await c.query(
    `UPDATE public."user"
        SET role = CASE
          WHEN role IS NULL OR btrim(role) = '' THEN 'admin'
          WHEN ('admin' = ANY (string_to_array(role, ','))
            OR 'admin' = ANY (regexp_split_to_array(role, '\\s*,\\s*'))) THEN role
          ELSE role || ',admin'
        END
      WHERE id = $1`,
    [userId],
  );
}

async function ensureMemberOrg(c: Client, userId: string): Promise<string> {
  const existing = await c.query<{ organizationId: string }>(
    `SELECT "organizationId" FROM public."member" WHERE "userId" = $1 LIMIT 1`,
    [userId],
  );
  if (existing.rowCount && existing.rowCount > 0) return existing.rows[0]!.organizationId;
  const orgId = `operator-theme-org-${Date.now().toString(36)}`;
  await c.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
    [orgId, "Operator Theme E2E Org", orgId],
  );
  await c.query(
    `INSERT INTO public."member" (id, "userId", "organizationId", role, "createdAt") VALUES ($1, $2, $3, 'owner', now()) ON CONFLICT (id) DO NOTHING`,
    [`operator-theme-member-${Date.now().toString(36)}`, userId, orgId],
  );
  return orgId;
}

/** A request context that carries a platform-admin session. */
async function platformAdminRequest(playwright: PlaywrightWorkerArgs["playwright"], baseURL: string): Promise<APIRequestContext> {
  const admin = await playwright.request.newContext({
    baseURL,
    storageState: NO_COOKIES,
    // Better Auth and the admin origin guard both read the Origin header.
    extraHTTPHeaders: { Origin: new URL(baseURL).origin },
  });

  await openRegistrationForFixtures({ databaseUrl: DATABASE_URL });
  const signUp = await admin.post("/api/auth/sign-up/email", {
    data: { email: EMAIL, password: PASSWORD, name: "Operator Theme Admin" },
    failOnStatusCode: false,
  });
  expect([200, 400, 422], "the sign-up is new (200) or the account exists (400, 422)").toContain(signUp.status());

  const c = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5_000 });
  await c.connect();
  let orgId: string;
  try {
    const userId = await userIdByEmail(c, EMAIL);
    if (!userId) throw new Error(`operator-theme admin not found: ${EMAIL}`);
    await promoteToPlatformAdmin(c, userId);
    orgId = await ensureMemberOrg(c, userId);
  } finally {
    await c.end();
  }
  await closeRegistrationForFixtures({ databaseUrl: DATABASE_URL });

  const signIn = await admin.post("/api/auth/sign-in/email", { data: { email: EMAIL, password: PASSWORD } });
  expect(signIn.ok(), "the admin signs in").toBeTruthy();
  await admin.post("/api/auth/organization/set-active", {
    data: { organizationId: orgId },
    failOnStatusCode: false,
  });
  return admin;
}

/** The text of every operator style element in a raw HTML document, in order. */
function operatorStyles(html: string): string[] {
  const pattern = new RegExp(`<style\\b[^>]*\\bid="${OPERATOR_THEME_STYLE_ID}"[^>]*>([\\s\\S]*?)</style>`, "g");
  return [...html.matchAll(pattern)].map((match) => match[1]!);
}

/** The pack the server wrote on the root element of a raw HTML document. */
function rootPack(html: string): string | null {
  return /<html\b[^>]*\bdata-theme="([^"]*)"/.exec(html)?.[1] ?? null;
}

async function rawPage(visitor: APIRequestContext): Promise<string> {
  const response = await visitor.get(PAGE_PATH, { maxRedirects: 0 });
  expect(response.status(), `${PAGE_PATH} answers the visitor directly`).toBe(200);
  return response.text();
}

async function resetAppearance(admin: APIRequestContext): Promise<void> {
  const reset = await admin.delete(APPEARANCE_PATH);
  expect(reset.status(), "the admin resets the instance appearance").toBe(200);
}

test.describe("operator theme: inline in the server response before first paint (cinatra#4730)", () => {
  // Two registration writes each wait out the 10 s settings cache, and the
  // reads after a write poll for the same cache.
  test.describe.configure({ timeout: 180_000 });

  test("the raw HTML and the first frame carry the saved override; the default pack carries none", async ({
    playwright,
    browser,
    baseURL,
  }) => {
    expect(baseURL, "the suite names its base URL").toBeTruthy();
    const admin = await platformAdminRequest(playwright, baseURL!);
    const visitor = await playwright.request.newContext({ baseURL, storageState: NO_COOKIES });

    try {
      await test.step("a fresh default pack: the empty set, and no operator style in the raw HTML", async () => {
        await resetAppearance(admin);
        const record = await admin.get(APPEARANCE_PATH);
        expect(record.status(), "the admin reads the record").toBe(200);
        expect((await record.json()).set).toEqual(emptyOperatorTheme());

        await expect
          .poll(async () => operatorStyles(await rawPage(visitor)), { timeout: 15_000 })
          .toEqual([]);
        expect(rootPack(await rawPage(visitor)), "the root runs the default pack").toBe(DEFAULT_THEME_PACK);
      });

      let saved: OperatorThemeSet;
      await test.step("the admin saves one override through the real admin API", async () => {
        const response = await admin.put(APPEARANCE_PATH, {
          data: { set: { overrides: { light: { [TOKEN]: VALUE } } } },
        });
        expect(response.status(), "the validator admits the override").toBe(200);
        saved = (await response.json()).set as OperatorThemeSet;
        expect(saved.pack, "the set runs the default pack").toBe(DEFAULT_THEME_PACK);
        expect(saved.overrides.light[TOKEN]).toBe(VALUE);
      });

      await test.step("a plain request (no browser, no script) receives the style inline in <head>", async () => {
        const expected = renderOperatorThemeCss(saved!);
        expect(expected, "the renderer makes CSS from the saved set").not.toBeNull();
        expect(expected).toContain(`${TOKEN}:${VALUE}`);

        await expect
          .poll(async () => operatorStyles(await rawPage(visitor)), { timeout: 15_000 })
          .toEqual([expected]);

        const html = await rawPage(visitor);
        expect(rootPack(html), "the root runs the pack of the saved set").toBe(saved!.pack);
        const headOpen = html.search(/<head\b[^>]*>/);
        const headClose = html.indexOf("</head>");
        const style = html.search(new RegExp(`<style\\b[^>]*\\bid="${OPERATOR_THEME_STYLE_ID}"`));
        const body = html.search(/<body\b/);
        expect(headOpen, "the response has a <head>").toBeGreaterThanOrEqual(0);
        expect(style, "the operator style is after <head> opens").toBeGreaterThan(headOpen);
        expect(style, "the operator style is before </head>").toBeLessThan(headClose);
        expect(style, "the operator style is before <body>").toBeLessThan(body);
      });

      await test.step("the first frame: with JavaScript disabled, the root computes the override", async () => {
        const context = await browser.newContext({
          baseURL,
          storageState: NO_COOKIES,
          javaScriptEnabled: false,
          colorScheme: "light",
        });
        try {
          const page = await context.newPage();
          await page.goto(PAGE_PATH, { waitUntil: "domcontentloaded" });
          const reading = await page.evaluate(
            ({ id, token }) => {
              const root = document.documentElement;
              // A probe resolves the token to the colour the page paints with.
              const probe = document.createElement("span");
              probe.style.color = `var(${token})`;
              document.body.append(probe);
              const painted = getComputedStyle(probe).color;
              probe.remove();
              return {
                pack: root.getAttribute("data-theme"),
                mode: root.getAttribute("data-mode"),
                style: document.getElementById(id) !== null,
                token: getComputedStyle(root).getPropertyValue(token).trim(),
                painted,
              };
            },
            { id: OPERATOR_THEME_STYLE_ID, token: TOKEN },
          );
          expect(reading.style, "the operator style element is in the document").toBe(true);
          expect(reading.pack, "the root runs the pack of the saved set").toBe(saved!.pack);
          expect(reading.mode, "no client script wrote the mode").not.toBe("dark");
          expect(reading.token, `the root computes ${TOKEN} from the server response`).toBe(VALUE);
          expect(reading.painted, `${TOKEN} resolves to the override colour`).toBe(VALUE_RGB);
        } finally {
          await context.close();
        }
      });

      await test.step("the admin removes the override: the raw HTML is the default again", async () => {
        await resetAppearance(admin);
        await expect
          .poll(async () => operatorStyles(await rawPage(visitor)), { timeout: 15_000 })
          .toEqual([]);
      });
    } finally {
      // Cleanup on every road, also when an assertion above failed.
      await admin.delete(APPEARANCE_PATH).catch(() => undefined);
      await visitor.dispose();
      await admin.dispose();
    }
  });
});
