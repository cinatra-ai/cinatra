// cinatra#5120 — `ctx.capabilities.resolveChosenProvider` on the extension
// port answers the core chooser's provider id for a capability (the configured
// provider, else the only registered one) or a typed "none" / "ambiguous". The
// capability and provider ids are made up: core treats them as opaque.

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

const configStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/database", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readConnectorConfigFromDatabase: (key: string, fallback: unknown) =>
      configStore.has(key) ? structuredClone(configStore.get(key)) : fallback,
    writeConnectorConfigToDatabase: (key: string, value: unknown) => {
      configStore.set(key, structuredClone(value));
    },
    deleteConnectorConfig: (key: string) => {
      configStore.delete(key);
    },
  };
});

import { createExtensionHostContext } from "@/lib/extension-host-context";
import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import { setCapabilityProviderChoice } from "@/lib/pm-work-store-selection";

const ASKING_PACKAGE = "@fixture-org/ledger-facade";
const CAPABILITY = "made-up-ledger";
const PROVIDER_A = "@fixture-org/ledger-alpha";
const PROVIDER_B = "@fixture-org/ledger-beta";

function ask() {
  const ctx = createExtensionHostContext(ASKING_PACKAGE, ["capabilities"]);
  const read = ctx.capabilities.resolveChosenProvider;
  expect(typeof read).toBe("function");
  return read!(CAPABILITY);
}

beforeEach(() => {
  __resetCapabilityRegistry();
  configStore.clear();
});

describe("ctx.capabilities.resolveChosenProvider", () => {
  it("answers the configured provider", () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_B, impl: {} });
    setCapabilityProviderChoice(CAPABILITY, PROVIDER_B);
    expect(ask()).toEqual({ kind: "chosen", providerId: PROVIDER_B });
  });

  it("answers the only registered provider when nothing is configured", () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    expect(ask()).toEqual({ kind: "chosen", providerId: PROVIDER_A });
  });

  it("answers ambiguous with several registered and no choice", () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_B, impl: {} });
    expect(ask()).toEqual({ kind: "ambiguous" });
  });

  it("answers none when no provider is registered", () => {
    expect(ask()).toEqual({ kind: "none" });
  });

  it("sees a provider an extension registered through the same port", () => {
    const providerCtx = createExtensionHostContext(PROVIDER_A, ["capabilities"]);
    providerCtx.capabilities.registerProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    expect(ask()).toEqual({ kind: "chosen", providerId: PROVIDER_A });
  });
});
