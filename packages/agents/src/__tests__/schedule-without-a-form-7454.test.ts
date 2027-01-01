/** A schedule without a form is for an agent that asks for nothing (cinatra#7454). */
import { beforeEach, expect, it, vi } from "vitest";
import { adjustTriggerSchedule, proposeTriggerSchedule } from "../trigger-schedule-propose";

const access = vi.hoisted(() => vi.fn());
const scope = vi.hoisted(() => vi.fn());
const template = vi.hoisted(() => vi.fn());
vi.mock("../agent-start-access", () => ({ assertAgentStartAllowed: access }));
vi.mock("../agent-run-serde", () => ({ assertAgentRunScopeAuthorized: scope }));
vi.mock("../store", () => ({ readAgentTemplateById: template, readAgentTemplateByPackageName: template }));
vi.mock("@/lib/trigger-schedule-proposal-token", () => ({
  mintTriggerScheduleProposalToken: () => ({ token: "card", expiresAt: 1 }),
  verifyTriggerScheduleProposalToken: () => ({ templateId: "template", nonce: "first" }),
}));

const person = { userId: "person", orgId: "org", schedule: { kind: "immediate" as const } };
const propose = () => proposeTriggerSchedule({ templateId: "template", ...person });
const agentWith = (inputSchema: object) =>
  template.mockResolvedValue({ id: "template", name: "Sample", packageName: "@example-org/sample-agent", inputSchema });
const TOPIC = { required: ["topic"], properties: { topic: { type: "string" } } };
const NEEDS_TOPIC = { ok: false, reason: "needs_inputs", agent: "@example-org/sample-agent", open: ["topic"] };

beforeEach(() => vi.resetAllMocks());

it("draws a card for an agent that asks for nothing", async () => {
  for (const schema of [
    {},
    { required: ["count"], properties: { count: { type: "integer", default: 0 } } },
    { required: ["internal"], properties: { internal: { "x-hidden": true, default: 1 } } },
  ]) {
    agentWith(schema);
    expect(await propose()).toMatchObject({ ok: true, token: "card" });
  }
});

it("names the open field instead, when a card is drawn and when one is adjusted", async () => {
  agentWith(TOPIC);
  expect(await propose()).toEqual(NEEDS_TOPIC);
  expect(await adjustTriggerSchedule({ priorToken: "card", ...person })).toEqual(NEEDS_TOPIC);
});

it("counts a required field that only the list `hidden` names, as the run's own form does", async () => {
  agentWith({ ...TOPIC, hidden: ["topic"] });
  expect(await propose()).toEqual(NEEDS_TOPIC);
});

it("takes an empty declared default as the answer, as the run's own form does", async () => {
  agentWith({ required: ["note"], properties: { note: { type: "string", default: "" } } });
  expect(await propose()).toMatchObject({ ok: true });
});

it.each([["start access", access], ["scope", scope]])("names no field to a person whom the %s check refuses", async (_name, check) => {
  agentWith(TOPIC);
  check.mockRejectedValue(new Error("denied"));
  expect(await propose()).toMatchObject({ ok: true, token: "card" });
});
