/** What the assistant and the card read when a repeated schedule lacks a value or never starts. */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeEach, expect, it, vi } from "vitest";

const service = vi.hoisted(() => ({ adjust: vi.fn(), save: vi.fn(), propose: vi.fn(), phase: "proposal" }));
vi.mock("@cinatra-ai/agents/trigger-schedule-proposal-service", () => ({
  resolveProposalForReader: async () => ({ phase: service.phase, runId: "run" }),
  resolveProposalForRun: async () => ({ phase: service.phase, runId: "run" }),
  adjustTriggerSchedule: service.adjust,
  reproposeExpiredSchedule: service.adjust,
  PROPOSAL_REFUSALS: { invalid: "invalid" },
}));
vi.mock("@cinatra-ai/agents/trigger-service", () => ({ updateRunTriggerScheduleForActor: service.save }));
vi.mock("@cinatra-ai/agents/trigger-schedule-propose", () => ({ proposeTriggerSchedule: service.propose }));

import { createMcpRuntimeServer } from "../../../../packages/mcp-server/src/runtime-server";
import { registerScheduleProposalPrimitive } from "../schedule-proposal-mcp";
import { decideTriggerScheduleProposal } from "../trigger-schedule-proposal-card";

const WEEKLY = {
  frequency: "weekly", interval: 1, weekdays: [1], dayOfMonth: 1, monthlyMode: "date", nthWeek: 1,
  monthlyWeekday: 0, quarterAnchor: "start", yearlyMonth: 1, hour: 9, minute: 0,
};
const NEVER = { ...WEEKLY, frequency: "yearly", yearlyMonth: 2, dayOfMonth: 31 };
const FAULTS = [
  { fault: "no weekday", selection: { ...WEEKLY, weekdays: [] }, said: "The schedule has no valid weekday." },
  { fault: "an impossible date", selection: NEVER, said: "The schedule never starts: no year has this date." },
];

beforeEach(() => vi.clearAllMocks());

async function callFromTheChat(selection: object): Promise<string> {
  const runtime = await createMcpRuntimeServer({
    name: "example", version: "0.0.0", registerCapabilities: (server) => registerScheduleProposalPrimitive(server as never),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "example-client", version: "0.0.0" });
  await runtime.connect(serverSide);
  await client.connect(clientSide);
  try {
    const args = { templateId: "t", schedule: { kind: "recurring", timezone: "UTC", selection } };
    return JSON.stringify(await client.callTool({ name: "schedule_proposal_render", arguments: args }).catch((err: Error) => err.message));
  } finally {
    await client.close();
  }
}

for (const { fault, selection, said } of FAULTS) {
  it(`${fault}: the assistant reads which value it is, and no card is made -7453`, async () => {
    expect(await callFromTheChat(selection)).toContain(said);
    expect(service.propose).not.toHaveBeenCalled();
  });

  it(`${fault}: the card's confirm and its save say which value it is -7453`, async () => {
    const press = (op: "adjust" | "save") => decideTriggerScheduleProposal({
      ref: "ref", op, userId: "u", orgId: "o", role: null, schedule: { kind: "recurring", timezone: "UTC", selection },
    } as Parameters<typeof decideTriggerScheduleProposal>[0]);
    service.phase = "proposal";
    expect(await press("adjust")).toEqual({ kind: "error", message: said });
    service.phase = "settled";
    expect(await press("save")).toEqual({ kind: "error", message: said });
    expect(service.adjust).not.toHaveBeenCalled();
    expect(service.save).not.toHaveBeenCalled();
  });
}

// red-first-pin: a value the assistant leaves out is named -7453
it("a value the assistant leaves out is named -7453", async () => {
  const { weekdays: _left, ...rest } = WEEKLY;
  expect(await callFromTheChat(rest)).toContain("weekdays");
});
