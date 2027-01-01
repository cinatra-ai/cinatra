/**
 * `email_send` answers "No email was sent" from the HTTP status of the error a
 * send throws, and the Gmail connector throws that error. One extension may not
 * import the other, so the two are run together here (cinatra#7276).
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const EXTENSIONS = path.resolve(__dirname, "../../../extensions/cinatra-ai");
const GMAIL = path.join(EXTENSIONS, "gmail-connector", "src");
const EMAIL = path.join(EXTENSIONS, "email-connector", "src");

type Rule = {
  askProvider: <T>(note: { failed: boolean }, call: () => Promise<T>) => Promise<T>;
  answerNotSent: (send: (note: { failed: boolean }) => Promise<unknown>) => Promise<unknown>;
};
type Gmail = {
  gmailEmailConnector: { send: (message: object, options: { userId: string }) => Promise<unknown> };
};
type GmailDeps = { registerGmailConnector: (deps: unknown) => void; _resetGmailDepsForTests: () => void };

let deps: GmailDeps | undefined;

/** What `email_send` gives for one send of a provider's connector: the email connector's rule around it. */
async function answerOfSend(send: () => Promise<unknown>): Promise<unknown> {
  const rule = (await import(path.join(EMAIL, "not-sent.ts"))) as Rule;
  return rule.answerNotSent((note) => rule.askProvider(note, send));
}

const notSent = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
const NOT_ALLOWED = "No email was sent: the mail provider does not allow this sender to send it.";

/** One mail through the Gmail connector and the email connector's rule, with a send request that fails. */
async function sendWhenGmailAnswers(status: number): Promise<unknown> {
  const gmail = (await import(path.join(GMAIL, "email-connector.ts"))) as Gmail;
  deps = (await import(path.join(GMAIL, "deps.ts"))) as GmailDeps;
  deps.registerGmailConnector({
    readConnectorConfigFromDatabase: (_id: string, fallback: unknown) => fallback,
    writeConnectorConfigToDatabase: vi.fn(),
    nango: {
      getPrimarySavedConnection: () => ({ connectionId: "c-1", email: "mailbox@example.com" }),
      clearConnectionRecords: vi.fn(),
    },
    oauth: {
      getStatus: vi.fn(),
      refreshAccessTokenIfNeeded: async () => ({ accessToken: "t", accountEmail: "mailbox@example.com" }),
      apiFetch: async () => {
        throw Object.assign(new Error("the words of the provider"), { status });
      },
    },
    requireSessionUserId: vi.fn(),
  });
  return answerOfSend(() =>
    gmail.gmailEmailConnector.send({ to: ["ada@example.com"], subject: "Hello", textBody: "Body" }, { userId: "u-1" }),
  );
}

afterEach(() => deps?._resetGmailDepsForTests());

// The email connector is required, so this case runs in every tree: it holds what a provider's error has to keep.
it("email_send answers as not sent from the status that the send's error keeps (cinatra#7276)", async () => {
  const refused = Object.assign(new Error("the words of the provider"), { status: 403 });
  await expect(answerOfSend(() => Promise.reject(refused))).resolves.toEqual(notSent(NOT_ALLOWED));
});

// The Gmail connector is optional: without it there is no send of its own to hold.
describe.skipIf(!existsSync(GMAIL))("a send through Gmail that failed (cinatra#7276)", () => {
  it.each([
    [400, "No email was sent: the mail provider refused the email."],
    [403, NOT_ALLOWED],
  ])("is answered as not sent after HTTP %i", async (status, text) => {
    await expect(sendWhenGmailAnswers(status)).resolves.toEqual(notSent(text));
  });

  it("is not answered, and says to check the Sent folder, after HTTP 500", async () => {
    const error = await sendWhenGmailAnswers(500).then(() => undefined, (thrown: Error) => thrown);
    expect(error?.message).toContain("Check the Sent folder");
  });
});
