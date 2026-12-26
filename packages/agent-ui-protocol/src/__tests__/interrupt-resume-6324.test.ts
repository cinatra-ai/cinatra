// ---------------------------------------------------------------------------
// The AG-UI interrupt and resume shape (cinatra#6324).
//
// The draft of AG-UI 1.1 (patterns/interrupt-resume) lets a run end with
// `outcome: { type: "interrupt", interrupts: [...] }` and lets the next run
// answer each interrupt with a `resume` entry. Core builds and reads that
// shape in ONE place (the AG-UI interrupt section of `../events`), so a change
// of the draft before 1.1 is released touches only that section. These tests
// pin what it builds and what it accepts.
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it } from "vitest";

import {
  CONFIRMATION_INTERRUPT_REASON,
  buildConfirmationInterrupt,
  buildInterruptedRunFinished,
  readResumeEntries,
  readRunFinishedInterrupts,
  type AgUiInterrupt,
} from "../events";
import { isAgUiEvent } from "../conformance";

// Built per test, not at load: before the change the file still loads, and
// each test fails on its own.
let HELD: AgUiInterrupt;
let HELD_B: AgUiInterrupt;
beforeEach(() => {
  HELD = buildConfirmationInterrupt({ id: "cipc_a", toolCallId: "call_1" });
  HELD_B = buildConfirmationInterrupt({ id: "cipc_b", toolCallId: "call_2" });
});

describe("buildConfirmationInterrupt", () => {
  it("builds a confirmation interrupt that names the held tool call", () => {
    expect(CONFIRMATION_INTERRUPT_REASON).toBe("confirmation");
    expect(HELD).toEqual({ id: "cipc_a", reason: "confirmation", toolCallId: "call_1" });
  });

  it("carries the optional fields only when they are given", () => {
    const full = buildConfirmationInterrupt({
      id: "cipc_a",
      toolCallId: "call_1",
      message: "Send the mail?",
      expiresAt: "2026-12-18T12:00:00.000Z",
      metadata: { surfaceId: "s1" },
    });
    expect(full).toEqual({
      id: "cipc_a",
      reason: "confirmation",
      toolCallId: "call_1",
      message: "Send the mail?",
      expiresAt: "2026-12-18T12:00:00.000Z",
      metadata: { surfaceId: "s1" },
    });
  });

  it("refuses an interrupt without an id or without the tool call", () => {
    expect(() => buildConfirmationInterrupt({ id: "", toolCallId: "call_1" })).toThrow();
    expect(() => buildConfirmationInterrupt({ id: "cipc_a", toolCallId: "" })).toThrow();
  });
});

describe("buildInterruptedRunFinished", () => {
  it("ends the run with the interrupt outcome and never reports it as completed", () => {
    const event = buildInterruptedRunFinished({ threadId: "t1", runId: "r1", interrupts: [HELD] });
    expect(event).toEqual({
      type: "RUN_FINISHED",
      threadId: "t1",
      runId: "r1",
      outcome: { type: "interrupt", interrupts: [HELD] },
    });
    expect(event.status).toBeUndefined();
    expect(isAgUiEvent(event)).toBe(true);
  });

  it("refuses an empty interrupt list and duplicate interrupt ids", () => {
    expect(() => buildInterruptedRunFinished({ threadId: "t1", runId: "r1", interrupts: [] })).toThrow();
    expect(() =>
      buildInterruptedRunFinished({ threadId: "t1", runId: "r1", interrupts: [HELD, HELD] }),
    ).toThrow();
  });
});

describe("readRunFinishedInterrupts", () => {
  it("reads the interrupts of an interrupted run", () => {
    const event = buildInterruptedRunFinished({ threadId: "t1", runId: "r1", interrupts: [HELD, HELD_B] });
    expect(readRunFinishedInterrupts(event)).toEqual([HELD, HELD_B]);
  });

  it("answers null for a run that was not interrupted", () => {
    expect(readRunFinishedInterrupts({ type: "RUN_FINISHED", threadId: "t1", runId: "r1" })).toBeNull();
    expect(
      readRunFinishedInterrupts({
        type: "RUN_FINISHED",
        threadId: "t1",
        runId: "r1",
        outcome: { type: "success" },
      }),
    ).toBeNull();
    expect(readRunFinishedInterrupts({ type: "RUN_ERROR", threadId: "t1", runId: "r1", message: "x" })).toBeNull();
  });

  it("answers null for a malformed interrupt outcome", () => {
    const finished = (outcome: unknown) => ({ type: "RUN_FINISHED", threadId: "t1", runId: "r1", outcome });
    expect(readRunFinishedInterrupts(finished({ type: "interrupt", interrupts: [] }))).toBeNull();
    expect(readRunFinishedInterrupts(finished({ type: "interrupt", interrupts: [{ reason: "confirmation" }] }))).toBeNull();
    expect(readRunFinishedInterrupts(finished({ type: "interrupt", interrupts: [{ id: "a", reason: 3 }] }))).toBeNull();
    expect(readRunFinishedInterrupts(finished({ type: "interrupt", interrupts: [HELD, HELD] }))).toBeNull();
    expect(
      readRunFinishedInterrupts(finished({ type: "interrupt", interrupts: [{ ...HELD, extra: true }] })),
    ).toBeNull();
    expect(readRunFinishedInterrupts(finished({ type: "interrupt", interrupts: [HELD], extra: 1 }))).toBeNull();
  });
});

describe("readResumeEntries", () => {
  it("accepts a resume list that answers every open interrupt", () => {
    const read = readResumeEntries(
      [
        { interruptId: "cipc_a", status: "resolved", payload: { action: "confirm" } },
        { interruptId: "cipc_b", status: "cancelled" },
      ],
      [HELD, HELD_B],
    );
    expect(read).toEqual({
      ok: true,
      entries: [
        { interruptId: "cipc_a", status: "resolved", payload: { action: "confirm" } },
        { interruptId: "cipc_b", status: "cancelled" },
      ],
      unknownInterruptIds: [],
    });
  });

  it("refuses a resume that leaves an open interrupt unanswered", () => {
    expect(readResumeEntries([{ interruptId: "cipc_a", status: "resolved" }], [HELD, HELD_B])).toEqual({
      ok: false,
      reason: "uncovered_interrupt",
    });
    expect(readResumeEntries(undefined, [HELD])).toEqual({ ok: false, reason: "uncovered_interrupt" });
  });

  it("accepts no resume when no interrupt is open", () => {
    expect(readResumeEntries(undefined, [])).toEqual({ ok: true, entries: [], unknownInterruptIds: [] });
  });

  it("drops and reports an entry that names no open interrupt", () => {
    expect(
      readResumeEntries(
        [
          { interruptId: "cipc_a", status: "cancelled" },
          { interruptId: "cipc_zzz", status: "resolved" },
        ],
        [HELD],
      ),
    ).toEqual({
      ok: true,
      entries: [{ interruptId: "cipc_a", status: "cancelled" }],
      unknownInterruptIds: ["cipc_zzz"],
    });
  });

  it("refuses two entries for one interrupt", () => {
    expect(
      readResumeEntries(
        [
          { interruptId: "cipc_a", status: "resolved" },
          { interruptId: "cipc_a", status: "cancelled" },
        ],
        [HELD],
      ),
    ).toEqual({ ok: false, reason: "duplicate_entry" });
  });

  it("refuses a malformed resume list", () => {
    const open = [HELD];
    for (const bad of [
      "x",
      {},
      [null],
      [{ interruptId: "", status: "resolved" }],
      [{ interruptId: "cipc_a", status: "abandoned" }],
      [{ interruptId: "cipc_a", status: "resolved", payload: null }],
      [{ interruptId: "cipc_a", status: "resolved", extra: 1 }],
      [{ interruptId: "cipc_a", status: "resolved", metadata: "m" }],
    ]) {
      expect(readResumeEntries(bad, open)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("refuses to resolve an expired interrupt and still lets it be cancelled", () => {
    const expiring = buildConfirmationInterrupt({
      id: "cipc_a",
      toolCallId: "call_1",
      expiresAt: "2026-12-18T12:00:00.000Z",
    });
    const after = new Date("2026-12-18T12:00:01.000Z");
    const before = new Date("2026-12-18T11:59:59.000Z");
    expect(readResumeEntries([{ interruptId: "cipc_a", status: "resolved" }], [expiring], { now: after })).toEqual({
      ok: false,
      reason: "expired_interrupt",
    });
    expect(
      readResumeEntries([{ interruptId: "cipc_a", status: "cancelled" }], [expiring], { now: after }).ok,
    ).toBe(true);
    expect(
      readResumeEntries([{ interruptId: "cipc_a", status: "resolved" }], [expiring], { now: before }).ok,
    ).toBe(true);
  });
});
