// cinatra #1559 / notifications epic E9 — run human-wait notifier seam.
//
// PURE: drives the transition classifier + the best-effort dispatch + the
// module-singleton port. No DB, no notifications host, no React. This pins the
// "which run status transition is a human-wait gate" contract — one assertion
// per wait reason (the AC's "Tests for each wait reason").
//
// Importing `../run-wait-notifier` does NOT pull the store/db runtime graph:
// its only `./store` import is `import type { AgentRunStatus }` (erased at
// compile). So this suite stays a fast pure unit test.
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyRunWaitTransition,
  dispatchRunWaitTransition,
  getRunWaitNotifier,
  setRunWaitNotifier,
  type RunWaitNotifier,
} from "../run-wait-notifier";

afterEach(() => {
  setRunWaitNotifier(null);
  vi.restoreAllMocks();
});

describe("classifyRunWaitTransition — enter (human gate)", () => {
  it("classifies queued→pending_approval as enter (setup-interrupt gate)", () => {
    expect(classifyRunWaitTransition("queued", "pending_approval", false)).toEqual({
      kind: "enter",
      reason: "pending_approval",
    });
  });

  it("classifies running→pending_approval as enter (mid-run interrupt)", () => {
    expect(classifyRunWaitTransition("running", "pending_approval", false)).toEqual({
      kind: "enter",
      reason: "pending_approval",
    });
  });

  it("classifies queued→pending_input as enter ONLY when flagged (stop-run-hitl #1058)", () => {
    expect(classifyRunWaitTransition("queued", "pending_input", true)).toEqual({
      kind: "enter",
      reason: "pending_input",
    });
  });
});

describe("classifyRunWaitTransition — overloaded pending_input reasons do NOT enter", () => {
  it("does NOT enter on queued→pending_input without the flag (enqueue-compensation revert)", () => {
    expect(classifyRunWaitTransition("queued", "pending_input", false)).toEqual({
      kind: "none",
    });
  });

  it("does NOT enter on failed→pending_input (user-driven reset to setup)", () => {
    // from is not a wait state → NONE, not LEAVE.
    expect(classifyRunWaitTransition("failed", "pending_input", false)).toEqual({
      kind: "none",
    });
  });

  it("does NOT enter on armed→pending_input (trigger editing — remove trigger)", () => {
    expect(classifyRunWaitTransition("armed", "pending_input", false)).toEqual({
      kind: "none",
    });
  });

  it("does NOT enter on pending_trigger→pending_input (trigger form abandoned)", () => {
    expect(
      classifyRunWaitTransition("pending_trigger", "pending_input", false),
    ).toEqual({ kind: "none" });
  });
});

describe("classifyRunWaitTransition — leave (wait resolved)", () => {
  it.each([
    ["pending_approval", "running"], // resume
    ["pending_approval", "completed"], // WayFlow resume terminal-success
    ["pending_approval", "stopped"], // user stop
    ["pending_input", "queued"], // stop-run-hitl resume (installs deps, retries)
    ["pending_input", "stopped"], // user stop during the wait
  ] as const)("classifies %s→%s as leave (idempotent clear)", (from, to) => {
    expect(classifyRunWaitTransition(from, to, false)).toEqual({ kind: "leave" });
  });
});

// cinatra#2413 — a `failed` destination out of a human-wait state is NOT a
// plain resolved-leave: it must NOT be treated the same as a human decision
// (reject/resume/stop). Split into its own `leave_failed` kind so the
// dispatcher can hand off to the run-failure notification instead of a bare
// delete (see `dispatchRunWaitTransition` below).
describe("classifyRunWaitTransition — leave_failed (the run died mid-wait)", () => {
  it.each([
    ["pending_approval", "failed"], // WayFlow task failed while awaiting approval
    ["pending_input", "failed"], // reject / failure from the stop-run-hitl setup path
  ] as const)("classifies %s→failed as leave_failed (not a plain leave)", (from, to) => {
    expect(classifyRunWaitTransition(from, to, false)).toEqual({ kind: "leave_failed" });
  });
});

describe("classifyRunWaitTransition — ordinary transitions are none", () => {
  it.each([
    ["queued", "running"],
    ["running", "completed"],
    ["running", "failed"],
    ["queued", "failed"],
    ["armed", "queued"],
    ["pending_trigger", "armed"],
  ] as const)("classifies %s→%s as none", (from, to) => {
    expect(classifyRunWaitTransition(from, to, false)).toEqual({ kind: "none" });
  });
});

describe("setRunWaitNotifier / getRunWaitNotifier — module singleton", () => {
  it("returns null by default (no host wired)", () => {
    expect(getRunWaitNotifier()).toBeNull();
  });

  it("stores + clears the injected notifier", () => {
    const notifier: RunWaitNotifier = {
      onEnterHumanWait: vi.fn(),
      onLeaveHumanWait: vi.fn(),
    };
    setRunWaitNotifier(notifier);
    expect(getRunWaitNotifier()).toBe(notifier);
    setRunWaitNotifier(null);
    expect(getRunWaitNotifier()).toBeNull();
  });
});

describe("dispatchRunWaitTransition — drives the wired notifier", () => {
  it("calls onEnterHumanWait with the reason on a gate enter", async () => {
    const notifier: RunWaitNotifier = {
      onEnterHumanWait: vi.fn(),
      onLeaveHumanWait: vi.fn(),
    };
    setRunWaitNotifier(notifier);
    await dispatchRunWaitTransition({
      runId: "R1",
      from: "running",
      to: "pending_approval",
      humanWaitGate: false,
    });
    expect(notifier.onEnterHumanWait).toHaveBeenCalledWith({
      runId: "R1",
      reason: "pending_approval",
    });
    expect(notifier.onLeaveHumanWait).not.toHaveBeenCalled();
  });

  it("calls onLeaveHumanWait on a gate leave", async () => {
    const notifier: RunWaitNotifier = {
      onEnterHumanWait: vi.fn(),
      onLeaveHumanWait: vi.fn(),
    };
    setRunWaitNotifier(notifier);
    await dispatchRunWaitTransition({
      runId: "R1",
      from: "pending_approval",
      to: "running",
      humanWaitGate: false,
    });
    expect(notifier.onLeaveHumanWait).toHaveBeenCalledWith({ runId: "R1" });
    expect(notifier.onEnterHumanWait).not.toHaveBeenCalled();
  });

  // cinatra#2413
  it("calls onHumanWaitFailed (not onLeaveHumanWait) on a failed leave when wired", async () => {
    const notifier: RunWaitNotifier = {
      onEnterHumanWait: vi.fn(),
      onLeaveHumanWait: vi.fn(),
      onHumanWaitFailed: vi.fn(),
    };
    setRunWaitNotifier(notifier);
    await dispatchRunWaitTransition({
      runId: "R1",
      from: "pending_approval",
      to: "failed",
      humanWaitGate: false,
    });
    expect(notifier.onHumanWaitFailed).toHaveBeenCalledWith({ runId: "R1" });
    expect(notifier.onLeaveHumanWait).not.toHaveBeenCalled();
    expect(notifier.onEnterHumanWait).not.toHaveBeenCalled();
  });

  // cinatra#6437 — the commit clears the park, so only the seam can say it stood.
  it("says that a failed leave ended the park of a produced review", async () => {
    const onHumanWaitFailed = vi.fn();
    setRunWaitNotifier({ onEnterHumanWait: vi.fn(), onLeaveHumanWait: vi.fn(), onHumanWaitFailed });
    await dispatchRunWaitTransition({
      runId: "R1",
      from: "pending_approval",
      to: "failed",
      humanWaitGate: false,
      producedReviewParkEnded: true,
    });
    expect(onHumanWaitFailed).toHaveBeenCalledWith({ runId: "R1", producedReviewParkEnded: true });
  });

  // cinatra#2413 — structural back-compat: a notifier/double that hasn't
  // wired the optional hook still gets SOME clear (never silently drops it).
  it("falls back to onLeaveHumanWait on a failed leave when onHumanWaitFailed is not wired", async () => {
    const notifier: RunWaitNotifier = {
      onEnterHumanWait: vi.fn(),
      onLeaveHumanWait: vi.fn(),
    };
    setRunWaitNotifier(notifier);
    await dispatchRunWaitTransition({
      runId: "R1",
      from: "pending_input",
      to: "failed",
      humanWaitGate: false,
    });
    expect(notifier.onLeaveHumanWait).toHaveBeenCalledWith({ runId: "R1" });
  });

  it("is a no-op for an ordinary transition", async () => {
    const notifier: RunWaitNotifier = {
      onEnterHumanWait: vi.fn(),
      onLeaveHumanWait: vi.fn(),
    };
    setRunWaitNotifier(notifier);
    await dispatchRunWaitTransition({
      runId: "R1",
      from: "queued",
      to: "running",
      humanWaitGate: false,
    });
    expect(notifier.onEnterHumanWait).not.toHaveBeenCalled();
    expect(notifier.onLeaveHumanWait).not.toHaveBeenCalled();
  });

  it("is a no-op when no host wired a notifier", async () => {
    await expect(
      dispatchRunWaitTransition({
        runId: "R1",
        from: "running",
        to: "pending_approval",
        humanWaitGate: false,
      }),
    ).resolves.toBeUndefined();
  });

  it("swallows a throwing notifier so a status transition can never fail", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRunWaitNotifier({
      onEnterHumanWait: () => {
        throw new Error("boom");
      },
      onLeaveHumanWait: vi.fn(),
    });
    await expect(
      dispatchRunWaitTransition({
        runId: "R1",
        from: "queued",
        to: "pending_approval",
        humanWaitGate: false,
      }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
