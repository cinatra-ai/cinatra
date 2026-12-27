/**
 * A schedule stated in the chat (cinatra#7454): the form shows what the person
 * said, the schedule step opens on the stated time, and only Confirm arms it.
 *
 * Opt-in, like trigger-step-after-approval.spec.ts: it needs a started
 * application whose assistant starts the agent for E2E_STATED_SCHEDULE_MESSAGE.
 */
import { expect, test } from "@playwright/test";

const MESSAGE = process.env.E2E_STATED_SCHEDULE_MESSAGE;
const FILL = JSON.parse(process.env.E2E_STATED_SCHEDULE_FILL ?? "{}") as Record<string, string>;
const ORIGIN = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const THREAD = process.env.E2E_STATED_SCHEDULE_THREAD;
const NAME = process.env.E2E_STATED_SCHEDULE_NAME ?? "stated";
const FORM = "[data-conformance-id=agent-hitl-screen-card]";
const SCHEDULE = "[data-conformance-id=schedule-proposal-card]";

test.describe("a schedule stated in the chat :: cinatra#7454", () => {
  test.skip(!MESSAGE, "opt-in: set E2E_STATED_SCHEDULE_MESSAGE on a started application");

  test("the form, the schedule step, then Confirm", async ({ page }, info) => {
    test.setTimeout(600_000);
    const signIn = await page.request.post("/api/auth/sign-in/email", {
      data: {
        email: process.env.E2E_AGENTS_RUN_USER_EMAIL,
        password: process.env.E2E_AGENTS_RUN_USER_PASSWORD,
      },
      headers: { Origin: ORIGIN },
    });
    expect(signIn.ok()).toBe(true);

    const picture = async (step: string) => {
      await page.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
        document.querySelectorAll("nextjs-portal").forEach((node) => node.remove());
      });
      await page.waitForTimeout(1_500);
      await page.screenshot({ path: info.outputPath(`${NAME}-${step}.png`) });
    };

    page.on("response", async (r) => {
      if (r.request().method() === "POST" && r.url().includes("/chat/")) {
        console.log("ACTION", r.status(), (await r.text().catch(() => "")).slice(0, 700));
      }
    });
    page.on("console", (m) => m.type() === "error" && console.log("BROWSER", m.text().slice(0, 400)));
    await page.goto(THREAD ?? "/chat", { waitUntil: "domcontentloaded", timeout: 180_000 });
    const prompt = page.getByRole("textbox", { name: "Send message" });
    await prompt.waitFor({ timeout: 180_000 });
    await page.waitForTimeout(5_000);
    if (!THREAD) {
      await prompt.click();
      await page.keyboard.insertText(MESSAGE!);
      await prompt.press("Enter");
    }

    const form = page.locator(FORM).last();
    try {
      await form.getByRole("button", { name: /^(Continue|Save & start run)$/ }).waitFor({ timeout: 180_000 });
    } finally {
      await picture("1-form");
      console.log("FORM", await page.locator("main").last().innerText());
    }
    for (const [label, value] of Object.entries(FILL)) await form.getByLabel(label).fill(value);
    for (const box of await form.locator("input, textarea").all()) {
      const size = await box.boundingBox();
      console.log("FIELD", await box.inputValue(), Math.round(size?.width ?? 0));
    }
    if (Object.keys(FILL).length > 0) await picture("2-form-complete");
    await form.getByRole("button", { name: /^(Continue|Save & start run)$/ }).click();

    const schedule = page.locator(SCHEDULE).last();
    try {
      await schedule.getByRole("button", { name: /confirm/i }).waitFor({ timeout: 180_000 });
    } finally {
      await picture("3-schedule");
      console.log("SCHEDULE", await page.locator("main").last().innerText());
    }
    await schedule.getByRole("button", { name: /confirm/i }).click();
    await page.waitForTimeout(8_000);
    await picture("4-confirmed");
    console.log("CONFIRMED", await page.locator("main").last().innerText());
  });
});
