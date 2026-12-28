// What the tests of slow answers share (cinatra#7964, cinatra#7965): the page asks, and the
// scripted provider writes one step each second.
import { expect, type Page } from "@playwright/test";

import { CHAT_PROMPT, CONVERSATION_LIST } from "./constants";

/** Enough seconds for a slow machine to load the page again in the middle. */
export const STEPS = 90;
export const WHOLE_ANSWER_MS = (STEPS + 60) * 1_000;
/** The first question can wait for the compiler, as in `held-turn.spec.ts`. */
export const FIRST_ANSWER_MS = Number(process.env.E2E_CHAT_HITL_FIRST_TURN_MS ?? 900_000);
export const PAGE_MS = 180_000;

export const shownText = (page: Page): Promise<string> => page.locator(CONVERSATION_LIST).innerText().catch(() => "");

/** The numbers of the steps that the page shows, in their order. */
export async function steps(page: Page): Promise<number[]> {
  return [...(await shownText(page)).matchAll(/Step (\d+) of \d+\./g)].map(([, step]) => Number(step));
}

/** `answer`: the message that shows the answer. */
export async function send(page: Page, text: string): Promise<{ threadId: string; answer: string }> {
  const prompt = page.locator(CHAT_PROMPT);
  await expect(prompt).toBeEditable({ timeout: PAGE_MS });
  await prompt.click();
  await page.keyboard.insertText(text);
  const asked = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/assistants/chat",
    { timeout: PAGE_MS },
  );
  await prompt.press("Enter");
  const body = (await asked).postDataJSON() as { threadId: string; answer: { messageId: string } };
  return { threadId: body.threadId, answer: body.answer.messageId };
}
