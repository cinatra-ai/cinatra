import { afterEach, expect, type Mock } from "vitest";

type Answer = { error?: string; code?: string; limit?: string; request?: unknown; instantGrant?: boolean };

/**
 * cinatra#8895 — holds in every test of a file: an automatic check that ran was counted, one that
 * was counted ran once, and a call that is refused without a check neither runs nor counts one.
 * The returned function wraps the handler that proposes or edits. Both stand-ins start each test
 * without calls; calls that run at the same moment go to the handler itself.
 */
export function eachCheckRunsOnce(
  startSubmissionCheck: Mock<() => Promise<Record<string, unknown> | null>>,
  handleAgentCreationReview: { mock: { calls: unknown[] } },
): <Request>(handler: (request: Request) => Promise<unknown>) => (request: Request) => Promise<unknown> {
  afterEach(async () => {
    const refusals = await Promise.all(startSubmissionCheck.mock.results.map((result) => result.value as Promise<unknown>));
    const counted = refusals.filter((refusal) => refusal === null).length;
    expect(handleAgentCreationReview.mock.calls.length, "checks that ran, against checks that were counted").toBe(counted);
  });
  const calls = () => [startSubmissionCheck.mock.calls.length, handleAgentCreationReview.mock.calls.length];
  return (handler) => async (request) => {
    const [started, ran] = calls();
    let answer: Answer = { error: "thrown" };
    try {
      return (answer = (await handler(request)) as Answer);
    } finally {
      const [startedNow, ranNow] = calls();
      const cost = { started: startedNow! - started!, ran: ranNow! - ran! };
      // A limit refuses at the start of the check or, after it, at the write.
      if (answer.limit) expect([{ started: 1, ran: 0 }, { started: 1, ran: 1 }], answer.error).toContainEqual(cost);
      // What the check itself refuses, and what is filed, costs one check; every other refusal costs none.
      else if (!answer.error || answer.request || answer.instantGrant || answer.code === "review_blocked" || answer.code === "review_report_missing")
        expect(cost, answer.error).toEqual({ started: 1, ran: 1 });
      else expect(cost, `refused without a check: ${answer.error}`).toEqual({ started: 0, ran: 0 });
    }
  };
}
