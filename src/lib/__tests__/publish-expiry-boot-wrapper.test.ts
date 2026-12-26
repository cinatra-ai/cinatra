// cinatra#4150: the publish-decision sweep rides the resume-delivery loop. This drives the
// REAL `seed-artifact-review-resume-delivery` phase of src/lib/boot/phases/system-loops.ts
// with its dynamic imports mocked, takes the sweep it registers, and runs it: the publish
// pass runs first in each cycle, a failed pass is logged by its error name only, and the
// resume drain still runs after it. cinatra#6437: that pass expires nothing any more (a
// publish decision waits for a person without end). cinatra#5983: the dead-sender sweep
// rides the same loop, after the publish pass and before the drain, and its fault is
// handled the same way.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  order: [] as string[],
  register: vi.fn(),
  enqueue: vi.fn(async () => undefined),
  expiry: vi.fn(async (): Promise<void> => undefined),
  deadSenders: vi.fn(async (): Promise<void> => undefined),
  drain: vi.fn(async (): Promise<unknown> => ({ delivered: 0 })),
}));

vi.mock("@/lib/background-jobs-registry", () => ({
  registerArtifactReviewResumeDeliveryRunner: h.register,
}));
vi.mock("@cinatra-ai/agents/artifact-review-resume-delivery", () => ({
  sweepPublishDecisionsOnce: h.expiry,
  sweepDeadSendersOnce: h.deadSenders,
  sweepArtifactReviewResumeIntents: h.drain,
}));
vi.mock("@/lib/background-jobs", async () => {
  const names = await vi.importActual<typeof import("@/lib/background-jobs-names")>(
    "@/lib/background-jobs-names",
  );
  return {
    BACKGROUND_JOB_NAMES: names.BACKGROUND_JOB_NAMES,
    ARTIFACT_REVIEW_RESUME_DELIVERY_LOOP_JOB_ID: names.ARTIFACT_REVIEW_RESUME_DELIVERY_LOOP_JOB_ID,
    enqueueBackgroundJob: h.enqueue,
  };
});

import { systemLoopPhases } from "@/lib/boot/phases/system-loops";

async function registeredSweep(): Promise<() => Promise<unknown>> {
  const phase = systemLoopPhases().find((p) => p.name === "seed-artifact-review-resume-delivery");
  expect(phase).toBeDefined();
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await phase!.run();
  } finally {
    log.mockRestore();
  }
  expect(h.register).toHaveBeenCalledTimes(1);
  return (h.register.mock.calls[0]![0] as { sweep: () => Promise<unknown> }).sweep;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.order.length = 0;
  h.expiry.mockImplementation(async () => {
    h.order.push("expiry");
  });
  h.deadSenders.mockImplementation(async () => {
    h.order.push("dead-senders");
  });
  h.drain.mockImplementation(async () => {
    h.order.push("drain");
    return { delivered: 0 };
  });
});

// red-first-expect: to deeply equal [ 'expiry', 'dead-senders', 'drain' ]
describe("the publish-decision sweep on the resume-delivery loop", () => {
  it("runs the publish pass first, then the resume drain, and returns the drain's summary", async () => {
    const sweep = await registeredSweep();
    expect(await sweep()).toEqual({ delivered: 0 });
    expect(h.order).toEqual(["expiry", "dead-senders", "drain"]);
  });

  it("a failed publish pass is logged by its error name only, and the resume drain still runs", async () => {
    const sweep = await registeredSweep();
    h.expiry.mockImplementationOnce(async () => {
      h.order.push("expiry");
      throw new TypeError("db down at run-1");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await sweep()).toEqual({ delivered: 0 });
      expect(error).toHaveBeenCalledWith("[publish-decision-sweep] pass failed:", "TypeError");
      expect(error.mock.calls.flat().map(String).join("\n")).not.toMatch(/db down|run-1/);
    } finally {
      error.mockRestore();
    }
    expect(h.order).toEqual(["expiry", "dead-senders", "drain"]);
  });

  it("cinatra#5983: a failed dead-sender pass is logged by its error name only, and the resume drain still runs", async () => {
    const sweep = await registeredSweep();
    h.deadSenders.mockImplementationOnce(async () => {
      h.order.push("dead-senders");
      throw new TypeError("db down at run-2");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await sweep()).toEqual({ delivered: 0 });
      expect(error).toHaveBeenCalledWith("[dead-sender-sweep] pass failed:", "TypeError");
      expect(error.mock.calls.flat().map(String).join("\n")).not.toMatch(/db down|run-2/);
    } finally {
      error.mockRestore();
    }
    expect(h.order).toEqual(["expiry", "dead-senders", "drain"]);
  });

  it("a fault of the resume drain itself is not swallowed by the wrapper", async () => {
    const sweep = await registeredSweep();
    h.drain.mockRejectedValueOnce(new Error("drain down"));
    await expect(sweep()).rejects.toThrow("drain down");
  });
});
