import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { Job } from "bullmq";

// cinatra#5075 — the extension jobs port (`ctx.jobs.registerWorker`) is real:
// an extension that holds the `jobs` grant registers a worker under a job name
// namespaced by its OWN package name, the host dispatcher routes a job of that
// name to that worker, and the capability teardown (every retire path and a
// superseded activation) retires it. The package names here are made up on
// purpose: core knows none of them, so the road must hold for ANY extension.
//
// Before the change every case here fails: the port throws "not supported", or
// an export this change adds (extensionJobName, listExtensionJobWorkers,
// commitExtensionJobWorkerStage, runStaticActivationSettlingJobWorkers,
// __resetExtensionJobWorkers) is not a function, or an assertion fails (the
// enqueue options and the per-organisation dispatch check).
// red-first-expect: ctx.jobs.registerWorker is not supported
// red-first-expect: is not a function

vi.mock("server-only", () => ({}));

// The queue: `ctx.jobs.enqueue` reaches `enqueueBackgroundJob` through a dynamic
// import; the spy records exactly what the port hands the queue and then runs
// the REAL `enqueueBackgroundJob` (its actor attribution and payload wrapping).
// Only the queue library's transport is stubbed: the BullMQ runtime slot holds a
// fake whose `queue.add` records the job (see `installFakeQueueRuntime`).
const { enqueueSpy, realEnqueue, rowsByPackage, serverEntries } = vi.hoisted(() => {
  const realEnqueue: { fn?: (...args: unknown[]) => Promise<string> } = {};
  return {
    realEnqueue,
    enqueueSpy: vi.fn(async (...args: unknown[]) => realEnqueue.fn!(...args)),
    rowsByPackage: new Map<string, Array<Record<string, unknown>>>(),
    serverEntries: {} as Record<string, { load: () => Promise<unknown> }>,
  };
});
vi.mock("@/lib/background-jobs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  realEnqueue.fn = actual.enqueueBackgroundJob as (...args: unknown[]) => Promise<string>;
  return { ...actual, enqueueBackgroundJob: enqueueSpy };
});
// The canonical install rows the dispatcher reads to decide whether the package
// is live for the job's organisation.
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readInstalledExtensionsByPackageName: vi.fn(async (packageName: string) => rowsByPackage.get(packageName) ?? []),
}));
// The static loader's server-entry map: the made-up packages' modules are put
// here per test, so the REAL host activation path (the shared driver, the host
// ctx factory and the per-activation worker settle) runs them.
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_EXTENSION_SERVER_ENTRIES: serverEntries,
}));
// Same narrowing the teardown invariant test applies: the teardown module pulls
// the object-types teardown, whose heavy `@cinatra-ai/objects` barrel is
// replaced by its narrow registry entry (the same `Symbol.for` singleton).
vi.mock("@cinatra-ai/objects", async () => {
  const registry = await import("@cinatra-ai/objects/registry");
  const { objectTypeIdsForFamily } = await import("../../../packages/objects/src/taxonomy");
  return { ...registry, objectTypeIdsForFamily };
});

import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
} from "../extension-host-context";
import {
  dispatchRegisteredJob,
  ExtensionJobPackageNotLiveError,
  ExtensionJobWorkerUnavailableError,
} from "../background-jobs-registry";
import { BACKGROUND_JOB_NAMES } from "../background-jobs-names";
import {
  EXTENSION_JOB_NAME_PREFIX,
  EXTENSION_JOB_PAYLOAD_KEY,
  extensionJobName,
  listExtensionJobWorkers,
  commitExtensionJobWorkerStage,
  __resetExtensionJobWorkers,
} from "../extension-capabilities-registry";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import type { ActorContext } from "@/lib/authz/actor-context";
import { teardownExtensionCapabilities } from "../extension-capability-teardown";
import { runStaticActivationSettlingJobWorkers } from "../static-bundle-loader";

const PKG = "@made-up-vendor/ledger-sync-connector";
const OTHER_PKG = "made-up-other-connector";
const LOCAL = "reconcile";

function jobOf(name: string, data: Record<string, unknown> = {}, id = "job-1"): Job {
  return { name, data, id } as unknown as Job;
}

/** A job enqueued under an actor of organisation `organizationId`. */
function orgJobOf(name: string, organizationId: string, data: Record<string, unknown> = {}): Job {
  return jobOf(name, { ...data, __actorContext: { principalType: "HumanUser", principalId: "u-1", organizationId } });
}

/** Register a worker on a fresh ctx and commit it, as a successful activation does. */
function registerLive(packageName: string, localName: string, handler: (payload: unknown) => Promise<void>): void {
  const ctx = createExtensionHostContext(packageName, ["jobs"]);
  ctx.jobs.registerWorker(localName, handler);
  commitExtensionJobWorkerStage(ctx);
}

const platformRow = (status = "active") => ({
  id: "row-platform",
  status,
  organizationId: null,
  ownerLevel: "platform",
  ownerId: null,
  isDefault: true,
});
const workspaceRow = (status = "active") => ({
  id: "row-workspace",
  status,
  organizationId: null,
  ownerLevel: "workspace",
  ownerId: null,
  isDefault: true,
});
const orgRow = (organizationId: string, status = "active") => ({
  id: `row-${organizationId}`,
  status,
  organizationId,
  ownerLevel: "organization",
  ownerId: organizationId,
  isDefault: true,
});

/** Activate one made-up package through the real static activation path. */
async function activateThroughLoader(packageName: string, mod: Record<string, unknown>) {
  serverEntries[packageName] = { load: async () => mod };
  return runStaticActivationSettlingJobWorkers([
    { packageName, serverEntry: "./register.mjs", requestedHostPorts: ["jobs"] },
  ]);
}

/** What the fake queue transport received, one entry per `queue.add`. */
const queued: Array<{ name: string; data: unknown; opts: unknown }> = [];

/**
 * Put a fake BullMQ runtime in the queue's runtime slot: the REAL
 * `enqueueBackgroundJob` runs unchanged and its `queue.add` lands here, with the
 * data serialised the way BullMQ stores it (JSON).
 */
function installFakeQueueRuntime(): void {
  const add = vi.fn(async (name: string, data: unknown, opts: unknown) => {
    queued.push({ name, data: JSON.parse(JSON.stringify(data)) as unknown, opts });
    return { id: `fake-${queued.length}` };
  });
  (globalThis as unknown as { __cinatraBackgroundJobRuntime?: unknown }).__cinatraBackgroundJobRuntime = {
    version: `${process.pid}-${process.env.CINATRA_RUNTIME_BOOT_TS ?? "boot"}`,
    queue: { add, getJob: vi.fn(async () => null), close: vi.fn(async () => {}) },
    worker: { close: vi.fn(async () => {}) },
    waitUntilReady: Promise.resolve(),
    workerWaitUntilReady: Promise.resolve(),
    abortControllers: new Map(),
    abortPollers: new Map(),
    skillMatchScheduleRegistered: true,
    skillMatchDriftSamplerRegistered: true,
  };
}

/** The job the fake transport last received, as the worker would pick it up. */
function lastQueuedJob(): Job {
  const last = queued[queued.length - 1];
  if (!last) throw new Error("nothing was queued");
  return jobOf(last.name, last.data as Record<string, unknown>, `fake-${queued.length}`);
}

beforeEach(() => {
  // Both made-up packages are installed instance-wide unless a test says otherwise.
  rowsByPackage.set(PKG, [platformRow()]);
  rowsByPackage.set(OTHER_PKG, [platformRow()]);
  installFakeQueueRuntime();
});

afterEach(() => {
  queued.length = 0;
  delete (globalThis as unknown as { __cinatraBackgroundJobRuntime?: unknown }).__cinatraBackgroundJobRuntime;
  __resetExtensionJobWorkers();
  rowsByPackage.clear();
  for (const key of Object.keys(serverEntries)) delete serverEntries[key];
  enqueueSpy.mockClear();
  vi.restoreAllMocks();
});

describe("ctx.jobs.registerWorker — grant-gated, namespaced by the package", () => {
  it("a GRANTED package registers a worker under ext:<package>:<name>", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    expect(() => ctx.jobs.registerWorker(LOCAL, async () => {})).not.toThrow();
    commitExtensionJobWorkerStage(ctx);
    const name = extensionJobName(PKG, LOCAL);
    expect(name).toBe(`${EXTENSION_JOB_NAME_PREFIX}${PKG}:${LOCAL}`);
    expect(listExtensionJobWorkers()).toEqual([{ jobName: name, packageName: PKG, localName: LOCAL }]);
  });

  it("a package WITHOUT the jobs grant is refused and registers nothing", () => {
    const ctx = createExtensionHostContext(PKG, []);
    expect(() => ctx.jobs.registerWorker(LOCAL, async () => {})).toThrow(/NOT GRANTED/);
    commitExtensionJobWorkerStage(ctx);
    expect(listExtensionJobWorkers()).toEqual([]);
  });

  it("another package cannot register a worker under the first package's namespaced name", () => {
    registerLive(PKG, LOCAL, async () => {});
    const intruder = createExtensionHostContext(OTHER_PKG, ["jobs"]);
    expect(() => intruder.jobs.registerWorker(extensionJobName(PKG, LOCAL), async () => {})).toThrow(
      /own namespace/,
    );
    commitExtensionJobWorkerStage(intruder);
    // The first package's worker is untouched.
    expect(listExtensionJobWorkers()).toEqual([
      { jobName: extensionJobName(PKG, LOCAL), packageName: PKG, localName: LOCAL },
    ]);
  });

  it("a package may name its job fully qualified in its OWN namespace (same registration)", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    ctx.jobs.registerWorker(extensionJobName(PKG, LOCAL), async () => {});
    commitExtensionJobWorkerStage(ctx);
    expect(listExtensionJobWorkers().map((w) => w.jobName)).toEqual([extensionJobName(PKG, LOCAL)]);
  });

  it("an invalid local job name is refused", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    expect(() => ctx.jobs.registerWorker("", async () => {})).toThrow(/invalid job name/);
    expect(() => ctx.jobs.registerWorker("a:b", async () => {})).toThrow(/own namespace|invalid job name/);
    expect(() => ctx.jobs.registerWorker("ok", "not-a-function" as never)).toThrow(/handler/);
    commitExtensionJobWorkerStage(ctx);
    expect(listExtensionJobWorkers()).toEqual([]);
  });

  it("the register probe (hot-update pre-verify) accepts registerWorker but registers nothing live", () => {
    const { ctx } = createExtensionProbeHostContext(PKG, ["jobs"]);
    expect(() => ctx.jobs.registerWorker(LOCAL, async () => {})).not.toThrow();
    expect(listExtensionJobWorkers()).toEqual([]);
  });

  it("enqueue refuses a job name in another package's namespace", async () => {
    const ctx = createExtensionHostContext(OTHER_PKG, ["jobs"]);
    await expect(ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), {})).rejects.toThrow(/own namespace/);
  });

  it("no host job name uses the extension prefix", () => {
    for (const name of Object.values(BACKGROUND_JOB_NAMES)) {
      expect(name.startsWith(EXTENSION_JOB_NAME_PREFIX)).toBe(false);
    }
  });
});

describe("the host dispatcher routes an extension job to its package's worker", () => {
  it("a dispatched job reaches the worker with its payload (the host's __actorContext stays host-side)", async () => {
    const handler = vi.fn(async (payload: unknown) => {
      void payload;
    });
    registerLive(PKG, LOCAL, handler);
    await expect(
      dispatchRegisteredJob(
        jobOf(extensionJobName(PKG, LOCAL), {
          [EXTENSION_JOB_PAYLOAD_KEY]: { accountId: "a-1" },
          __actorContext: { principalType: "HumanUser" },
        }),
        "job-1",
      ),
    ).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ accountId: "a-1" });
  });

  it("a worker failure rejects the dispatch, so the queue records the job as failed like a host job", async () => {
    registerLive(PKG, LOCAL, async () => {
      throw new Error("ledger unreachable");
    });
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1")).rejects.toThrow(
      "ledger unreachable",
    );
  });

  it("a job of a package with no registered worker fails with the stated reason and runs no other worker", async () => {
    const otherHandler = vi.fn(async () => {});
    registerLive(OTHER_PKG, LOCAL, otherHandler);
    const dispatch = dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1");
    await expect(dispatch).rejects.toBeInstanceOf(ExtensionJobWorkerUnavailableError);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-2")).rejects.toThrow(
      /not active/,
    );
    expect(otherHandler).not.toHaveBeenCalled();
  });

  it("after the capability teardown (retire) the job fails with the stated reason", async () => {
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    const result = teardownExtensionCapabilities(PKG);
    expect(result.removedJobWorkers).toEqual([extensionJobName(PKG, LOCAL)]);
    expect(listExtensionJobWorkers()).toEqual([]);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1")).rejects.toThrow(
      /not active/,
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("a superseded activation (teardown, then register again) serves only the new worker", async () => {
    const oldHandler = vi.fn(async () => {});
    const newHandler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, oldHandler);
    teardownExtensionCapabilities(PKG);
    registerLive(PKG, LOCAL, newHandler);
    await dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1");
    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledTimes(1);
  });

  it("the teardown of one package leaves another package's worker in place", async () => {
    const otherHandler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, async () => {});
    registerLive(OTHER_PKG, LOCAL, otherHandler);
    teardownExtensionCapabilities(PKG);
    await dispatchRegisteredJob(jobOf(extensionJobName(OTHER_PKG, LOCAL)), "job-1");
    expect(otherHandler).toHaveBeenCalledTimes(1);
  });
});

type JobsCtx = { jobs: { registerWorker: (n: string, h: unknown) => void } };

/** "resolved", or the refusal message: a resolve then fails the match as an assertion. */
function enqueueOutcome(pending: Promise<unknown>): Promise<string> {
  return pending.then(
    () => "resolved",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
}

describe("ctx.jobs.enqueue passes on only the public queue options; the host attaches the actor", () => {
  it("a package-supplied actorContext is refused and never reaches the queue", async () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    const forged = { principalType: "HumanUser", principalId: "someone-else", organizationId: "org-victim" };
    expect(
      await enqueueOutcome(ctx.jobs.enqueue(LOCAL, { accountId: "a-1" }, { actorContext: forged })),
    ).toMatch(/not accepted/);
    expect(
      await enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}, { delay: 10, inheritActorContext: false })),
    ).toMatch(/not accepted/);
    expect(await enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}, { skipWorker: true }))).toMatch(/not accepted/);
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("the allowed options reach the queue type-checked, with a package-namespaced job id and no actor option", async () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    await ctx.jobs.enqueue(LOCAL, { accountId: "a-1" }, {
      delay: 5,
      attempts: 3,
      priority: 2,
      backoff: { type: "exponential", delay: 100 },
      jobId: "nightly-1",
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const [, , options] = enqueueSpy.mock.calls[0]!;
    expect(options).toEqual({
      delay: 5,
      attempts: 3,
      priority: 2,
      backoff: { type: "exponential", delay: 100 },
      jobId: `ext/${PKG}/nightly-1`,
    });
  });

  it("a wrongly typed allowed option is refused", async () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    expect(await enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}, { delay: -1 }))).toMatch(/delay/);
    expect(await enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}, { attempts: 1.5 }))).toMatch(/attempts/);
    expect(await enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}, { jobId: "a:b" }))).toMatch(/jobId/);
    expect(
      await enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}, { backoff: { type: "fixed", jitter: 1 } })),
    ).toMatch(/backoff/);
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});

describe("dispatch runs an extension job only while the package is live for the job's organisation", () => {
  it("a job of an organisation whose install was archived fails with the stated reason; a live organisation's job runs", async () => {
    rowsByPackage.set(PKG, [orgRow("org-archived", "archived"), orgRow("org-live")]);
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    await expect(
      dispatchRegisteredJob(orgJobOf(extensionJobName(PKG, LOCAL), "org-archived"), "job-1"),
    ).rejects.toBeInstanceOf(ExtensionJobPackageNotLiveError);
    expect(handler).not.toHaveBeenCalled();
    await dispatchRegisteredJob(orgJobOf(extensionJobName(PKG, LOCAL), "org-live"), "job-2");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("a job of an organisation the package was never installed in is refused", async () => {
    rowsByPackage.set(PKG, [orgRow("org-live")]);
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    await expect(
      dispatchRegisteredJob(orgJobOf(extensionJobName(PKG, LOCAL), "org-other"), "job-1"),
    ).rejects.toThrow(/not live for the job's organisation/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("an archived organisation row is not overridden by a live platform row", async () => {
    rowsByPackage.set(PKG, [platformRow(), orgRow("org-archived", "archived")]);
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    await expect(
      dispatchRegisteredJob(orgJobOf(extensionJobName(PKG, LOCAL), "org-archived"), "job-1"),
    ).rejects.toBeInstanceOf(ExtensionJobPackageNotLiveError);
    expect(handler).not.toHaveBeenCalled();
  });

  it("a job with no organisation is refused unless the package is installed instance-wide", async () => {
    rowsByPackage.set(PKG, [orgRow("org-live")]);
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1")).rejects.toThrow(
      /carries no organisation/,
    );
    expect(handler).not.toHaveBeenCalled();
    rowsByPackage.set(PKG, [workspaceRow(), orgRow("org-live", "archived")]);
    await dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-2");
    // A live workspace install supersedes the (archived) organisation row.
    await dispatchRegisteredJob(orgJobOf(extensionJobName(PKG, LOCAL), "org-live"), "job-3");
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe("job workers go live as one set per activation, through the real activation path", () => {
  it("a register() that adds a worker and then throws leaves nothing dispatchable and the previous set untouched", async () => {
    const v1 = vi.fn(async () => {});
    const results1 = await activateThroughLoader(PKG, {
      register: (ctx: JobsCtx) => {
        ctx.jobs.registerWorker(LOCAL, v1);
      },
    });
    expect(results1.map((r) => `${r.status}:${r.reason ?? ""}`)).toEqual(["registered:", "skipped:no-bootstrap"]);

    const partial = vi.fn(async () => {});
    const results2 = await activateThroughLoader(PKG, {
      register: (ctx: JobsCtx) => {
        ctx.jobs.registerWorker("partial", partial);
        throw new Error("register failed half way");
      },
    });
    expect(results2.map((r) => `${r.status}:${r.reason}`)).toEqual(["failed:register-threw"]);
    expect(listExtensionJobWorkers().map((w) => w.jobName)).toEqual([extensionJobName(PKG, LOCAL)]);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, "partial")), "job-1")).rejects.toBeInstanceOf(
      ExtensionJobWorkerUnavailableError,
    );
    expect(partial).not.toHaveBeenCalled();
    await dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-2");
    expect(v1).toHaveBeenCalledTimes(1);
  });

  it("a superseding activation that no longer registers a name drops it, with no teardown in between", async () => {
    const oldKept = vi.fn(async () => {});
    const oldDropped = vi.fn(async () => {});
    await activateThroughLoader(PKG, {
      register: (ctx: JobsCtx) => {
        ctx.jobs.registerWorker(LOCAL, oldKept);
        ctx.jobs.registerWorker("dropped", oldDropped);
      },
    });
    const newKept = vi.fn(async () => {});
    await activateThroughLoader(PKG, {
      register: (ctx: JobsCtx) => {
        ctx.jobs.registerWorker(LOCAL, newKept);
      },
    });
    expect(listExtensionJobWorkers().map((w) => w.jobName)).toEqual([extensionJobName(PKG, LOCAL)]);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, "dropped")), "job-1")).rejects.toBeInstanceOf(
      ExtensionJobWorkerUnavailableError,
    );
    await dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-2");
    expect(newKept).toHaveBeenCalledTimes(1);
    expect(oldKept).not.toHaveBeenCalled();
    expect(oldDropped).not.toHaveBeenCalled();
  });

  it("an activation whose bootstrap throws commits none of its workers", async () => {
    const handler = vi.fn(async () => {});
    const results = await activateThroughLoader(PKG, {
      server: {
        register: (ctx: JobsCtx) => {
          ctx.jobs.registerWorker(LOCAL, handler);
        },
        bootstrap: () => {
          throw new Error("bootstrap failed");
        },
      },
    });
    expect(results.some((r) => r.status === "failed" && r.reason === "bootstrap-threw")).toBe(true);
    expect(listExtensionJobWorkers()).toEqual([]);
  });

  it("registerWorker on a ctx whose activation has settled is refused", async () => {
    let kept: JobsCtx | undefined;
    await activateThroughLoader(PKG, {
      register: (ctx: JobsCtx) => {
        kept = ctx;
      },
    });
    expect(() => kept!.jobs.registerWorker("late", async () => {})).toThrow(/already settled/);
    expect(listExtensionJobWorkers()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Second review (cinatra#5075): the workers go live before bootstrap, the
// host attaches the actor of every trusted frame, and payloads round-trip.
// ---------------------------------------------------------------------------

type ActivationCtx = {
  jobs: {
    registerWorker: (n: string, h: unknown) => void;
    enqueue: (n: string, p: unknown, o?: Record<string, unknown>) => Promise<{ id: string }>;
  };
};

const actorOf = (principalType: ActorContext["principalType"], organizationId: string): ActorContext =>
  ({
    principalType,
    principalId: `${principalType.toLowerCase()}-1`,
    organizationId,
    platformRole: "member",
    orgRole: "member",
    authSource: principalType === "HumanUser" ? "ui" : "worker",
    policyVersion: "v2",
  }) as ActorContext;

describe("an activation's workers go live when register passed, before its bootstrap", () => {
  it("a job the extension enqueues from its own bootstrap reaches the NEW worker, never the previous activation's", async () => {
    const oldHandler = vi.fn(async () => {});
    await activateThroughLoader(PKG, {
      register: (ctx: ActivationCtx) => {
        ctx.jobs.registerWorker(LOCAL, oldHandler);
      },
    });
    const newHandler = vi.fn(async () => {});
    const results = await activateThroughLoader(PKG, {
      server: {
        register: (ctx: ActivationCtx) => {
          ctx.jobs.registerWorker(LOCAL, newHandler);
        },
        bootstrap: async (ctx: ActivationCtx) => {
          await ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), { seed: 1 });
          // A queue worker that picks the job up before the activation returns.
          await dispatchRegisteredJob(lastQueuedJob(), "during-bootstrap");
        },
      },
    });
    expect(results.map((r) => `${r.status}:${r.reason ?? ""}`)).toEqual(["registered:", "bootstrapped:"]);
    expect(newHandler).toHaveBeenCalledTimes(1);
    expect(newHandler).toHaveBeenCalledWith({ seed: 1 });
    expect(oldHandler).not.toHaveBeenCalled();
    // And after the activation returned, the new set stays live.
    await dispatchRegisteredJob(lastQueuedJob(), "after-activation");
    expect(newHandler).toHaveBeenCalledTimes(2);
  });

  it("a bootstrap failure puts the previous set back as a whole", async () => {
    const oldHandler = vi.fn(async () => {});
    await activateThroughLoader(PKG, {
      register: (ctx: ActivationCtx) => {
        ctx.jobs.registerWorker(LOCAL, oldHandler);
      },
    });
    let liveDuringBootstrap: string[] = [];
    const results = await activateThroughLoader(PKG, {
      server: {
        register: (ctx: ActivationCtx) => {
          ctx.jobs.registerWorker(LOCAL, async () => {});
          ctx.jobs.registerWorker("added", async () => {});
        },
        bootstrap: () => {
          liveDuringBootstrap = listExtensionJobWorkers().map((w) => w.jobName);
          throw new Error("bootstrap failed");
        },
      },
    });
    expect(results.some((r) => r.status === "failed" && r.reason === "bootstrap-threw")).toBe(true);
    expect(liveDuringBootstrap.sort()).toEqual([extensionJobName(PKG, "added"), extensionJobName(PKG, LOCAL)].sort());
    expect(listExtensionJobWorkers().map((w) => w.jobName)).toEqual([extensionJobName(PKG, LOCAL)]);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, "added")), "job-1")).rejects.toBeInstanceOf(
      ExtensionJobWorkerUnavailableError,
    );
    await dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-2");
    expect(oldHandler).toHaveBeenCalledTimes(1);
  });

  it("enqueue of the package's own job from inside register is refused (enqueue after activation); nothing is queued", async () => {
    let outcome: Promise<string> | undefined;
    let hostNameOutcome: Promise<string> | undefined;
    const results = await activateThroughLoader(PKG, {
      register: (ctx: ActivationCtx) => {
        ctx.jobs.registerWorker(LOCAL, async () => {});
        outcome = enqueueOutcome(ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), { early: true }));
        // A host job name keeps its unchanged behaviour.
        hostNameOutcome = enqueueOutcome(ctx.jobs.enqueue(LOCAL, {}));
      },
    });
    expect(results[0]?.status).toBe("registered");
    expect(await outcome).toMatch(/enqueue after activation/);
    expect(await hostNameOutcome).toBe("resolved");
    expect(queued.map((q) => q.name)).toEqual([LOCAL]);
  });
});

describe("ctx.jobs.enqueue of an extension job attaches the actor of the frame the extension runs in", () => {
  it("a human frame: the job carries that actor and runs for its organisation", async () => {
    rowsByPackage.set(PKG, [orgRow("org-live")]);
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    const human = actorOf("HumanUser", "org-live");
    await withActorContext(human, () => ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), { a: 1 }));
    expect((queued[0]!.data as { __actorContext?: unknown }).__actorContext).toEqual(human);
    await dispatchRegisteredJob(lastQueuedJob(), "job-1");
    expect(handler).toHaveBeenCalledWith({ a: 1 });
  });

  it.each(["ServiceAccount", "InternalWorker", "ExternalA2AAgent"] as const)(
    "a non-human frame (%s): the job carries that actor and runs for its organisation",
    async (principalType) => {
      rowsByPackage.set(PKG, [orgRow("org-live")]);
      const handler = vi.fn(async () => {});
      registerLive(PKG, LOCAL, handler);
      const ctx = createExtensionHostContext(PKG, ["jobs"]);
      const actor = actorOf(principalType, "org-live");
      await withActorContext(actor, () => ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), { a: 2 }));
      expect((queued[0]!.data as { __actorContext?: unknown }).__actorContext).toEqual(actor);
      await dispatchRegisteredJob(lastQueuedJob(), "job-1");
      expect(handler).toHaveBeenCalledWith({ a: 2 });
    },
  );

  it("no frame: the job carries no actor, and a package-supplied __actorContext in the payload stays payload", async () => {
    const handler = vi.fn(async () => {});
    registerLive(PKG, LOCAL, handler);
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    const forged = { principalType: "HumanUser", principalId: "someone-else", organizationId: "org-victim" };
    await ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), { __actorContext: forged });
    const data = queued[0]!.data as Record<string, unknown>;
    expect(data.__actorContext).toBeUndefined();
    expect(enqueueSpy.mock.calls[0]![2]).toEqual({ inheritActorContext: false });
    // Installed instance-wide (the platform row): the org-less job runs, and the
    // worker gets the forged object as plain payload, never as the job's actor.
    await dispatchRegisteredJob(lastQueuedJob(), "job-1");
    expect(handler).toHaveBeenCalledWith({ __actorContext: forged });
  });
});

describe("an extension job's payload reaches its worker exactly as enqueued", () => {
  it.each([
    ["an object", { accountId: "a-1", count: 2 }],
    ["a string", "just a string"],
    ["a number", 42],
    ["an array", [1, "two", { three: 3 }]],
    ["null", null],
    ["a nested object", { outer: { inner: { list: [true, false, null], text: "x" } }, empty: {} }],
  ] as const)("%s round-trips through the real queue wrapping unchanged", async (_label, value) => {
    const received: unknown[] = [];
    registerLive(PKG, LOCAL, async (payload) => {
      received.push(payload);
    });
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    await withActorContext(actorOf("HumanUser", "org-live"), () =>
      ctx.jobs.enqueue(extensionJobName(PKG, LOCAL), value),
    );
    await dispatchRegisteredJob(lastQueuedJob(), "job-1");
    expect(received).toHaveLength(1);
    expect(received[0]).toStrictEqual(value);
  });

  it("a host job name keeps its payload shape (no envelope)", async () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    await ctx.jobs.enqueue(LOCAL, { accountId: "a-1" });
    expect(enqueueSpy.mock.calls[0]![1]).toEqual({ accountId: "a-1" });
  });
});
