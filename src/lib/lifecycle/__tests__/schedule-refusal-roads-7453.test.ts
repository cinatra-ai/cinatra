/**
 * What a refused schedule answers on the two roads that carry the form's rows
 * in from outside: the card's endpoint and the chat tool. Only the reader, the
 * agent row and the spent proposals are stand-ins; the token, the routes'
 * schemas and the refusals are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-schedule-roads-7453";

vi.mock("@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-actor", () => ({
  resolveReviewActorContext: async () => ({
    actor: { actorType: "human", userId: "u-1", source: "route" },
    orgId: "org-1",
    roleHints: { actorOrganizationId: "org-1", orgRole: "member", platformRole: "member" },
  }),
}));
vi.mock("@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/actions", () => ({
  submitReviewDecisionAction: vi.fn(),
}));
vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: { getStore: () => ({ userId: "u-1", orgId: "org-1" }) },
}));
vi.mock("../../../../packages/agents/src/store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readAgentTemplateById: async () => ({ id: "template", orgId: "org-1", packageName: "@cinatra-ai/some-agent" }),
}));
vi.mock("../../../../packages/agents/src/trigger-schedule-proposal-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readProposalConsume: async () => null,
}));

import { POST } from "@/app/api/lifecycle-views/decide/route";
import { LIFECYCLE_REFUSAL_RESULT } from "@/lib/assistant-runtime/lifecycle-view-envelope";
import { mintTriggerScheduleProposalToken } from "@/lib/trigger-schedule-proposal-token";
import { DEFAULT_RECURRING_CONFIG } from "@cinatra-ai/agents/trigger-recurrence";

import { handleScheduleProposalRender } from "../schedule-proposal-mcp";

const yearly = (dayOfMonth: number, yearlyMonth: number, timezone = "UTC") => ({
  kind: "recurring" as const,
  timezone,
  selection: { ...DEFAULT_RECURRING_CONFIG, frequency: "yearly" as const, weekdays: [], dayOfMonth, yearlyMonth },
});
const once = (runAt: string) => ({ kind: "scheduled" as const, runAt, timezone: "UTC" });

const refused: [string, unknown, string][] = [
  ["a date no year has", yearly(30, 2), "The schedule never starts: no year has this date."],
  ["a one-off on a day that does not exist", once("2130-02-30T09:00"), "The schedule has no valid date."],
  ["a one-off at 24:00", once("2130-04-30T24:00"), "The schedule has no valid hour."],
  ["an unknown time zone", yearly(1, 3, "Unknown/Zone"), "The schedule has no valid time zone."],
];
const outsideTheForm = {
  ...yearly(1, 3),
  selection: { ...yearly(1, 3).selection, frequency: "weekly", weekdays: [9] },
};

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => undefined); });

describe("the card's endpoint 7453", () => {
  const adjust = (schedule: unknown) => {
    const minted = mintTriggerScheduleProposalToken({
      templateId: "template", userId: "u-1", orgId: "org-1", schedule: yearly(1, 3),
    })!;
    return POST(new Request("https://app.test/api/lifecycle-views/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "trigger_schedule_proposal", ref: minted.token, op: "adjust", schedule }),
    }));
  };

  it.each(refused)("answers %s with its sentence 7453", async (_, schedule, message) => {
    const response = await adjust(schedule);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: { kind: "error", message } });
  });

  // red-first-pin: the card's endpoint 7453 answers a value outside the form with 400 and no sentence 7453
  it("answers a value outside the form with 400 and no sentence 7453", async () => {
    const response = await adjust(outsideTheForm);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid lifecycle decision request" });
  });

  // red-first-pin: the card's endpoint 7453 takes a schedule that is fine 7453
  it("takes a schedule that is fine 7453", async () => {
    const response = await adjust(yearly(29, 2));
    expect(await response.json()).toMatchObject({ outcome: { kind: "reproposed" } });
  });
});

describe("the chat tool 7453", () => {
  const propose = async (schedule: unknown) =>
    (await handleScheduleProposalRender({ templateId: "template", schedule })).content[0].text;

  it.each(refused)("draws no card for %s and gives its one fixed answer 7453", async (_, schedule) => {
    expect(await propose(schedule)).toBe(LIFECYCLE_REFUSAL_RESULT);
  });

  // red-first-pin: the chat tool 7453 gives the same answer for a value outside the form 7453
  it("gives the same answer for a value outside the form 7453", async () => {
    expect(await propose(outsideTheForm)).toBe(LIFECYCLE_REFUSAL_RESULT);
  });

  // red-first-pin: the chat tool 7453 draws the card for a schedule that is fine 7453
  it("draws the card for a schedule that is fine 7453", async () => {
    expect(await propose(yearly(29, 2))).toContain("trigger_schedule_proposal");
  });
});
