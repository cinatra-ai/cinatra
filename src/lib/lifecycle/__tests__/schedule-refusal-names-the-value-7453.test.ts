/** What the assistant and the card read when a repeated schedule lacks a value or never starts. */
import { beforeEach, expect, it, vi } from "vitest";

const service = vi.hoisted(() => ({ adjust: vi.fn(), save: vi.fn(), propose: vi.fn(), phase: "proposal" }));
vi.mock("@cinatra-ai/agents/trigger-schedule-proposal-service", () => ({
  resolveProposalForReader: async () => ({ phase: service.phase, runId: "run" }),
  resolveProposalForRun: async () => ({ phase: "run_pending", canConfirm: true, runId: "run" }),
  adjustTriggerSchedule: service.adjust,
  reproposeExpiredSchedule: service.adjust,
  PROPOSAL_REFUSALS: { invalid: "invalid" },
}));
vi.mock("@cinatra-ai/agents/trigger-service", () => ({ updateRunTriggerScheduleForActor: service.save }));
vi.mock("@cinatra-ai/agents/trigger-schedule-propose", () => ({ proposeTriggerSchedule: service.propose }));

import { SCHEDULE_PROPOSAL_TOOL_META } from "../schedule-proposal-mcp";
import { decideTriggerScheduleProposal } from "../trigger-schedule-proposal-card";

vi.mock("../lifecycle-card-ref", () => ({
  decodeScheduleRunRef: (ref: string) => ref === "waiting" ? { runId: "run" } : null,
}));

const WEEKLY = {
  frequency: "weekly", interval: 1, weekdays: [1], dayOfMonth: 1, monthlyMode: "date", nthWeek: 1,
  monthlyWeekday: 0, quarterAnchor: "start", yearlyMonth: 1, hour: 9, minute: 0,
};
const NEVER = { ...WEEKLY, frequency: "yearly", yearlyMonth: 2, dayOfMonth: 31 };
const FAULTS = [
  { fault: "no weekday", selection: { ...WEEKLY, weekdays: undefined }, timezone: "UTC", said: "The schedule has no valid weekday." },
  { fault: "an impossible date", selection: NEVER, timezone: "UTC", said: "The schedule never starts: no year has this date." },
  { fault: "bad zone", selection: WEEKLY, timezone: "Mars/Base", said: "The schedule has no valid time zone." },
];

beforeEach(() => { vi.clearAllMocks(); });

for (const { fault, selection, timezone, said } of FAULTS) {
  it(`${fault} gives the same answer on the proposal and all three card actions -7453`, async () => {
    const schedule = { kind: "recurring", timezone, selection };
    const proposal = SCHEDULE_PROPOSAL_TOOL_META.inputSchema.safeParse({ templateId: "t", schedule });
    expect(proposal.error?.issues[0]?.message).toBe(said);
    const press = (op: "adjust" | "save" | "confirm") => decideTriggerScheduleProposal({
      ref: op === "confirm" ? "waiting" : "ref", op, userId: "u", orgId: "o", role: null, schedule,
    });
    const answer = { kind: "error", message: said };
    service.phase = "proposal";
    expect(await press("adjust")).toEqual(answer);
    service.phase = "settled";
    expect(await press("save")).toEqual(answer);
    expect(await press("confirm")).toEqual(answer);
    expect(service.adjust).not.toHaveBeenCalled();
    expect(service.save).not.toHaveBeenCalled();
  });
}
