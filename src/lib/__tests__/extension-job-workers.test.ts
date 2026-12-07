// red-first-expect: Cannot find module
// cinatra#5075 — a package's job worker. A made-up package registers a worker
// through its real jobs port (`ctx.jobs.registerWorker`); the real outer job
// dispatcher (`__dispatchBackgroundJobForS2Tests`) hands a job queued under the
// package's namespaced name to THAT worker, run as the person who queued it
// (owner decision 1371 A), through the core registry dispatch and the
// boot-registered package-job dispatcher (`extension-job-dispatch.ts`). The
// boot-registered access slot is a stub —
// except in the "current standing" block, which installs the REAL slot
// (`extension-job-access.ts`) over held database edges (membership, actor rows,
// install rows, access decision) and a held queue.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/notifications-host", () => ({}));
vi.mock("@/lib/register-run-wait-notifier", () => ({}));
vi.mock("@/lib/background-jobs-notify", () => ({
  notifyJobLifecycle: vi.fn(async () => undefined),
  notifyJobStarted: vi.fn(async () => undefined),
}));

// Database edges of the real access slot (the "current standing" block).
const { orgRoleMock, canAccessMock, queuedJobs } = vi.hoisted(() => ({
  orgRoleMock: vi.fn<(orgId: string, userId: string) => Promise<string | undefined>>(),
  canAccessMock: vi.fn(async () => ({ allowed: true })),
  queuedJobs: [] as Array<{ name: string; data: Record<string, unknown> }>,
}));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAuthSession: async () => null,
  getActorContext: async () => null,
  resolveOrgRoleForUser: orgRoleMock,
}));
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readOrgsWithTeamsForUser: async () => [],
  readProjectGrantsForUser: async () => [],
  readUserIsPlatformAdmin: async () => false,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readInstalledExtensionsByPackageName: async () => [
    {
      id: "install-made-up",
      kind: "connector",
      status: "active",
      organizationId: "org-person",
      ownerLevel: "organization",
      ownerId: "org-person",
    },
  ],
}));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  canExtensionAccess: canAccessMock,
}));
// Queue edge: the queue holds what is added (wire data), no Redis.
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<typeof import("bullmq")>();
  class HeldQueue {
    async add(name: string, data: Record<string, unknown>) {
      queuedJobs.push({ name, data: JSON.parse(JSON.stringify(data)) });
      return { id: `held-${queuedJobs.length}` };
    }
    async getJob() {
      return null;
    }
    async waitUntilReady() {}
    async close() {}
  }
  class InertWorker {
    on() {
      return this;
    }
    async waitUntilReady() {}
    async close() {}
  }
  class InertQueueEvents {
    on() {
      return this;
    }
    async close() {}
  }
  return { ...actual, Queue: HeldQueue, Worker: InertWorker, QueueEvents: InertQueueEvents };
});
vi.mock("ioredis", () => ({
  default: class InertRedis {
    on() {
      return this;
    }
    async quit() {
      return "OK";
    }
  },
}));

import type { Job } from "bullmq";
import { UnrecoverableError } from "bullmq";
import { getActorContext, withActorContext } from "@cinatra-ai/llm/actor-context";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { __dispatchBackgroundJobForS2Tests as dispatch, BACKGROUND_JOB_NAMES } from "@/lib/background-jobs";
import { createExtensionHostContext, createExtensionProbeHostContext } from "@/lib/extension-host-context";
import { getRecipientForJob } from "@cinatra-ai/notifications/server";
// The two boot modules are read when a test needs them, so this file still
// loads on a tree that lacks them (the red-first gate runs it there).
const loadJobAccess = () => import("../extension-job-access");
const loadJobDispatch = () => import("../extension-job-dispatch");

const PKG = "@made-up-vendor/made-up-worker-extension";
const OTHER = "@made-up-vendor/other-worker-extension";
const LOCAL = "made-up-sync";
const WORKERS_KEY = Symbol.for("@cinatra-ai/host:extension-job-workers");

const person: ActorContext = {
  principalType: "HumanUser",
  principalId: "u-person",
  organizationId: "org-person",
  platformRole: "member",
  orgRole: "member",
  authSource: "ui",
  policyVersion: POLICY_VERSION,
};

type Access = (packageName: string, actor: ActorContext) => Promise<{ actor: ActorContext } | { refused: string }>;
const slots = globalThis as unknown as {
  __cinatraExtensionJobAccess?: Access;
  __cinatraExtensionJobDispatch?: (job: Job, jobId: string) => Promise<void>;
} & Record<symbol, unknown>;

function register(packageName: string, local: string, handler: (payload: unknown) => Promise<void>) {
  const ctx = createExtensionHostContext(packageName, ["jobs"]);
  expect(() => ctx.jobs.registerWorker(local, handler)).not.toThrow();
}

function job(name: string, data: Record<string, unknown>): Job {
  return { name, id: "job-1", data } as unknown as Job;
}

let accessMock: ReturnType<typeof vi.fn<Access>>;

beforeEach(async () => {
  accessMock = vi.fn<Access>(async (_packageName, actor) => ({ actor }));
  slots.__cinatraExtensionJobAccess = accessMock;
  (await loadJobDispatch()).registerExtensionJobDispatch();
  (slots[WORKERS_KEY] as Map<string, unknown> | undefined)?.clear();
});

afterEach(() => {
  delete slots.__cinatraExtensionJobAccess;
  delete slots.__cinatraExtensionJobDispatch;
  (slots[WORKERS_KEY] as Map<string, unknown> | undefined)?.clear();
});

describe("extension job workers (cinatra#5075)", () => {
  it("hands the package's job to its worker, as the person who queued it, with the plain payload", async () => {
    const seen: { payload: unknown; actor: unknown }[] = [];
    register(PKG, LOCAL, async (payload) => {
      seen.push({ payload, actor: getActorContext() });
    });
    await dispatch(job(`${PKG}/${LOCAL}`, { a: 1, nested: { b: "x" }, __actorContext: person }));
    expect(seen).toEqual([{ payload: { a: 1, nested: { b: "x" } }, actor: person }]);
    expect(accessMock).toHaveBeenCalledWith(PKG, person);
  });

  it("another package cannot receive it", async () => {
    const other = vi.fn(async () => undefined);
    register(OTHER, LOCAL, other);
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(UnrecoverableError);
    expect(String(outcome)).toMatch(/no worker is registered for it/);
    expect(other).not.toHaveBeenCalled();
  });

  it("refuses a job whose package is not switched on for the person, before the worker runs", async () => {
    const handler = vi.fn(async () => undefined);
    register(PKG, LOCAL, handler);
    accessMock.mockResolvedValue({ refused: "its package is not switched on for the person who queued it." });
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(UnrecoverableError);
    expect(String(outcome)).toMatch(/not switched on/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses when the switched-on check is not registered (fail-closed)", async () => {
    const handler = vi.fn(async () => undefined);
    register(PKG, LOCAL, handler);
    delete slots.__cinatraExtensionJobAccess;
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(UnrecoverableError);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a job with no person behind it, before the worker or the access check runs", async () => {
    const handler = vi.fn(async () => undefined);
    register(PKG, LOCAL, handler);
    for (const data of [{}, { __actorContext: { ...person, principalType: "ServiceAccount" } }]) {
      const outcome = await dispatch(job(`${PKG}/${LOCAL}`, data)).then(
        () => "ran",
        (err: unknown) => err,
      );
      expect(outcome).toBeInstanceOf(UnrecoverableError);
      expect(String(outcome)).toMatch(/no person queued it/);
    }
    expect(handler).not.toHaveBeenCalled();
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("a worker's throw is an ordinary job failure (retried by the job's own attempts), not a refusal", async () => {
    register(PKG, LOCAL, async () => {
      throw new Error("made-up worker failure");
    });
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(UnrecoverableError);
    expect(String(outcome)).toMatch(/made-up worker failure/);
  });

  it("refuses a worker under a name that is not a local job name", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    for (const name of [`${OTHER}/${LOCAL}`, "a/b", "Made-Up", ""]) {
      expect(() => ctx.jobs.registerWorker(name, async () => {})).toThrow(/is not a local job name/);
    }
  });

  it("the register probe's registerWorker registers nothing", async () => {
    const { ctx } = createExtensionProbeHostContext(PKG, ["jobs"]);
    expect(() => ctx.jobs.registerWorker(LOCAL, async () => {})).not.toThrow();
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(String(outcome)).toMatch(/no worker is registered for it/);
  });

  it("refuses a package job when the package-job dispatcher is not registered (fail-closed)", async () => {
    const handler = vi.fn(async () => undefined);
    register(PKG, LOCAL, handler);
    delete slots.__cinatraExtensionJobDispatch;
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(UnrecoverableError);
    expect(String(outcome)).toMatch(/package-job dispatcher is not registered/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("a core job still goes to the core registry handling, never to the package-job dispatcher", async () => {
    const packageDispatch = vi.fn(async () => undefined);
    slots.__cinatraExtensionJobDispatch = packageDispatch;
    const outcome = await dispatch(job(BACKGROUND_JOB_NAMES.TWENTY_POINTER_REPAIR, { __actorContext: person })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(String(outcome)).toMatch(/Invalid payload for background job/);
    expect(packageDispatch).not.toHaveBeenCalled();
  });
});

describe("a package job runs with the person's CURRENT standing (cinatra#5075)", () => {
  const admin: ActorContext = { ...person, orgRole: "org_admin", platformRole: "member" };

  beforeEach(async () => {
    (await loadJobAccess()).registerExtensionJobAccess();
    orgRoleMock.mockReset();
    canAccessMock.mockClear();
    queuedJobs.length = 0;
  });

  it("a person demoted after queuing: the worker runs with the current role, not the queued one", async () => {
    orgRoleMock.mockResolvedValue("member");
    const seen: (ActorContext | undefined)[] = [];
    register(PKG, LOCAL, async () => {
      seen.push(getActorContext());
    });
    await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: admin }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      principalType: "HumanUser",
      principalId: admin.principalId,
      organizationId: admin.organizationId,
      orgRole: "member",
    });
    expect(orgRoleMock).toHaveBeenCalledWith(admin.organizationId, admin.principalId);
  });

  it("a person removed from the organisation after queuing: refused, the worker does not run", async () => {
    orgRoleMock.mockResolvedValue(undefined);
    const handler = vi.fn(async () => undefined);
    register(PKG, LOCAL, handler);
    const outcome = await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: admin })).then(
      () => "ran",
      (err: unknown) => err,
    );
    expect(outcome).toBeInstanceOf(UnrecoverableError);
    expect(String(outcome)).toMatch(/no longer a member of its organisation/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("a worker that queues a job from inside its run is refused, and nothing is queued", async () => {
    orgRoleMock.mockResolvedValue("member");
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    const outcomes: unknown[] = [];
    ctx.jobs.registerWorker(LOCAL, async () => {
      outcomes.push(
        await ctx.jobs.enqueue(LOCAL, { again: true }, { delay: 86_400_000 }).then(
          () => "queued",
          (err: unknown) => err,
        ),
      );
    });
    await dispatch(job(`${PKG}/${LOCAL}`, { __actorContext: person }));
    expect(outcomes).toHaveLength(1);
    expect(String(outcomes[0])).toMatch(/a job cannot be queued from inside a job worker/);
    expect(queuedJobs).toEqual([]);
  });

  it("a job a person queues still runs, as that person, with the payload", async () => {
    orgRoleMock.mockResolvedValue("member");
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    const seen: { payload: unknown; actor: ActorContext | undefined }[] = [];
    ctx.jobs.registerWorker(LOCAL, async (payload) => {
      seen.push({ payload, actor: getActorContext() });
    });
    await withActorContext(person, () => ctx.jobs.enqueue(LOCAL, { n: 1 }));
    expect(queuedJobs.map((j) => j.name)).toEqual([`${PKG}/${LOCAL}`]);
    await dispatch(job(queuedJobs[0]!.name, queuedJobs[0]!.data));
    expect(seen).toEqual([
      {
        payload: { n: 1 },
        actor: expect.objectContaining({ principalId: person.principalId, organizationId: person.organizationId }),
      },
    ]);
  });
});

// cinatra#5577 — the notices of a package job go to the person the HOST attached
// when the job was queued through the real jobs port, never to a person the
// package names in its own payload.
describe("a package job's notices go to the person who queued it (cinatra#5577)", () => {
  beforeEach(() => {
    queuedJobs.length = 0;
  });

  it("queued by a person with a payload naming another person: that person is never notified", async () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    await withActorContext(person, () => ctx.jobs.enqueue(LOCAL, { initiatorUserId: "u-somebody-else" }));
    expect(queuedJobs).toHaveLength(1);
    const { name, data } = queuedJobs[0]!;
    for (const status of ["started", "completed", "failed"] as const) {
      expect(getRecipientForJob({ jobName: name, jobData: data, status })).toEqual({
        kind: "user",
        userId: person.principalId,
      });
    }
  });

  it("queued outside any person's frame: nobody is notified, whatever the payload says", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    await ctx.jobs.enqueue(LOCAL, { initiatorUserId: "u-somebody-else" });
    expect(queuedJobs).toHaveLength(1);
    const { name, data } = queuedJobs[0]!;
    expect(data.__actorContext).toBeUndefined();
    for (const status of ["started", "completed", "failed"] as const) {
      expect(getRecipientForJob({ jobName: name, jobData: data, status })).toBeNull();
    }
    warnSpy.mockRestore();
  });
});
