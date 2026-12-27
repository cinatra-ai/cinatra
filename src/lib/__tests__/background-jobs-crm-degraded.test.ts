// Degraded-mode coverage for the CRM-integration background jobs
// (lazy/guarded host-access cutover): the dispatcher resolves the CRM
// surfaces through the capability registry at job time — with NO provider
// registered (crm-connector absent or not activated) the jobs degrade
// (warn/no-op + complete) instead of crashing the worker, and with a
// registered provider they route through it.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { processGraphitiProjectionCycleMock } = vi.hoisted(() => ({
  processGraphitiProjectionCycleMock: vi.fn(async () => ({
    processed: 0,
    failed: 0,
    epochBumps: 0,
    journalsAdvanced: 0,
    journalsOpen: 0,
  })),
}));

vi.mock("@cinatra-ai/objects/graphiti-rebuild", () => ({
  processGraphitiProjectionCycle: processGraphitiProjectionCycleMock,
}));

const { registerAllObjectTypesMock } = vi.hoisted(() => ({ registerAllObjectTypesMock: vi.fn() }));

vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: registerAllObjectTypesMock,
}));

// cinatra#1429: the GRAPHITI_PROJECTION_REPAIR cycle also drains the
// binding-reconcile queue. Mock the app-layer sweep the run closure lazy-imports.
const { processBindingReconcileQueueMock } = vi.hoisted(() => ({
  processBindingReconcileQueueMock: vi.fn(() => ({ processed: 0, failed: 0 })),
}));

vi.mock("@/lib/objects/binding-reconcile-sweep", () => ({
  processBindingReconcileQueue: processBindingReconcileQueueMock,
}));

import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import {
  BACKGROUND_JOB_NAMES,
  __dispatchBackgroundJobForTests as dispatchBackgroundJob,
} from "@/lib/background-jobs";

function makeJob(name: string, data: unknown = {}, id = "test-job") {
  return {
    name,
    data,
    id,
    token: "test-token",
    moveToDelayed: vi.fn(),
  } as unknown as Parameters<typeof dispatchBackgroundJob>[0];
}

beforeEach(() => {
  __resetCapabilityRegistry();
  processGraphitiProjectionCycleMock.mockClear();
  processBindingReconcileQueueMock.mockClear();
  vi.restoreAllMocks();
});

describe("TWENTY_POINTER_REPAIR through the crm-pointer-writer capability", () => {
  const payload = {
    type: "account" as const,
    externalId: "ext-1",
    name: "Acme",
    orgId: "org-1",
    userId: "user-1",
  };

  it("degrades (warn + complete, no throw) when no writer is registered", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      dispatchBackgroundJob(makeJob(BACKGROUND_JOB_NAMES.TWENTY_POINTER_REPAIR, payload)),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("crm-pointer-writer");
  });

  it("writes through the registered capability provider", async () => {
    const writePointer = vi.fn(async () => {});
    registerCapabilityProvider("crm-pointer-writer", {
      packageName: "@v/crm-connector",
      impl: { writePointer },
    });
    await dispatchBackgroundJob(makeJob(BACKGROUND_JOB_NAMES.TWENTY_POINTER_REPAIR, payload));
    expect(writePointer).toHaveBeenCalledWith(payload);
  });

  it("a writer failure propagates (BullMQ attempts/backoff own transient retries)", async () => {
    registerCapabilityProvider("crm-pointer-writer", {
      packageName: "@v/crm-connector",
      impl: {
        writePointer: async () => {
          throw new Error("transient");
        },
      },
    });
    await expect(
      dispatchBackgroundJob(makeJob(BACKGROUND_JOB_NAMES.TWENTY_POINTER_REPAIR, payload)),
    ).rejects.toThrow("transient");
  });
});

describe("GRAPHITI_PROJECTION_REPAIR runs no CRM sync bootstrap (cinatra#6463)", () => {
  // NOTE on the degraded semantics asserted here:
  // `processGraphitiProjectionCycle` is mocked, so this covers the
  // DISPATCHER's contract (the cycle proceeds and fetches no CRM record).
  // CRM pointer rows take the projector's GENERIC projection, pinned by the
  // projector's own routing tests in packages/objects.
  it("the outbox cycle runs (anonymous duplicate dies)", async () => {
    // Non-canonical job id → run once + return (no moveToDelayed path).
    await expect(
      dispatchBackgroundJob(
        makeJob(BACKGROUND_JOB_NAMES.GRAPHITI_PROJECTION_REPAIR, {}, "anonymous-duplicate"),
      ),
    ).resolves.toBeUndefined();
    expect(processGraphitiProjectionCycleMock).toHaveBeenCalledTimes(1);
  });

  it("registers the object types before the outbox cycle reads them", async () => {
    const calls: string[] = [];
    registerAllObjectTypesMock.mockImplementationOnce(() => calls.push("types"));
    processGraphitiProjectionCycleMock.mockImplementationOnce(async () => {
      calls.push("outbox");
      return { processed: 0, failed: 0, epochBumps: 0, journalsAdvanced: 0, journalsOpen: 0 };
    });
    await dispatchBackgroundJob(
      makeJob(BACKGROUND_JOB_NAMES.GRAPHITI_PROJECTION_REPAIR, {}, "anonymous-duplicate"),
    );
    expect(calls).toEqual(["types", "outbox"]);
  });

  it("never invokes a provider registered under the retired crm-sync-bootstrap capability: the cycle copies no CRM record into the graph", async () => {
    const calls: string[] = [];
    registerCapabilityProvider("crm-sync-bootstrap", {
      packageName: "@example/connector",
      impl: { ensureSyncRegistrations: () => calls.push("bootstrap") },
    });
    processGraphitiProjectionCycleMock.mockImplementationOnce(async () => {
      calls.push("outbox");
      return { processed: 0, failed: 0, epochBumps: 0, journalsAdvanced: 0, journalsOpen: 0 };
    });
    await dispatchBackgroundJob(
      makeJob(BACKGROUND_JOB_NAMES.GRAPHITI_PROJECTION_REPAIR, {}, "anonymous-duplicate"),
    );
    expect(calls).toEqual(["outbox"]);
  });

  it("drains the binding-reconcile queue BEFORE the projection cycle (cinatra#1429)", async () => {
    const order: string[] = [];
    processGraphitiProjectionCycleMock.mockImplementationOnce(async () => {
      order.push("projection-cycle");
      return { processed: 0, failed: 0, epochBumps: 0, journalsAdvanced: 0, journalsOpen: 0 };
    });
    processBindingReconcileQueueMock.mockImplementationOnce(() => {
      order.push("binding-drain");
      return { processed: 0, failed: 0 };
    });
    await dispatchBackgroundJob(
      makeJob(BACKGROUND_JOB_NAMES.GRAPHITI_PROJECTION_REPAIR, {}, "anonymous-duplicate"),
    );
    expect(processBindingReconcileQueueMock).toHaveBeenCalledTimes(1);
    // Drain the claim-winner-transition axis FIRST so fresh bindings project
    // this cycle and a later projection-cycle throw cannot starve the drain
    // (codex Q4).
    expect(order).toEqual(["binding-drain", "projection-cycle"]);
  });
});

describe("crm-pointer-repair", () => {
  const fields = { type: "account", name: "Acme", orgId: "org-1", userId: "user-1" };
  const payload = { ...fields, externalId: "ext-1" };
  function registerWriter() {
    const writePointer = vi.fn(async () => {});
    registerCapabilityProvider("crm-pointer-writer", {
      packageName: "@v/crm-connector",
      impl: { writePointer },
    });
    return writePointer;
  }

  // red-first-expect: Unsupported background job
  it("passes the payload to the registered writer", async () => {
    const writePointer = registerWriter();
    await dispatchBackgroundJob(makeJob("crm-pointer-repair", payload));
    expect(writePointer).toHaveBeenCalledWith(payload);
  });

  it("warns once and completes without a writer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(dispatchBackgroundJob(makeJob("crm-pointer-repair", payload))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("propagates writer failures", async () => {
    const failure = new Error("transient");
    registerWriter().mockRejectedValueOnce(failure);
    await expect(dispatchBackgroundJob(makeJob("crm-pointer-repair", payload))).rejects.toBe(failure);
  });

  it("rejects a missing externalId before calling the writer", async () => {
    const writePointer = registerWriter();
    await expect(dispatchBackgroundJob(makeJob("crm-pointer-repair", fields))).rejects.toThrow(/externalId/);
    expect(writePointer).not.toHaveBeenCalled();
  });
});
