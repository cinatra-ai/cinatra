// What cancelBackgroundJob does since no job listens for a stop (cinatra#4866):
// it takes a job that has not started out of the queue, and its children that
// have not started. A job that runs stays, and nothing is stored about it.
import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeJob = { getState: () => Promise<string>; getDependencies: () => Promise<unknown>; remove: () => Promise<void> };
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

import { cancelBackgroundJob } from "@/lib/background-jobs";

let removed: string[];
function put(id: string, state: string, children: { processed?: string[]; unprocessed?: string[] } = {}) {
  const job: FakeJob = {
    getState: async () => state,
    getDependencies: async () => ({
      processed: Object.fromEntries((children.processed ?? []).map((child) => [child, {}])),
      unprocessed: children.unprocessed ?? [],
    }),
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

  it("takes out the children that have not started, then their parent, and leaves a child that runs", async () => {
    put("parent", "waiting-children", { processed: ["done"], unprocessed: ["waits", "runs"] });
    put("done", "completed");
    put("waits", "waiting");
    put("runs", "active");
    expect(await cancelBackgroundJob("parent")).toBe(true);
    expect(removed).toEqual(["done", "waits", "parent"]);
    expect(h.write.mock.calls, "A stored mark").toEqual([]);
  });

  it("answers false for an empty id and for a job that the queue does not hold, and stores nothing", async () => {
    expect(await cancelBackgroundJob(" ")).toBe(false);
    expect(await cancelBackgroundJob("nobody")).toBe(false);
    expect(h.write.mock.calls, "A stored mark").toEqual([]);
  });
});
