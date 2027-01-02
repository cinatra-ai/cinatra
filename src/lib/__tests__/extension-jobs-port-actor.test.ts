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
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { BACKGROUND_JOB_REGISTRY } from "@/lib/background-jobs-registry";
import { BACKGROUND_JOB_NAMES } from "@/lib/background-jobs-names";
import { CRM_POINTER_WRITER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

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
  async function expectInjectedActorRefused(payload: object) {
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
      // Cast on purpose: these are values the host refuses at run time.
      await expect(jobs().enqueue(JOB, bad as object)).rejects.toThrow(/payload must be a plain JSON object/);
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

describe("extension jobs port — a package queues only its own job names (cinatra#5249)", () => {
  const OPTED_IN = "made-up-core-job";
  const MADE_UP_CAPABILITY = "made-up-capability";
  const registry = BACKGROUND_JOB_REGISTRY as unknown as Record<string, unknown>;

  beforeEach(() => {
    __resetCapabilityRegistry();
    registry[OPTED_IN] = {
      ...BACKGROUND_JOB_REGISTRY[BACKGROUND_JOB_NAMES.CRM_POINTER_REPAIR],
      queueableByPackage: {
        providerOfCapability: MADE_UP_CAPABILITY,
        payloadPrincipal: { orgField: "orgId", userField: "userId" },
      },
    };
    return () => {
      delete registry[OPTED_IN];
      __resetCapabilityRegistry();
    };
  });

  function provide(packageName: string) {
    registerCapabilityProvider(MADE_UP_CAPABILITY, { packageName, impl: {} } as never);
  }

  it("queues a local name under the package's full name", async () => {
    await jobs().enqueue(JOB, { a: 1 });
    expect(lastAdd()?.name).toBe(`${PKG}/${JOB}`);
  });

  it("refuses core job names that do not opt in, and queues nothing", async () => {
    alsCurrent = hostActor;
    for (const name of [
      BACKGROUND_JOB_NAMES.AUDIT_RETENTION_ENFORCE,
      BACKGROUND_JOB_NAMES.LEASE_EXPIRY_FINALIZE,
      BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION,
      BACKGROUND_JOB_NAMES.AGENT_RUN_TRIGGER_RELEASE,
    ]) {
      await expect(jobs().enqueue(name, { runId: "r-1" })).rejects.toThrow(
        new RegExp(`cannot queue the core job "${name}"`),
      );
    }
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses another package's namespace and crafted local names, and queues nothing", async () => {
    for (const name of [
      "@other-vendor/other-extension/made-up-job",
      `${PKG}/made-up-job`,
      "other-extension/made-up-job",
      "made-up:job",
      "Made-Up-Job",
      "made..job",
      "made--job",
      "-made-up-job",
      "made_up_job",
      "__proto__",
      "",
      "a".repeat(65),
    ]) {
      await expect(jobs().enqueue(name, {})).rejects.toThrow(/is not a local job name/);
    }
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses a job name that is not a string", async () => {
    await expect(jobs().enqueue(42 as unknown as string, {})).rejects.toThrow(/job name must be a string/);
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("queues an opted-in core job for its capability provider when the payload ids are the actor's", async () => {
    // red-first-pin: queues an opted-in core job for its capability provider when the payload ids are the actor's
    alsCurrent = hostActor;
    provide(PKG);
    await jobs().enqueue(OPTED_IN, { orgId: "org-host", userId: "u-host-frame", type: "account" });
    expect(lastAdd()?.name).toBe(OPTED_IN);
    expect(wire()).toEqual({ orgId: "org-host", userId: "u-host-frame", type: "account", __actorContext: hostActor });
  });

  it("refuses an opted-in core job for a package that does not provide its capability", async () => {
    alsCurrent = hostActor;
    provide("@made-up-vendor/another-extension");
    await expect(
      jobs().enqueue(OPTED_IN, { orgId: "org-host", userId: "u-host-frame" }),
    ).rejects.toThrow(/only a provider of the capability it calls may queue it/);
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("refuses an opted-in core job whose payload ids are not the actor's, or with no actor", async () => {
    provide(PKG);
    alsCurrent = hostActor;
    for (const payload of [
      { orgId: "org-other", userId: "u-host-frame" },
      { orgId: "org-host", userId: "u-other" },
      { orgId: "org-host", userId: null },
      { userId: "u-host-frame" },
    ]) {
      await expect(jobs().enqueue(OPTED_IN, payload)).rejects.toThrow(/must be the organisation and person/);
    }
    alsCurrent = undefined;
    await expect(jobs().enqueue(OPTED_IN, { orgId: null, userId: null })).rejects.toThrow(
      /must be the organisation and person/,
    );
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it("queues crm-pointer-repair without a namespace only for the pointer writer provider", async () => {
    alsCurrent = hostActor;
    registerCapabilityProvider(CRM_POINTER_WRITER_CAPABILITY, {
      packageName: PKG,
      impl: { writePointer: async () => {} },
    });
    const payload = { orgId: "org-host", userId: "u-host-frame", type: "account", externalId: "ext-1", name: "Acme" };
    const other = createExtensionHostContext("@made-up-vendor/another-extension", ["jobs"]).jobs;
    await expect(other.enqueue("crm-pointer-repair", payload)).rejects.toThrow(
      /only a provider of the capability it calls may queue it/,
    );
    expect(queueAddMock).not.toHaveBeenCalled();
    await jobs().enqueue("crm-pointer-repair", payload);
    expect(lastAdd()?.name).toBe("crm-pointer-repair");
  });

  // A core job carries no run; an ordinary run's queues as before (cinatra#6310).
  it.each(["runId", "runAttempt"])("a test run queues no core job (run named by %s)", async (by) => {
    alsCurrent = hostActor;
    registerCapabilityProvider(CRM_POINTER_WRITER_CAPABILITY, { packageName: PKG, impl: { writePointer: async () => {} } });
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { isTestAgentRun } = await import("@/lib/authz/test-agent-run");
    const frame = { orgId: "org-host", ...(by === "runId" ? { runId: "run-1" } : { runAttempt: { runId: "run-1", resetGeneration: 0 } }) };
    const enqueue = () => mcpRequestContextStorage.run(frame as never, () =>
      jobs().enqueue("crm-pointer-repair", { orgId: "org-host", userId: "u-host-frame" }));
    vi.mocked(isTestAgentRun).mockResolvedValueOnce(true);
    expect(String(await enqueue().catch((refusal: unknown) => refusal))).toMatch(/being tried out before its approval/);
    expect(queueAddMock).not.toHaveBeenCalled();
    await enqueue();
    expect(lastAdd()?.data).not.toHaveProperty("__agentRun");
  });

  it("the pointer-repair job opts in through its capability; the maintenance and run jobs do not", () => {
    const handlers = BACKGROUND_JOB_REGISTRY as unknown as Record<string, { queueableByPackage?: unknown }>;
    expect(handlers[BACKGROUND_JOB_NAMES.CRM_POINTER_REPAIR]?.queueableByPackage).toEqual({
      // The registry writes the capability name as a literal; it must stay the SDK's.
      providerOfCapability: CRM_POINTER_WRITER_CAPABILITY,
      payloadPrincipal: { orgField: "orgId", userField: "userId" },
    });
    const optedIn = Object.entries(handlers)
      .filter(([name, h]) => name !== OPTED_IN && h.queueableByPackage !== undefined)
      .map(([name]) => name);
    expect(optedIn).toEqual([BACKGROUND_JOB_NAMES.CRM_POINTER_REPAIR]);
  });
});
