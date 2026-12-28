/**
 * THE ANSWER BELONGS TO THE SERVER, ON A RUNNING APPLICATION (cinatra#7964).
 *
 * The page, the chat route, the log of the answer and the database are the real ones.
 * Only the model is a stand-in: it writes one step each second, so there is time to
 * leave the page. Everything that needs no browser has its proof in
 * `pnpm test:server-owned-answer`.
 */
import { expect, test, type Page } from "@playwright/test";

import { CHAT_PROMPT, CONVERSATION_LIST, HELD_TURN_MESSAGE } from "./constants";
import { countRuns, readAnswers } from "./probes";

/** Enough seconds for a slow machine to load the page again in the middle. */
const STEPS = 90;
const WHOLE_ANSWER_MS = (STEPS + 60) * 1_000;
/** The first question can wait for the compiler, as in `held-turn.spec.ts`. */
const FIRST_ANSWER_MS = Number(process.env.E2E_CHAT_HITL_FIRST_TURN_MS ?? 900_000);
const PAGE_MS = 180_000;

const upTo = (last: number): number[] => Array.from({ length: last }, (_, at) => at + 1);

/** The numbers of the steps that the page shows, in their order. */
async function steps(page: Page): Promise<number[]> {
  const text = await page.locator(CONVERSATION_LIST).innerText().catch(() => "");
  return [...text.matchAll(/Step (\d+) of \d+\./g)].map(([, step]) => Number(step));
}

async function send(page: Page, text: string): Promise<string> {
  const prompt = page.locator(CHAT_PROMPT);
  await expect(prompt).toBeEditable({ timeout: PAGE_MS });
  await prompt.click();
  await page.keyboard.insertText(text);
  const asked = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/assistants/chat",
    { timeout: PAGE_MS },
  );
  await prompt.press("Enter");
  return ((await asked).postDataJSON() as { threadId: string }).threadId;
}

/** Ask in a new conversation, wait until the answer has begun, and load the page
 *  again. The answer is shown from its first word, and goes on growing. */
async function askAndReload(page: Page, text: string): Promise<{ threadId: string; shown: number }> {
  await page.goto("/chat", { waitUntil: "domcontentloaded", timeout: PAGE_MS });
  const threadId = await send(page, text);
  await expect.poll(async () => (await steps(page)).length, { timeout: FIRST_ANSWER_MS }).toBeGreaterThan(1);

  await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
  let first: number[] = [];
  await expect.poll(async () => (first = await steps(page)).length, { timeout: PAGE_MS }).toBeGreaterThan(0);
  let later: number[] = [];
  await expect.poll(async () => (later = await steps(page)).length, { timeout: 30_000 }).toBeGreaterThan(first.length);
  expect(later, "the page shows the answer from its beginning, each step once").toEqual(upTo(later.length));
  expect(later.length, "the answer was still being written").toBeLessThan(STEPS);
  return { threadId, shown: later.length };
}

test("an answer goes on while its page is loaded again and closed, and is whole when it opens again", async ({ page, context }) => {
  const { threadId } = await askAndReload(page, `Answer slowly in ${STEPS} steps.`);
  const address = page.url();

  await page.close();
  expect(await readAnswers(threadId), "nobody reads the answer, and it goes on").toEqual(["running"]);
  await expect.poll(() => readAnswers(threadId), { timeout: WHOLE_ANSWER_MS }).toEqual(["completed: done"]);

  const opened = await context.newPage();
  await opened.goto(address, { waitUntil: "domcontentloaded", timeout: PAGE_MS });
  await expect.poll(() => steps(opened), { timeout: PAGE_MS }).toEqual(upTo(STEPS));
});

test("Stop ends an answer at the server after a reload: its text stays, no agent starts, and the next question is answered", async ({ page }) => {
  const runsBefore = await countRuns();
  // The assistant would start the agent after its last step.
  const { threadId, shown } = await askAndReload(page, `Answer slowly in ${STEPS} steps. Then ${HELD_TURN_MESSAGE}`);
  const lastStep = Date.now() + (STEPS - shown) * 1_000;

  // The overlay of the development server lies over the page and takes the click.
  await page.evaluate(() => document.querySelectorAll("nextjs-portal").forEach((overlay) => overlay.remove()));
  await page.getByRole("button", { name: /^Stop/ }).click();
  await expect.poll(() => readAnswers(threadId), { timeout: 30_000 }).toEqual(["completed: stopped"]);

  // That nothing happens can only be waited for: past the moment of the agent.
  await page.waitForTimeout(Math.max(0, lastStep - Date.now()) + 15_000);
  expect(await countRuns(), "no agent was started after Stop").toBe(runsBefore);
  await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
  let kept: number[] = [];
  await expect.poll(async () => (kept = await steps(page)).length, { timeout: PAGE_MS }).toBeGreaterThanOrEqual(shown);
  expect(kept, "the text until Stop is there").toEqual(upTo(kept.length));
  expect(kept.length, "and not more").toBeLessThan(STEPS);

  await send(page, "Answer slowly in 2 steps.");
  await expect.poll(() => steps(page), { timeout: PAGE_MS }).toEqual([...kept, 1, 2]);
  await expect.poll(() => readAnswers(threadId), { timeout: 30_000 }).toEqual(["completed: stopped", "completed: done"]);
});
