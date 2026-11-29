import { describe, it, expect, afterEach, vi } from "vitest";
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
// __resetExtensionJobWorkers) is not a function.
// red-first-expect: ctx.jobs.registerWorker is not supported
// red-first-expect: is not a function

vi.mock("server-only", () => ({}));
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
  ExtensionJobWorkerUnavailableError,
} from "../background-jobs-registry";
import { BACKGROUND_JOB_NAMES } from "../background-jobs-names";
import {
  EXTENSION_JOB_NAME_PREFIX,
  extensionJobName,
  listExtensionJobWorkers,
  __resetExtensionJobWorkers,
} from "../extension-capabilities-registry";
import { teardownExtensionCapabilities } from "../extension-capability-teardown";

const PKG = "@made-up-vendor/ledger-sync-connector";
const OTHER_PKG = "made-up-other-connector";
const LOCAL = "reconcile";

function jobOf(name: string, data: Record<string, unknown> = {}, id = "job-1"): Job {
  return { name, data, id } as unknown as Job;
}

afterEach(() => {
  __resetExtensionJobWorkers();
  vi.restoreAllMocks();
});

describe("ctx.jobs.registerWorker — grant-gated, namespaced by the package", () => {
  it("a GRANTED package registers a worker under ext:<package>:<name>", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    expect(() => ctx.jobs.registerWorker(LOCAL, async () => {})).not.toThrow();
    const name = extensionJobName(PKG, LOCAL);
    expect(name).toBe(`${EXTENSION_JOB_NAME_PREFIX}${PKG}:${LOCAL}`);
    expect(listExtensionJobWorkers()).toEqual([{ jobName: name, packageName: PKG, localName: LOCAL }]);
  });

  it("a package WITHOUT the jobs grant is refused and registers nothing", () => {
    const ctx = createExtensionHostContext(PKG, []);
    expect(() => ctx.jobs.registerWorker(LOCAL, async () => {})).toThrow(/NOT GRANTED/);
    expect(listExtensionJobWorkers()).toEqual([]);
  });

  it("another package cannot register a worker under the first package's namespaced name", () => {
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, async () => {});
    const intruder = createExtensionHostContext(OTHER_PKG, ["jobs"]);
    expect(() => intruder.jobs.registerWorker(extensionJobName(PKG, LOCAL), async () => {})).toThrow(
      /own namespace/,
    );
    // The first package's worker is untouched.
    expect(listExtensionJobWorkers()).toEqual([
      { jobName: extensionJobName(PKG, LOCAL), packageName: PKG, localName: LOCAL },
    ]);
  });

  it("a package may name its job fully qualified in its OWN namespace (same registration)", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    ctx.jobs.registerWorker(extensionJobName(PKG, LOCAL), async () => {});
    expect(listExtensionJobWorkers().map((w) => w.jobName)).toEqual([extensionJobName(PKG, LOCAL)]);
  });

  it("an invalid local job name is refused", () => {
    const ctx = createExtensionHostContext(PKG, ["jobs"]);
    expect(() => ctx.jobs.registerWorker("", async () => {})).toThrow(/invalid job name/);
    expect(() => ctx.jobs.registerWorker("a:b", async () => {})).toThrow(/own namespace|invalid job name/);
    expect(() => ctx.jobs.registerWorker("ok", "not-a-function" as never)).toThrow(/handler/);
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
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, handler);
    await expect(
      dispatchRegisteredJob(
        jobOf(extensionJobName(PKG, LOCAL), { accountId: "a-1", __actorContext: { principalType: "HumanUser" } }),
        "job-1",
      ),
    ).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ accountId: "a-1" });
  });

  it("a worker failure rejects the dispatch, so the queue records the job as failed like a host job", async () => {
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, async () => {
      throw new Error("ledger unreachable");
    });
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1")).rejects.toThrow(
      "ledger unreachable",
    );
  });

  it("a job of a package with no registered worker fails with the stated reason and runs no other worker", async () => {
    const otherHandler = vi.fn(async () => {});
    createExtensionHostContext(OTHER_PKG, ["jobs"]).jobs.registerWorker(LOCAL, otherHandler);
    const dispatch = dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1");
    await expect(dispatch).rejects.toBeInstanceOf(ExtensionJobWorkerUnavailableError);
    await expect(dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-2")).rejects.toThrow(
      /not active/,
    );
    expect(otherHandler).not.toHaveBeenCalled();
  });

  it("after the capability teardown (retire) the job fails with the stated reason", async () => {
    const handler = vi.fn(async () => {});
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, handler);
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
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, oldHandler);
    teardownExtensionCapabilities(PKG);
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, newHandler);
    await dispatchRegisteredJob(jobOf(extensionJobName(PKG, LOCAL)), "job-1");
    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledTimes(1);
  });

  it("the teardown of one package leaves another package's worker in place", async () => {
    const otherHandler = vi.fn(async () => {});
    createExtensionHostContext(PKG, ["jobs"]).jobs.registerWorker(LOCAL, async () => {});
    createExtensionHostContext(OTHER_PKG, ["jobs"]).jobs.registerWorker(LOCAL, otherHandler);
    teardownExtensionCapabilities(PKG);
    await dispatchRegisteredJob(jobOf(extensionJobName(OTHER_PKG, LOCAL)), "job-1");
    expect(otherHandler).toHaveBeenCalledTimes(1);
  });
});
