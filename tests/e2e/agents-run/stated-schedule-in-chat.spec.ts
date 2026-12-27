/**
 * A run started in the chat (cinatra#7454): the form shows what the person
 * said, the schedule step opens on the stated time, and only Confirm arms it.
 * When the message gives every input, the form comes once, filled in.
 *
 * Opt-in, like trigger-step-after-approval.spec.ts: it needs a started
 * application whose assistant starts the agent for the message.
 *
 *   E2E_STATED_SCHEDULE_MESSAGE  what the person writes
 *   E2E_STATED_SCHEDULE_ASK      JSON, [message, answer]: a first message that the
 *                                assistant answers with a question, before the message
 *   E2E_STATED_SCHEDULE_PREAMBLE optional assistant sentence before dispatch
 *   E2E_STATED_SCHEDULE_GIVEN    JSON, label to value: fields the form shows filled
 *   E2E_STATED_SCHEDULE_FILL     JSON, label to value: fields the test fills
 *                                (none: the message gives every input)
 *   E2E_STATED_SCHEDULE_OPTION   "recurring" (Monday at 9:00) or "immediate"
 */
import { expect, test, type Locator } from "@playwright/test";

const MESSAGE = process.env.E2E_STATED_SCHEDULE_MESSAGE;
const ASK = JSON.parse(process.env.E2E_STATED_SCHEDULE_ASK ?? "null") as [string, string] | null;
const PREAMBLE = process.env.E2E_STATED_SCHEDULE_PREAMBLE;
const fields = (raw: string | undefined) => Object.entries(JSON.parse(raw ?? "{}") as Record<string, string>);
const GIVEN = fields(process.env.E2E_STATED_SCHEDULE_GIVEN);
const FILL = fields(process.env.E2E_STATED_SCHEDULE_FILL);
const OPTION = process.env.E2E_STATED_SCHEDULE_OPTION ?? "recurring";
const NAME = process.env.E2E_STATED_SCHEDULE_NAME ?? "stated";
const ORIGIN = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const FORM = "[data-conformance-id=agent-hitl-screen-card]";
const SCHEDULE = "[data-conformance-id=schedule-proposal-card]";
const INSET_WIDTH = 576;
const STEP = { timeout: 180_000 };

test.describe("a run started in the chat :: cinatra#7454", () => {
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

    const picture = async (step: string, target: Locator) => {
      await page.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
        document.querySelectorAll("nextjs-portal").forEach((node) => node.remove());
      });
      await expect(page.getByText("Loading agent run…")).toHaveCount(0, STEP);
      await target.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(1_000);
      await page.screenshot({ path: info.outputPath(`${NAME}-${step}.png`) });
    };

    await page.goto("/chat", { waitUntil: "domcontentloaded", ...STEP });
    const prompt = page.getByRole("textbox", { name: "Send message" });
    await prompt.waitFor(STEP);
    const say = async (message: string) => {
      // The composer drops text that arrives before it is hydrated.
      await expect(async () => {
        await prompt.click();
        await prompt.press("ControlOrMeta+a");
        await page.keyboard.insertText(message);
        await expect(prompt).toContainText(message, { timeout: 2_000 });
      }).toPass(STEP);
      await prompt.press("Enter");
    };
    if (ASK) {
      await say(ASK[0]);
      const question = page.locator("[data-embed-content]").filter({ hasText: ASK[1] });
      await expect(question).toBeVisible(STEP);
      await expect(page.locator("[data-agent-run-slot]")).toHaveCount(0);
      await picture("0-question", question);
    }
    await say(MESSAGE!);

    const form = page.locator(FORM);
    const schedule = page.locator(SCHEDULE);
    const confirm = schedule.getByRole("button", { name: "Confirm", exact: true });

    const next = form.getByRole("button", { name: "Continue", exact: true });
    await expect(next).toBeVisible(STEP);
    const slot = page.locator("[data-agent-run-slot]").filter({ has: form });
    const runId = await slot.getAttribute("data-agent-run-slot");
    expect(runId).toBeTruthy();
    const run = await page.request.get(`/api/agents/runs/${encodeURIComponent(runId!)}`);
    expect(run.ok()).toBe(true);
    const { agentName } = await run.json();
    expect(agentName).toMatch(/\S/);
    await expect(page.getByText(`${agentName.trim()} needs your input.`, { exact: true })).toBeVisible(STEP);
    await expect(schedule).toHaveCount(0);
    for (const [label, value] of GIVEN) {
      await expect(form.getByLabel(label)).toHaveValue(value);
    }
    for (const [label] of FILL) await expect(form.getByLabel(label)).toHaveValue("");
    for (const [label] of [...GIVEN, ...FILL]) {
      const box = await form.getByLabel(label).boundingBox();
      expect(box!.width).toBeLessThanOrEqual(INSET_WIDTH);
    }
    await picture("1-form", form);
    for (const [label, value] of FILL) {
      await form.getByLabel(label).fill(value, { timeout: 30_000 });
    }
    if (FILL.length > 0) await picture("2-form-complete", form);
    await next.click();

    await expect(confirm).toBeEnabled(STEP);
    await expect(form).toHaveCount(0);
    const chosen = schedule.locator("[data-schedule-option][data-chosen=true]");
    await expect(chosen).toHaveCount(1);
    await expect(chosen).toHaveAttribute("data-schedule-option", OPTION);
    if (OPTION === "recurring") {
      const pressed = schedule.locator("[data-field=recurring-weekday][aria-pressed=true]");
      await expect(pressed).toHaveCount(1);
      await expect(pressed).toHaveAttribute("data-weekday", "1");
      await expect(schedule.locator("[data-field=recurring-hour]")).toHaveText(/^0?9/);
      await expect(schedule.locator("[data-field=recurring-minute]")).toHaveText(/^0?0/);
    }
    await expect(schedule).toHaveAttribute("data-schedule-reading", "first-shown");
    await expect(page.getByText("Check the schedule on the card below, then confirm it.", { exact: true })).toBeVisible(STEP);
    await picture("3-schedule", schedule);

    await confirm.click();
    await expect(schedule).not.toHaveAttribute("data-schedule-reading", "first-shown", STEP);
    await expect(confirm).toHaveCount(0);
    const line = OPTION === "immediate"
      ? /^(The run started|The schedule is confirmed)\.$/
      : /^The schedule is confirmed\.$/;
    await expect(page.getByText(line)).toBeVisible(STEP);
    if (PREAMBLE) {
      await expect(page.locator("[data-embed-content] p").filter({ hasText: PREAMBLE })).toBeVisible(STEP);
    }
    await expect(page.getByText(/waiting for its schedule|Check the schedule on the card below/)).toHaveCount(0);
    await picture("4-confirmed", schedule);
  });
});
