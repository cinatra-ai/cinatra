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

  it("a nested __actorContext is inert data; the host's actor is on top", async () => {
    // red-first-pin: a nested __actorContext is inert data; the host's actor is on top
    alsCurrent = hostActor;
    await jobs().enqueue(JOB, { inner: { __actorContext: forgedActor } });
    expect(lastAdd()?.data.__actorContext).toEqual(hostActor);
    expect(lastAdd()?.data.inner).toEqual({ __actorContext: forgedActor });
  });

  it("a job queued with no actor in scope carries no actor (as before)", async () => {
    // red-first-pin: a job queued with no actor in scope carries no actor (as before)
    await jobs().enqueue(JOB, { a: 1 });
    const add = lastAdd();
    expect(add?.data.__actorContext).toBeUndefined();
    expect(add?.data.a).toBe(1);
  });
});

// What goes on the queue's wire: BullMQ writes job data with JSON.stringify.
function wire(): Record<string, unknown> | undefined {
  const calls = queueAddMock.mock.calls;
  if (!calls.length) return undefined;
  return JSON.parse(JSON.stringify(calls[calls.length - 1]![1])) as Record<string, unknown>;
}

describe("extension jobs port — the payload is plain data read once (cinatra#5249)", () => {
  function toJsonPayload() {
    return {
      a: 1,
      toJSON() {
        return { a: 1, __actorContext: forgedActor };
      },
    };
  }

  // The injected actor is seen in the one JSON read and refused: nothing reaches
  // the wire, so the wire never carries it.
  async function expectInjectedActorRefused(payload: unknown) {
    const outcome = await jobs()
      .enqueue(JOB, payload)
      .then(
        () => "queued",
        (err: Error) => err.message,
      );
    expect(wire()?.__actorContext).not.toEqual(forgedActor);
    expect(outcome).toMatch(/payload key "__actorContext" is not allowed/);
    expect(queueAddMock).not.toHaveBeenCalled();
  }

  it("an own toJSON cannot put a forged actor on the wire (host actor present)", async () => {
    alsCurrent = hostActor;
    await expectInjectedActorRefused(toJsonPayload());
  });

  it("an own toJSON cannot put a forged actor on the wire (no host actor)", async () => {
    await expectInjectedActorRefused(toJsonPayload());
  });

  it("a Proxy payload cannot put a forged actor on the wire", async () => {
    alsCurrent = hostActor;
    await expectInjectedActorRefused(new Proxy(toJsonPayload(), {}));
  });

  it("a toJSON that answers without an actor: the wire carries the host's actor", async () => {
    alsCurrent = hostActor;
    const payload = {
      a: 1,
      toJSON() {
        return { a: 2 };
      },
    };
    await jobs().enqueue(JOB, payload);
    expect(wire()).toEqual({ a: 2, __actorContext: hostActor });
  });

  it("a getter is read once: the wire carries the first answer", async () => {
    // red-first-pin: a getter is read once: the wire carries the first answer
    alsCurrent = hostActor;
    let reads = 0;
    const payload = {
      get n() {
        reads += 1;
        return reads;
      },
    };
    await jobs().enqueue(JOB, payload);
    expect(wire()?.n).toBe(1);
    expect(wire()?.__actorContext).toEqual(hostActor);
  });

  it("refuses a top-level __actorContext in a plain payload and queues nothing", async () => {
    alsCurrent = hostActor;
    await expect(jobs().enqueue(JOB, { a: 1, __actorContext: forgedActor })).rejects.toThrow(
      /payload key "__actorContext" is not allowed/,
    );
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses an array, null and a primitive payload and queues nothing", async () => {
    for (const bad of [[1, 2], null, 5, "text"]) {
      await expect(jobs().enqueue(JOB, bad)).rejects.toThrow(/payload must be a plain JSON object/);
    }
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses a cyclic payload and queues nothing", async () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    await expect(jobs().enqueue(JOB, cyclic)).rejects.toThrow(/payload cannot be serialised as JSON/);
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("an undefined payload is queued as an empty object", async () => {
    // red-first-pin: an undefined payload is queued as an empty object
    await jobs().enqueue(JOB, undefined);
    expect(wire()).toEqual({});
  });

  it("a plain payload of strings, numbers and nulls reaches the wire unchanged", async () => {
    // red-first-pin: a plain payload of strings, numbers and nulls reaches the wire unchanged
    const payload = { type: "account", externalId: "ext-1", name: "Made Up Ltd", orgId: "org-x", userId: null, n: 3 };
    await jobs().enqueue(JOB, payload, { attempts: 5, backoff: { type: "exponential", delay: 30_000 } });
    expect(wire()).toEqual(payload);
    expect(lastAdd()?.opts).toEqual({ attempts: 5, backoff: { type: "exponential", delay: 30_000 } });
  });
});
