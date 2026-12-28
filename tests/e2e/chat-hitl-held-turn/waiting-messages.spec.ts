/**
 * MESSAGES WAIT, AND THE SERVER SENDS THEM, ON A RUNNING APPLICATION (cinatra#7965).
 *
 * The page asks a slow question. Three messages then come through the routes, because the
 * page of today has no way to let one wait (#7966). The page is closed, and nobody is there
 * when the answer ends. The page, the routes, the server that looks at what waits and the
 * database are the real ones; only the model is a stand-in. Everything that needs no
 * browser has its proof in `pnpm test:server-owned-answer`.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

import { addAssistant, readAnswers, readLastAuthor, readSavedByPages } from "./probes";
import { FIRST_ANSWER_MS, PAGE_MS, send, shownText, STEPS, WHOLE_ANSWER_MS } from "./slow-answers";

const TEXTS = ["The first one waits.", "The second one waits.", "Answer slowly in 3 steps."];
/** What the page shows of the three and of their one answer. The stand-in repeats the last
 *  question in quotes, which does not count. */
const SHOWN = [...TEXTS, "Step 1 of 3.", "Step 2 of 3.", "Step 3 of 3."];
const parts = (text: string) => text.match(/The (?:first|second) one waits\.|(?<!")Answer slowly in 3 steps\.|Step \d+ of 3\./g) ?? [];

let helper: Awaited<ReturnType<typeof addAssistant>> | null = null;
test.afterEach(async () => {
  await helper?.remove();
  helper = null;
});

for (const second of [false, true]) {
  test(`three messages wait for an answer, and ${second ? "a second assistant" : "Cinatra"} answers them once, with no page open`, async ({ page, context }) => {
    await page.goto("/chat", { waitUntil: "domcontentloaded", timeout: PAGE_MS });
    const session = (await (await context.request.get("/api/auth/get-session")).json()) as { session: { activeOrganizationId: string } };
    if (second) helper = await addAssistant("waiting-helper", session.session.activeOrganizationId);
    const at = (threadId: string) => `/api/assistants/threads/${encodeURIComponent(threadId)}/waiting`;
    // The first request to a route can wait for the compiler, and the answer must not.
    expect((await context.request.get(at("none"), { timeout: PAGE_MS })).status()).toBe(404);

    const { threadId, answer } = await send(page, `Answer slowly in ${STEPS} steps.`);
    await expect.poll(() => readAnswers(threadId), { timeout: FIRST_ANSWER_MS }).toEqual(["running"]);
    const address = page.url();
    const waiting = async (): Promise<string[]> => {
      const { messages } = (await (await context.request.get(at(threadId))).json()) as { messages: { message: { content: string } }[] };
      return messages.map(({ message }) => message.content);
    };
    const ids: string[] = TEXTS.map(() => randomUUID());
    for (const [n, content] of TEXTS.entries()) {
      const added = await context.request.post(at(threadId), {
        data: { message: { id: ids[n], content }, behind: answer, ...(helper ? { assistant: helper.handle } : {}) },
      });
      expect([added.status(), await added.json()]).toEqual([202, { result: "added" }]);
    }
    expect(await waiting()).toEqual(TEXTS);
    expect(await readAnswers(threadId), "the first answer still runs").toEqual(["running"]);

    // The page loads the conversation again. A message that waits is not in it, and so not in its list.
    await page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
    await expect.poll(() => shownText(page), { timeout: PAGE_MS }).toContain("Step 1 of");
    expect(parts(await shownText(page))).toEqual([]);
    const saved = async () => (await readSavedByPages(threadId)).filter((id) => ids.includes(id));
    expect(await saved(), "no page has saved a message that waits").toEqual([]);

    await page.close();
    expect(await readAnswers(threadId), "the page has closed before the first answer ended").toEqual(["running"]);
    await expect.poll(() => readAnswers(threadId), { timeout: WHOLE_ANSWER_MS + PAGE_MS }).toEqual(["completed: done", "completed: done"]);
    expect(await waiting()).toEqual([]);
    if (helper) expect(await readLastAuthor(threadId)).toBe(helper.userId);

    const opened = await context.newPage();
    await opened.goto(address, { waitUntil: "domcontentloaded", timeout: PAGE_MS });
    await expect.poll(async () => parts(await shownText(opened)), { timeout: PAGE_MS }).toEqual(SHOWN);

    // The page goes on and saves its list with the three. Each of them stays in its place, once.
    const save = opened.waitForResponse((response) => {
      const request = response.request();
      if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/assistants/threads") return false;
      const list = request.postDataJSON() as { id: string; messages: { id: string }[] };
      return list.id === threadId && ids.every((id) => list.messages.some((message) => message.id === id));
    }, { timeout: PAGE_MS });
    await send(opened, "Answer slowly in 2 steps.");
    expect((await save).ok(), "the page has saved the three in its list").toBe(true);
    await expect.poll(() => readAnswers(threadId), { timeout: PAGE_MS }).toEqual(Array(3).fill("completed: done"));
    await expect.poll(() => shownText(opened), { timeout: PAGE_MS }).toContain("Step 2 of 2.");
    await opened.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
    await expect.poll(() => shownText(opened), { timeout: PAGE_MS }).toContain("Step 2 of 2.");
    expect(parts(await shownText(opened))).toEqual(SHOWN);
    expect(await saved(), "the server keeps what it sent").toEqual([]);
  });
}
