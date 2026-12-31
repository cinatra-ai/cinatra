import { afterEach, expect, type Mock } from "vitest";

/**
 * cinatra#8895 — holds after every test of a file: an automatic check that ran was counted, and one
 * that was counted ran once. Both stand-ins start each test without calls.
 */
export function eachCheckRunsOnce(
  startSubmissionCheck: Mock<() => Promise<Record<string, unknown> | null>>,
  handleAgentCreationReview: { mock: { calls: unknown[] } },
): void {
  afterEach(async () => {
    const refusals = await Promise.all(startSubmissionCheck.mock.results.map((result) => result.value as Promise<unknown>));
    const counted = refusals.filter((refusal) => refusal === null).length;
    expect(handleAgentCreationReview.mock.calls.length, "checks that ran, against checks that were counted").toBe(counted);
  });
}
