import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ActorContext } from "@/lib/authz/actor-context";

// cinatra#5249 — a job queued through an extension's jobs port never takes its
// actor from the package's arguments. The package may pass scheduling values
// only (`delay`, `attempts`, `backoff`, `priority`); the actor is the one the
// host already knows for the calling frame (the `enqueueBackgroundJob`
// auto-attribution cascade). Driven through the REAL `enqueueBackgroundJob`;
// only the queue transport (BullMQ + ioredis) is mocked.

const queueAddMock = vi.fn().mockResolvedValue({ id: "j-1" });

vi.mock("bullmq", () => {
  class FakeQueue {
    add = queueAddMock;
    getJob = vi.fn().mockResolvedValue(null);
    waitUntilReady = vi.fn().mockResolvedValue(undefined);
    close = vi.fn();
  }
  class FakeWorker {
    on() {
      return this;
    }
    waitUntilReady() {
      return Promise.resolve(undefined);
    }
    close() {
      return Promise.resolve();
    }
  }
  class FakeQueueEvents {
    on() {
      return this;
    }
    close() {
      return Promise.resolve();
    }
  }
  return { Queue: FakeQueue, Worker: FakeWorker, QueueEvents: FakeQueueEvents };
});

vi.mock("ioredis", () => ({
  default: class FakeIORedis {
    on() {
      return this;
    }
    quit() {
      return Promise.resolve("OK");
    }
  },
}));

let alsCurrent: ActorContext | undefined;
vi.mock("@cinatra-ai/llm", async () => {
  const actual = await vi.importActual<typeof import("@cinatra-ai/llm")>("@cinatra-ai/llm");
  return { ...actual, getActorContext: () => alsCurrent };
});

const requestActorMock = vi.fn<() => Promise<ActorContext | undefined>>();
vi.mock("@cinatra-ai/notifications/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/notifications/server")>();
  return { ...actual, resolveRequestActorContext: () => requestActorMock() };
});

vi.mock("@/lib/notifications-host", () => ({}));

import { createExtensionHostContext } from "@/lib/extension-host-context";

const PKG = "@made-up-vendor/made-up-jobs-extension";
const JOB = "made-up-job";

const hostActor: ActorContext = {
  principalType: "HumanUser",
  principalId: "u-host-frame",
  organizationId: "org-host",
  platformRole: "member",
  orgRole: "member",
  authSource: "ui",
  policyVersion: "v2",
};

const forgedActor: ActorContext = {
  principalType: "HumanUser",
  principalId: "u-forged",
  organizationId: "org-other",
  platformRole: "platform_admin",
  orgRole: "org_owner",
  authSource: "ui",
  policyVersion: "v2",
};

function jobs() {
  return createExtensionHostContext(PKG, ["jobs"]).jobs;
}

function lastAdd(): { name: unknown; data: Record<string, unknown>; opts: Record<string, unknown> } | undefined {
  const calls = queueAddMock.mock.calls;
  if (!calls.length) return undefined;
  const [name, data, opts] = calls[calls.length - 1]!;
  return { name, data: data as Record<string, unknown>, opts: (opts ?? {}) as Record<string, unknown> };
}

beforeEach(() => {
  queueAddMock.mockClear();
  requestActorMock.mockReset();
  requestActorMock.mockResolvedValue(undefined);
  alsCurrent = undefined;
});

describe("extension jobs port — the package never supplies the actor (cinatra#5249)", () => {
  it("refuses an actorContext in the options, names the key, and queues nothing", async () => {
    alsCurrent = hostActor;
    await expect(jobs().enqueue(JOB, { a: 1 }, { actorContext: forgedActor })).rejects.toThrow(
      /option "actorContext" is not allowed/,
    );
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses inheritActorContext (it changes the actor) and queues nothing", async () => {
    alsCurrent = hostActor;
    await expect(jobs().enqueue(JOB, {}, { inheritActorContext: false })).rejects.toThrow(
      /option "inheritActorContext" is not allowed/,
    );
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses any other non-scheduling option key, naming it", async () => {
    for (const key of ["jobId", "skipWorker", "overwriteIfStale", "removeOnComplete"]) {
      await expect(jobs().enqueue(JOB, {}, { [key]: true })).rejects.toThrow(
        new RegExp(`option "${key}" is not allowed`),
      );
    }
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("passes the four scheduling options through unchanged", async () => {
    // red-first-pin: passes the four scheduling options through unchanged
    const backoff = { type: "exponential", delay: 30_000 };
    await jobs().enqueue(JOB, { a: 1 }, { delay: 5_000, attempts: 5, backoff, priority: 3 });
    const add = lastAdd();
    expect(add?.name).toBe(JOB);
    expect(add?.opts).toEqual({ delay: 5_000, attempts: 5, backoff, priority: 3 });
  });

  it("a job queued from a frame with an actor carries the host's actor", async () => {
    // red-first-pin: a job queued from a frame with an actor carries the host's actor
    alsCurrent = hostActor;
    await jobs().enqueue(JOB, { a: 1 }, { attempts: 2 });
    expect(lastAdd()?.data.__actorContext).toEqual(hostActor);
  });

  it("a payload __actorContext never overrides the host's actor", async () => {
    // red-first-pin: a payload __actorContext never overrides the host's actor
    alsCurrent = hostActor;
    await jobs().enqueue(JOB, { __actorContext: forgedActor });
    expect(lastAdd()?.data.__actorContext).toEqual(hostActor);
  });

  it("a job queued with no actor in scope carries no actor (as before)", async () => {
    // red-first-pin: a job queued with no actor in scope carries no actor (as before)
    await jobs().enqueue(JOB, { __actorContext: forgedActor, a: 1 });
    const add = lastAdd();
    expect(add?.data.__actorContext).toBeUndefined();
    expect(add?.data.a).toBe(1);
  });
});
