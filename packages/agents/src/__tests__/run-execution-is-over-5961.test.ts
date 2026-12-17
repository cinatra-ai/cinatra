import { describe, expect, it } from "vitest";

// cinatra#5961 — `runExecutionIsOver`: no leg still running and no later leg
// expected. One row per status the status machine knows, taken from its own
// table of legal edges, so a new status fails here until it has a row.

import { __LEGAL_TRANSITIONS__, runExecutionIsOver } from "../run-status";

type Facts = { legEnded: boolean; neverBegan: boolean; parked: boolean };

const ENDED = "2026-12-15 10:00:00+00";

function read(status: string, f: Facts): boolean {
  return runExecutionIsOver({
    status,
    executionLegEndedAt: f.legEnded ? ENDED : null,
    executionAttemptId: f.neverBegan ? null : "att-1",
    executionLeg: f.neverBegan ? null : 1,
    parkedOnItsOwnWork: f.parked,
  });
}

/** Every combination of the three facts (never-began with leg-ended cannot
 *  happen, but the rule is total over it). */
const ALL: Facts[] = [false, true].flatMap((legEnded) =>
  [false, true].flatMap((neverBegan) => [false, true].map((parked) => ({ legEnded, neverBegan, parked }))),
);

/** The expected answer per status. */
const ROWS: Record<string, (f: Facts) => boolean> = {
  // Terminal: over when the last leg recorded its end, or no leg ever started.
  completed: (f) => f.legEnded || f.neverBegan,
  failed: (f) => f.legEnded || f.neverBegan,
  stopped: (f) => f.legEnded || f.neverBegan,
  // Parked on its own work: over when its leg recorded its end; at a gate or a
  // setup screen a person's answer starts a leg.
  pending_approval: (f) => f.parked && f.legEnded,
  // Waiting for a person, a worker or a trigger, or running: never over.
  pending_input: () => false,
  queued: () => false,
  armed: () => false,
  pending_trigger: () => false,
  waiting_trigger: () => false,
  running: () => false,
};

describe("cinatra#5961 — is this run's execution over?", () => {
  // red-first-expect: is not a function
  it("every status of the status machine has a row, and each row is what runExecutionIsOver answers", () => {
    const statuses = new Set<string>();
    for (const edge of __LEGAL_TRANSITIONS__) for (const status of edge.split("->")) statuses.add(status);
    expect([...statuses].sort()).toEqual(Object.keys(ROWS).sort());
    for (const status of statuses) {
      for (const facts of ALL) {
        expect({ status, ...facts, over: read(status, facts) }).toEqual({ status, ...facts, over: ROWS[status]!(facts) });
      }
    }
  });

  // red-first-expect: is not a function
  it("a run moved to failed while its leg still runs is not over: its leg recorded no end", () => {
    expect(read("failed", { legEnded: false, neverBegan: false, parked: false })).toBe(false);
    expect(read("stopped", { legEnded: false, neverBegan: false, parked: false })).toBe(false);
  });

  // red-first-expect: is not a function
  it("a run resumed at least once is never over: its record stays empty, whatever its terminal status", () => {
    // A resume raises the leg and clears the record; while that leg has recorded no end, the run is not over.
    for (const status of ["completed", "failed", "stopped"]) {
      expect(runExecutionIsOver({
        status, executionLegEndedAt: null, executionAttemptId: "att-1", executionLeg: 3, parkedOnItsOwnWork: false,
      })).toBe(false);
    }
    // Its first leg alone, ended: over.
    expect(runExecutionIsOver({
      status: "failed", executionLegEndedAt: "2026-12-15 10:00:00+00", executionAttemptId: "att-1", executionLeg: 1,
      parkedOnItsOwnWork: false,
    })).toBe(true);
  });
});
