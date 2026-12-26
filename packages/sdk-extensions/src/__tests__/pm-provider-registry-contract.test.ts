// The PM provider registry is SDK-hosted (globalThis-anchored Map) so PM
// provider extensions (a PM provider extension) register into it and the host PM bridge
// resolves from it WITHOUT importing each other by name. Mirrors the CRM
// provider registry test.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerPmProvider,
  lookupPmProvider,
  listPmProviders,
  setPmProviderExternalResolver,
  _resetPmProviderRegistry,
} from "../pm-provider-registry-contract";
import type { PmConnector } from "../pm-connector-contract";

function fakeProvider(providerId: string): PmConnector {
  // Only providerId is exercised by the registry; the verb methods are unused here.
  return { providerId } as unknown as PmConnector;
}

afterEach(() => {
  _resetPmProviderRegistry();
});

describe("pm-provider-registry-contract — SDK-hosted provider registry", () => {
  it("registers and looks up a provider by id", () => {
    const providerA = fakeProvider("provider-a");
    registerPmProvider(providerA);
    expect(lookupPmProvider("provider-a")).toBe(providerA);
  });

  it("returns null for an unregistered provider id", () => {
    expect(lookupPmProvider("provider-b")).toBeNull();
  });

  it("re-registering the same id replaces (idempotent boot)", () => {
    const first = fakeProvider("provider-a");
    const second = fakeProvider("provider-a");
    registerPmProvider(first);
    registerPmProvider(second);
    expect(lookupPmProvider("provider-a")).toBe(second);
    expect(listPmProviders()).toHaveLength(1);
  });

  it("listPmProviders returns all registered providers", () => {
    registerPmProvider(fakeProvider("provider-a"));
    registerPmProvider(fakeProvider("provider-b"));
    expect(listPmProviders().map((p) => p.providerId).sort()).toEqual(["provider-a", "provider-b"]);
  });

  describe("external resolver (capability-registry providers)", () => {
    it("surfaces external providers via lookup/list, pulled lazily on each call", () => {
      let calls = 0;
      setPmProviderExternalResolver(() => {
        calls++;
        return [fakeProvider("provider-a")];
      });
      expect(lookupPmProvider("provider-a")?.providerId).toBe("provider-a");
      expect(listPmProviders().map((p) => p.providerId)).toEqual(["provider-a"]);
      expect(calls).toBeGreaterThanOrEqual(2); // pulled lazily on each resolve
    });

    it("direct registrations win over external providers with the same id", () => {
      const direct = fakeProvider("provider-a");
      registerPmProvider(direct);
      setPmProviderExternalResolver(() => [fakeProvider("provider-a")]);
      expect(lookupPmProvider("provider-a")).toBe(direct);
      expect(listPmProviders()).toHaveLength(1);
      expect(lookupPmProvider("provider-a")).toBe(direct);
    });

    it("a throwing external resolver never takes down direct registrations", () => {
      registerPmProvider(fakeProvider("provider-b"));
      setPmProviderExternalResolver(() => {
        throw new Error("broken external resolver");
      });
      expect(lookupPmProvider("provider-b")?.providerId).toBe("provider-b");
      expect(lookupPmProvider("provider-a")).toBeNull();
    });

    it("reset clears the external resolver", () => {
      setPmProviderExternalResolver(() => [fakeProvider("provider-a")]);
      _resetPmProviderRegistry();
      expect(lookupPmProvider("provider-a")).toBeNull();
    });
  });

  it("shares the registry across SEPARATE module instances (globalThis-anchored)", async () => {
    // A provider extension registers in one Next.js bundle (e.g. the worker/RSC)
    // and the host bridge looks it up in ANOTHER bundle. Simulate distinct module
    // instances with vi.resetModules() + a fresh dynamic import — a module-LOCAL
    // Map would make the fresh instance's lookup miss.
    registerPmProvider(fakeProvider("provider-a"));
    vi.resetModules();
    const fresh = await import("../pm-provider-registry-contract");
    expect(fresh.lookupPmProvider("provider-a")?.providerId).toBe("provider-a");
    fresh.registerPmProvider(fakeProvider("provider-b"));
    expect(lookupPmProvider("provider-b")?.providerId).toBe("provider-b");
    fresh._resetPmProviderRegistry();
  });
});
