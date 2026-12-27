// A connector states its own readiness through the SDK capability
// `connector-readiness` (ConnectorReadinessProvider, SDK ABI 2.13.0). Core reads
// the provider the connector registered under its own package name; a connector
// without one keeps its built-in probe, else "not connected". A provider that
// throws or answers a malformed value reads "not connected" with `unknown` (a
// failed check blocks no start) and is logged without the error message. Core names no extension: the connectors here are
// made up.
//
// The provider of the version INSTALLED for the actor answers: a non-default
// install is served its own version's provider, never the default's. Every
// access of the provider and of its answer is inside the fail-closed path, so
// a throwing accessor or getter also reads "not connected".
//
// These cases pass before and with the change.
// red-first-pin: a connector without a provider keeps its built-in probe result
// red-first-pin: a connector with neither a provider nor a built-in probe reads not connected
// red-first-pin: a provider registered by another package does not answer for this connector
// red-first-pin: an unknown bare slug has no probe and reads not connected
// red-first-pin: a known name still runs its built-in probe beside the inherited names

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const installForActor = vi.hoisted(() => ({
  current: null as { id: string; isDefault: boolean; version: string | null } | null,
}));
vi.mock("@/lib/extension-install-resolution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-install-resolution")>()),
  resolveActiveInstallForActor: vi.fn(async () => installForActor.current),
}));

import { resolveActiveInstallForActor } from "@/lib/extension-install-resolution";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import {
  __resetVersionKeyedServingForTests,
  beginVersionKeyedRegistration,
} from "@/lib/extension-version-keyed-serving";
import type { ActorContext } from "@/lib/authz/actor-context";
import {
  getConnectorReadinessProbe,
  hasConnectorReadinessProbe,
  registerConnectorReadinessProbe,
  resolveConnectorBadgeState,
} from "@/lib/connectors-registry.server";

const CAPABILITY = "connector-readiness";
const WITH_PROVIDER = "@example-vendor/self-reporting-connector";
const WITH_BUILT_IN = "@example-vendor/built-in-probe-connector";
const WITH_NOTHING = "@example-vendor/silent-connector";

function registerReadiness(packageName: string, impl: unknown): void {
  registerCapabilityProvider(CAPABILITY, { packageName, impl });
}

/** A committed non-default version's registrations (what the host retains
 *  when a non-default sibling's register(ctx) succeeds). */
function retainVersionReadiness(packageName: string, version: string, impl?: unknown): void {
  const sink = beginVersionKeyedRegistration(packageName, version);
  if (impl !== undefined) sink.retainCapabilityProvider(CAPABILITY, { packageName, impl });
  sink.commit();
}

const ACTOR = { principalId: "u-1", organizationId: "org-1" } as unknown as ActorContext;

describe("core reads the connector-readiness capability", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetCapabilityRegistry();
    __resetVersionKeyedServingForTests();
    installForActor.current = null;
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    __resetCapabilityRegistry();
    __resetVersionKeyedServingForTests();
    vi.restoreAllMocks();
  });

  it("reads a connector through the provider it registered, with its label", async () => {
    registerReadiness(WITH_PROVIDER, {
      read: async () => ({ connected: true, connectedLabel: "3 accounts", extra: "dropped" }),
    });

    expect(await getConnectorReadinessProbe(WITH_PROVIDER)({ userId: "u-1" })).toEqual({
      connected: true,
      connectedLabel: "3 accounts",
    });
    expect(await resolveConnectorBadgeState(WITH_PROVIDER, { userId: "u-1" })).toEqual({
      connected: true,
      connectedLabel: "3 accounts",
    });
    expect(await hasConnectorReadinessProbe(WITH_PROVIDER)).toBe(true);
  });

  it("passes the user id, and a null user id, to the provider", async () => {
    const read = vi.fn(async () => ({ connected: false }));
    registerReadiness(WITH_PROVIDER, { read });

    await getConnectorReadinessProbe(WITH_PROVIDER)({ userId: "user-42" });
    await getConnectorReadinessProbe(WITH_PROVIDER)({ userId: null });

    expect(read).toHaveBeenNthCalledWith(1, { userId: "user-42" });
    expect(read).toHaveBeenNthCalledWith(2, { userId: null });
  });

  it("prefers the provider over a built-in probe for the same connector", async () => {
    const packageId = "@example-vendor/moved-probe-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: false }));
    registerReadiness(packageId, { read: async () => ({ connected: true }) });

    expect(await getConnectorReadinessProbe(packageId)({ userId: "u-1" })).toEqual({
      connected: true,
    });
  });

  it("a provider that answers not connected is really not connected, not unknown", async () => {
    registerReadiness(WITH_PROVIDER, { read: async () => ({ connected: false }) });

    expect(await resolveConnectorBadgeState(WITH_PROVIDER, { userId: "u-1" })).toStrictEqual({
      connected: false,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads an install that cannot be read as a failed check", async () => {
    registerReadiness(WITH_PROVIDER, { read: async () => ({ connected: true }) });
    vi.mocked(resolveActiveInstallForActor).mockRejectedValueOnce(new Error("store down"));

    expect(
      await resolveConnectorBadgeState(WITH_PROVIDER, { userId: "u-1", actor: ACTOR }),
    ).toEqual({ connected: false, unknown: true });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reads a throwing provider as not connected and logs no error message", async () => {
    const packageId = "@example-vendor/throwing-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: true }));
    const read = vi.fn(async () => {
      throw new Error("token sk-secret-value rejected");
    });
    registerReadiness(packageId, { read });

    expect(await resolveConnectorBadgeState(packageId, { userId: "u-1" })).toEqual({
      connected: false,
      unknown: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(packageId);
    expect(logged).not.toContain("sk-secret-value");
  });

  it.each([
    ["no object", "connected"],
    ["a non-boolean connected", { connected: "yes" }],
    ["a non-string label", { connected: true, connectedLabel: 3 }],
    ["null", null],
  ])("reads a provider that answers %s as not connected", async (_name, answer) => {
    const packageId = "@example-vendor/malformed-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: true }));
    const read = vi.fn(async () => answer);
    registerReadiness(packageId, { read });

    expect(await getConnectorReadinessProbe(packageId)({ userId: "u-1" })).toEqual({
      connected: false,
      unknown: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reads a provider without a read function as not connected", async () => {
    const packageId = "@example-vendor/no-read-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: true }));
    registerReadiness(packageId, { status: "connected" });

    expect(await getConnectorReadinessProbe(packageId)({ userId: "u-1" })).toEqual({
      connected: false,
      unknown: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a connector without a provider keeps its built-in probe result", async () => {
    registerConnectorReadinessProbe(WITH_BUILT_IN, async () => ({
      connected: true,
      connectedLabel: "2",
    }));

    expect(await getConnectorReadinessProbe(WITH_BUILT_IN)({ userId: "u-1" })).toEqual({
      connected: true,
      connectedLabel: "2",
    });
    expect(await hasConnectorReadinessProbe(WITH_BUILT_IN)).toBe(true);
  });

  it("a connector with neither a provider nor a built-in probe reads not connected", async () => {
    expect(await getConnectorReadinessProbe(WITH_NOTHING)({ userId: "u-1" })).toEqual({
      connected: false,
    });
    expect(await hasConnectorReadinessProbe(WITH_NOTHING)).toBe(false);
  });

  // The name can come from the URL. Only a REGISTERED name picks a probe: the
  // name of a member every object inherits is an unknown connector.
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])(
    "the inherited member name %s has no probe and reads not connected",
    async (name) => {
      expect(await resolveConnectorBadgeState(name, { userId: "u-1" })).toEqual({
        connected: false,
      });
      // An unknown connector is no failure: nothing threw, so nothing is logged.
      expect(warn).not.toHaveBeenCalled();
      expect(await getConnectorReadinessProbe(name)({ userId: "u-1" })).toEqual({
        connected: false,
      });
      expect(await getConnectorReadinessProbe(name)({ userId: "u-1", actor: ACTOR })).toEqual({
        connected: false,
      });
      expect(await hasConnectorReadinessProbe(name)).toBe(false);
      expect(await hasConnectorReadinessProbe(name, ACTOR)).toBe(false);
    },
  );

  it("a probe registered under the name __proto__ answers for that name only", async () => {
    vi.resetModules();
    const registry = await import("@/lib/connectors-registry.server");
    registry.registerConnectorReadinessProbe("__proto__", async () => ({ connected: true }));

    expect(await registry.hasConnectorReadinessProbe("__proto__")).toBe(true);
    expect(await registry.getConnectorReadinessProbe("__proto__")({ userId: "u-1" })).toEqual({
      connected: true,
    });
    expect(await registry.hasConnectorReadinessProbe("constructor")).toBe(false);
  });

  it("an unknown bare slug has no probe and reads not connected", async () => {
    expect(await hasConnectorReadinessProbe("no-such-connector")).toBe(false);
    expect(await resolveConnectorBadgeState("no-such-connector", { userId: "u-1" })).toEqual({
      connected: false,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("a known name still runs its built-in probe beside the inherited names", async () => {
    const packageId = "@example-vendor/known-probe-connector";
    const probe = vi.fn(async () => ({ connected: true, connectedLabel: "1" }));
    registerConnectorReadinessProbe(packageId, probe);
    const ctx = { userId: "u-1" };

    expect(await hasConnectorReadinessProbe(packageId)).toBe(true);
    expect(await getConnectorReadinessProbe(packageId)(ctx)).toEqual({
      connected: true,
      connectedLabel: "1",
    });
    expect(probe).toHaveBeenCalledExactlyOnceWith(ctx);
  });

  it("a provider registered by another package does not answer for this connector", async () => {
    registerReadiness("@example-vendor/other-connector", {
      read: async () => ({ connected: true }),
    });

    expect(await getConnectorReadinessProbe(WITH_NOTHING)({ userId: "u-1" })).toEqual({
      connected: false,
    });
    expect(await hasConnectorReadinessProbe(WITH_NOTHING)).toBe(false);
  });
  it("reads a provider whose read accessor throws as not connected and logs no error message", async () => {
    const packageId = "@example-vendor/throwing-accessor-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: true }));
    registerReadiness(packageId, {
      get read(): never {
        throw new Error("token sk-secret-accessor rejected");
      },
    });

    expect(await resolveConnectorBadgeState(packageId, { userId: "u-1" })).toEqual({
      connected: false,
      unknown: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(packageId);
    expect(logged).not.toContain("sk-secret-accessor");
  });

  it("reads an answer whose connected getter throws as not connected and logs no error message", async () => {
    const packageId = "@example-vendor/throwing-getter-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: true }));
    registerReadiness(packageId, {
      read: async () => ({
        get connected(): never {
          throw new Error("token sk-secret-getter rejected");
        },
      }),
    });

    expect(await resolveConnectorBadgeState(packageId, { userId: "u-1" })).toEqual({
      connected: false,
      unknown: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(packageId);
    expect(logged).not.toContain("sk-secret-getter");
  });

  it("a non-default install is read through its own version's provider, not the default's", async () => {
    const packageId = "@example-vendor/two-version-connector";
    registerReadiness(packageId, { read: async () => ({ connected: false, connectedLabel: "v1" }) });
    retainVersionReadiness(packageId, "2.0.0", {
      read: async () => ({ connected: true, connectedLabel: "v2" }),
    });
    installForActor.current = { id: "install-v2", isDefault: false, version: "2.0.0" };

    expect(
      await resolveConnectorBadgeState(packageId, { userId: "u-1", actor: ACTOR }),
    ).toEqual({ connected: true, connectedLabel: "v2" });
  });

  it("a non-default install whose version alone registered a provider reads it", async () => {
    const packageId = "@example-vendor/new-in-v2-connector";
    retainVersionReadiness(packageId, "2.0.0", { read: async () => ({ connected: true }) });
    installForActor.current = { id: "install-v2", isDefault: false, version: "2.0.0" };

    expect(
      await getConnectorReadinessProbe(packageId)({ userId: "u-1", actor: ACTOR }),
    ).toEqual({ connected: true });
    expect(await hasConnectorReadinessProbe(packageId, ACTOR)).toBe(true);
  });

  it("a non-default install whose version registered no provider never reads the default's", async () => {
    const packageId = "@example-vendor/dropped-in-v2-connector";
    registerReadiness(packageId, { read: async () => ({ connected: true }) });
    retainVersionReadiness(packageId, "2.0.0");
    installForActor.current = { id: "install-v2", isDefault: false, version: "2.0.0" };

    expect(
      await getConnectorReadinessProbe(packageId)({ userId: "u-1", actor: ACTOR }),
    ).toEqual({ connected: false });
    expect(await hasConnectorReadinessProbe(packageId, ACTOR)).toBe(false);
  });
});
