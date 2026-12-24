// red-first-expect: isEligible is not a function
// cinatra#5120 — the chooser's answer as a provider id, the read behind the
// extension port `ctx.capabilities.resolveChosenProvider`. The capability and
// provider ids are made up: core treats them as opaque.

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("server-only", () => ({}));

// In-memory stand-in for the instance-level connector-config store that holds
// the configured provider choice.
const configStore = vi.hoisted(() => new Map<string, unknown>());
const failingReads = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => {
    if (failingReads.on) throw new Error("store unavailable");
    return configStore.has(key) ? structuredClone(configStore.get(key)) : fallback;
  },
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    configStore.set(key, structuredClone(value));
  },
  deleteConnectorConfig: (key: string) => {
    configStore.delete(key);
  },
}));

import { EMAIL_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import {
  chooseCapabilityProvider,
  chosenCapabilityProviderId,
  setCapabilityProviderChoice,
} from "../pm-work-store-selection";

const CAPABILITY = "made-up-ledger";
const PROVIDER_A = "@fixture-org/ledger-alpha";
const PROVIDER_B = "@fixture-org/ledger-beta";
const IMPL_A = { tag: "a" };
const IMPL_B = { tag: "b" };

function register(packageName: string, impl: object): void {
  registerCapabilityProvider(CAPABILITY, { packageName, impl });
}

beforeEach(() => {
  __resetCapabilityRegistry();
  configStore.clear();
  failingReads.on = false;
});

describe("chosenCapabilityProviderId", () => {
  it("returns the configured provider when several are registered", () => {
    register(PROVIDER_A, IMPL_A);
    register(PROVIDER_B, IMPL_B);
    setCapabilityProviderChoice(CAPABILITY, PROVIDER_B);
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "chosen", providerId: PROVIDER_B });
  });

  it("returns the only registered provider when nothing is configured", () => {
    register(PROVIDER_A, IMPL_A);
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "chosen", providerId: PROVIDER_A });
  });

  it("is ambiguous with several registered and no choice", () => {
    register(PROVIDER_A, IMPL_A);
    register(PROVIDER_B, IMPL_B);
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "ambiguous" });
  });

  it("is ambiguous with several registered and a choice that names no registered provider", () => {
    register(PROVIDER_A, IMPL_A);
    register(PROVIDER_B, IMPL_B);
    setCapabilityProviderChoice(CAPABILITY, "@fixture-org/ledger-gone");
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "ambiguous" });
  });

  it("is none when no provider is registered, also with a choice set", () => {
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "none" });
    setCapabilityProviderChoice(CAPABILITY, PROVIDER_A);
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "none" });
  });

  it("does not throw when the choice cannot be read; several providers then stay ambiguous", () => {
    register(PROVIDER_A, IMPL_A);
    register(PROVIDER_B, IMPL_B);
    failingReads.on = true;
    expect(chosenCapabilityProviderId(CAPABILITY)).toEqual({ kind: "ambiguous" });
  });

  it("answers the same provider the host's own chooser picks (one rule)", () => {
    const capability = EMAIL_SYSTEM_CAPABILITY;
    const implA = { sendEmail: async () => ({}) };
    registerCapabilityProvider(capability, { packageName: PROVIDER_A, impl: implA });
    registerCapabilityProvider(capability, {
      packageName: PROVIDER_B,
      impl: { sendEmail: async () => ({}) },
    });
    expect(chooseCapabilityProvider(capability)).toBeNull();
    setCapabilityProviderChoice(capability, PROVIDER_A);
    expect(chooseCapabilityProvider(capability)).toBe(implA);
    expect(chosenCapabilityProviderId(capability)).toEqual({ kind: "chosen", providerId: PROVIDER_A });
  });

  it("answers only the provider id, nothing of the impl or the configured value", () => {
    register(PROVIDER_A, IMPL_A);
    register(PROVIDER_B, IMPL_B);
    setCapabilityProviderChoice(CAPABILITY, PROVIDER_A);
    const answer = chosenCapabilityProviderId(CAPABILITY);
    expect(Object.keys(answer).sort()).toEqual(["kind", "providerId"]);
  });
});
