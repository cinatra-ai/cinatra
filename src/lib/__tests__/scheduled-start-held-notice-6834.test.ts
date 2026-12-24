/** The note the owner of a held later run gets (cinatra#6834). */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const build = async (over: Record<string, unknown> = {}) => {
  const m = (await import("@/lib/agent-run-wait-notifications")) as Record<string, unknown>;
  expect(typeof m.buildScheduledStartHeldNotificationInput).toBe("function");
  return (m.buildScheduledStartHeldNotificationInput as (input: unknown) => Record<string, unknown>)({
    runId: "run-1",
    scheduledAt: new Date("2027-03-01T09:00:00Z"),
    connectors: ["Example Connector", "Other Connector"],
    ...over,
  });
};

describe("the note about a run that did not start at its time", () => {
  // red-first-expect: expected 'undefined' to be 'function' // Object.is equality
  it("names the run, the connectors and the way to start it", async () => {
    expect(await build({ runTitle: "Example run", href: "/agents/example/run-1" })).toEqual({
      title: '"Example run" did not start at its time',
      body: "Not configured: Example Connector, Other Connector. Configure it, then open the run and save a new time to start it.",
      kind: "warning",
      href: "/agents/example/run-1",
      dedupeKey: "scheduled-start-held:run-1:2027-03-01T09:00:00.000Z",
      metadata: { scheduledStartHeld: { runId: "run-1" } },
    });
  });

  it("is one note for each missed time", async () => {
    const [a, b, c] = [await build(), await build(), await build({ scheduledAt: new Date("2027-03-02T09:00:00Z") })];
    expect(a!.dedupeKey).toBe(b!.dedupeKey);
    expect(c!.dedupeKey).not.toBe(a!.dedupeKey);
  });
});
