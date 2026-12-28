import { expect, it, vi } from "vitest";
import { conversationSetupForm, openRunInputs, unknownInputNames } from "../input-schema-resolver";
import { buildRunInputSteps } from "../run-input-steps";
import { adjustTriggerSchedule, proposeTriggerSchedule } from "../trigger-schedule-propose";

const access = vi.hoisted(() => vi.fn());
const template = vi.hoisted(() => vi.fn());
vi.mock("../agent-start-access", () => ({ assertAgentStartAllowed: access }));
vi.mock("../agent-run-serde", () => ({ assertAgentRunScopeAuthorized: vi.fn() }));
vi.mock("../store", () => ({ readAgentTemplateById: template, readAgentTemplateByPackageName: template }));
vi.mock("@/lib/trigger-schedule-proposal-token", () => ({
  mintTriggerScheduleProposalToken: () => ({ token: "proposal", expiresAt: 1 }),
  verifyTriggerScheduleProposalToken: () => ({ templateId: "template", nonce: "first" }),
}));

const schema = {
  type: "object" as const,
  required: ["topic", "internal"],
  properties: { note: { type: "string" }, internal: { "x-hidden": true, default: 1 }, topic: { type: "string" } },
};
const values = { topic: "given", note: "editable" };

it("groups all visible fields in required order with their supplied values", async () => {
  const open = await openRunInputs({ schema, inputParams: values, packageName: "sample" });
  expect(open).toEqual([]);
  const review = conversationSetupForm(schema, values, open, false);
  expect(Object.keys(review!.schema.properties)).toEqual(["topic", "note"]);
  expect(review!.schema.required).toEqual(["topic"]);
  expect(review!.values).toEqual(values);
  expect(conversationSetupForm(schema, values, open, false, false)).toBeNull();
  expect(conversationSetupForm(schema, values, open, true)).toBeNull();
  expect(conversationSetupForm(schema, {}, ["topic"], true, false)?.schema).toEqual(review!.schema);
  expect(unknownInputNames(schema, { ...values, extra: 1, constructor: 2 })).toEqual(["extra", "constructor"]);
});

it("reviews optional fields but never asks for hidden ones", () => {
  const optional = { ...schema, required: [], hidden: ["topic"] };
  expect(Object.keys(conversationSetupForm(optional, values, [], false)!.schema.properties)).toEqual(["note"]);
  expect(conversationSetupForm({ ...optional, hidden: ["topic", "note"] }, values, [], false)).toBeNull();
});

it("keeps the answered form together on the run page", () => {
  const steps = buildRunInputSteps({ ...schema, inputParams: values, conversation: true, atInputMoment: false });
  expect(steps).toMatchObject([{ fields: ["topic", "note"], answered: true, settled: true }]);
});

it("checks permission before asking for inputs and proposes when nothing is open", async () => {
  const request = { templateId: "template", userId: "person", orgId: "org", schedule: { kind: "immediate" as const } };
  template.mockResolvedValue({ id: "template", inputSchema: schema });
  access.mockRejectedValueOnce(new Error("denied"));
  expect(await proposeTriggerSchedule(request)).toEqual({ ok: false, reason: "unknown_agent" });
  expect(await proposeTriggerSchedule(request)).toEqual({ ok: false, reason: "needs_inputs" });
  template.mockResolvedValue({ id: "template", inputSchema: {
    required: ["count"], properties: { count: { type: "integer", default: 0 } },
  } });
  expect(await proposeTriggerSchedule(request)).toMatchObject({ ok: true, token: "proposal" });
  template.mockResolvedValue({ id: "template", inputSchema: {} });
  expect(await proposeTriggerSchedule(request)).toMatchObject({ ok: true, token: "proposal" });
});

it("leaves an answered list of objects out of the form and keeps it -7454", () => {
  const rows = { type: "array", items: { type: "object" } };
  const listed = { ...schema, required: ["topic", "rows"], properties: { ...schema.properties, rows } };
  const given = { ...values, rows: [{ id: 1 }] };
  const review = conversationSetupForm(listed, given, [], false);
  expect(Object.keys(review!.schema.properties)).toEqual(["topic", "note"]);
  expect(review!.schema.required).toEqual(["topic"]);
  expect(review!.values).toEqual(given);
  expect(conversationSetupForm(listed, values, ["rows"], false)!.schema.required).toEqual(["topic", "rows"]);
});

it("does not adjust a card while the agent needs an answer -7454", async () => {
  const request = { priorToken: "card", userId: "person", orgId: "org", schedule: { kind: "immediate" as const } };
  template.mockResolvedValue({ id: "template", inputSchema: schema });
  expect(await adjustTriggerSchedule(request)).toEqual({ ok: false, reason: "needs_inputs" });
  template.mockResolvedValue({ id: "template", inputSchema: {} });
  expect(await adjustTriggerSchedule(request)).toMatchObject({ ok: true, token: "proposal" });
});
