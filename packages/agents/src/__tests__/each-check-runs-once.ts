import { afterEach, expect, type Mock } from "vitest";

type Answer = { error?: string; code?: string; limit?: string; request?: unknown; instantGrant?: boolean };

/**
 * cinatra#8895 — holds in every test of a file: an automatic check that ran was counted, one that
 * was counted ran once, and a call that is refused without a check neither runs nor counts one.
 * The returned function wraps the handler that proposes or edits; a call is known by its person, so
 * calls of different people may run at the same moment. Both stand-ins start each test without calls.
 */
export function eachCheckRunsOnce(
  startSubmissionCheck: Mock<() => Promise<Record<string, unknown> | null>>,
  handleAgentCreationReview: { mock: { calls: unknown[] } },
): <Request extends { actor: unknown }>(handler: (request: Request) => Promise<unknown>) => (request: Request) => Promise<unknown> {
  // Read after the test, so a test that expects a call to fail cannot take a wrong cost for that failure.
  const wrong: unknown[] = [];
  afterEach(async () => {
    expect(wrong.splice(0), "calls that did not run and count what they should").toEqual([]);
    const refusals = await Promise.all(startSubmissionCheck.mock.results.map((result) => result.value as Promise<unknown>));
    const counted = refusals.filter((refusal) => refusal === null).length;
    expect(handleAgentCreationReview.mock.calls.length, "checks that ran, against checks that were counted").toBe(counted);
  });
  type Person = { actor: { userId?: string } };
  const callsOf = (userId: string | undefined) => [
    (startSubmissionCheck.mock.calls as unknown as [{ authorId: string }][]).filter(([check]) => check.authorId === userId).length,
    (handleAgentCreationReview.mock.calls as [Person][]).filter(([review]) => review.actor.userId === userId).length,
  ];
  return (handler) => async (request) => {
    const calls = () => callsOf((request as Person).actor.userId);
    const [started, ran] = calls();
    let answer: Answer = { error: "thrown" };
    try {
      return (answer = (await handler(request)) as Answer);
    } finally {
      const [startedNow, ranNow] = calls();
      const cost = { started: startedNow! - started!, ran: ranNow! - ran! };
      // A limit refuses at the start of the check or, after it, at the write.
      const atTheWrite = Boolean(answer.limit) && cost.ran === 1;
      // What the check itself refuses, and what is filed, costs one check; every other refusal costs none.
      const checked =
        !answer.error || answer.request || answer.instantGrant || answer.code === "review_blocked" || answer.code === "review_report_missing";
      const due = answer.limit ? { started: 1, ran: atTheWrite ? 1 : 0 } : checked ? { started: 1, ran: 1 } : { started: 0, ran: 0 };
      if (cost.started !== due.started || cost.ran !== due.ran) wrong.push({ answer: answer.error ?? "no refusal", cost, due });
    }
  };
}
