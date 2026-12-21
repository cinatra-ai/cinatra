// A connector states its own readiness through the SDK capability
// `connector-readiness` (ConnectorReadinessProvider, SDK ABI 2.13.0). Core reads
// the provider the connector registered under its own package name; a connector
// without one keeps its built-in probe, else "not connected". A provider that
// throws or answers a malformed value reads "not connected" and is logged
// without the error message. Core names no extension: the connectors here are
// made up.
//
// These cases pass before and with the change.
// red-first-pin: a connector without a provider keeps its built-in probe result
// red-first-pin: a connector with neither a provider nor a built-in probe reads not connected
// red-first-pin: a provider registered by another package does not answer for this connector

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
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

describe("core reads the connector-readiness capability", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetCapabilityRegistry();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    __resetCapabilityRegistry();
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
    expect(hasConnectorReadinessProbe(WITH_PROVIDER)).toBe(true);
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

  it("reads a throwing provider as not connected and logs no error message", async () => {
    const packageId = "@example-vendor/throwing-connector";
    registerConnectorReadinessProbe(packageId, async () => ({ connected: true }));
    const read = vi.fn(async () => {
      throw new Error("token sk-secret-value rejected");
    });
    registerReadiness(packageId, { read });

    expect(await resolveConnectorBadgeState(packageId, { userId: "u-1" })).toEqual({
      connected: false,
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
    expect(hasConnectorReadinessProbe(WITH_BUILT_IN)).toBe(true);
  });

  it("a connector with neither a provider nor a built-in probe reads not connected", async () => {
    expect(await getConnectorReadinessProbe(WITH_NOTHING)({ userId: "u-1" })).toEqual({
      connected: false,
    });
    expect(hasConnectorReadinessProbe(WITH_NOTHING)).toBe(false);
  });

  it("a provider registered by another package does not answer for this connector", async () => {
    registerReadiness("@example-vendor/other-connector", {
      read: async () => ({ connected: true }),
    });

    expect(await getConnectorReadinessProbe(WITH_NOTHING)({ userId: "u-1" })).toEqual({
      connected: false,
    });
    expect(hasConnectorReadinessProbe(WITH_NOTHING)).toBe(false);
  });
});
