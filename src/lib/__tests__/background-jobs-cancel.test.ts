// What cancelBackgroundJob does since no job listens for a stop (cinatra#4866):
// it takes a job that has not started out of the queue. A job that runs stays,
// and nothing is stored about it. A job with children is not covered here.
// Below it: what an add with a job id that is used already does (cinatra#7454).
import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeJob = { getState: () => Promise<string>; remove: () => Promise<void> };
const h = vi.hoisted(() => ({ jobs: new Map<string, unknown>(), write: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("ioredis", () => ({
  default: class {
    on() {
      return this;
    }
    quit = async () => undefined;
  },
}));
vi.mock("bullmq", () => ({
  Queue: class {
    on() {
      return this;
    }
    waitUntilReady = async () => undefined;
    close = async () => undefined;
    getJob = async (id: string) => h.jobs.get(id);
    upsertJobScheduler = async () => undefined;
    add = async () => ({ id: "added" });
  },
  Worker: class {
    on() {
      return this;
    }
    waitUntilReady = async () => undefined;
    close = async () => undefined;
  },
  DelayedError: class extends Error {},
}));
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: h.write,
}));

import { BACKGROUND_JOB_NAMES, cancelBackgroundJob, enqueueBackgroundJob } from "@/lib/background-jobs";

let removed: string[];
function put(id: string, state: string) {
  const job: FakeJob = {
    getState: async () => state,
    remove: async () => void removed.push(id),
  };
  h.jobs.set(id, job);
}

beforeEach(() => {
  removed = [];
  h.jobs.clear();
  h.write.mockClear();
  globalThis.__cinatraBackgroundJobRuntime = undefined;
});

describe("cancelBackgroundJob", () => {
  it("takes a job that waits out of the queue, and stores nothing", async () => {
    put("job-1", "waiting");
    expect(await cancelBackgroundJob(" job-1 ")).toBe(true);
    expect(removed).toEqual(["job-1"]);
    // red-first-expect: A stored mark
    expect(h.write.mock.calls, "A stored mark").toEqual([]);
  });

  it("leaves a job that runs, and stores nothing", async () => {
    put("job-2", "active");
    expect(await cancelBackgroundJob("job-2")).toBe(true);
    expect(removed).toEqual([]);
    expect(h.write.mock.calls, "A stored mark").toEqual([]);
  });

  it("answers false for an empty id and for a job that the queue does not hold, and stores nothing", async () => {
    expect(await cancelBackgroundJob(" ")).toBe(false);
    expect(await cancelBackgroundJob("nobody")).toBe(false);
    expect(h.write.mock.calls, "A stored mark").toEqual([]);
  });
});

describe("enqueueBackgroundJob with a job id that the queue holds already", () => {
  const add = (id: string, overwriteIfStale?: boolean) =>
    enqueueBackgroundJob(BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION, { runId: "run" }, {
      jobId: id, inheritActorContext: false, ...(overwriteIfStale ? { overwriteIfStale } : {}),
    });

  // red-first-pin: keeps a job that waits or runs, and a finished one that nobody asked to replace
  it("takes a finished or failed job away first when the caller asks for it", async () => {
    put("done", "completed");
    put("broken", "failed");
    await add("done", true);
    await add("broken", true);
    expect(removed).toEqual(["done", "broken"]);
  });

  it("keeps a job that waits or runs, and a finished one that nobody asked to replace", async () => {
    put("waits", "waiting");
    put("runs", "active");
    put("done", "completed");
    await add("waits", true);
    await add("runs", true);
    await add("done");
    expect(removed).toEqual([]);
  });
});
